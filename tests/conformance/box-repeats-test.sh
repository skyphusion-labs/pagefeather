#!/bin/bash
# shellcheck disable=SC2034  # the variables are read by the functions sourced from box-job.sh
# The repeat step of a box job (#4732, TM-RP1226 N7, N10, N12). Offline: the real runarm and repeat functions of box-job.sh, the real
# repeats.py, stubbed edges. repeats.py is tested in repeats_test.py. Runs under macOS /bin/bash 3.2.
here=$(cd "$(dirname "$0")" && pwd) || exit 1
T=$(mktemp -d "${TMPDIR:-/tmp}/box-rep.XXXXXX") || exit 1
trap 'rm -rf "${T:?}"' EXIT
JOB=${BOX_JOB:-$here/box-job.sh}
REAL_TIMEOUT=$(command -v timeout || command -v gtimeout) || { echo "FAIL box-repeats-test: no timeout command"; exit 1; }
FAILS=0
ok() { if [ "$2" = 0 ]; then echo "ok   $1"; else echo "FAIL $1"; FAILS=$((FAILS + 1)); fi; }
fn() {  # fn <name>: the source of one function of box-job.sh, up to the first line that is only a closing brace
  local l; l=$(grep -n "^$1() {" "$JOB" | head -1 | cut -d: -f1); [ -n "$l" ] || return 1
  if sed -n "${l}p" "$JOB" | grep -q '}[[:space:]]*\(#.*\)\{0,1\}$'; then sed -n "${l}p" "$JOB"; else sed -n "${l},\$p" "$JOB" | awk '{print} /^}/{exit}'; fi
}
{ fn runarm; fn repeat_tier; fn repeat_run; fn repeat_step; } > "$T/fns.src"
consts=$(grep -m1 '^REPEAT_SECS=' "$JOB")

mkdir -p "$T/c"
cat > "$T/c/vps-run.sh" <<'EOT'
#!/bin/bash
suite=$2 run=$4; which=$(basename "$run")
mkdir -p "$run"
specs=$([ -z "${PF_SPECS_FILE:-}" ] || tr '\n' ',' < "$PF_SPECS_FILE")
echo "$suite $which recording=${PF_RECORDING-unset} each=${PF_REPEAT_EACH-} specs=$specs" >> "$SEEN"
[ "${HANG:-}" != "$which" ] || { sleep 60; exit 0; }
python3 -I - "$which" "$run/report.json" <<'PY'
import json, sys
def spec(title, line, status, first, n=1):
    return {"title": title, "file": "a.spec.js", "line": line, "tests": [{"status": status, "results": [{"status": first}]}] * n}
if sys.argv[1] == "counted":
    specs, rec = [spec("SECRET-TITLE $(touch marker)", 3, "expected", "passed", 5)], "off"
else:
    specs, rec = [spec("SECRET-TITLE $(touch marker)", 3, "unexpected", "failed"), spec("fine", 9, "expected", "passed")], "on"
json.dump({"config": {"metadata": {"pfRecording": rec}}, "stats": {"run": sys.argv[1]}, "suites": [{"title": "a.spec.js", "specs": specs}]}, open(sys.argv[2], "w"))
PY
EOT

job() {  # job <dir> [total ok 1|0] [seconds of the counted run]: the real runarm of the wc arm, then a marker for the next step of the job
  mkdir -p "$1/O" "$1/pf"
  (
    cd "$1" || exit 1
    ROOT=$1; O=$1/O; PFD=$1/pf; C=$T/c; SITE_KIND=a; PF_TIER_VAL=Hyperdrive; ARM_SECS=30; RECORDING=on
    export SEEN=$1/seen
    eval "$consts"
    [ -z "${3:-}" ] || { REPEAT_SECS=$3; REPEAT_EVIDENCE_SECS=20; }
    totalok=${2:-1}
    site_url() { echo https://x.example; }
    site_secrets() { APW=x; STOK=x; }
    log() { echo "$*" >> "$ROOT/log"; }; jobfail() { echo "$*" >> "$ROOT/jobfail"; }; boxlog_stop_lines() { :; }; arm_result_note() { :; }; expected_total() { echo 1; }
    total_ok() { [ "$totalok" = 1 ]; }; report_total() { echo 1; }
    python3() {
      case "$*" in
        *seed.py*) printf 'x=1\n' > "$ROOT/seed-wc-sitex/creds.env" ;;
        *"runner.py summarize"*) return 0 ;;
        *"runner.py prepare"*"/repeat-"*) echo repeat >> "$ROOT/prepared"; [ -s "$O/report-wc.json" ] || echo early >> "$ROOT/early" ;;
        *repeats.py*) shift 2; command python3 -I "$here/repeats.py" "$@" ;;
        *) return 0 ;;
      esac
    }
    timeout() {
      case "$*" in *vps-run.sh*) "$REAL_TIMEOUT" "$@"; return ;; esac
      while case $1 in -*) true ;; *) false ;; esac; do shift; done; shift; "$@"
    }
    . "$T/fns.src"
    runarm wc sitex wc SEED_X=1
    echo ran > "$ROOT/next"
  ) > "$1/out" 2>&1
}
jsq() { python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); print(";".join("%d/%d/%s" % (e["passed"], e["runs"], e["reason"]) for e in d["names"]))' "$1" 2>/dev/null; }

