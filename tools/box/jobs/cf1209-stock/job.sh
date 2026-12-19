#!/bin/bash
# cf1209 (epic #2068): the STOCK conformance arms on one throwaway box, the way the #1558 stock rows were run (wp total now the 7.2 pin's 118, see expected_total).
# Stock wp-env in Docker (no Pagefeather), the suites at the pins in tests/conformance/pins.env, `vps-run.sh install` then
# `vps-run.sh baseline` for wp, wc and wc-api in that order, 1 worker, the suite's own local headless Chromium, PF_TIER only on wc-api (Hyperdrive, as #1558 ran it)
# (the #1558 stock logs show no --tier for wp and wc, --tier Hyperdrive for wc-api), the exclude lists in tests/conformance/exclude/ unchanged.
#
# NO CREDENTIALS. This job reads no creds file and calls no API. Create the box WITHOUT --creds. The box only calls out
# (apt, NodeSource, Docker Hub, GitHub, npm, the Playwright CDN) and PUTs out.tgz to the presigned url box.py gave it.
#
# Operator step before create: replace __PF_SHA__ (a full 40-hex pagefeather commit, lower case) with sed, then read the line back:
#   sed -i 's/^PF_SHA=__PF_SHA__$/PF_SHA=<40 hex>/' job.sh      (GNU sed; on macOS: sed -i '' ...)     grep -n '^PF_SHA=' job.sh
# Anything that is not 40 lower-case hex (the placeholder included) ends the job at once, exit 9, with STOP.txt.
#
# Whole operator sequence (run name <run>, state in $BOX_STATE_DIR; the R2 results key and VULTR_API_KEY are minted and exported first, see tools/box/README.md):
#   export BOX_OUTPUTS="out.tgz STOP.txt?"                          (the default for a job that names out.tgz)
#   python3 -I tools/box/box.py create  <run> job.sh                (NO --creds: this job reads none)
#   python3 -I tools/box/box.py wait    <run> --timeout 18000       (exit 0 on done, 1 on FAILED, 3 on timeout; match NOTHING in the `status` text:
#                                                                    `done False` and `FAILED False` are lines of a box that is still running)
#   python3 -I tools/box/box.py fetch   <run> <out-dir>             (after exit 0 or 1; the box's out/out.tgz is saved as <out-dir>/out_out.tgz, box.log as box.log, STOP.txt as out_STOP.txt)
#   python3 -I tools/box/box.py destroy <run>                       (always, also after exit 1 or 3; exit 0 only when the instance and the firewall read back gone)
#
# Outputs: BOX_OUTPUTS="out.tgz STOP.txt?". /root/out stays EMPTY until the end: every file is written to /root/stage, which is
# redacted (redact.py --enforce), scanned with a positive control first (scan.py check), tarred, and the tar is extracted and
# scanned again. A failed redact or scan leaves only STOP.txt (exit 20 or more). Traces never leave the box.
# Exit codes: 9 bad PF_SHA; 10 apt; 11 Docker; 12 clone or sha; 13 node; 22 a step failed, an arm has no report or a wrong total
# (the box marks FAILED; whatever was measured still ships, redacted); 20 and up from finalize (nothing shipped).
# A failing TEST is a result, not a failure: Playwright exit 1 is accepted when the report has the expected total.
# Test hooks: BOX_ROOT (default /root), BOX_PFHOME (default /home/pf), BOX_SUDOERS. tools/box/tests/cf1209-test.py runs this file on stubs.
set -uo pipefail
PF_SHA=__PF_SHA__
# The arms to run, in the fixed order wp, wc, wc-api. Edit this default with sed before create (box.py passes no environment): ARMS="wp" runs the wp arm only.
ARMS=${ARMS-wp wc wc-api}
NODE_MAJOR=24
RT=${BOX_ROOT:-/root}
export HOME=$RT DEBIAN_FRONTEND=noninteractive
# The suites run as the unprivileged user pf (home /home/pf, as in the #1558 stock runs: /home/pf/pf, /home/pf/work, /home/pf/run), in the
# docker group. As root, wp-cli refuses ("YIKES! ... running this as root") and wordpress-develop's env:install cannot make wp-config.php.
PFH=${BOX_PFHOME:-/home/pf}; SUDOERS=${BOX_SUDOERS:-/etc/sudoers.d/90-pf}
PFRUN=(runuser -u pf -- env HOME="$PFH" USER=pf LOGNAME=pf PATH="$PFH/bin:$PATH")   # prefix for every command that runs as pf
OUT=$RT/out; O=$RT/stage; PFD=$PFH/pf; RAW=$RT/job.raw; C=$PFD/tests/conformance; FAILS=$RT/jobfail.txt
mkdir -p "$OUT" "$O"; chmod 700 "$OUT" "$O"; : > "$RAW"; chmod 600 "$RAW"; : > "$FAILS"
exec >> "$RAW" 2>&1
utc() { date -u +%FT%TZ; }
log() { echo "$(utc) $*"; }
jobfail() { echo "$*" >> "$FAILS"; log "FAIL: $*"; }
# The expected test totals of a stock row at the pins of tests/conformance/pins.env: wp 118 (the WordPress 7.2 suite; 22 at the 7.1.5 pin of the #1558 row), wc 229, wc-api 214 (Hyperdrive).
# They MUST equal expected_total of tests/conformance/box-job.sh for kind a (Hyperdrive/stock) and of round/classify.py: tools/box/tests/cf1209-test.py fails when they differ (#3133).
expected_total() { case $1 in wp) echo 118 ;; wc) echo 229 ;; wc-api) echo 214 ;; *) echo 0 ;; esac; }
report_total() { jq -r '.stats | (.expected + .unexpected + .skipped + .flaky)' "$1" 2>/dev/null || echo unreadable; }
total_ok() { [ "$(report_total "$2")" = "$(expected_total "$1")" ]; }

