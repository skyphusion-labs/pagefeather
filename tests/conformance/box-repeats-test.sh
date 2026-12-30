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
{ fn runarm; fn email_option; fn repeat_option; fn repeat_tier; fn repeat_name_secs; fn repeat_run; fn repeat_note; fn repeat_count; fn repeat_step; } > "$T/fns.src"
consts=$(grep -E '^(FINAL_SECS|REPEAT_SECS)=' "$JOB")
# #5200: the gather refuses a secret with a character outside A-Za-z0-9_.- . The mask proofs below need such values, so finalize and the arm note
# run from links to the tooling with that ONE line of scan.py opened. The check itself is tested in scan-test.py and box-job-test.sh.
B=$T/b/conformance; mkdir -p "$B"; ln -s "$here/../ci" "$T/b/ci"
for f in "$here"/*; do ln -s "$f" "$B/"; done
rm "$B/scan.py"; sed 's/^PLAIN = .*/PLAIN = re.compile(r"(?s).*")/' "$here/scan.py" > "$B/scan.py"
ok "the copy of scan.py has its value check line opened" "$(grep -qxF 'PLAIN = re.compile(r"(?s).*")' "$B/scan.py" && echo 0 || echo 1)"

mkdir -p "$T/c"
cat > "$T/c/vps-run.sh" <<'EOT'
#!/bin/bash
suite=$2 run=$4; which=$(basename "$run")
mkdir -p "$run"
# #4940: the site option of the stub. LEFT_ON=1: the suite run leaves it at yes. A repeat on a site at yes fails.
case $which in run-*) [ -z "${LEFT_ON:-}" ] || echo yes > "$OPT" ;; esac
export SITE_AT=$(cat "$OPT" 2>/dev/null)
specs=$([ -z "${PF_SPECS_FILE:-}" ] || tr '\n' ',' < "$PF_SPECS_FILE")
echo "$suite $which recording=${PF_RECORDING-unset} each=${PF_REPEAT_EACH-} specs=$specs name=${PF_NAME_SECS-} total=${PF_TOTAL_SECS-} kill=${PF_NAME_KILL-}" >> "$SEEN"
[ -z "${PF_GREPS_FILE:-}" ] || echo "$which $(wc -l < "$PF_GREPS_FILE" | tr -d ' ')" >> "$SEEN.greps"
[ "${HANG:-}" != "$which" ] || { [ "$which" != counted ] || : > "$run/name-1.started"; sleep 60; exit 0; }
python3 -I - "$which" "$run" <<'PY'
import json, os, sys
def spec(title, line, status, first, n=1):
    return {"title": title, "file": "a.spec.js", "line": line, "tests": [{"status": status, "results": [{"status": first}]}] * n}
which, run = sys.argv[1:3]
if which == "counted":
    bad = os.environ.get("SITE_AT") == "yes"
    specs, rec, out = [spec("SECRET-TITLE $(touch marker)", 3, "unexpected" if bad else "expected", "failed" if bad else "passed", 5)], "off", run + "/name-1.json"
    open(run + "/name-1.started", "w").close()
else:
    specs, rec, out = [spec("SECRET-TITLE $(touch marker)", 3, "unexpected", "failed"), spec("fine", 9, "expected", "passed")], "on", run + "/report.json"
json.dump({"config": {"metadata": {"pfRecording": rec}}, "stats": {"run": which}, "suites": [{"title": "a.spec.js", "specs": specs}]}, open(out, "w"))
PY
[ "$which" != recorded ] || { cp "$(dirname "$SEEN")/O/repeats-$suite.json" "$(dirname "$SEEN")/mid.json" 2>/dev/null; exit "${RECRC:-0}"; }
EOT