job "$T/d"
seen=$(cat "$T/d/seen" 2>/dev/null)
ok "the failed test runs again: 5 times with recording off, then once with recording on, after the arm" "$([ "$seen" = "wc run-wc recording=on each= specs=
wc counted recording=off each=5 specs=a.spec.js:3,
wc recorded recording=on each= specs=a.spec.js:3," ] && echo 0 || echo 1)"
ok "the count file holds the count of the recording-off run" "$([ "$(jsq "$T/d/O/repeats-wc.json")" = "5/5/ok" ] && echo 0 || echo 1)"
ok "the count file says recording off and that the recorded run ran" "$(grep -q '"recording": "off"' "$T/d/O/repeats-wc.json" && grep -q '"evidence": "ran"' "$T/d/O/repeats-wc.json" && echo 0 || echo 1)"
ok "N10: the first report did not change (it is the report of the arm run)" "$(cmp -s "$T/d/run-wc/report.json" "$T/d/O/report-wc.json" && grep -q '"run": "run-wc"' "$T/d/O/report-wc.json" && echo 0 || echo 1)"
ok "N10: the first report is copied before the first repeat" "$([ ! -e "$T/d/early" ] && [ -s "$T/d/prepared" ] && echo 0 || echo 1)"
ok "N10, N13: the only file the repeats add to the shipped folder is repeats-wc.json" "$([ "$(cd "$T/d/O" && for f in *.json; do printf '%s ' "$f"; done)" = "repeats-wc.json report-wc.json " ] && [ -z "$(find "$T/d/O" -mindepth 1 -type d)" ] && echo 0 || echo 1)"
ok "SM-11: no job log line holds a test title or a file path of a test" "$(grep -q 'repeats' "$T/d/log" && ! grep -q 'SECRET-TITLE\|a\.spec' "$T/d/log" && echo 0 || echo 1)"
ok "N7: the planted title made no file" "$([ -z "$(find "$T/d" -name marker)" ] && echo 0 || echo 1)"
ok "a repeat adds no job failure" "$([ ! -e "$T/d/jobfail" ] && echo 0 || echo 1)"

mkdir -p "$T/h/pf/tests/ci"
printf '{"suites": {"wc": [{"name": "a.spec.js > SECRET-TITLE \\\\x24(touch marker)", "class": "known", "kinds": ["w-kind-a"]}]}}' > "$T/h/pf/tests/ci/name_baseline.json"
job "$T/h"
ok "the baseline file of the box tree is read with the tier of the site kind: a known name is not run again" "$([ "$(jsq "$T/h/O/repeats-wc.json")" = "0/0/hint" ] && [ "$(wc -l < "$T/h/seen" | tr -d ' ')" = 1 ] && echo 0 || echo 1)"

job "$T/n" 0
ok "an arm with a wrong total is not measured: no repeat runs and no count file" "$([ "$(wc -l < "$T/n/seen" | tr -d ' ')" = 1 ] && [ ! -e "$T/n/O/repeats-wc.json" ] && echo 0 || echo 1)"

start=$(date +%s)
HANG=counted job "$T/g" 1 2
took=$(($(date +%s) - start))
ok "N12: a counted run that hangs is ended by its time limit and the job goes on" "$([ -e "$T/g/next" ] && [ "$took" -lt 40 ] && grep -q 'counted run exit 124' "$T/g/log" && echo 0 || echo 1)"
ok "N12: its names read as not repeated" "$([ "$(jsq "$T/g/O/repeats-wc.json")" = "0/0/no-report" ] && echo 0 || echo 1)"