# step <name> <limit-seconds> <command...>: one bounded step. Output goes to its own file in the stage, start and end UTC to times.txt.
# Returns the command's status (124 is the limit); a non-zero status is recorded by the CALLER with jobfail, so it can choose.
step() {
  local name=$1 limit=$2 t0 rc; shift 2
  [[ $limit =~ ^[1-9][0-9]*$ ]] || { echo "step $name: no time limit (a step without one is refused)" > "$O/$name.log"; return 125; }
  t0=$(utc)
  timeout -k 60 "$limit" "$@" > "$O/$name.log" 2>&1; rc=$?
  echo "$name start $t0 end $(utc) rc $rc limit ${limit}s" >> "$O/times.txt"
  log "step $name rc $rc"
  return "$rc"
}

# Chromium of the suite's own Playwright: every browser binary under the Playwright cache, with its version.
chromium_versions() {
  local b found=0
  while IFS= read -r b; do
    found=1; echo "$b: $(timeout 30 "$b" --version 2>&1 | head -1)"
  done < <(find "$PFH/.cache/ms-playwright" -type f \( -name chrome -o -name headless_shell \) 2>/dev/null | sort)
  [ "$found" = 1 ] || echo "no Chromium binary found under $PFH/.cache/ms-playwright (could not measure)"
}

