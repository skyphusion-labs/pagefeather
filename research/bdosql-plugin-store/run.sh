#!/bin/bash
set -euo pipefail
probe=$(cd "$(dirname "$0")" && pwd)
cd "$probe/../../runtime"
if [ ! -f index/plugin-persistence-probe.mjs ]; then
  echo 'Check out the tested experiment commit listed in the research README first.' >&2
  exit 1
fi
. ./port.sh
export DEV_ENV=dosql-local DEV_LOCAL=1 DEV_LOG_LEVEL=info DEV_VARS="${2:-CODE_LOCK:off PLUGIN_SQLITE_PROBE:on}"
export PERSIST_TO="$(mktemp -d "${TMPDIR:-/tmp}/pf-plugin-state.XXXXXX")"
jar="$PERSIST_TO/cookies"
result="$PERSIST_TO/result"
start() {
  ./run.sh _ping
  server_port
  base="http://localhost:$PORT"
}
run_number=0
stop() { ./run.sh --stop; run_number=$((run_number + 1)); cp dev.log "$PERSIST_TO/dev-$run_number.log"; }
trap 'stop >/dev/null 2>&1 || true' EXIT
echo "state $PERSIST_TO"
start
curl -q -fsS -X POST -H 'x-spike-token: local-spike-token' -H 'x-admin-password: local-spike-password' "$base/_install" > "$result.install"
login() {
  touch "$jar"
  curl -q -sS -b "$jar" -c "$jar" "$base/wp-login.php" >/dev/null
  curl -q -sS -b "$jar" -c "$jar" -d 'log=admin&pwd=local-spike-password&testcookie=1' "$base/wp-login.php" >/dev/null
  local attempt
  for attempt in 1 2 3; do
    nonce=$(curl -q -fsS -D "$PERSIST_TO/nonce-headers" -b "$jar" "$base/wp-admin/admin-ajax.php?action=rest-nonce")
    if [[ "$nonce" =~ ^[a-z0-9]{10}$ ]]; then return 0; fi
    awk 'tolower($1)=="location:" {sub(/\?.*/, ""); print "nonce redirect", $2}' "$PERSIST_TO/nonce-headers"
  done
  echo 'FAIL login nonce'
  return 1
}
call() {
  local method=$1 route=$2 data=${3-}
  local args=()
  if [ -n "$data" ]; then args=(-d "$data"); fi
  status=$(curl -q -sS -b "$jar" -X "$method" -H "x-spike-token: local-spike-token" -H "X-WP-Nonce: $nonce" -H 'Content-Type: application/json' ${args[@]+"${args[@]}"} -D "$PERSIST_TO/response-headers" -o "$result" -w '%{http_code}' "$base/?rest_route=/wp/v2/plugins$route")  # gitleaks:allow (the fixed local-dev spike token of this runner, public in the repo)
}
expect() {
  if [ "$status" = "$1" ]; then
    echo "PASS $2 ($status)"
    python3 - "$PERSIST_TO/response-headers" <<'METRICS'
import json, sys
for line in open(sys.argv[1]):
    if line.lower().startswith('x-perf:'):
        perf = json.loads(line.split(':', 1)[1])
        print(json.dumps({k: v for k, v in perf.items() if k in {'wasm0MiB', 'wasm1MiB', 'wallMs', 'phpMs', 'fsKiB', 'boot', 'isolate', 'rt', 'iso'}}))
METRICS
  else
    echo "FAIL $2 (expected $1, got $status)"; head -c 350 "$result"; echo; exit 1
  fi
}

if [ "${1:-directory}" = upload ]; then
  login
  entry=/pf-persistence-probe/probe
  upload() { python3 "$probe/native-upload.py" "$base" "$jar" "$PERSIST_TO" "$@"; }
  version() {
    local got asset
    got=$(curl -q -fsS "$base/?rest_route=/pf-probe/v1/version")
    asset=$(curl -q -fsS "$base/wp-content/plugins/pf-persistence-probe/probe.css")
    [ "$got" = "\"$1\"" ] && [ "$asset" = "/* $1 */" ] || { echo "FAIL expected $1, got $got and $asset"; return 1; }
    echo "PASS runtime PHP and CSS are both version $1"
  }
  restart() { stop; start; login; }
  upload 1.0 oversize
  upload 1.0
  call POST "$entry" '{"status":"active"}'
  expect 200 activate
  version 1.0
  restart
  version 1.0
  upload 2.0
  version 2.0
  restart
  version 2.0
  normal_flags=$DEV_VARS
  DEV_VARS="$DEV_VARS PLUGIN_SQLITE_PROBE_FAIL_SAVE:on"
  restart
  upload 3.0
  version 2.0
  DEV_VARS=$normal_flags
  restart
  version 2.0
  call POST "$entry" '{"status":"inactive"}'
  expect 200 deactivate
  call DELETE "$entry"
  expect 200 delete
  restart
  call GET "$entry"
  expect 404 'deleted ZIP plugin stays absent after process restart'
  exit 0
fi

if [ "${1:-directory}" = locked ]; then
  login
  call POST '' '{"slug":"classic-editor"}'
  expect 403 'flag alone cannot bypass the code lock'
  exit 0
fi

plugin=${PF_PLUGIN_SLUG:-classic-editor}
entry=${PF_PLUGIN_ENTRY:-$plugin/$plugin}
login
call POST '' "{\"slug\":\"$plugin\"}"
expect 201 install
call POST "/$entry" '{"status":"active"}'
expect 200 activate
python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["status"]=="active"' "$result"
call GET "/$entry"
expect 200 'read installed plugin'
stop
start
login
call GET "/$entry"
expect 200 'installed plugin survives process restart'
python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["status"]=="active"' "$result"
call POST "/$entry" '{"status":"inactive"}'
expect 200 deactivate
call DELETE "/$entry"
expect 200 delete
stop
start
login
call GET "/$entry"
expect 404 'deleted plugin stays absent after process restart'
