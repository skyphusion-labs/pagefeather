#!/bin/bash
# #3317: an arm cut by its time cap keeps its partial Playwright report through the pw redaction pipe.
# box-job.sh runs `timeout --signal=INT $ARM_SECS bash vps-run.sh run ...`. GNU timeout signals the whole process group, so
# the redaction filter at the end of `pw() { "$@" 2>&1 | redact_auth; }` got the INT too. It died at once, Playwright
# wrote to a closed pipe (EPIPE) while it shut down, and it never wrote report.json (round cqm3n5, measured 2026-12-19:
# bare Playwright under timeout keeps the report, the same run through pw did not). The filter now ignores INT and TERM
# until EOF or 3 s after the first signal (alarm), so a lingering pipe holder cannot outlive the cap (ernst, #3328). This test runs the REAL redact_auth and pw lines out of vps-run.sh, with a stub Playwright that
# behaves the same way: on INT it prints a summary, then writes the report.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d "${TMPDIR:-/tmp}/vps-pw-cut-test.XXXXXX"); trap 'rm -rf "$t"' EXIT
fail=0
ok() { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fail=1; }

tmo=
for c in gtimeout timeout; do
  if command -v "$c" >/dev/null 2>&1 && "$c" --signal=INT 1 true >/dev/null 2>&1; then tmo=$c; break; fi
done
[ -n "$tmo" ] || { echo "vps-pw-cut-test: FAILED: no GNU timeout (--signal) on this box"; exit 1; }

# The real functions, sourced from vps-run.sh (never retyped).
sed -n '/^redact_auth() /p;/^pw() /p' "$here/vps-run.sh" > "$t/fn.sh"
[ "$(wc -l < "$t/fn.sh" | tr -d ' ')" = 2 ] && ok "redact_auth and pw found in vps-run.sh" || bad "redact_auth and pw not both found in vps-run.sh"

cat > "$t/stub.sh" <<'STUB'
#!/bin/bash
# Stands in for `playwright test`: prints, waits, and on INT prints a summary, then writes the json report. A write to a closed pipe kills it (exit 141), as EPIPE kills Node.
out=$1
# On INT it waits 1 s first, so a filter that died on the INT is gone, then EVERY write is guarded: the first failed write ends it (141) before the report is written (#3337).
trap 'kill $sp 2>/dev/null; sleep 1; echo "  1 interrupted" || exit 141; echo "authorization: Bearer cutsecret123" || exit 141; echo "{\"stats\":{\"expected\":1}}" > "$out"; echo "done" || exit 141; exit 130' INT
echo "Running 2 tests using 1 worker"
sleep 60 >/dev/null 2>&1 & sp=$!
wait
STUB
chmod +x "$t/stub.sh"

# 1. bare: the control. The stub keeps its report, so the stub is a fair stand-in.
rm -f "$t/report.json"
"$tmo" --signal=INT 2 "$t/stub.sh" "$t/report.json" > "$t/bare.log" 2>&1; rc=$?
{ [ "$rc" = 124 ] && [ -s "$t/report.json" ]; } && ok "bare stub under timeout keeps its report (exit $rc)" || bad "bare stub: exit $rc, report missing (the stub is not a fair stand-in)"

# 2. through pw: the shape of vps-run.sh. This is the red-without-the-fix case.
rm -f "$t/report.json"
"$tmo" --signal=INT 2 bash -c '. "$1"; pw "$2" "$3"' _ "$t/fn.sh" "$t/stub.sh" "$t/report.json" > "$t/pw.log" 2>&1; rc=$?
[ "$rc" = 124 ] && ok "a cut run through pw exits 124 (timeout's own status)" || bad "a cut run through pw exited $rc, want 124"
[ -s "$t/report.json" ] && ok "a cut run through pw keeps its partial report.json" || bad "a cut run through pw wrote NO report.json (#3317)"
grep -q '^done$' "$t/pw.log" && ok "the filter passed the output written after the signal" || bad "the filter lost the output written after the signal"

# 2b. a pipe holder that outlives the INT (a descendant that ignores INT keeps the pipe open). The cap must still bound the arm:
# cap 2 s + filter grace 3 s, so the run ends well before the holder's 15 s. Red without the alarm (the run lasts 15 s).
cat > "$t/linger.sh" <<'STUB'
#!/bin/bash
trap 'echo "authorization: Bearer lingersecret456"; echo "done"; exit 130' INT
echo "Running"
sleep 15 & echo $! > "$1"
wait
STUB
chmod +x "$t/linger.sh"
SECONDS=0
"$tmo" --signal=INT 2 bash -c '. "$1"; pw "$2" "$3"' _ "$t/fn.sh" "$t/linger.sh" "$t/holder.pid" > "$t/linger.log" 2>&1; rc=$?
el=$SECONDS
kill "$(cat "$t/holder.pid" 2>/dev/null)" 2>/dev/null
[ "$rc" = 124 ] && [ "$el" -le 9 ] && ok "a lingering pipe holder does not outlive the cap plus the grace (exit $rc, ${el}s)" || bad "a lingering pipe holder kept the arm alive: exit $rc after ${el}s, want 124 within 9 s"
grep -q '^done$' "$t/linger.log" && grep -q 'authorization: Bearer <redacted>' "$t/linger.log" && ! grep -q lingersecret456 "$t/linger.log" && ok "the post-INT line is passed and masked with a lingering holder" || bad "the post-INT line is lost or unmasked with a lingering holder"

# 3. redaction is not weakened: the line printed after the INT is still masked.
if grep -q 'cutsecret123' "$t/pw.log"; then bad "a credential printed after the INT reached the log"; else ok "no credential reached the log after the INT"; fi
grep -q 'authorization: Bearer <redacted>' "$t/pw.log" && ok "the post-INT Authorization line is masked" || bad "the post-INT Authorization line is not masked"

# 4. an uncut run still returns the command's own status through pw.
"$tmo" 5 bash -c '. "$1"; pw bash -c "echo authorization: basic abcDEF==; exit 7"' _ "$t/fn.sh" > "$t/plain.log" 2>&1; rc=$?
[ "$rc" = 7 ] && ok "pw returns the command's own exit status" || bad "pw returned $rc, want 7"
{ grep -q 'basic <redacted>' "$t/plain.log" && ! grep -q abcDEF "$t/plain.log"; } && ok "an ordinary Authorization line is masked" || bad "an ordinary Authorization line is not masked"

[ "$fail" = 0 ] && echo "vps-pw-cut-test: all ok" || { echo "vps-pw-cut-test: FAILED"; echo '--- pw.log ---'; cat "$t/pw.log"; exit 1; }