conditions() {
  local f=$O/conditions.txt a rep
  {
    echo "recorded $(utc)"
    echo "pagefeather_sha_requested=$PF_SHA head=$("${PFRUN[@]}" git -C "$PFD" rev-parse HEAD 2>/dev/null || echo unreadable)"
    echo "job_script_sha256=$(sha256sum "$0" 2>/dev/null | cut -d' ' -f1)"
    echo "method: stock wp-env in Docker, no Pagefeather; vps-run.sh install then baseline; PF_TIER unset for wp and wc, Hyperdrive for wc-api (the #1558 stock logs); PF_BROWSER unset (the suite's own local Chromium); workers 1 (the wrapper config)"
    [ ! -f "$C/pins.env" ] || grep -E '^(WP_VERSION|WP_DEVELOP_SHA|WC_SHA|GB_SHA)=' "$C/pins.env"
    echo "box: $(uname -sr) cpus $(nproc 2>/dev/null || echo unknown); $(free -m 2>/dev/null | awk '/^Mem:/ {print $2 " MB memory"}')"
    echo "user: $(id pf 2>&1); PHP_FPM_UID/GID given to the wp arm: $(id -u pf 2>&1)/$(id -g pf 2>&1)"
    echo "docker: $(docker --version 2>&1 | head -1); $(docker compose version 2>&1 | head -1)"
    echo "php: $(php --version 2>&1 | head -1); node now: $(node --version 2>&1 | head -1); pnpm: $(pnpm --version 2>&1 | head -1)"
    echo "job failures: $( [ -s "$FAILS" ] && tr '\n' ';' < "$FAILS" || echo none)"
    for a in wp wc wc-api; do
      rep=$O/report-$a.json
      case " $ARMS " in *" $a "*) ;; *) echo "arm $a: not run (not in ARMS=$ARMS)"; continue ;; esac
      echo "arm $a: node $(cat "$RT/node-$a.txt" 2>/dev/null || echo not-run)"
      grep -E "^(install-$([ "$a" = wp ] && echo wp || echo wc)|arm-$a) " "$O/times.txt" 2>/dev/null | sed 's/^/  /'
      if [ -s "$rep" ]; then
        echo "  playwright $(jq -r '.config.version // "unreadable"' "$rep" 2>/dev/null); tests $(jq -c '.stats | {expected,unexpected,skipped,flaky,duration}' "$rep" 2>/dev/null || echo unreadable)"
        echo "  total $(report_total "$rep") of expected $(expected_total "$a") ($(total_ok "$a" "$rep" && echo MATCH || echo 'MISMATCH: not measured'))"
      else echo "  no report (the arm did not run to a report)"; fi
      [ ! -f "$O/chromium-$a.txt" ] || sed 's/^/  chromium: /' "$O/chromium-$a.txt"
    done
    ( cd "$PFH" && sha256sum pf/tests/conformance/exclude/*.txt pf/tests/conformance/pins.env 2>&1 | sed 's/^/exclude-and-pins: /' )
  } > "$f"
  ( cd "$PFH" && sha256sum pf/tests/conformance/exclude/*.txt pf/tests/conformance/pins.env > "$O/exclude-and-pins.txt" 2>/dev/null )
}

# ---- finalize: redact, scan with a positive control, tar, scan the tar, ship ONLY out.tgz (or STOP.txt)
finalize() {
  local rc=$? stop="" x=""
  trap - EXIT
  set +e; set +o pipefail
  log "finalize start (job rc $rc)"
  conditions
  cp "$RAW" "$O/job.log"
  if [ ! -f "$C/redact.py" ] || [ ! -f "$C/scan.py" ]; then stop="no redact.py or scan.py at $PFD (the clone failed): nothing can be redacted"; fi
  if [ -z "$stop" ]; then python3 -I "$C/redact.py" --enforce "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"; fi
  if [ -z "$stop" ]; then python3 -I "$C/scan.py" check "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed (the control or a finding)"; fi
  if [ -z "$stop" ]; then tar -czf "$RT/out.tgz.tmp" -C "$O" . || stop="tar failed"; fi
  if [ -z "$stop" ]; then
    x=$(mktemp -d "$RT/tarcheck.XXXXXX")
    { tar -xzf "$RT/out.tgz.tmp" -C "$x" && python3 -I "$C/scan.py" scan "$x" >> "$O/finalize.log" 2>&1; } || stop="the scan of the tar contents failed"
  fi
  [ -z "$x" ] || rm -rf "$x"
  if [ -n "$stop" ]; then
    find "$O" -mindepth 1 -delete; find "$OUT" -mindepth 1 -delete; rm -f "$RT/out.tgz.tmp"
    printf 'STOPPED: %s\n' "$stop" > "$OUT/STOP.txt"
    echo "cf1209-stock: STOP: $stop; /root/out holds only STOP.txt" >&2
    exit $(( rc > 20 ? rc : 20 ))
  fi
  mv "$RT/out.tgz.tmp" "$OUT/out.tgz" || { printf 'STOPPED: the final move of out.tgz failed\n' > "$OUT/STOP.txt"; exit $(( rc > 20 ? rc : 20 )); }
  find "$O" -mindepth 1 -delete
  log "finalize ok: redacted, scanned with a control, tar scanned"
  exit "$rc"
}
trap finalize EXIT

# ---- the pin: 40 lower-case hex, checked before the first apt or network call
find "$O" "$OUT" -mindepth 1 -delete 2> /dev/null
if ! [[ $PF_SHA =~ ^[0-9a-f]{40}$ ]]; then
  log "PF_SHA is not 40 lower-case hex (the operator replaces __PF_SHA__): refused, nothing was installed"
  trap - EXIT
  printf 'STOPPED: PF_SHA is not 40 lower-case hex (replace __PF_SHA__ with sed). Nothing was installed.\n' > "$OUT/STOP.txt"
  exit 9
fi
for a in $ARMS; do case $a in wp | wc | wc-api) ;; *) log "ARMS may name wp, wc and wc-api, not $a: refused, nothing was installed"; trap - EXIT
  printf 'STOPPED: ARMS may name wp, wc and wc-api only. Nothing was installed.\n' > "$OUT/STOP.txt"; exit 9 ;; esac; done
[ -n "${ARMS// /}" ] || { log "ARMS is empty: refused"; trap - EXIT; printf 'STOPPED: ARMS is empty. Nothing was installed.\n' > "$OUT/STOP.txt"; exit 9; }
log "job start, pagefeather $PF_SHA, arms: $ARMS"

# ---- toolchain. Docker (wp-env), git, python3, jq, perl (vps-run.sh redacts Authorization with perl), php-cli and composer (the wc
# postinstall runs composer install), and the php extensions composer needs. Node comes per suite below.
if ! step apt-update 900 bash -c 'for i in 1 2 3; do apt-get update -q && exit 0; sleep 10; done; exit 1' \
  || ! step apt-install 1800 apt-get install -yq git python3 curl unzip ca-certificates jq perl zip php-cli composer php-mbstring php-xml php-curl php-zip php-gd php-intl php-bcmath php-sqlite3 docker.io docker-compose-v2; then
  jobfail "apt failed"; exit 10
fi
if ! step docker-start 300 bash -c 'systemctl enable --now docker && for i in $(seq 1 60); do docker info > /dev/null 2>&1 && exit 0; sleep 2; done; exit 1' \
  || ! step docker-compose 60 docker compose version; then
  jobfail "docker did not start, or has no compose v2 (wp-env needs it)"; exit 11
fi
# The user pf: home, docker group, passwordless sudo (Playwright install --with-deps runs apt through sudo; the box is throwaway and holds no
# credential). Its own bin comes first on PATH with a corepack shim: `corepack enable` writes links next to node (/usr/bin, root's), so the
# shim sends it to /home/pf/bin instead.
if ! step user 120 bash -c 'id pf > /dev/null 2>&1 || useradd -m -d "$1" -s /bin/bash pf
  usermod -aG docker pf && mkdir -p "$1/bin" && chown pf:pf "$1" "$1/bin" \
  && printf "pf ALL=(ALL) NOPASSWD:ALL\n" > "$2" && chmod 440 "$2"' user "$PFH" "$SUDOERS"; then
  jobfail "the user pf could not be made"; exit 12
fi
if ! step clone 900 "${PFRUN[@]}" git clone -q https://github.com/skyphusion-labs/pagefeather.git "$PFD" \
  || ! step checkout 120 "${PFRUN[@]}" git -C "$PFD" checkout -q "$PF_SHA"; then
  jobfail "clone or checkout of $PF_SHA failed"; exit 12
fi
[ "$("${PFRUN[@]}" git -C "$PFD" rev-parse HEAD 2> /dev/null)" = "$PF_SHA" ] || { jobfail "HEAD is not $PF_SHA after checkout"; exit 12; }
[ -f "$C/vps-run.sh" ] && [ -f "$C/runner.py" ] && [ -f "$C/redact.py" ] && [ -f "$C/scan.py" ] && [ -f "$C/pins.env" ] \
  || { jobfail "PF_SHA lacks vps-run.sh, runner.py, redact.py, scan.py or pins.env: refused"; exit 12; }
# shellcheck disable=SC1091
. "$C/pins.env"
log "pagefeather HEAD $("${PFRUN[@]}" git -C "$PFD" rev-parse HEAD); suites: wp $WP_DEVELOP_SHA, wc $WC_SHA"

# nvmrc_major <repo url> <sha>: the Node major the suite names at its pin (raw file at that sha, never a branch)
nvmrc_major() {
  local r=${1#https://github.com/} v
  r=${r%.git}
  v=$(curl -q -fsS -m 60 "https://raw.githubusercontent.com/$r/$2/.nvmrc" | tr -d 'v \r\n' | cut -d. -f1) || return 1
  [[ $v =~ ^[0-9]{1,2}$ ]] || return 1
  echo "$v"
}
# ensure_node <major>: NodeSource, as start-here.md and box-job.sh name it (the setup script is not pinned; stated in the README)
ensure_node() {
  local want=$1 have
  have=$(node --version 2> /dev/null | sed 's/^v//; s/\..*//')
  [ "$have" = "$want" ] && return 0
  step "node-$want" 900 bash -o pipefail -c "curl -q -fsSL https://deb.nodesource.com/setup_$want.x | bash - && apt-get install -yq nodejs" || return 1
  have=$(node --version 2> /dev/null | sed 's/^v//; s/\..*//')
  [ "$have" = "$want" ]
}

