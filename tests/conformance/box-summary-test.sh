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

cat > "$T/plain.py" <<'PY'
# plain.py <tests dir> <report>: a name that the plain mask of scan.py would change is not written; it counts under `over` (#5097).
import json
import sys
sys.path[:0] = [sys.argv[1] + "/conformance", sys.argv[1] + "/conformance/round"]
import redact as RD
import summary_box as B
forms = RD.all_forms(["KEYCANARYzzzz9999"])
full = json.loads(B.build(sys.argv[2], forms))
first = full["failures"][0]["name"]
B.RP._mask_plain = lambda name, f: "x" if name == first else name
cut = json.loads(B.build(sys.argv[2], forms))
assert first not in [e["name"] for e in cut["failures"]] and len(cut["failures"]) == len(full["failures"]) - 1 and cut["over"] == full["over"] + 1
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
    assert all(set(f) == SR.FAILURE_KEYS | {"full"} and f["requests"] == [] and f["repeats"] == [] and f["run"] == 0 for f in box["failures"])
    # 4 failed tests; two titles differ only in a secret, so the redacted report has one name for both
    assert len(box["failures"]) == 3 and box["over"] == 1, (len(box["failures"]), box["over"])
    assert sorted(f["name"] for f in box["failures"]) == names[a]["names"]
    # #4808: a message that holds a known value has a word and no fingerprint; the others keep their 64 hex characters through redact.py
    prints = sorted((f["full"]["sha"] == "secret", len(f["full"]["sha"])) for f in box["failures"])
    assert any(s for s, _ in prints) and any(n == 64 for _, n in prints), prints
PY

