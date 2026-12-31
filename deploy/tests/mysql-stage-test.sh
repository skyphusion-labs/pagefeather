#!/usr/bin/env bash
# #3748. Offline only. The direct staging path receives no cloud credential.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd -P)
T=$(mktemp -d "${TMPDIR:-/tmp}/mysql-stage.XXXXXX")
trap 'rm -rf "$T"' EXIT
umask 077
python3 -IB - "$T" <<'PY'
import json, secrets, sys
from pathlib import Path
t = Path(sys.argv[1])
data = dict(MYSQL_DIRECT_HOST='staged.mysql.database.azure.com', MYSQL_DIRECT_USER='synthetic_user',
            MYSQL_DIRECT_PASSWORD=secrets.token_hex(32), MYSQL_DIRECT_DATABASE='synthetic_database')
for name, value in [('good',data), ('extra',dict(data,MYSQL_DIRECT_PORT='3306')),
                    ('missing',dict(list(data.items())[:-1])), ('empty',dict(data,MYSQL_DIRECT_USER='   ')),
                    ('host',dict(data,MYSQL_DIRECT_HOST='127.0.0.1'))]:
    (t/name).write_text(json.dumps(value))
(t/'dup').write_text('{"MYSQL_DIRECT_DATABASE":"other",'+json.dumps(data)[1:])
PY
ln -s "$T/good" "$T/link"
cp "$T/good" "$T/public"; chmod 644 "$T/public"
mkfifo "$T/pipe"
for cmd in terraform curl wrangler; do
  printf '#!/bin/bash\ntouch "%s/called"\nexit 9\n' "$T" > "$T/$cmd"
  chmod 700 "$T/$cmd"
done
# #4438: a stand-in mysql client on PATH. It holds the fake server of the site_db tests.
admin_pw=$(python3 -IB -c 'import secrets; print(secrets.token_hex(24))')
mkdir "$T/db"
printf '{"dbs":[],"users":{"synthetic_user":{"max":30},"other":{"max":100}}}' > "$T/db/server.json"
printf '#!/bin/bash\nexport FAKE_MYSQL_STATE="%s"\n[ ! -e "%s/knobs" ] || . "%s/knobs"\nexec python3 -I "%s" "$@"\n' \
  "$T/db" "$T" "$T" "$ROOT/deploy/azure-mysql/tests/fake-mysql.py" > "$T/mysql"
for cmd in node bash; do
  printf '#!/bin/bash\nif [ -n "${AZ_MYSQL_ADMIN_USER+x}${AZ_MYSQL_ADMIN_PASSWORD+x}" ]; then touch "%s/leaked"; fi\nexec "%s" "$@"\n' "$T" "$(command -v "$cmd")" > "$T/$cmd"
