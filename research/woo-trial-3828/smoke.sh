#!/usr/bin/env bash
# Local boot check of the staged store, in CI. No Cloudflare account and no secret: the keys below are random
# and live for this run only. It proves the staged build boots, installs, activates and answers the trial's
# own routes. It does not prove a checkout, the sink, or any hosted behavior.
#
#   smoke.sh <built staged tree> <name prefix>
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
[ $# = 2 ] || { echo "usage: smoke.sh <tree> <name prefix>" >&2; exit 2; }
ROOT=$(cd "$1" && pwd)
PREFIX=$2
cd "$ROOT/runtime"
HOST=$PREFIX-smoke.example.workers.dev
ORIGIN=https://$HOST
RUN=0123456789abcdef
SPIKE=$(openssl rand -hex 32); LOAD=$(openssl rand -hex 32); WOO=$(openssl rand -hex 32)
python3 -I - "$HERE" "$ORIGIN" "$PREFIX" <<'PY'
import glob, sys
from pathlib import Path
here, origin, prefix = sys.argv[1:4]
sys.path.insert(0, here)
import stores
prefix = stores.name_prefix(prefix)
template, = glob.glob('wrangler.deploy.*.toml')
Path('wrangler.smoke.toml').write_text(stores.store_config(
    Path(template).read_text(), prefix + 'smoke', origin, 'https://%ssink.example.workers.dev' % prefix, False))
PY
printf 'SPIKE_TOKEN=%s\nLOAD_KEY=%s\nWOO_KEY=%s\nWP_SALT=%s\n' "$SPIKE" "$LOAD" "$WOO" "$(openssl rand -hex 32)" > .dev.vars
"$ROOT/deploy/wr" dev --config wrangler.smoke.toml --local-protocol https --host "$HOST" --port 8787 > "$ROOT/smoke.log" 2>&1 &
DEV=$!
trap 'kill $DEV 2>/dev/null || true; tail -60 "$ROOT/smoke.log"' EXIT
for _ in $(seq 1 120); do curl -q -sk -o /dev/null https://127.0.0.1:8787/ && break; kill -0 $DEV; sleep 2; done

# call <name> <expected status> <curl arguments...>. The body is left in $BODY.
BODY=$(mktemp)
call() {
  local name=$1 want=$2 got; shift 2
  got=$(curl -q -sk -m 300 -o "$BODY" -w '%{http_code}' "$@") || got=000
  echo "$name: $got"
  [ "$got" = "$want" ] || { echo "FAIL $name: want $want"; head -c 600 "$BODY"; echo; return 1; }
}
U=https://127.0.0.1:8787
ADMIN=(-H "Authorization: Bearer $SPIKE")
call 'public page is hidden' 404 "$U/"
call 'packs are hidden' 404 "$U/_pf/x"
call 'install without the token' 404 -X POST "$U/_install"
call 'install' 200 -X POST -H "x-spike-token: $SPIKE" -H "x-admin-password: $(openssl rand -hex 24)" "$U/_install"
call 'activate' 200 -X POST -H "x-spike-token: $SPIKE" "$U/_activate?plugin=woocommerce/woocommerce.php"
grep -q '\\"active\\":true' "$BODY"; grep -q '\\"installed\\":true' "$BODY"
call 'identity' 200 -X POST "${ADMIN[@]}" "$U/identity/primary"; first=$(cat "$BODY")
call 'control start' 200 -X POST "${ADMIN[@]}" -H 'content-type: application/json' -d '{"stock":2,"mode":"plain"}' "$U/wp-json/pf-woo/v1/run/$RUN"
call 'control snapshot' 200 "${ADMIN[@]}" "$U/wp-json/pf-woo/v1/run/$RUN"
python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1])); assert s["stock"]==2 and s["sku"]>0 and s["jobs"], "bad snapshot"' "$BODY"
call 'cart' 200 -H "Authorization: Bearer $LOAD" "$U/wp-json/wc/store/v1/cart"
call 'restart' 200 -X POST "${ADMIN[@]}" "$U/restart/primary"
call 'identity after restart' 200 -X POST "${ADMIN[@]}" "$U/identity/primary"
[ "$first" != "$(cat "$BODY")" ] || { echo 'FAIL: the object did not restart'; exit 1; }
call 'schedule bytes' 200 -X POST "${ADMIN[@]}" "$U/schedule-bytes/primary"
python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1])); assert s["truncated"] is False and isinstance(s["rows"], list), "bad report"' "$BODY"
call 'email diagnostics' 200 -X POST "${ADMIN[@]}" "$U/diagnostics/email"
echo 'smoke: ok'
