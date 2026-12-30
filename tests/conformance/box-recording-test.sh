#!/bin/bash
# shellcheck disable=SC2034  # the variables are read by the functions sourced from box-job.sh
# The recording setting of a box job (#4715, TM-RP1226 N18). Offline and fast: functions of box-job.sh run with stubbed edges.
# The config that the setting writes is tested in runner_test.py. Runs under macOS /bin/bash 3.2.
here=$(cd "$(dirname "$0")" && pwd) || exit 1
T=$(mktemp -d "${TMPDIR:-/tmp}/box-rec.XXXXXX") || exit 1
trap 'rm -rf "${T:?}"' EXIT
JOB=${BOX_JOB:-$here/box-job.sh}   # box-job-test.sh sets BOX_JOB to a mutated copy
FAILS=0
ok() { if [ "$2" = 0 ]; then echo "ok   $1"; else echo "FAIL $1"; FAILS=$((FAILS + 1)); fi; }
fn() {  # fn <name>: the source of one function of box-job.sh, up to the first line that is only a closing brace
  local l; l=$(grep -n "^$1() {" "$JOB" | head -1 | cut -d: -f1); [ -n "$l" ] || return 1
  if sed -n "${l}p" "$JOB" | grep -q '}[[:space:]]*$'; then sed -n "${l}p" "$JOB"; else sed -n "${l},\$p" "$JOB" | awk '{print} /^}/{exit}'; fi
}
fn runarm > "$T/runarm.src"
fn tier_preflight > "$T/preflight.src"
default=$(grep -o 'RECORDING=${RECORDING:-[a-z]*}' "$JOB" | head -1)

mkdir -p "$T/c"
printf '%s\n' '#!/bin/bash' 'echo "${PF_RECORDING-unset}" > "$SEEN"' > "$T/c/vps-run.sh"

arm() {  # arm <dir> [RECORDING value]: the real runarm with its edges stubbed; the stub vps-run.sh records PF_RECORDING
  mkdir -p "$1/O" "$1/pf"
  (
    ROOT=$1; O=$1/O; PFD=$1/pf; C=$T/c; SITE_KIND=a; PF_TIER_VAL=Hyperdrive; ARM_SECS=5
    export SEEN=$1/seen
    [ $# -lt 2 ] || RECORDING=$2
    eval "$default"
    site_url() { echo https://x.example; }
    site_secrets() { APW=x; STOK=x; }
    log() { :; }; jobfail() { :; }; boxlog_stop_lines() { :; }; arm_result_note() { :; }; expected_total() { echo 1; }; total_ok() { return 0; }; report_total() { echo 1; }
    python3() { case "$*" in *seed.py*) printf 'x=1\n' > "$ROOT/seed-wc-sitex/creds.env";; esac; return 0; }
    timeout() { shift 2; "$@"; }
    vet_stop() { :; }   # #5200: its cases are in box-job-test.sh
    . "$T/runarm.src"
    repeat_step() { :; }   # #4732: its cases are in box-repeats-test.sh
    runarm wc sitex wc SEED_X=1
  ) > "$1/out" 2>&1
}
arm "$T/d"
ok "a normal arm: vps-run.sh gets PF_RECORDING=on" "$([ "$(cat "$T/d/seen" 2>/dev/null)" = on ] && echo 0 || echo 1)"
ok "a normal arm: the arm line of conditions.txt states recording=on" "$([ "$(cat "$T/d/arm-tier.txt" 2>/dev/null)" = "arm wc PF_TIER=Hyperdrive recording=on" ] && echo 0 || echo 1)"
arm "$T/off" off
ok "RECORDING=off: vps-run.sh gets PF_RECORDING=off" "$([ "$(cat "$T/off/seen" 2>/dev/null)" = off ] && echo 0 || echo 1)"
ok "RECORDING=off: the arm line states recording=off" "$([ "$(cat "$T/off/arm-tier.txt" 2>/dev/null)" = "arm wc PF_TIER=Hyperdrive recording=off" ] && echo 0 || echo 1)"

pre() {  # pre <RECORDING value>: the real tier_preflight with every other check stubbed to pass or fail; only its recording line is read
  (
    TAG_RE='^x$'; SITE_TAG=x; FORBID_TAG=y; TIER_BAD=""; ROOT=$T; ARMS=wp; ARM_SECS=14400; MODE=round; SITE_KIND=a; PF_TIER_VAL=Hyperdrive; RECORDING=$1
    creds_keys_check() { :; }; broker_names() { :; }; cred() { :; }; acct_check() { :; }; standalone() { return 0; }; mysql_tier() { return 0; }; az_box() { return 1; }; want_arm() { return 1; }
    . "$T/preflight.src"
    tier_preflight
  ) 2>&1
}
for v in on off; do
  out=$(pre "$v")
  case $out in *"RECORDING must be"*) r=1 ;; *) r=0 ;; esac
  ok "preflight: RECORDING=$v is accepted" "$r"
done
for v in "" maybe OFF 'on off' 'SENTINEL-value'; do
  out=$(pre "$v")
  case $out in *"RECORDING must be on or off: refused"*) r=0 ;; *) r=1 ;; esac
  case $out in *SENTINEL*) r=1 ;; esac
  ok "preflight: RECORDING='$v' is refused and its value is not printed" "$r"
done

# TM-RP1226 N6: no job input can set it. The planner writes only INPUT_KEYS.
python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import kinds; sys.exit(1 if any("RECORD" in k for k in kinds.INPUT_KEYS) else 0)' "$here/round"
ok "RECORDING is not a job input of a round (kinds.INPUT_KEYS)" $?

if [ "$FAILS" = 0 ]; then echo "PASS box-recording-test"; else echo "FAIL box-recording-test: $FAILS"; exit 1; fi