for k in approach-a:p-approach-a paid-dosql:p-paid-dosql a:w-kind-a b-dosql:w-b-dosql; do
  got=$( . "$T/fns.src"; SITE_KIND=${k%:*}; repeat_tier )
  ok "tier of SITE_KIND=${k%:*}" "$([ "$got" = "${k#*:}" ] && echo 0 || echo 1)"
done

# SM-05: the time of the repeats is a term of the box budget and of the two copies that judge the token life
box_budget() { ( ARMS=$1; ARM_SECS=$2; eval "$consts"; eval "$(grep -E '^NSUITE=0; XTRA=0; for a in|^BUDGET=\$\(\(NSUITE' "$JOB")"; echo "$BUDGET" ); }
for arms in 'wp' 'wp wc wc-api' 'serial wp wc wc-api latency' 'upgrade' 'import'; do
  want=$(box_budget "$arms" 14400)
  got=$(python3 -I -c 'import sys; sys.path[:0] = [sys.argv[1] + "/round", sys.argv[1]]; import kinds, preflight; i = {"ARMS": sys.argv[2], "ARM_SECS": "14400"}; print(kinds.budget(i), preflight.token_budget(i))' "$here" "$arms")
  ok "SM-05: budget of '$arms' is one number in box-job.sh, kinds.py and preflight.py ($want)" "$([ "$got" = "$want $want" ] && echo 0 || echo 1)"
done
ok "SM-05: each suite arm carries the counted run, the recorded run and two prepares" "$([ "$(box_budget wp 14400)" = $((14400 + 3600 + 900 + 2 * 300 + 7200)) ] && echo 0 || echo 1)"
ok "SM-22: the repeat count of box-job.sh is the one repeats.py demands" "$(eval "$consts"; [ "$REPEAT_RUNS" = "$(python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import repeats; print(repeats.RUNS)' "$here")" ] && echo 0 || echo 1)"

# vps-run.sh: the filters come from a file, one for each line, and never from a split variable (N7)
printf 'a.spec.js:3\nsub/b.spec.js:12\n' > "$T/filters"
dry() { DRY=1 PF_SPECS_FILE=$1 PF_REPEAT_EACH=$2 bash "$here/vps-run.sh" run "$3" "$T/work" "$T/vr" 2>&1; }
out=$(dry "$T/filters" 5 wp)
ok "vps-run.sh: the wp run gets each filter and --repeat-each" "$(printf '%s\n' "$out" | grep -q 'playwright test --config=.* a\.spec\.js:3 sub/b\.spec\.js:12 --repeat-each=5' && echo 0 || echo 1)"
out=$(dry "$T/filters" 5 wc)
ok "vps-run.sh: the setup projects of wc get no filter and no repeat" "$(printf '%s\n' "$out" | grep 'project=site setup' | grep -vq 'spec\|repeat' && printf '%s\n' "$out" | grep -q 'no-deps a\.spec\.js:3 sub/b\.spec\.js:12 --repeat-each=5' && echo 0 || echo 1)"
for bad in '--config=x' '-g' 'a b.spec.js:3' 'a.spec.js' 'a.spec.js:3 --x' '$(touch m):1'; do
  printf '%s\n' "$bad" > "$T/bad"
  dry "$T/bad" 5 wp > "$T/bad.out"; rc=$?
  ok "vps-run.sh: the filter line '$bad' stops the run" "$([ $rc = 3 ] && ! grep -q 'playwright test' "$T/bad.out" && echo 0 || echo 1)"
done
: > "$T/empty"; dry "$T/empty" 5 wp > "$T/empty.out"; rc=$?
ok "vps-run.sh: an empty filter file stops the run, so it never runs the whole suite" "$([ $rc = 3 ] && ! grep -q 'playwright test' "$T/empty.out" && echo 0 || echo 1)"
dry "$T/filters" '5 --x' wp > "$T/each.out"; rc=$?
ok "vps-run.sh: a repeat number that is not 1 to 9 stops the run" "$([ $rc = 3 ] && ! grep -q 'playwright test' "$T/each.out" && echo 0 || echo 1)"

if [ "$FAILS" = 0 ]; then echo "PASS box-repeats-test"; else echo "FAIL box-repeats-test: $FAILS"; exit 1; fi