job() {  # job <dir> [total ok 1|0] [seconds of the counted run]: the real runarm of the wc arm, then a marker for the next step of the job
  mkdir -p "$1/O" "$1/pf"
  (
    cd "$1" || exit 1
    ROOT=$1; O=$1/O; PFD=$1/pf; C=$T/c; SITE_KIND=a; PF_TIER_VAL=Hyperdrive; ARM_SECS=30; RECORDING=on
    export SEEN=$1/seen OPT=$1/option LEFT_ON=${LEFT_ON:-}
    echo no > "$OPT"
    eval "$consts"
    [ -z "${3:-}" ] || { REPEAT_SECS=$3; REPEAT_EVIDENCE_SECS=20; }
    totalok=${2:-1}
    site_url() { echo https://x.example; }
    site_secrets() { APW=x; STOK=x; }
    vet_stop() { :; }   # #5200: its cases are in box-job-test.sh
    log() { echo "$*" >> "$ROOT/log"; }; jobfail() { echo "$*" >> "$ROOT/jobfail"; }; boxlog_stop_lines() { :; }; arm_result_note() { :; }; expected_total() { echo 1; }
    total_ok() { [ "$totalok" = 1 ]; }; report_total() { echo 1; }
    python3() {
      case "$*" in
        *--email-editor*)   # #4940: seed.py of the option; its own cases are in seed-test.py
          echo "${!#} $(cat "$OPT")" >> "$ROOT/optcalls"
          case ${!#} in save) cp "$OPT" "$ROOT/saved" ;; restore) [ -z "${STUCK_OPT:-}" ] || return 1; cp "$ROOT/saved" "$OPT" ;; esac ;;
        *seed.py*) printf 'x=1\n' > "$ROOT/seed-wc-sitex/creds.env" ;;
        *"runner.py summarize"*) return 0 ;;
        *"runner.py prepare"*"/repeat-"*)
          echo repeat >> "$ROOT/prepared"; [ -s "$O/report-wc.json" ] || echo early >> "$ROOT/early"; echo "$*" >> "$ROOT/prepargs"
          local which=counted; case "$*" in *"/recorded"*) which=recorded ;; esac
          case ${REFUSE:-} in "$which"|1) echo "PREPLOG_TEXT the reason" >&2; return 3 ;; esac
          # the global setup of the counted run resets the welcome guide preference: a prepare that checks it stops
          if grep -q '^wc counted ' "$SEEN"; then case "$*" in *--skip-welcome-guide*) ;; *) return 3 ;; esac; fi ;;
        *"runner.py prepare"*) echo "$*" >> "$ROOT/scoredargs" ;;
        *repeats.py*) shift 2; echo "$1 under=${UNDER:-none}" >> "$ROOT/parsed"; command python3 -I "$here/repeats.py" "$@" ;;
        *) return 0 ;;
      esac
    }
    timeout() {
      case "$*" in *vps-run.sh*) "$REAL_TIMEOUT" "$@"; return ;; esac
      local how=""
      while case $1 in -*) true ;; *) false ;; esac; do how="$how$1 "; shift; done; UNDER="$how$1"; shift; "$@"; local rc=$?; UNDER=""; return $rc
    }
    . "$T/fns.src"
    runarm wc sitex wc SEED_X=1
    echo "${REPEATED-}" > "$ROOT/repeated"
    echo ran > "$ROOT/next"
  ) > "$1/out" 2>&1
}
jsq() { python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); print(";".join("%d/%d/%s" % (e["passed"], e["runs"], e["reason"]) for e in d["names"]))' "$1" 2>/dev/null; }