done
chmod 700 "$T/mysql" "$T/node" "$T/bash"
run() {
  local input=$1; shift
  env -i PATH="$T:$PATH" AZ_MYSQL_HOST=staged.mysql.database.azure.com AZ_MYSQL_ADMIN_USER=pfadmin \
    AZ_MYSQL_ADMIN_PASSWORD="$admin_pw" NAME=test SITE_ORIGIN=https://test.example.workers.dev PLACEMENT=azure:eastus \
    MYSQL_TRANSPORT=direct VARIANT=a OC_KV_ID=00000000000000000000000000000001 \
    MYSQL_DIRECT_SECRETS_FILE="$T/$input" "$@" > "$T/out" 2> "$T/err"
}
bash_bin=$(command -v bash) # the entry itself gets the admin values; the stubs record a child that does
stage=("$bash_bin" "$ROOT/deploy/deploy.sh" --stage-mysql-direct)
refuse() {
  local rc=0
  run "$@" || rc=$?
  [ "$rc" = 2 ] && [ ! -s "$T/out" ] && [ ! -e "$T/called" ] || { cat "$T/err" >&2; echo "not refused: $*" >&2; exit 1; }
  if grep -Fq "$admin_pw" "$T/err"; then exit 1; fi
  if grep -Eq 'staged\.mysql\.database|synthetic_(user|database)|[[:xdigit:]]{64}' "$T/err"; then exit 1; fi
}
run good "${stage[@]}"
grep -qx 'MYSQL_TRANSPORT = "direct"' "$T/out"
grep -qx 'PAGE_CACHE_VERSIONS = "off"' "$T/out" # #4321
grep -qx 'workers_dev = false' "$T/out"
grep -qx 'preview_urls = false' "$T/out"
if grep -Eiq '(^|[^a-z0-9_])(routes?|custom_domains?)([^a-z0-9_]|$)' "$T/out"; then exit 1; fi
grep -qx 'crons = \[\]' "$T/out"
exposure=$(cd "$ROOT" && node --input-type=module -e 'import {DIRECT_EXPOSURE} from "./deploy/provision/mysql-transport.mjs"; console.log(DIRECT_EXPOSURE)')
[ -n "$exposure" ] && grep -Fqx "$exposure" "$T/err" || exit 1
if grep -Eq 'hyperdrive|MYSQL_DIRECT_|BOOT_SQL_PREFETCH|binding = "HYPERDRIVE"' "$T/out"; then exit 1; fi
python3 -IB - "$T" <<'PY'
import json,sys
from pathlib import Path
d=Path(sys.argv[1])
output=(d/'out').read_text()+(d/'err').read_text()
assert all(value not in output for value in json.loads((d/'good').read_text()).values())
PY
refuse good "$bash_bin" "$ROOT/deploy/deploy.sh"
refuse good MYSQL_TRANSPORT=hyperdrive "$bash_bin" "$ROOT/deploy/deploy.sh"
refuse good "$bash_bin" "$ROOT/deploy/deploy.sh" --stage-mysql-direct --yes
for bad in extra dup missing empty host public link pipe; do refuse "$bad" "${stage[@]}"; done
for bad in VARIANT=b-do A_CLIENT=mysql2 MYSQL_TRANSPORT= MYSQL_TRANSPORT=other MYSQL_TRANSPORT=hyperdrive \
    BOOT_SQL_PREFETCH=on MYSQL_PORT=3306 MYSQL_HOST=x HYPERDRIVE_ID=x HYPERDRIVE=x MYSQL_DIRECT_HOST=x MYSQL_DIRECT_UNKNOWN=x; do
  refuse good "$bad" "${stage[@]}"
done
# #4438, rule C17. 30 (site) + 100 (other) + 10 (admin reserve) = 140.
limit() { printf '{"dbs":[],"users":{"synthetic_user":{"max":%s},"other":{"max":100}}}' "$1" > "$T/db/server.json"; }
knobs() { printf 'export %s\n' "$@" > "$T/knobs"; }
knobs FAKE_MAX_CONNECTIONS=140
run good "${stage[@]}"
grep -qx 'MYSQL_TRANSPORT = "direct"' "$T/out"
grep -Fq 'assumed Worker isolates: 1.' "$T/err"
grep -Fq 'needs 2 connections and its user limit is 30. All user limits plus the admin reserve of 10: 140 of max_connections 140.' "$T/err"
grep -Fq 'The upload by hand is not checked again' "$T/err"
if grep -Fq "$admin_pw" "$T/out" "$T/err"; then exit 1; fi
if grep -Fq "$admin_pw" "$T/db/calls.log"; then exit 1; fi
knobs FAKE_MAX_CONNECTIONS=139
refuse good "${stage[@]}"
grep -Fq 'mysql_budget_refused: the user limits plus the admin reserve are above max_connections.' "$T/err"
knobs FAKE_MAX_CONNECTIONS=171
limit 1
refuse good "${stage[@]}"
grep -Fq 'mysql_budget_refused: the site user limit is below what the site needs.' "$T/err"
limit 2
run good "${stage[@]}"
limit 0
refuse good "${stage[@]}"
grep -Fq 'the site user has no connection limit' "$T/err"
limit 30
knobs 'FAKE_ACCOUNTS=freeuser@%:0'
refuse good "${stage[@]}"
grep -Fq "'freeuser'@'%'" "$T/err"
for knob in FAKE_MAX_CONNECTIONS=lots FAKE_ROWS_SHORT=1 FAKE_FAIL_ON=account_locked; do
  knobs "$knob"
  refuse good "${stage[@]}"