# run_arm <suite> <install limit s> <baseline limit s>
run_arm() {
  local suite=$1 ilim=$2 rlim=$3 co repo sha major work run rx want f0 dpid i
  local -a armenv=()
  f0=$(wc -l < "$FAILS")
  want=$(expected_total "$suite")
  case $suite in
    wp) co=wp; repo=$WP_DEVELOP_REPO; sha=$WP_DEVELOP_SHA ;;
    wc | wc-api) co="wc"; repo=$WC_REPO; sha=$WC_SHA ;;
    *) jobfail "unknown suite $suite"; return 1 ;;
  esac
  work=$PFH/work-$co; run=$PFH/run-$suite
  log "arm $suite start"
  # Node 24 for EVERY arm, as tests/conformance/box-job.sh does (it ran the wp suite in #1682). The wp pin's .nvmrc says 20, but its Playwright
  # config is ESM (`import path from 'node:path'`) and fails under Node 20.20.2 ("Cannot use import statement outside a module", run3).
  # The .nvmrc major is recorded, not used.
  major=$(nvmrc_major "$repo" "$sha" 2> /dev/null) || major=unreadable
  ensure_node "$NODE_MAJOR" || { jobfail "arm $suite: node $NODE_MAJOR could not be installed"; return 1; }
  echo "$(node --version) (installed major $NODE_MAJOR; the .nvmrc of the pin says $major)" > "$RT/node-$suite.txt"
  if [ "$co" = wc ]; then   # corepack: Node 25 and later do not bundle it (#1287)
    command -v corepack > /dev/null 2>&1 || step corepack 300 npm install -g corepack || { jobfail "arm $suite: corepack is missing and did not install"; return 1; }
    # shellcheck disable=SC2016
    printf '#!/bin/bash\nif [ "${1:-}" = enable ]; then shift; exec %s enable --install-directory %s "$@"; fi\nexec %s "$@"\n' "$(command -v corepack)" "$PFH/bin" "$(command -v corepack)" > "$PFH/bin/corepack"
    chmod 755 "$PFH/bin/corepack"; chown pf:pf "$PFH/bin/corepack"
  fi
  if [ ! -e "$RT/installed-$co" ] && [ ! -e "$RT/install-failed-$co" ]; then   # wc and wc-api share one checkout and one install; a failed one is not retried
    if step "install-$co" "$ilim" "${PFRUN[@]}" bash "$C/vps-run.sh" install "$suite" "$work"; then : > "$RT/installed-$co"
    else : > "$RT/install-failed-$co"; jobfail "arm $suite: install failed (see install-$co.log)"; return 1; fi
  fi
  [ -e "$RT/installed-$co" ] || { jobfail "arm $suite: its checkout has no good install"; return 1; }
  # PF_TIER and the Pagefeather switches are cleared, then set per arm as the #1558 stock arms ran (their run logs show runner.py config
  # with no --tier for wp and wc, and --tier Hyperdrive for wc-api): without the tier the wc-api arm runs 244 tests, with it 214.
  [ "$suite" != wc-api ] || armenv+=(PF_TIER=Hyperdrive)
  # wordpress-develop's docker-compose.yml runs the php and cli containers as ${PHP_FPM_UID-1000}:${PHP_FPM_GID-1000}: they must be pf's ids
  # or the cli cannot write the pf-owned tree (wp-config.php).
  [ "$suite" != wp ] || armenv+=("PHP_FPM_UID=$(id -u pf)" "PHP_FPM_GID=$(id -g pf)")
  # Container logs are kept while the arm runs (vps-run.sh stops and removes the containers on exit); dropped again when the arm was clean.
  ( while :; do for i in $(docker ps -a --format '{{.Names}}' 2> /dev/null); do docker logs --tail 300 "$i" > "$O/docker-$suite-$i.log" 2>&1; done; sleep 10; done ) &
  dpid=$!
  step "arm-$suite" "$rlim" "${PFRUN[@]}" env -u PF_TIER -u PF_SPECS -u PF_BROWSER -u PF_WORKERS ${armenv[@]+"${armenv[@]}"} bash "$C/vps-run.sh" baseline "$suite" "$work" "$run"
  rx=$?
  kill "$dpid" 2> /dev/null; wait "$dpid" 2> /dev/null
  mv "$O/arm-$suite.log" "$O/run-$suite.log"
  # Playwright exits 1 when tests fail (a result). Any other status (a STOP 2 or 3, the limit 124, a kill) is a failed run.
  [ "$rx" = 0 ] || [ "$rx" = 1 ] || jobfail "arm $suite: baseline exit $rx"
  chromium_versions > "$O/chromium-$suite.txt"
  [ -s "$run/report.json" ] && cp "$run/report.json" "$O/report-$suite.json"
  [ -s "$O/report-$suite.json" ] || { jobfail "arm $suite: no report"; return 1; }
  python3 -I "$C/runner.py" summarize --report "$run/report.json" --out "$O/results-$suite.json" > "$O/summarize-$suite.log" 2>&1 \
    || jobfail "arm $suite: summarize failed (see summarize-$suite.log)"
  total_ok "$suite" "$O/report-$suite.json" || jobfail "arm $suite: test total $(report_total "$O/report-$suite.json") is not the expected $want: not measured"
  [ "$(wc -l < "$FAILS")" != "$f0" ] || rm -f "$O"/docker-"$suite"-*.log
  log "arm $suite end: $(report_total "$O/report-$suite.json") tests"
}

# Limits (seconds): the install of a suite, then its baseline run. The #1558 test phases took 51 s (wp), 810 s (wc), 47 s (wc-api);
# the builds and installs dominate. The limits are generous bounds, not estimates.
want_arm() { case " $ARMS " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
! want_arm wp || run_arm wp 5400 5400
! want_arm wc || run_arm wc 7200 10800
! want_arm wc-api || run_arm wc-api 7200 5400

if [ -s "$FAILS" ]; then log "job FAILED: $(tr '\n' ';' < "$FAILS")"; exit 22; fi
log "job end: three arms, no failed step"
