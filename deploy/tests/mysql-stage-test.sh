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
run() {
  local input=$1; shift
  env -i PATH="$T:$PATH" NAME=test SITE_ORIGIN=https://test.example.workers.dev PLACEMENT=azure:eastus \
    MYSQL_TRANSPORT=direct VARIANT=a OC_KV_ID=00000000000000000000000000000001 \
    MYSQL_DIRECT_SECRETS_FILE="$T/$input" "$@" > "$T/out" 2> "$T/err"
}
stage=(bash "$ROOT/deploy/deploy.sh" --stage-mysql-direct)
refuse() {
  local rc=0
  run "$@" || rc=$?
  [ "$rc" = 2 ] && [ ! -s "$T/out" ] && [ ! -e "$T/called" ] || exit 1
}
run good "${stage[@]}"
grep -qx 'MYSQL_TRANSPORT = "direct"' "$T/out"
grep -qx 'workers_dev = false' "$T/out"
grep -qx 'preview_urls = false' "$T/out"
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
refuse good bash "$ROOT/deploy/deploy.sh"
refuse good bash "$ROOT/deploy/deploy.sh" --stage-mysql-direct --yes
for bad in extra dup missing empty host public link pipe; do refuse "$bad" "${stage[@]}"; done
for bad in VARIANT=b-do A_CLIENT=mysql2 MYSQL_TRANSPORT= MYSQL_TRANSPORT=other MYSQL_TRANSPORT=hyperdrive \
    BOOT_SQL_PREFETCH=on MYSQL_PORT=3306 MYSQL_HOST=x HYPERDRIVE_ID=x HYPERDRIVE=x MYSQL_DIRECT_HOST=x MYSQL_DIRECT_UNKNOWN=x; do
  refuse good "$bad" "${stage[@]}"
done
# A stale or mixed version may not be overwritten by the normal deployment.
. "$ROOT/deploy/lib/mysql-transport.sh"
CF_API=https://example.invalid ACCOUNT_ID=test NAME=test
id=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
cf_curl() {
  case "${!#}" in
    */settings) echo "$fake_status" ;;
    */deployments) printf '{"success":true,"result":{"deployments":[{"created_on":"2026-12-01","versions":[{"percentage":%s,"version_id":"%s"}]}]}}' "$percent" "$id" ;;
    */versions/"$id") printf '{"success":true,"result":{"resources":{"bindings":[%s]}}}' "$bindings" ;;
    *) return 1 ;;
  esac
}
fake_status=404
[ "$(mysql_hyperdrive_version)" = absent ]
fake_status=200 percent=100
hd='{"name":"HYPERDRIVE","type":"hyperdrive"}'
bindings=$hd
[ "$(mysql_hyperdrive_version)" = "$id" ]
for bindings in '' "$hd,$hd" "$hd,"'{"name":"MYSQL_DIRECT_USER","type":"secret_text"}' \
  "$hd,"'{"name":"MYSQL_TRANSPORT","type":"plain_text","text":"direct"}'; do
  if mysql_hyperdrive_version; then exit 1; fi
done
bindings=$hd percent=50
if mysql_hyperdrive_version; then exit 1; fi
fake_status=403
if mysql_hyperdrive_version; then exit 1; fi
echo 'Direct staging and serving-version guards passed'