mkroot() {  # mkroot <root> <body line>...
  local r=$1; shift
  mkdir -p "$r/pf/tests" "$r/stage" "$r/out"
  cp -R "$here" "$here/../ci" "$r/pf/tests/"
  # #5200: Q holds characters that the gather refuses; this copy has that one line of scan.py opened, to prove the masks on it
  sed -i.bak 's/^PLAIN = .*/PLAIN = re.compile(r"(?s).*")/' "$r/pf/tests/conformance/scan.py"; grep -qxF 'PLAIN = re.compile(r"(?s).*")' "$r/pf/tests/conformance/scan.py" || ok "the value check line of scan.py was not opened" 1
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
ok "a name that the plain mask would change is left out and counted" "$(python3 -I "$T/plain.py" "$R/pf/tests" "$R/rep.json" >/dev/null 2>&1; echo $?)"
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

echo "== #5097: redact.py and both scans have a time limit; one that passes it stops the release"
sed 's/^FINAL_SECS=[0-9]*/FINAL_SECS=1/' "$JOB" > "$T/shortfinal.sh"
# ends <name> <program> <python condition>: the program sleeps when the condition holds; only STOP.txt ships, and the stop is named
ends() {
  local r=$T/$1
  mkroot "$r" 'cp "$ROOT/rep.json" "$O/report-wp.json"'
  sed "s/^    sys.exit(main(sys.argv\[1:\]))\$/    if $3: __import__('time').sleep(20)\n    sys.exit(main(sys.argv[1:]))/" "$r/pf/tests/conformance/$2" > "$r/hang.py" && mv "$r/hang.py" "$r/pf/tests/conformance/$2"   # from the copy: its scan.py has the value check line opened (#5200)
  SECONDS=0; run "$r" "$T/shortfinal.sh"
  [ "$SECONDS" -lt 18 ] && [ "$(cat "$r/rc")" != 0 ] && [ "$(ls "$r/out")" = STOP.txt ] && grep -q "$4" "$r/out/STOP.txt"
}
ok "a redact.py that hangs is ended: only STOP.txt ships" "$(ends hangred redact.py True 'STOPPED: redact failed'; echo $?)"
ok "a first scan that hangs is ended: only STOP.txt ships" "$(ends hangscan scan.py 'sys.argv[1] == "check"' 'STOPPED: the pre-ship scan failed'; echo $?)"
ok "a scan of the tar that hangs is ended: only STOP.txt ships" "$(ends hangtar scan.py 'sys.argv[1] == "scan"' 'STOPPED: the scan of the tar contents failed'; echo $?)"

echo "== the summary file gets the final redaction: the call is before redact.py"
late='import sys\nopen(sys.argv[sys.argv.index("--out") + 1], "w").write(\047{"x": "%s", "failures": []}\\n\047)\n'
stubbed() { mkroot "$1" 'cp "$ROOT/rep.json" "$O/report-wp.json"'; printf "$late" "$A" > "$1/pf/tests/conformance/summary_box.py"; }
R=$T/order; stubbed "$R"; run "$R"
ok "a known value that the step wrote is masked in the shipped file" "$([ "$(cat "$R/rc")" = 0 ] && grep -qF '***' "$R/x/summary-wp.json" && clean "$R/x" "$R/out" && echo 0 || echo 1)"

echo "== only a file that this step made ships under a summary name"
stale() { mkroot "$1" 'head -c 300 "$ROOT/rep.json" > "$O/report-wp.json"' 'echo "{\"x\": \"STALEMARK\", \"failures\": []}" > "$O/summary-wp.json"' 'echo "{\"x\": \"STALEMARK\", \"failures\": []}" > "$O/summary-wc.json"'; }
R=$T/stale; stale "$R"; run "$R"
ok "a planted summary of a failed step and of an arm with no report does not ship" "$([ -s "$R/out/out.tgz" ] && [ ! -e "$R/out/summary-wp.json" ] && [ ! -e "$R/out/summary-wc.json" ] && ! grep -rqa STALEMARK "$R/x" "$R/out" && echo 0 || echo 1)"

echo "== N13: a trace never leaves the box"
R=$T/n13; mkroot "$R" 'printf "PK\003\004\000\000TRACEBYTES" > "$O/trace.zip"' 'cp "$O/trace.zip" "$O/summary-wp.json"' 'cp "$O/trace.zip" "$O/trace.json"' 'cp "$ROOT/rep.json" "$O/report-wp.json"'; run "$R"
ok "a trace.zip, and the same bytes under .json names, are not in out.tgz" "$([ -s "$R/out/out.tgz" ] && [ ! -e "$R/x/trace.zip" ] && [ ! -e "$R/x/trace.json" ] && ! grep -rqa TRACEBYTES "$R/x" "$R/out" && echo 0 || echo 1)"

echo "== the failed repeats (#4807): one cleaned line for each, in the summary of an arm that this job repeated"
cat > "$T/counted.py" <<'PY'
# counted.py <repeat dir> <report> <value>: the plan and the counted reports of a repeat step, for the first two failed names of the made report.
# name 1: runs 1 and 3 fail with the error of the first run, run 2 with another error. name 2: its counted report is cut.
import json, os, sys
sys.path[:0] = [os.environ["PF_TESTS"] + "/conformance", os.environ["PF_TESTS"] + "/conformance/round"]
import failures as F
x, report, value = sys.argv[1], sys.argv[2], sys.argv[3]
specs = json.load(open(report))["suites"][0]["specs"]
login, plain = specs[0], specs[3]


def res(message, status="failed"):
    return {"status": status, "duration": 5, "error": {"message": message}, "errorLocation": {"file": "/w/tests/e2e/a.spec.ts", "line": 7, "column": 3}}


first = login["tests"][0]["results"][0]["error"]["message"]
results = [res(first), res("Error: page crashed for " + value), res(first), res("", "passed"), res("", "passed")]
tests = [{"status": "expected" if r["status"] == "passed" else "unexpected", "results": [r]} for r in results]
os.makedirs(x + "/counted", exist_ok=True)
names = [F._spec_name("a.spec.ts", ("a.spec.ts",), s["title"]) for s in (login, plain)]
json.dump({"names": [{"name": n, "reason": ""} for n in names], "unreadable": 0}, open(x + "/plan.json", "w"))
json.dump({"config": {"metadata": {"pfRecording": "off"}}, "suites": [{"title": "a.spec.ts", "specs": [dict(login, tests=tests)]}]}, open(x + "/counted/name-1.json", "w"))
open(x + "/counted/name-2.json", "w").write("{")
PY
cat > "$T/repeats.py" <<'PY'
# repeats.py <tests dir> <shipped dir> <0|1: lines expected>: COLLECT reads the arm; the entry of the repeated name has its failed repeats.
import sys
tests, out, expected = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
sys.path[:0] = [tests + "/conformance/round", tests + "/ci"]
import failures as FL
import failure_summary_rows as SR
import summary as S
files = {n: open(out + "/" + n, "rb").read() for n in (FL.member("wp"), S.member("wp"))}
sec = S.read_box(files, ["wp"], FL.box_verdict(["wp"], files=files))["wp"]
assert sec["state"] == SR.READ and len(sec["failures"]) == 3, sec["state"]
got = [f for f in sec["failures"] if f["repeats"]]
if not expected:
    assert not got, got
    sys.exit(0)
assert len(got) == 1, len(got)
f = got[0]
assert [r["run"] for r in f["repeats"]] == [1, 2, 3], f["repeats"]
same = [(r["class"], r["line"], r["text"]) == (f["class"], f["line"], f["text"]) for r in f["repeats"]]
assert same == [True, False, True] and "page crashed" in f["repeats"][1]["text"], (same, f["repeats"])
PY
reproot() {  # reproot <root> <REPEATED value>
  mkroot "$1" 'cp "$ROOT/rep.json" "$O/report-wp.json"' "REPEATED='$2'"
  PF_TESTS="$1/pf/tests" python3 "$T/counted.py" "$1/repeat-wp" "$1/rep.json" "$A"
}
R=$T/rep; reproot "$R" ' wp'; run "$R"
ok "rc 0, ships, COLLECT reads one line for each failed repeat, the same error and another one" "$([ "$(cat "$R/rc")" = 0 ] && python3 -I "$T/repeats.py" "$R/pf/tests" "$R/x" 1 >/dev/null 2>&1 && echo 0 || echo 1)"
ok "no secret value and no report body in the summary with repeats" "$([ -s "$R/x/summary-wp.json" ] && clean "$R/x"/summary-*.json && ! grep -qa -e "$MARK" -e trace.zip -e attachments "$R/x/summary-wp.json" && echo 0 || echo 1)"
ok "the raw repeat reports stay on the box" "$([ -s "$R/repeat-wp/counted/name-1.json" ] && [ -z "$(find "$R/x" -name 'name-*.json' -o -name plan.json)" ] && echo 0 || echo 1)"
R=$T/repold; reproot "$R" ''; run "$R"
ok "a repeat folder that this job did not make is not read" "$([ "$(cat "$R/rc")" = 0 ] && python3 -I "$T/repeats.py" "$R/pf/tests" "$R/x" 0 >/dev/null 2>&1 && echo 0 || echo 1)"
R=$T/repenv; mkroot "$R" 'cp "$ROOT/rep.json" "$O/report-wp.json"'; PF_TESTS="$R/pf/tests" python3 "$T/counted.py" "$R/repeat-wp" "$R/rep.json" "$A"; (export REPEATED=' wp'; run "$R")
ok "a REPEATED word that the job inherited is not this job: the folder is not read" "$([ "$(cat "$R/rc")" = 0 ] && python3 -I "$T/repeats.py" "$R/pf/tests" "$R/x" 0 >/dev/null 2>&1 && echo 0 || echo 1)"
R=$T/repbad; reproot "$R" ' wp'; echo '{' > "$R/repeat-wp/plan.json"; run "$R"
ok "a plan that cannot be read costs the repeat lines, not the summary of the first run" "$([ "$(cat "$R/rc")" = 0 ] && python3 -I "$T/repeats.py" "$R/pf/tests" "$R/x" 0 >/dev/null 2>&1 && ! grep -q summary-failed "$R/out/finalize.log" && echo 0 || echo 1)"

echo "== the failed names of the arm result note are masked as a joined name (#4806)"
note() {  # note <dir> <rows json>: the real arm_result_note of the job over a made results-wp.json
  mkdir -p "$1/out"; printf '%s' "$2" > "$1/out/results-wp.json"
  { sed -n '/^arm_result_note() {/,/^}/p' "$JOB"; } > "$1/fn.src"
  ( ROOT=$1; O=$1/out; S=$here; log() { echo "$*" >> "$ROOT/log"; }; CLOUDFLARE_API_TOKEN=$CF BROWSER_RUN_TOKEN=$BR; export CLOUDFLARE_API_TOKEN BROWSER_RUN_TOKEN
    . "$1/fn.src"; arm_result_note wp 118 )
}
pw="hunt""er2"
note "$T/note" "[{\"file\": \"curl.spec.ts\", \"title\": \"D > -uadmin:$pw is refused\", \"status\": \"unexpected\"}, {\"file\": \"a.spec.ts\", \"title\": \"D > plain one\", \"status\": \"unexpected\"}]"
ok "a title with a user flag under a curl suite file is masked in the note" "$(grep -qF 'arm wp failed: ' "$T/note/log" && ! grep -qF "$pw" "$T/note/log" && echo 0 || echo 1)"
ok "a title with nothing to mask reads as before, with no file in front" "$(grep -qF ',D _ plain one' "$T/note/log" && echo 0 || echo 1)"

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
sed 's/case " ${REPEATED:-} " in \*" $a "\*)/case x in x)/' "$JOB" > "$T/anyrep.sh"
R=$T/anyrep; reproot "$R" ''; run "$R" "$T/anyrep.sh"
ok "MUTANT the step reads a repeat folder that this job did not make (the test above can go red)" "$(! cmp -s "$JOB" "$T/anyrep.sh" && ! python3 -I "$T/repeats.py" "$R/pf/tests" "$R/x" 0 >/dev/null 2>&1 && echo 0 || echo 1)"
sed 's/repeats\.mask_title(head + str(r\.get("title", "")), forms)/repeats.mask_title(str(r.get("title", "")), forms)/' "$JOB" > "$T/alone.sh"
(JOB=$T/alone.sh; note "$T/note-mut" "[{\"file\": \"curl.spec.ts\", \"title\": \"D > -uadmin:$pw is refused\", \"status\": \"unexpected\"}]")
ok "MUTANT the note masks the title alone: the value shows (the #4806 test above can go red)" "$(! cmp -s "$JOB" "$T/alone.sh" && grep -qF "$pw" "$T/note-mut/log" && echo 0 || echo 1)"
sed 's/^SUMMARY_SECS=30/SUMMARY_SECS=${SUMMARY_SECS:-30}/' "$JOB" > "$T/input.sh"
ok "MUTANT the limit is a job input: not a literal" "$(! literal "$T/input.sh" && echo 0 || echo 1)"

echo
[ "$fails" = 0 ] || { echo "box-summary-test: $fails failed"; exit 1; }
echo "box-summary-test: all ok"