job "$T/d"
seen=$(cat "$T/d/seen" 2>/dev/null)
ok "the failed test runs again: 5 times with recording off, then once with recording on, after the arm" "$([ "$seen" = "wc run-wc recording=on each= specs= name= total= kill=
wc counted recording=off each=5 specs=a.spec.js:3, name=720 total=3540 kill=600
wc recorded recording=on each= specs=a.spec.js:3, name= total=840 kill=600" ] && echo 0 || echo 1)"
ok "loop: the counted and the recorded run get the pattern file of the select, one line for each filter" "$([ "$(cat "$T/d/seen.greps")" = "counted 1
recorded 1" ] && echo 0 || echo 1)"
ok "S3: the select and each count run under a hard time limit" "$([ "$(cat "$T/d/parsed")" = "select under=--signal=KILL 80
count under=--signal=KILL 80
count under=--signal=KILL 80" ] && echo 0 || echo 1)"
ok "#4807: the arm is marked as repeated by this job, for the summary step" "$([ "$(cat "$T/d/repeated")" = " wc" ] && echo 0 || echo 1)"
ok "the count file holds the count of the recording-off run" "$([ "$(jsq "$T/d/O/repeats-wc.json")" = "5/5/ok" ] && echo 0 || echo 1)"
ok "the count file says recording off and that the recorded run ran" "$(grep -q '"recording": "off"' "$T/d/O/repeats-wc.json" && grep -q '"evidence": "ran"' "$T/d/O/repeats-wc.json" && echo 0 || echo 1)"
ok "the counts are written before the recorded run, with evidence not-run" "$([ "$(jsq "$T/d/mid.json")" = "5/5/ok" ] && grep -q '"evidence": "not-run"' "$T/d/mid.json" && echo 0 || echo 1)"
RECRC=124 job "$T/c1"
ok "a recorded run that was cut is not evidence that ran" "$([ "$(jsq "$T/c1/O/repeats-wc.json")" = "5/5/ok" ] && grep -q '"evidence": "not-run"' "$T/c1/O/repeats-wc.json" && echo 0 || echo 1)"
RECRC=1 job "$T/c2"
ok "a recorded run that ends with a failed test is evidence that ran" "$(grep -q '"evidence": "ran"' "$T/c2/O/repeats-wc.json" && echo 0 || echo 1)"
ok "#4732: the scored prepare of the arm checks the welcome guide" "$([ "$(wc -l < "$T/d/scoredargs" | tr -d ' ')" = 1 ] && ! grep -q -e --skip-welcome-guide "$T/d/scoredargs" && echo 0 || echo 1)"
ok "#4732: both repeat prepares skip the welcome guide, so the reset of the counted run does not stop the recorded run" "$([ "$(grep -c -e --skip-welcome-guide "$T/d/prepargs")" = 2 ] && grep -q '"evidence": "ran"' "$T/d/O/repeats-wc.json" && echo 0 || echo 1)"
REFUSE=counted job "$T/rc"
ok "a refused counted prepare has its own line and is no run exit" "$(grep -qx 'arm wc repeats counted run not started: prepare refused (exit 90)' "$T/rc/log" && ! grep -q 'counted run exit' "$T/rc/log" && echo 0 || echo 1)"
ok "a refused counted prepare gives no count" "$([ "$(jsq "$T/rc/O/repeats-wc.json")" = "0/0/not-started" ] && echo 0 || echo 1)"
REFUSE=recorded job "$T/rr"
ok "a refused recorded prepare has its own line and is no run exit" "$(grep -qx 'arm wc repeats recorded run not started: prepare refused (exit 90)' "$T/rr/log" && ! grep -q 'recorded run exit' "$T/rr/log" && echo 0 || echo 1)"
ok "a refused recorded prepare is not evidence that ran, and the counts stay" "$([ "$(jsq "$T/rr/O/repeats-wc.json")" = "5/5/ok" ] && grep -q '"evidence": "not-run"' "$T/rr/O/repeats-wc.json" && echo 0 || echo 1)"
ok "the job log holds no text of the prepare log" "$([ -s "$T/rr/log" ] && ! grep -q PREPLOG_TEXT "$T/rr/log" "$T/rc/log" && grep -q PREPLOG_TEXT "$T/rr/repeat-wc/recorded.prepare.log" && echo 0 || echo 1)"
# a second job on the same root: nothing of the first one may count
job "$T/old"
REFUSE=1 job "$T/old"
ok "a prepare that refuses gives no count: every selected name reads not-started" "$([ "$(jsq "$T/old/O/repeats-wc.json")" = "0/0/not-started" ] && echo 0 || echo 1)"
ok "old files of an earlier job on the root are not read: no count and no evidence" "$(grep -q '"evidence": "not-run"' "$T/old/O/repeats-wc.json" && [ ! -e "$T/old/repeat-wc/counted/name-1.json" ] && [ ! -e "$T/old/repeat-wc/recorded/report.json" ] && echo 0 || echo 1)"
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
ok "N12: the name that was cut reads short" "$([ "$(jsq "$T/g/O/repeats-wc.json")" = "0/0/short" ] && echo 0 || echo 1)"

# #4940: the suite leaves the block email editor option at yes
ok "#4940: a normal arm saves the option before the suite and writes it back before each repeat run" "$([ "$(cat "$T/d/optcalls")" = "save no
restore no
restore no" ] && echo 0 || echo 1)"
LEFT_ON=1 job "$T/le"
ok "#4940: a leftover option is written back before the repeats: the failed test passes 5 of 5 and the site is at no" "$([ "$(jsq "$T/le/O/repeats-wc.json")" = "5/5/ok" ] && [ "$(cat "$T/le/option")" = no ] && ! grep -q 'NOT restored' "$T/le/log" && echo 0 || echo 1)"
grep -v 'repeat_option "$label" ' "$JOB" > "$T/noopt.sh"
( JOB=$T/noopt.sh; { fn runarm; fn email_option; fn repeat_option; fn repeat_tier; fn repeat_name_secs; fn repeat_run; fn repeat_note; fn repeat_count; fn repeat_step; } > "$T/fns.src"; LEFT_ON=1 job "$T/lm" )
ok "MUTANT #4940 no restore: the leftover option fails the repeats (the test above can go red)" "$(! cmp -s "$JOB" "$T/noopt.sh" && [ "$(jsq "$T/lm/O/repeats-wc.json")" = "0/5/ok" ] && echo 0 || echo 1)"
{ fn runarm; fn email_option; fn repeat_option; fn repeat_tier; fn repeat_name_secs; fn repeat_run; fn repeat_note; fn repeat_count; fn repeat_step; } > "$T/fns.src"
LEFT_ON=1 STUCK_OPT=1 job "$T/ls"
ok "#4940: a restore that fails is in the box record, the failure stays a failure and the job gets no new failure" "$(grep -qx 'arm wc repeats counted run: email editor option NOT restored (#4940)' "$T/ls/log" && grep -qx 'arm wc repeats recorded run: email editor option NOT restored (#4940)' "$T/ls/log" && [ "$(jsq "$T/ls/O/repeats-wc.json")" = "0/5/ok" ] && [ ! -e "$T/ls/jobfail" ] && echo 0 || echo 1)"

