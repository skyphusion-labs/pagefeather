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
sed -n '/^redact_auth() /p;/^pw() /p;/^cut_trap() /p' "$here/vps-run.sh" > "$t/fn.sh"
[ "$(wc -l < "$t/fn.sh" | tr -d ' ')" = 3 ] && ok "redact_auth, pw and cut_trap found in vps-run.sh" || bad "redact_auth, pw and cut_trap not all found in vps-run.sh"
grep -A1 '^    cut_trap$' "$here/vps-run.sh" | grep -q '^    playwright "\$src"$' && ok "the run action traps INT before it starts Playwright" || bad "the run action does not call cut_trap before playwright"
# The shape of vps-run.sh: the shell that timeout runs traps INT, and the pipeline runs in a subshell of it (in_dir).
shape='. "$1"; cut_trap; rc=0; (pw "$2" "$3") || rc=$?; exit "$rc"'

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
"$tmo" --signal=INT 2 bash -c "$shape" _ "$t/fn.sh" "$t/stub.sh" "$t/report.json" > "$t/pw.log" 2>&1; rc=$?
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
"$tmo" --signal=INT 2 bash -c "$shape" _ "$t/fn.sh" "$t/linger.sh" "$t/holder.pid" > "$t/linger.log" 2>&1; rc=$?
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

