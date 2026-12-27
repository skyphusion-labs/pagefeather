#!/bin/bash
# The box side of the failure summary (#4176): box-job.sh writes summary-<arm>.json next to each report-<arm>.json in its EXIT trap, before redact.py.
# Each case runs the real trap (BOX_FINALIZE_ONLY=1) on a made stage, with a copy of tests/ as the checkout under test. No cloud call. Runs on bash 3.2.
# BOX_JOB=<script> runs the cases against another box-job.sh (the planted fault).
set -u
here=$(cd "$(dirname "$0")" && pwd)
JOB=${BOX_JOB:-$here/box-job.sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/box-summary.XXXXXX") || exit 1
trap 'rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 0 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
CF=cfcanary000111222333 BR=brcanary000111222333
A=KEYCANARYaaaa1111 B=KEYCANARYbbbb2222 Q='Pw"qcanary/x+9'
MARK=REPORTBODYMARK

cat > "$T/make.py" <<'PY'
import json, sys
out, a, b, q, mark = sys.argv[1:6]


def spec(title, message):
    res = {"status": "failed", "duration": 1234, "error": {"message": message}, "errorLocation": {"file": "/w/tests/e2e/a.spec.ts", "line": 7, "column": 3},
           "stdout": [{"text": mark}], "attachments": [{"name": mark, "path": "/w/" + mark + "/trace.zip"}]}
    return {"file": "a.spec.ts", "title": title, "tests": [{"status": "unexpected", "results": [res]}]}


specs = [spec("login " + a + " works", "Error: expected 200 for " + a + " and " + q), spec("login " + b + " works", "Error: second"),
         spec("quoted " + q + " title", "Test timeout of 30000ms exceeded."), spec("plain title", "Error: expect(received).toBe(expected) " + q)]
suite = {"title": "a.spec.ts", "specs": specs}
if sys.argv[6:] == ["cross"]:   # a suite title and a test title that have a credential shape only when joined into one name
    # The curl word is in the spec's file name, which is no "title" line of the report: redact.py leaves the report alone and masks the joined name.
    suite["suites"] = [{"title": "D", "specs": [dict(spec("-uadmin:" + "hunter2 is refused", "Error: third"), file="curl.spec.ts")]}]
if sys.argv[6:] == ["flag"]:   # error texts with the user flag of a command: redact.py masks again the text that the summary already masked
    u = "admin:" + "hunter2"
    texts = ["curl -u " + u + " http://x", "curl -u" + u, 'curl -u "' + u + '" x', "wget --user=" + u + " http://x"]
    suite["specs"] = specs = [spec("flag %d" % i, "Error: " + t) for i, t in enumerate(texts)]
json.dump({"suites": [suite], "stats": {"unexpected": len(specs) + len(suite.get("suites", []))}, "config": {"note": mark}}, open(out, "w"), indent=2 if sys.argv[6:] == ["cross"] else None)   # cross: one title on each line, as Playwright writes a report
PY

cat > "$T/cross.py" <<'PY'
# cross.py <tests dir> <shipped dir>: the one name that redact.py changes in the summary counts under `over`; the other failures of the arm are READ.
import sys
tests, out = sys.argv[1], sys.argv[2]
sys.path[:0] = [tests + "/conformance/round", tests + "/ci"]
import failures as FL
import failure_summary_rows as SR
import summary as S
files = {n: open(out + "/" + n, "rb").read() for n in (FL.member("wp"), S.member("wp"))}
names = FL.box_verdict(["wp"], files=files)
sec = S.read_box(files, ["wp"], names)["wp"]
assert sec["state"] == SR.READ, sec["state"]
assert len(sec["failures"]) == 3 and sec["over"] == 2, (len(sec["failures"]), sec["over"])
assert not any("curl" in f["name"] for f in sec["failures"])
PY

cat > "$T/flag.py" <<'PY'
# flag.py <tests dir> <shipped dir>: COLLECT reads the arm with every entry, and each text holds the mask of the summary.
import sys
tests, out = sys.argv[1], sys.argv[2]
sys.path[:0] = [tests + "/conformance/round", tests + "/ci"]
import failures as FL
import failure_summary_rows as SR
import summary as S
files = {n: open(out + "/" + n, "rb").read() for n in (FL.member("wp"), S.member("wp"))}
sec = S.read_box(files, ["wp"], FL.box_verdict(["wp"], files=files))["wp"]
assert sec["state"] == SR.READ and len(sec["failures"]) == 4 and sec["over"] == 0, (sec["state"], len(sec["failures"]), sec["over"])
assert all("(secret)" in f["text"] for f in sec["failures"]), [f["text"] for f in sec["failures"]]
PY

cat > "$T/key.py" <<'PY'
# key.py <tests dir> <report>: a known value that is a key of the file. COLLECT cannot read what redact.py would leave, so the box makes no file.
import sys
sys.path[:0] = [sys.argv[1] + "/conformance", sys.argv[1] + "/conformance/round"]
import redact as RD
import summary_box as B
try:
    B.build(sys.argv[2], RD.all_forms(["column"]))
except B.Refused as e:
    assert str(e) == "redacted section", e
else:
    raise AssertionError("a file was made")
PY

cat > "$T/once.py" <<'PY'
# once.py <tests dir> <report> <value>: the whole report text goes through the patterns of redact.py one time (the time limit of the step is short).
import sys
sys.path[:0] = [sys.argv[1] + "/conformance", sys.argv[1] + "/conformance/round"]
import redact as RD
import summary_box as B
real, seen = RD.redact_text, []


def count(s, *a):
    if "REPORTBODYMARK" in s:   # only the whole report holds it
        seen.append(1)
    return real(s, *a)


RD.redact_text = count
B.build(sys.argv[2], RD.all_forms([sys.argv[3]]))
assert len(seen) == 1, len(seen)
PY

cat > "$T/check.py" <<'PY'
# check.py <tests dir> <shipped dir> <arm>...: COLLECT's own readers take each summary as READ against the names of the redacted report of the same box.
import json, sys
tests, out, arms = sys.argv[1], sys.argv[2], sys.argv[3:]
sys.path[:0] = [tests + "/conformance/round", tests + "/ci"]
import failures as FL
import failure_summary_rows as SR
import summary as S
files = {}
for a in arms:
    for n in (FL.member(a), S.member(a)):
        files[n] = open(out + "/" + n, "rb").read()
names = FL.box_verdict(arms, files=files)
for a, sec in S.read_box(files, arms, names).items():
    assert sec["state"] == SR.READ, (a, sec["state"])
    box = json.loads(files[S.member(a)])
    assert set(box) == {"v", "failures", "over", "masked"}
    assert all(set(f) == SR.FAILURE_KEYS and f["requests"] == [] and f["run"] == 0 for f in box["failures"])
    # 4 failed tests; two titles differ only in a secret, so the redacted report has one name for both
    assert len(box["failures"]) == 3 and box["over"] == 1, (len(box["failures"]), box["over"])
    assert sorted(f["name"] for f in box["failures"]) == names[a]["names"]
PY

mkroot() {  # mkroot <root> <body line>...
  local r=$1; shift
  mkdir -p "$r/pf/tests" "$r/stage" "$r/out"
  cp -R "$here" "$here/../ci" "$r/pf/tests/"
  python3 -I "$T/make.py" "$r/rep.json" "$A" "$B" "$Q" "$MARK"
  { printf 'addval %q\n' "$A"; printf 'addval %q\n' "$B"; printf 'addval %q\n' "$Q"; printf '%s\n' "$@"; } > "$r/body.sh"
}
run() {  # run <root> [script]: the trap path; the exit code in <root>/rc, the shipped tar in <root>/x
  local r=$1 sc=${2:-$JOB}
  ( cd "$r" && env BOX_ROOT="$r" BOX_OUT="$r/out" BOX_FINALIZE_ONLY=1 BOX_TEST_BODY="$r/body.sh" CLOUDFLARE_API_TOKEN=$CF BROWSER_RUN_TOKEN=$BR /bin/bash "$sc" > "$r/box.log" 2>&1 ); echo $? > "$r/rc"
  mkdir -p "$r/x"; [ ! -f "$r/out/out.tgz" ] || tar -xzf "$r/out/out.tgz" -C "$r/x"
}
clean() { ! grep -rqaF -e "$CF" -e "$BR" -e "$A" -e "$B" -e "$Q" -e qcanary "$@"; }
words() { grep -cE '(^| )summary-failed$' "$1" 2>/dev/null || true; }   # lines of a file that end in the one fixed word
# said <root>: the word is in finalize.log once. job.log and the log stream have none: classify.py and collect.py show the last line of those as the cause of a failed box.
said() { [ "$(words "$1/out/finalize.log")" = 1 ] && [ -s "$1/out/job.log" ] && ! grep -qs summary-failed "$1/out/job.log" "$1/stream.spool"; }
literal() { grep -qE '^SUMMARY_SECS=[0-9]+( |;|$)' "$1"; }   # the limit is a constant of the script, never a job input

echo "== each arm with a report gets its summary, from the raw report, before the final redaction"
R=$T/good; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"' 'cp "$ROOT/rep.json" "$O/report-wc.json"' 'cp "$ROOT/rep.json" "$O/report-wc-api.json"'; run "$R"
ok "rc 0 and the run ships" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
ok "summary-<arm>.json is in out.tgz and in the out folder, for all three arms" "$(for a in wp wc wc-api; do [ -s "$R/x/summary-$a.json" ] && [ -s "$R/out/summary-$a.json" ] || exit 1; done; echo 0)"
ok "COLLECT readers take each one as READ against the names of the redacted report" "$(python3 -I "$T/check.py" "$R/pf/tests" "$R/x" wp wc wc-api >/dev/null 2>&1; echo $?)"
ok "no secret value in a summary" "$([ -s "$R/x/summary-wp.json" ] && clean "$R/x"/summary-*.json && echo 0 || echo 1)"
ok "no report body in a summary" "$([ -s "$R/x/summary-wp.json" ] && ! grep -qa -e "$MARK" -e trace.zip -e stdout -e attachments "$R/x"/summary-*.json && echo 0 || echo 1)"
ok "no failure word in job.log or finalize.log" "$([ -s "$R/out/job.log" ] && ! grep -q summary-failed "$R/out/job.log" "$R/out/finalize.log" && echo 0 || echo 1)"
ok "the whole report text is masked one time" "$(python3 -I "$T/once.py" "$R/pf/tests" "$R/rep.json" "$A" >/dev/null 2>&1; echo $?)"
ok "the time limit is a literal constant" "$(literal "$JOB"; echo $?)"

echo "== a name that redact.py changes only in its joined form: that one entry is left out and counted, the arm is still READ"
R=$T/cross; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"'; python3 -I "$T/make.py" "$R/rep.json" "$A" "$B" "$Q" "$MARK" cross; run "$R"
ok "rc 0, ships, COLLECT reads the arm" "$([ "$(cat "$R/rc")" = 0 ] && python3 -I "$T/cross.py" "$R/pf/tests" "$R/x" >/dev/null 2>&1 && echo 0 || echo 1)"

echo "== an error text with a user flag: redact.py masks it again, and the arm keeps its summary"
R=$T/flag; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"'; python3 -I "$T/make.py" "$R/rep.json" "$A" "$B" "$Q" "$MARK" flag; run "$R"
ok "rc 0, ships, COLLECT reads every entry of the arm" "$([ "$(cat "$R/rc")" = 0 ] && python3 -I "$T/flag.py" "$R/pf/tests" "$R/x" >/dev/null 2>&1 && echo 0 || echo 1)"
ok "no password in what ships" "$([ -s "$R/x/summary-wp.json" ] && ! grep -rqa hunter2 "$R/x" && echo 0 || echo 1)"
R=$T/key; mkroot "$R" true
ok "a file that COLLECT cannot read after redact.py is not made" "$(python3 -I "$T/key.py" "$R/pf/tests" "$R/rep.json" >/dev/null 2>&1; echo $?)"

echo "== the arm failed, and the job died: the summary is made and the exit code is the same"
R=$T/fail; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"' 'jobfail "arm wp: made failure"' 'exit 7'; run "$R"
ok "the exit code is that of the job (7)" "$([ "$(cat "$R/rc")" = 7 ] && echo 0 || echo 1)"
ok "the failed arm has its summary" "$([ -s "$R/out/summary-wp.json" ] && echo 0 || echo 1)"
ok "an arm with no report has no file" "$([ ! -e "$R/out/summary-wc.json" ] && [ ! -e "$R/out/summary-wc-api.json" ] && echo 0 || echo 1)"

echo "== a failure of the step: one fixed word, no file, the same exit code, the run ships"
R=$T/cut; mkroot "$R" 'head -c 300 "$ROOT/rep.json" > "$O/report-wp.json"' 'cp "$ROOT/rep.json" "$O/report-wc.json"'; run "$R"
ok "a cut report: rc 0, ships, no summary of that arm, the other arm has one" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && [ -s "$R/out/summary-wc.json" ] && echo 0 || echo 1)"
ok "the word is once in finalize.log, not in job.log or the stream" "$(said "$R" && echo 0 || echo 1)"
R=$T/cause; mkroot "$R" 'head -c 300 "$ROOT/rep.json" > "$O/report-wp.json"' 'log "site_remove_s_exit:0"' 'exit 21'; run "$R"
ok "the last line of job.log of a failed box is not the word" "$(python3 -I -c 'import sys; sys.path[:0] = [sys.argv[1]]; import classify as C; l = C._last_line(open(sys.argv[2], "rb").read()); assert l and "summary-failed" not in l, l' "$R/pf/tests/conformance/round" "$R/out/job.log" >/dev/null 2>&1 && said "$R" && echo 0 || echo 1)"
R=$T/crash; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"'; printf 'import sys\nopen(sys.argv[-1], "w").write("half")\nraise SystemExit(1)\n' > "$R/pf/tests/conformance/summary_box.py"; run "$R"
ok "a program that fails after a half file: rc 0, ships, no file of it anywhere, the word" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && ! grep -rqa '^half' "$R/out" "$R/x" && said "$R" && echo 0 || echo 1)"
R=$T/hang; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"'; printf 'import time\ntime.sleep(20)\n' > "$R/pf/tests/conformance/summary_box.py"
sed 's/SUMMARY_SECS=30/SUMMARY_SECS=1/' "$JOB" > "$T/short.sh"; SECONDS=0; run "$R" "$T/short.sh"
ok "a program that hangs is ended at its limit: rc 0, ships, no file, the word" "$([ "$SECONDS" -lt 15 ] && [ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && said "$R" && echo 0 || echo 1)"