for k in approach-a:p-approach-a paid-dosql:p-paid-dosql a:w-kind-a b-dosql:w-b-dosql; do
  got=$( . "$T/fns.src"; SITE_KIND=${k%:*}; repeat_tier )
  ok "tier of SITE_KIND=${k%:*}" "$([ "$got" = "${k#*:}" ] && echo 0 || echo 1)"
done
ok "S4: a SITE_KIND with no tier word gets no hint" "$([ "$( . "$T/fns.src"; SITE_KIND=zzz; repeat_tier )" = none ] && echo 0 || echo 1)"
ok "the time of one name is 6 test timeouts of the suite: wp 100 s, wc 120 s" "$([ "$( . "$T/fns.src"; echo "$(repeat_name_secs wp) $(repeat_name_secs wc) $(repeat_name_secs wc-api)" )" = "600 720 720" ] && echo 0 || echo 1)"

# SM-05: the time of the repeats is a term of the box budget and of the two copies that judge the token life
box_budget() { ( ARMS=$1; ARM_SECS=$2; eval "$consts"; eval "$(grep -E '^NSUITE=0; XTRA=0; for a in|^BUDGET=\$\(\(NSUITE' "$JOB")"; echo "$BUDGET" ); }
for arms in 'wp' 'wp wc wc-api' 'serial wp wc wc-api latency' 'upgrade' 'import'; do
  want=$(box_budget "$arms" 14400)
  got=$(python3 -I -c 'import sys; sys.path[:0] = [sys.argv[1] + "/round", sys.argv[1]]; import kinds, preflight; i = {"ARMS": sys.argv[2], "ARM_SECS": "14400"}; print(kinds.budget(i), preflight.token_budget(i))' "$here" "$arms")
  ok "SM-05: budget of '$arms' is one number in box-job.sh, kinds.py and preflight.py ($want)" "$([ "$got" = "$want $want" ] && echo 0 || echo 1)"
done
(
  cd "$T" || exit 1
  mkdir -p "$T/k"; : > "$T/kills"; : > "$T/c.env"; C=$T/c; eval "$consts"; . "$T/fns.src"
  timeout() { while case $1 in -*) true ;; *) false ;; esac; do shift; done; local lim=$1; shift
    case "$*" in *vps-run.sh*) echo "run $lim ${PF_KILL_AFTER} ${PF_NAME_KILL}" >> "$T/kills" ;; *) echo "other $lim" >> "$T/kills" ;; esac; }
  export -n PF_KILL_AFTER PF_NAME_KILL 2>/dev/null || true
  repeat_run wp "$T/work" "$T/k/counted" https://x "$T/c.env" none "$REPEAT_SECS" off "$REPEAT_RUNS" 600
  repeat_run wp "$T/work" "$T/k/recorded" https://x "$T/c.env" none "$REPEAT_EVIDENCE_SECS" on
)
# the longest a suite arm can take: ARM_SECS, each repeat run to its KILL, each prepare and the two reads to their limits
read -r runs others name_kill <<EOF
$(awk '$1 == "run" { r += $3; k = k (k == "" || k == $4 ? "" : " ") ; k = $4; if ($3 - $2 != $4) bad = 1 } $1 == "other" { o += $2 } END { print r, o, (bad ? "bad" : k) }' "$T/kills")
EOF
parse=$(eval "$consts"; echo "$REPEAT_PARSE_SECS")
ok "M1: the KILL of one name in vps-run.sh is the KILL of the whole run ($name_kill s)" "$([ "$name_kill" = 600 ] && echo 0 || echo 1)"
ok "M1: the box budget of wp is ARM_SECS plus the two KILL times plus the two prepares and the two reads plus 7200 and the three limits of the last step (box $(box_budget wp 14400))" "$([ "$(box_budget wp 14400)" = $((14400 + runs + others + 3 * parse + 7200 + 3 * 600)) ] && echo 0 || echo 1)"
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