# 5. #3696: the shell that timeout runs must still be there while the pipeline runs. GNU timeout sends INT to it and then to
# its group. The stub ignores INT and holds the pipe until told to go, so a shell that has ended did not wait. Without
# cut_trap this happens in some runs on Linux (bash 5.2 and 5.3), so 500 runs. No report and no time limit on the
# shell is involved: the check is whether it is still alive while its pipeline is.
cat > "$t/pair.py" <<'PY'
import os, shutil, signal, subprocess, sys, tempfile, time
shape, fn, top = sys.argv[1:4]
hold = """import os,signal,sys,time
signal.signal(signal.SIGINT, lambda *a: None)
open(sys.argv[1]+"/ready","w").close()
end=time.time()+60
while time.time()<end and not os.path.exists(sys.argv[1]+"/go"): time.sleep(0.01)
"""
def start():
    d = tempfile.mkdtemp(dir=top)
    w = d + "/stub.sh"
    open(w, "w").write("#!/bin/sh\nexec python3 -I -c '%s' %s\n" % (hold, d))
    os.chmod(w, 0o755)
    p = subprocess.Popen(["bash", "-c", shape, "_", fn, w, "x"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True, preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
    return d, p
def ready(d, p):
    limit = time.time() + 30
    while not os.path.exists(d + "/ready"):
        if time.time() > limit or p.poll() is not None:
            return False
        time.sleep(0.005)
    return True
# One thread, so nothing runs between the two signals to one shell (timeout sends them back to back). Sixteen shells at a
# time wait out the same pauses.
count = {"waited": 0, "early": 0, "noready": 0}
for first in range(0, 500, 16):
    batch = [start() for _ in range(min(16, 500 - first))]
    up = [ready(d, p) for d, p in batch]
    time.sleep(0.05)
    for (d, p), ok in zip(batch, up):
        if ok:
            p.send_signal(signal.SIGINT)
            os.killpg(p.pid, signal.SIGINT)
    time.sleep(0.1)
    for (d, p), ok in zip(batch, up):
        count["noready" if not ok else "early" if p.poll() is not None else "waited"] += 1
    for d, p in batch:
        open(d + "/go", "w").close()
        p.wait()
        shutil.rmtree(d, ignore_errors=True)
print("waited %(waited)d early %(early)d noready %(noready)d" % count)
PY
pair=$(python3 -I "$t/pair.py" "$shape" "$t/fn.sh" "$t" 2>&1)
[ "$pair" = "waited 500 early 0 noready 0" ] && ok "the shell waits for its pipeline after timeout's two INTs, 500 runs" || bad "the shell did not wait for its pipeline after the INT (#3696): $pair"

# 6. a cut run starts no further Playwright command.
"$tmo" 5 bash -c '. "$1"; cut_trap; kill -INT $$; rc=0; pw echo started || rc=$?; exit "$rc"' _ "$t/fn.sh" > "$t/after.log" 2>&1; rc=$?
{ [ "$rc" = 130 ] && ! grep -q started "$t/after.log"; } && ok "after the cap, pw starts nothing (exit 130)" || bad "after the cap, pw ran a command: exit $rc"

# 7. #4435: a child that ignores the cap's INT is killed after PF_KILL_AFTER, from inside the group timeout made.
sed -n '/^kill_after() {$/,/^}$/p' "$here/vps-run.sh" > "$t/kill.sh"
[ -s "$t/kill.sh" ] && ok "kill_after found in vps-run.sh" || bad "kill_after not found in vps-run.sh"
grep -q '^    kill_after$' <<< "$(grep -B1 '^    cut_trap$' "$here/vps-run.sh")" && ok "the run action sets the second bound before Playwright" || bad "the run action does not call kill_after"
grep -q 'PF_KILL_AFTER=$((ARM_SECS + 600)) PF_TIER=$arm_tier timeout --signal=INT "$ARM_SECS" bash $C/vps-run.sh run' "$here/box-job.sh" && ok "box-job.sh gives the arm cap plus 600 s" || bad "box-job.sh does not set PF_KILL_AFTER on the arm line"
bounded='. "$1"; . "$2"; kill_after; cut_trap; rc=0; (pw "$3" "$4") || rc=$?; exit "$rc"'
cat > "$t/deaf.sh" <<'STUB'
#!/bin/bash
trap '' INT
echo "Running"
sleep 40
STUB
chmod +x "$t/deaf.sh"
SECONDS=0
PF_KILL_AFTER=5 "$tmo" --signal=INT 2 bash -c "$bounded" _ "$t/fn.sh" "$t/kill.sh" "$t/deaf.sh" x > "$t/deaf.log" 2>&1; rc=$?
el=$SECONDS
{ [ "$rc" = 137 ] && [ "$el" -le 20 ] && grep -q 'KILL$' "$t/deaf.log"; } && ok "a child that ignores INT is killed at the second bound (exit $rc, ${el}s)" || bad "a child that ignores INT: exit $rc after ${el}s, want 137 within 20 s"
# A run that ends in time leaves no watcher behind. The same pattern must see the watcher while the shell lives.
watcher='^perl -e .*KILL", 0 8731 [0-9]*$'   # anchored: a process that only quotes this file does not count
PF_KILL_AFTER=8731 "$tmo" 30 bash -c '. "$1"; kill_after; sleep 1; ps -ww -A -o args= > "$2"' _ "$t/kill.sh" "$t/live.ps" > "$t/quick.log" 2>&1; rc=$?
sleep 2
ps -ww -A -o args= > "$t/after.ps"
{ [ "$rc" = 0 ] && grep -q "$watcher" "$t/live.ps" && ! grep -q "$watcher" "$t/after.ps"; } && ok "the watcher ends with its shell" || bad "the watcher was not seen while its shell ran, or it is left after it ended (exit $rc)"
# Without timeout as the parent the group is the caller's: no watcher, and the reason is said.
PF_KILL_AFTER=1 bash -c 'bash -c ". \"\$1\"; kill_after; sleep 3; echo alive" _ "$1"; exit $?' _ "$t/kill.sh" > "$t/outside.log" 2>&1; rc=$?
{ [ "$rc" = 0 ] && grep -q '^alive$' "$t/outside.log" && grep -q 'no second time bound' "$t/outside.log"; } && ok "outside timeout nothing is killed" || bad "outside timeout: exit $rc"

[ "$fail" = 0 ] && echo "vps-pw-cut-test: all ok" || { echo "vps-pw-cut-test: FAILED"; echo '--- pw.log ---'; cat "$t/pw.log"; exit 1; }