echo "== the summary file gets the final redaction: the call is before redact.py"
late='import sys\nopen(sys.argv[sys.argv.index("--out") + 1], "w").write(\047{"x": "%s"}\\n\047)\n'
stubbed() { mkroot "$1" 'cp "$ROOT/rep.json" "$O/report-wp.json"'; printf "$late" "$A" > "$1/pf/tests/conformance/summary_box.py"; }
R=$T/order; stubbed "$R"; run "$R"
ok "a known value that the step wrote is masked in the shipped file" "$([ "$(cat "$R/rc")" = 0 ] && grep -qF '***' "$R/x/summary-wp.json" && clean "$R/x" "$R/out" && echo 0 || echo 1)"

echo "== only a file that this step made ships under a summary name"
stale() { mkroot "$1" 'head -c 300 "$ROOT/rep.json" > "$O/report-wp.json"' 'echo "{\"x\": \"STALEMARK\"}" > "$O/summary-wp.json"' 'echo "{\"x\": \"STALEMARK\"}" > "$O/summary-wc.json"'; }
R=$T/stale; stale "$R"; run "$R"
ok "a planted summary of a failed step and of an arm with no report does not ship" "$([ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && [ ! -e "$R/out/summary-wc.json" ] && ! grep -rqa STALEMARK "$R/x" "$R/out" && echo 0 || echo 1)"