done
rm "$T/knobs"
refuse good AZ_MYSQL_ADMIN_PASSWORD= "${stage[@]}"
grep -Fq 'must be set' "$T/err"
[ ! -e "$T/leaked" ] || { echo 'the admin values reached a child other than the limits read' >&2; exit 1; }
rm "$T/node" "$T/bash"
# An ordinary deploy must reject the stage flag before looking for credentials.
rc=0
env -i PATH="$T:$PATH" VARIANT=a bash "$ROOT/deploy/deploy.sh" --stage-mysql-direct >"$T/out" 2>"$T/err" || rc=$?
[ "$rc" = 2 ] && [ ! -s "$T/out" ] && grep -q 'requires MYSQL_TRANSPORT=direct' "$T/err" || exit 1
refuse public "${stage[@]}"
grep -q 'mode 0600' "$T/err"
refuse dup "${stage[@]}"
grep -q 'exactly four' "$T/err"
refuse host "${stage[@]}"
grep -q 'Azure MySQL hostname' "$T/err"
refuse good RENDER_WFP=1 "${stage[@]}"
# #4321: the pair is refused, with its own message; off is accepted.
refuse good PAGE_CACHE_VERSIONS=on "${stage[@]}"
grep -q 'cannot use PAGE_CACHE_VERSIONS' "$T/err"
run good PAGE_CACHE_VERSIONS=off "${stage[@]}"
cp "$T/good" "$T/private"
ln "$T/private" "$T/hard"
refuse hard "${stage[@]}"
grep -q 'single link' "$T/err"

# Run the unmodified deploy entry point against local stubs. The API, apply
# and upload record their order. No real provider, build or Terraform script
# is available in this checkout.
D="$T/fixture"
mkdir -p "$D/deploy/lib" "$D/deploy/provision" "$D/deploy/wfp" "$D/runtime/node_modules"
cp "$ROOT/deploy/deploy.sh" "$D/deploy/"
cp "$ROOT/deploy/lib/mysql-transport.sh" "$ROOT/deploy/lib/mysql-stage.mjs" "$ROOT/deploy/lib/file-lock.sh" "$D/deploy/lib/"
cp "$ROOT/deploy/provision/mysql-endpoint.mjs" "$ROOT/deploy/provision/mysql-transport.mjs" "$ROOT/deploy/provision/is-main.mjs" "$D/deploy/provision/"
for path in a-settings boot-sql-prefetch conformance db-clock-tick deploy-upload deploy-url fault-inject \
    install object-time observability page-cache-ttl pdf-invoice render-conf tf-backend \
    lib/apply-retry lib/child-env lib/cron-schedules lib/cron-version lib/custom-domain lib/media-guard \
    lib/name-guard lib/pack-store lib/plan-check lib/provider lib/recorded-inputs lib/wp-cli-endpoint; do
  : > "$D/deploy/$path.sh"
done
: > "$D/runtime/engine.sh"
: > "$D/runtime/wrangler.toml"
: > "$D/deploy/wfp/remote_assets_check.py"
for fn in site_name_check child_env_init custom_domain_prepare wp_cli_endpoint_check provider_from_host \
    managed_mysql_prepare a_settings_check a_remote_pack_defaults pack_store_check fault_check db_clock_tick_check \
    boot_sql_prefetch_check page_cache_ttl_check page_cache_zone_ttl_check conformance_check pdf_invoice_check object_time_vars obs_check \
    placement_from_host placement_check engine_resolve plan_check_a backend tf_init new_site_worker_guard \
    recorded_deploy_inputs sql_mode_live deploy_inputs_value inputs_check media_guard terraform nosecrets engine_recycle_mib \
    purge_budget_decide render_conf engine_build_check; do
  printf '%s() { :; }\n' "$fn" >> "$D/deploy/lib/site-name.sh"
