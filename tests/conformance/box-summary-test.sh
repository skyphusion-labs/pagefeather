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
json.dump({"suites": [{"title": "a.spec.ts", "specs": specs}], "stats": {"unexpected": len(specs)}, "config": {"note": mark}}, open(out, "w"))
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
words() { grep -cE '(^| )summary-failed$' "$1" 2>/dev/null || true; }   # lines of job.log that end in the one fixed word

echo "== each arm with a report gets its summary, from the raw report, before the final redaction"
R=$T/good; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"' 'cp "$ROOT/rep.json" "$O/report-wc.json"' 'cp "$ROOT/rep.json" "$O/report-wc-api.json"'; run "$R"
ok "rc 0 and the run ships" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
ok "summary-<arm>.json is in out.tgz and in the out folder, for all three arms" "$(for a in wp wc wc-api; do [ -s "$R/x/summary-$a.json" ] && [ -s "$R/out/summary-$a.json" ] || exit 1; done; echo 0)"
ok "COLLECT readers take each one as READ against the names of the redacted report" "$(python3 -I "$T/check.py" "$R/pf/tests" "$R/x" wp wc wc-api >/dev/null 2>&1; echo $?)"
ok "no secret value in a summary" "$([ -s "$R/x/summary-wp.json" ] && clean "$R/x"/summary-*.json && echo 0 || echo 1)"
ok "no report body in a summary" "$([ -s "$R/x/summary-wp.json" ] && ! grep -qa -e "$MARK" -e trace.zip -e stdout -e attachments "$R/x"/summary-*.json && echo 0 || echo 1)"
ok "no failure word in job.log" "$([ "$(words "$R/out/job.log")" = 0 ] && echo 0 || echo 1)"

echo "== the arm failed, and the job died: the summary is made and the exit code is the same"
R=$T/fail; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"' 'jobfail "arm wp: made failure"' 'exit 7'; run "$R"
ok "the exit code is that of the job (7)" "$([ "$(cat "$R/rc")" = 7 ] && echo 0 || echo 1)"
ok "the failed arm has its summary" "$([ -s "$R/out/summary-wp.json" ] && echo 0 || echo 1)"
ok "an arm with no report has no file" "$([ ! -e "$R/out/summary-wc.json" ] && [ ! -e "$R/out/summary-wc-api.json" ] && echo 0 || echo 1)"

echo "== a failure of the step: one fixed word, no file, the same exit code, the run ships"
R=$T/cut; mkroot "$R" 'head -c 300 "$ROOT/rep.json" > "$O/report-wp.json"' 'cp "$ROOT/rep.json" "$O/report-wc.json"'; run "$R"
ok "a cut report: rc 0, ships, no summary of that arm, the other arm has one" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && [ -s "$R/out/summary-wc.json" ] && echo 0 || echo 1)"
ok "job.log has the word once" "$([ "$(words "$R/out/job.log")" = 1 ] && echo 0 || echo 1)"
R=$T/crash; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"'; printf 'import sys\nopen(sys.argv[-1], "w").write("half")\nraise SystemExit(1)\n' > "$R/pf/tests/conformance/summary_box.py"; run "$R"
ok "a program that fails after a half file: rc 0, ships, no file of it anywhere, the word" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && ! grep -rqa '^half' "$R/out" "$R/x" && [ "$(words "$R/out/job.log")" = 1 ] && echo 0 || echo 1)"
R=$T/hang; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"'; printf 'import time\ntime.sleep(20)\n' > "$R/pf/tests/conformance/summary_box.py"
sed 's/SUMMARY_SECS=30/SUMMARY_SECS=1/' "$JOB" > "$T/short.sh"; SECONDS=0; run "$R" "$T/short.sh"
ok "a program that hangs is ended at its limit: rc 0, ships, no file, the word" "$([ "$SECONDS" -lt 15 ] && [ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && [ "$(words "$R/out/job.log")" = 1 ] && echo 0 || echo 1)"

echo "== N13: a trace never leaves the box"
R=$T/n13; mkroot "$R" 'printf "PK\003\004\000\000TRACEBYTES" > "$O/trace.zip"' 'cp "$O/trace.zip" "$O/summary-wp.json"' 'cp "$O/trace.zip" "$O/trace.json"' 'cp "$ROOT/rep.json" "$O/report-wp.json"'; run "$R"
ok "a trace.zip, and the same bytes under .json names, are not in out.tgz" "$([ -s "$R/out/out.tgz" ] && [ ! -e "$R/x/trace.zip" ] && [ ! -e "$R/x/trace.json" ] && ! grep -rqa TRACEBYTES "$R/x" "$R/out" && echo 0 || echo 1)"

echo "== the gate can go red"
R=$T/nocall; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"'
grep -v '|| summary_step "$vf"' "$JOB" > "$T/nocall.sh"; run "$R" "$T/nocall.sh"
ok "MUTANT finalize does not call the step: no summary" "$([ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && echo 0 || echo 1)"

echo
[ "$fails" = 0 ] || { echo "box-summary-test: $fails failed"; exit 1; }
echo "box-summary-test: all ok"