echo "== N13: a trace never leaves the box"
R=$T/n13; mkroot "$R" 'printf "PK\003\004\000\000TRACEBYTES" > "$O/trace.zip"' 'cp "$O/trace.zip" "$O/summary-wp.json"' 'cp "$O/trace.zip" "$O/trace.json"' 'cp "$ROOT/rep.json" "$O/report-wp.json"'; run "$R"
ok "a trace.zip, and the same bytes under .json names, are not in out.tgz" "$([ -s "$R/out/out.tgz" ] && [ ! -e "$R/x/trace.zip" ] && [ ! -e "$R/x/trace.json" ] && ! grep -rqa TRACEBYTES "$R/x" "$R/out" && echo 0 || echo 1)"

echo "== the gate can go red"
R=$T/nocall; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"'
grep -v '|| summary_step "$vf"' "$JOB" > "$T/nocall.sh"; run "$R" "$T/nocall.sh"
ok "MUTANT finalize does not call the step: no summary" "$([ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && echo 0 || echo 1)"
awk 'index($0, "|| summary_step \"$vf\"") { next } { print } index($0, "echo \"$msg\" > \"$O/finalize.log\"") { print "    summary_step \"$vf\"" }' "$JOB" > "$T/late.sh"
R=$T/latecall; stubbed "$R"; run "$R" "$T/late.sh"
ok "MUTANT the step runs after redact.py: the value is not masked and the scan stops the job" "$(grep -q 'summary_step "$vf"' "$T/late.sh" && [ "$(cat "$R/rc")" != 0 ] && [ ! -e "$R/out/out.tgz" ] && echo 0 || echo 1)"
sed 's|rm -f "$O/summary-$a.json" "$ROOT/summary.tmp"$|rm -f "$ROOT/summary.tmp"|' "$JOB" > "$T/norm.sh"
R=$T/norm; stale "$R"; run "$R" "$T/norm.sh"
ok "MUTANT the step does not remove the old file: the planted one ships" "$(grep -qa STALEMARK "$R/x/summary-wc.json" && echo 0 || echo 1)"
sed 's/^SUMMARY_SECS=30/SUMMARY_SECS=${SUMMARY_SECS:-30}/' "$JOB" > "$T/input.sh"
ok "MUTANT the limit is a job input: not a literal" "$(! literal "$T/input.sh" && echo 0 || echo 1)"

echo
[ "$fails" = 0 ] || { echo "box-summary-test: $fails failed"; exit 1; }
echo "box-summary-test: all ok"