done
cat >> "$D/deploy/lib/site-name.sh" <<'STUB'
PHP_ENGINE_RESOLVED=lean
apply_with_retry() { echo apply >> "$ROOT/events"; }
deploy_code_and_secrets() { echo upload >> "$ROOT/events"; exit 0; }
cf_curl() {
  local id=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee success=true percent=100
  case "${!#}" in
    */settings) [ "$7" = '%{http_code}' ] || return 1 ;;
    *) [ "$5" = '\n%{http_code}' ] || return 1 ;;
  esac
  if [ "$SCENARIO" = changed ] && grep -qx apply "$ROOT/events"; then id=bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee; fi
  case "${!#}" in
    */settings)
      echo settings >> "$ROOT/events"
      case "$SCENARIO" in
        absent) printf '404' ;;
        forbidden) printf '403' ;;
        timeout) return 28 ;;
        *) printf '200' ;;
      esac ;;
    */deployments)
      echo deployments >> "$ROOT/events"
      case "$SCENARIO" in
        unavailable) printf 'private-provider-message\n500'; return ;;
        malformed) printf 'private-provider-message\n200'; return ;;
        rejected) success=false ;;
        split) percent=50 ;;
      esac
      printf '{"success":%s,"result":{"deployments":[{"created_on":"2026-01-01","versions":[]},{"created_on":"2026-12-01","versions":[{"percentage":%s,"version_id":"%s"}]}]}}\n200' "$success" "$percent" "$id" ;;
    */versions/"$id")
      echo bindings >> "$ROOT/events"
      case "$SCENARIO" in
        second-error) if grep -qx apply "$ROOT/events"; then printf 'private-provider-message\n403'; return; fi ;;
        extra) bindings='{"name":"REPORTING","type":"hyperdrive"},'"$bindings" ;;
        duplicate) bindings="$bindings,$bindings" ;;
        direct) bindings='{"name":"MYSQL_TRANSPORT","type":"plain_text","text":"direct"},{"name":"MYSQL_DIRECT_HOST","type":"secret_text"},{"name":"MYSQL_DIRECT_USER","type":"secret_text"},{"name":"MYSQL_DIRECT_DATABASE","type":"secret_text"},{"name":"MYSQL_DIRECT_PASSWORD","type":"secret_text"}' ;;
        selector) bindings="$bindings,"'{"name":"MYSQL_TRANSPORT","type":"plain_text","text":"direct"}' ;;
        mixed) bindings="$bindings,"'{"name":"MYSQL_DIRECT_HOST","type":"secret_text"}' ;;
        other) bindings='' ;;
      esac
      printf '{"success":true,"result":{"resources":{"bindings":[%s]}}}\n200' "$bindings"
      if [ "$SCENARIO" = interrupted ]; then return 28; fi ;;
    *) return 1 ;;
  esac
}
STUB
deploy_case() {
  local scenario=$1 expected=$2 events=$3 message=$4 rc=0
  : > "$D/events"
  env -i PATH="$T:$PATH" SCENARIO="$scenario" NAME=test VARIANT=a ACCOUNT_ID=test OPCACHE_A=1 \
    SITE_ORIGIN=https://test.example.workers.dev MYSQL_HOST=db.example.invalid MYSQL_PASSWORD=synthetic \
    CLOUDFLARE_API_TOKEN=synthetic bindings='{"name":"HYPERDRIVE","type":"hyperdrive"}' \
    bash "$D/deploy/deploy.sh" >"$T/out" 2>"$T/err" || rc=$?
  if [ "$rc" != "$expected" ] || [ "$(paste -sd ' ' "$D/events")" != "$events" ] ||
       { [ -n "$message" ] && ! grep -Fq "$message" "$T/err"; } || grep -q private-provider-message "$T/out" "$T/err" || [ -e "$T/called" ]; then
    cat "$D/events" >&2
    echo "unexpected deployment path for $scenario (exit $rc)" >&2
    exit 1
  fi
}
reads='settings deployments bindings'
deploy_case same 0 "$reads apply $reads upload" ''
deploy_case extra 0 "$reads apply $reads upload" ''
deploy_case absent 0 'settings apply settings upload' ''
deploy_case changed 2 "$reads apply $reads" 'serving version changed'
deploy_case forbidden 2 settings 'HTTP 403'
deploy_case timeout 2 settings 'timed out'
deploy_case unavailable 2 'settings deployments' 'HTTP 500'
deploy_case malformed 2 'settings deployments' 'invalid JSON'
deploy_case rejected 2 'settings deployments' 'API rejected'
deploy_case split 2 'settings deployments' 'single version at 100%'
deploy_case interrupted 2 "$reads" 'timed out'
deploy_case duplicate 2 "$reads" 'requires exactly one binding named HYPERDRIVE'
deploy_case direct 2 "$reads" 'requires exactly one binding named HYPERDRIVE'
deploy_case selector 2 "$reads" 'requires exactly one binding named HYPERDRIVE'
deploy_case mixed 2 "$reads" 'requires exactly one binding named HYPERDRIVE'
deploy_case other 2 "$reads" 'requires exactly one binding named HYPERDRIVE'
deploy_case second-error 2 "$reads apply $reads" 'HTTP 403'
echo 'Direct staging and serving-version guards passed'