# S1: one Playwright command for each name, each with its own time limit, all inside one total (the real vps-run.sh)
mkdir -p "$T/bin"
ln -s "$REAL_TIMEOUT" "$T/bin/timeout"
. "$here/pins.env"
printf '#!/bin/bash\ncase "$*" in */wc-*) echo %s ;; *) echo %s ;; esac\n' "$WC_SHA" "$WP_DEVELOP_SHA" > "$T/bin/git"
printf '#!/bin/bash\necho "python3 $*" | grep -o "runner.py [a-z-]*" >> "$CALLS"\nexit 0\n' > "$T/bin/python3"
cat > "$T/bin/npx" <<'EOT'
#!/bin/bash
# The test list of the exclude row check (#5140) runs no test: it has its own line, so "pw" and "grep=" lines are only test commands.
case " $* " in *' --list '*) echo "list $*" >> "$CALLS"; exit 0 ;; esac
echo "pw $*" >> "$CALLS"
echo "grep=${PF_NAME_GREP-unset}" >> "$CALLS"
case "$*" in *'site setup'*) exit 0 ;; esac
[ -z "${SLOW:-}" ] || case "$*" in *"$SLOW"*) sleep 30 ;; esac
[ -z "${STUCK:-}" ] || case "$*" in *"$STUCK"*) trap '' INT; sleep 30 > /dev/null 2>&1 & echo $! > "$RUN/child.pid"; wait ;; esac
[ -z "${LEFT:-}" ] || case "$*" in *"$LEFT"*) (trap '' INT; exec sleep 30) > /dev/null 2>&1 & echo $! > "$RUN/child.pid" ;; esac
echo '{"report": true}' > "$RUN/report.json"
case "$*" in *fails.spec*) exit 1 ;; esac
EOT
cp "$T/bin/npx" "$T/bin/pnpm"
chmod +x "$T/bin/git" "$T/bin/python3" "$T/bin/npx" "$T/bin/pnpm"
names() {  # names <suite> <dir> <seconds of one name> <seconds in total> <filter>...: the real vps-run.sh, not DRY
  local suite=$1 d=$2 one=$3 total=$4; shift 4
  mkdir -p "$d/run" "$d/work/wp-$WP_DEVELOP_SHA/tests/e2e" "$d/work/wc-$WC_SHA/plugins/woocommerce/tests/e2e"
  printf 'PF_CONFORMANCE_SUITE=%s\n' "$suite" > "$d/run/env"
  printf '%s\n' "$@" > "$d/filters"
  [ -n "${NOGREPS:-}" ] || local i
  [ -n "${NOGREPS:-}" ] || for i in $(seq 1 $#); do printf '\\u0020n%s$\n' "$i"; done > "$d/greps"
  PATH="$T/bin:$PATH" CALLS=$d/calls RUN=$d/run PF_SPECS_FILE=$d/filters PF_GREPS_FILE=$d/greps PF_REPEAT_EACH=5 PF_NAME_SECS=$one PF_TOTAL_SECS=$total PF_NAME_KILL=5 \
    "$T/bin/timeout" --signal=INT 60 bash "$here/vps-run.sh" run "$suite" "$d/work" "$d/run" > "$d/out" 2>&1
}
gone() {  # gone <pid file>: the process of the file does not live (a killed orphan needs a moment to be reaped)
  local pid; pid=$(cat "$1") && [ -n "$pid" ] || return 1
  for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.2; done
  kill -KILL "$pid" 2>/dev/null; return 1
}
have() { (cd "$1/run" && for f in name-*; do [ -e "$f" ] && printf '%s ' "$f"; done); }
names wp "$T/p" 20 50 'b.spec.js:2' 'fails.spec.js:4' 'a.spec.js:1'
ok "S1: one Playwright command for each name, in the order of the file, each with one filter" "$([ "$(grep '^pw ' "$T/p/calls" | sed 's/.*config=[^ ]* //')" = "b.spec.js:2 --repeat-each=5
fails.spec.js:4 --repeat-each=5
a.spec.js:1 --repeat-each=5" ] && echo 0 || echo 1)"
ok "S1: each name has its own report, also when a test of it fails" "$([ "$(have "$T/p")" = "name-1.json name-1.rc name-1.started name-2.json name-2.rc name-2.started name-3.json name-3.rc name-3.started " ] && echo 0 || echo 1)"
names wc "$T/q" 20 50 'b.spec.js:2' 'a.spec.js:1'
ok "S1: wc runs the setup project and the login check one time, then each name" "$([ "$(grep -c 'site setup' "$T/q/calls")" = 1 ] && [ "$(grep -c 'runner.py check-state' "$T/q/calls")" = 1 ] && [ "$(grep -c -- '--no-deps [ab]\.spec\.js:[12] --repeat-each=5' "$T/q/calls")" = 2 ] && echo 0 || echo 1)"
ok "S1: the login check is before the first test of a name" "$([ "$(grep -n 'check-state' "$T/q/calls" | cut -d: -f1)" -lt "$(grep -n -- '--no-deps' "$T/q/calls" | head -1 | cut -d: -f1)" ] && echo 0 || echo 1)"
ok "loop: each name command gets its own pattern, in the order of the filters" "$([ "$(grep '^grep=' "$T/p/calls")" = "$(sed 's/^/grep=/' "$T/p/greps")" ] && echo 0 || echo 1)"
listed_once_first() {  # listed_once_first <calls>: one list line, and it is before the first test command
  [ "$(grep -c '^list ' "$1")" = 1 ] && [ "$(grep -n '^list ' "$1" | cut -d: -f1)" -lt "$(grep -n '^pw ' "$1" | head -1 | cut -d: -f1)" ]
}
ok "#5140: a repeat run lists the tests exactly once, before the first name (wp and wc)" "$(listed_once_first "$T/p/calls" && listed_once_first "$T/q/calls" && echo 0 || echo 1)"
ok "loop: the setup project of wc gets no pattern" "$([ "$(grep -A1 'site setup' "$T/q/calls" | tail -n 1)" = "grep=unset" ] && echo 0 || echo 1)"
mkdir -p "$T/g"; printf '\\u0020a$\n' > "$T/g/greps"; NOGREPS=1 names wp "$T/g" 20 40 'a.spec.js:1' 'b.spec.js:2'; rc=$?
ok "loop: a pattern file with another line count stops the run" "$([ $rc = 3 ] && ! grep -q '^pw ' "$T/g/calls" 2>/dev/null && echo 0 || echo 1)"
mkdir -p "$T/h"; printf '.*|x y\n' > "$T/h/greps"; NOGREPS=1 names wp "$T/h" 20 40 'a.spec.js:1'; rc=$?
ok "loop: a pattern line of another form stops the run" "$([ $rc = 3 ] && ! grep -q '^pw ' "$T/h/calls" 2>/dev/null && echo 0 || echo 1)"
# a name that does not end on the INT is killed PF_NAME_KILL seconds later, and the next name runs
start=$(date +%s)
STUCK=stuck.spec names wp "$T/k9" 2 40 'stuck.spec.js:1' 'a.spec.js:1'
ok "S1: a name that ignores the INT is killed and the next name runs" "$([ $(($(date +%s) - start)) -lt 25 ] && [ "$(cat "$T/k9/run/name-1.rc")" = 137 ] && [ -s "$T/k9/run/name-2.json" ] && echo 0 || echo 1)"
ok "S6: the KILL leaves no process of the group" "$(gone "$T/k9/run/child.pid" && echo 0 || echo 1)"
LEFT=a.spec names wp "$T/l" 20 40 'a.spec.js:1'
ok "S5: after a name ends by itself no process of its group is left" "$([ "$(cat "$T/l/run/name-1.rc")" = 0 ] && gone "$T/l/run/child.pid" && echo 0 || echo 1)"
ok "S1: vps-run.sh gives no timeout the -k flag (uutils then sends KILL at once, so the INT never lands)" "$(grep -v '^ *#' "$here/vps-run.sh" | grep -Eq 'timeout .*(-k |--kill-after)' && echo 1 || echo 0)"
mkdir -p "$T/o/run"; echo '{"old": true}' > "$T/o/run/name-1.json"; echo 0 > "$T/o/run/name-1.rc"
SLOW=slow.spec names wp "$T/o" 2 40 'slow.spec.js:1'
ok "vps-run.sh: the old report and exit code of a name are removed before the name runs" "$([ ! -e "$T/o/run/name-1.json" ] && [ "$(cat "$T/o/run/name-1.rc")" = 124 ] && echo 0 || echo 1)"
start=$(date +%s)
SLOW=slow.spec names wp "$T/s" 2 40 'slow.spec.js:1' 'a.spec.js:1'
ok "S1: a name past its time is ended and the next name runs" "$([ $(($(date +%s) - start)) -lt 25 ] && [ "$(cat "$T/s/run/name-1.rc")" = 124 ] && [ ! -e "$T/s/run/name-1.json" ] && [ -s "$T/s/run/name-2.json" ] && echo 0 || echo 1)"
SLOW=slow.spec names wp "$T/u" 20 3 'slow.spec.js:1' 'a.spec.js:1' 'b.spec.js:2'
ok "S1: after the total time no name starts" "$([ "$(have "$T/u")" = "name-1.rc name-1.started " ] && echo 0 || echo 1)"

# The value mask of the count files in finalize (#4732): the real finalize, the real redact.py, scan.py and repeats.py, stubbed edges. The value is made up.
ship() {  # ship <dir> <box-job.sh>: finalize over one stage that holds a report and a count file whose test title holds a known value
  mkdir -p "$1/stage" "$1/out"; : > "$1/raw"; printf 'Dummy!Value@2026\n' > "$1/vals.extra"
  python3 -I -c 'import json, sys; sys.path.insert(0, sys.argv[1]); import repeats as R
rep = {"stats": {}, "suites": [{"title": "a.spec.js", "specs": [{"title": "logs in with Dummy!Value@2026", "file": "a.spec.js", "line": 3, "tests": [{"status": "unexpected"}]}]}]}
for arm in ("wp", "wc-api"):
    json.dump(rep, open("%s/report-%s.json" % (sys.argv[2], arm), "w"), indent=2)
    plan = R.select("%s/report-%s.json" % (sys.argv[2], arm), arm, "none", None)[0]
    json.dump(R.count(plan, sys.argv[2] + "/none", arm, "not-run"), open("%s/repeats-%s.json" % (sys.argv[2], arm), "w"))' "$here" "$1/stage"
  (
    export CLOUDFLARE_API_TOKEN=dummy-api-token-0001 BROWSER_RUN_TOKEN=dummy-browser-token-01
    eval "$consts"; REPEAT_PARSE_SECS=2; timeout() { "$REAL_TIMEOUT" "$@"; }
    ROOT=$1; O=$1/stage; OUT=$1/out; RAW=$1/raw; S=${SDIR:-$B}; ADDED=""; ADDOK=""; CREDS_LOADED=1; NSENS=0
    log() { echo "$*" >> "$ROOT/log"; }; conditions() { :; }; az_drop_all() { :; }; box_stack_drop() { :; }; az_box() { return 1; }; mysql_need_names() { :; }; mysql_need_tags() { :; }; boxlog_stop() { :; }
    eval "$(JOB=$2 fn finalize)"
    finalize
  ) > "$1/run.log" 2>&1
  echo $? > "$1/rc"
  mkdir -p "$1/x"; [ ! -f "$1/out/out.tgz" ] || tar -xzf "$1/out/out.tgz" -C "$1/x"
}
held() {  # held <dir>: the arms whose shipped count file holds the value, plain or escaped
  python3 -I -c 'import json, sys; sys.path.insert(0, sys.argv[1]); import repeats as R
print(" ".join(a for a in ("wp", "wc", "wc-api") for p in ["%s/repeats-%s.json" % (sys.argv[2], a)] if __import__("os").path.exists(p)
               and any("Dummy!Value@2026" in R.F.FR.decode_name(e["name"]) for e in json.load(open(p))["names"])))' "$here" "$1/x"
}
ship "$T/f" "$JOB"
ok "finalize ships the count files (rc $(cat "$T/f/rc"))" "$([ "$(cat "$T/f/rc")" = 0 ] && [ -s "$T/f/x/repeats-wp.json" ] && [ -s "$T/f/x/repeats-wc-api.json" ] && echo 0 || echo 1)"
ok "finalize: no shipped count file holds a known value in its escaped form" "$([ -z "$(held "$T/f")" ] && echo 0 || echo 1)"
grep -v 'repeats\.py" mask' "$JOB" > "$T/nomask.sh"
ship "$T/fm" "$T/nomask.sh"
ok "#4770: finalize with no mask step stops on the scan of the decoded names and ships only STOP.txt" "$(! cmp -s "$JOB" "$T/nomask.sh" && [ "$(cat "$T/fm/rc")" != 0 ] && [ "$(ls "$T/fm/out")" = STOP.txt ] && grep -q 'FINDING repeats-wp.json: known-value' "$T/fm/out/STOP.txt" && grep -q 'FINDING repeats-wc-api.json: known-value' "$T/fm/out/STOP.txt" && echo 0 || echo 1)"
mkdir -p "$T/nodecode"; cp "$here/redact.py" "$T/nodecode/"; sed 's/elif REPEATS_FILE\.match(base) or SUMMARY_FILE\.match(base):/elif False:/' "$B/scan.py" > "$T/nodecode/scan.py"
SDIR=$T/nodecode ship "$T/fn" "$T/nomask.sh"
ok "MUTANT finalize with no mask step and a scan that reads no decoded name ships the value in each count file (the tests above can go red)" "$(! cmp -s "$B/scan.py" "$T/nodecode/scan.py" && [ "$(held "$T/fn")" = "wp wc-api" ] && echo 0 || echo 1)"
mkdir -p "$T/fb"; sed 's/repeats\.py" mask /repeats.py" no-such-command /' "$JOB" > "$T/badmask.sh"
ship "$T/fb/d" "$T/badmask.sh"
ok "finalize: a mask step that fails ships nothing but STOP.txt" "$([ "$(cat "$T/fb/d/rc")" != 0 ] && [ "$(ls "$T/fb/d/out")" = STOP.txt ] && grep -q 'mask of the repeats' "$T/fb/d/out/STOP.txt" && echo 0 || echo 1)"

mkdir -p "$T/hang"; cp "$here/redact.py" "$B/scan.py" "$T/hang/"; printf 'import time\ntime.sleep(20)\n' > "$T/hang/repeats.py"
t0=$(date +%s); SDIR=$T/hang ship "$T/fh" "$JOB"
ok "finalize: a mask step that hangs is ended at its time limit and ships only STOP.txt" "$([ $(($(date +%s) - t0)) -lt 15 ] && [ "$(cat "$T/fh/rc")" != 0 ] && [ "$(ls "$T/fh/out")" = STOP.txt ] && grep -q 'mask of the repeats' "$T/fh/out/STOP.txt" && echo 0 || echo 1)"

# The result note of a finished arm (#3646) puts failed test titles into the job log: the values are masked BEFORE the title is changed and cut. Every value here is made up.
note() {  # note <dir> <box-job.sh> [a creds.env line]: the real arm_result_note with one known value from each source in a failed title
  mkdir -p "$1/out" "$1/seed-wp-x"; : > "$1/log"
  printf 'Dummy!Lines@2026\n' > "$1/vals.extra"
  printf 'export WP_PASSWORD=DummySeedAbcdefghij0123456789KLMNOPqrstu\n' > "$1/seed-wp-x/creds.env"
  printf 'SMTP_PASSWORD=Dummy?Creds#77\n%s\n' "${3:-}" > "$1/creds.env"
  python3 -I -c 'import json, sys
json.dump([{"title": "logs in with %s" % v, "status": "unexpected"} for v in ("Dummy!Lines@2026", "DummySeedAbcdefghij0123456789KLMNOPqrstu", "Dummy?Creds#77", "Dummy!Env@2026x")], open(sys.argv[1], "w"))' "$1/out/results-wp.json"
  (
    export AWS_SECRET_ACCESS_KEY='Dummy!Env@2026x'
    ROOT=$1; O=$1/out; S=$B
    log() { echo "$*" >> "$ROOT/log"; }
    eval "$(JOB=$2 fn arm_result_note)"
    arm_result_note wp 118
  ) > "$1/run.log" 2>&1
}
note "$T/an" "$JOB"
ok "arm note: the failed names are logged with no known value of vals.extra, a seed, creds.env or the job environment" "$([ "$(grep -o 'logs in with' "$T/an/log" | wc -l | tr -d ' ')" = 4 ] && ! grep -q Dummy "$T/an/log" && echo 0 || echo 1)"
sed 's/repeats\.mask_title(head + str(r\.get("title", "")), forms)/head + str(r.get("title", ""))/' "$JOB" > "$T/nonote.sh"
note "$T/an-mut" "$T/nonote.sh"
ok "MUTANT the arm note with no mask logs each changed value (the test above can go red)" "$(! cmp -s "$JOB" "$T/nonote.sh" && grep -q 'Dummy_Lines_2026' "$T/an-mut/log" && grep -q 'DummySeedAbcdefghij0123' "$T/an-mut/log" && grep -q 'Dummy_Creds_77' "$T/an-mut/log" && grep -q 'Dummy_Env_2026x' "$T/an-mut/log" && echo 0 || echo 1)"
note "$T/an-stop" "$JOB" 'X_PASSWORD=abc'
ok "arm note: when the values cannot be gathered, the counts are logged and no name is" "$(grep -q 'arm wp result: 0/118 pass, 4 fail' "$T/an-stop/log" && grep -q 'arm wp failed: 4 test(s), names withheld' "$T/an-stop/log" && ! grep -q 'logs in' "$T/an-stop/log" && echo 0 || echo 1)"

if [ "$FAILS" = 0 ]; then echo "PASS box-repeats-test"; else echo "FAIL box-repeats-test: $FAILS"; exit 1; fi
