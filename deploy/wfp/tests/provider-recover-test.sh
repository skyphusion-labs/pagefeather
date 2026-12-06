#!/bin/bash
# #1794: a plain `site update` keeps the provider settings of a kind a site made through the ONBOARD_ENV adopt path.
# Cause (psi1205 path 1): site add stopped under set -e at the bindings check (#1787) BEFORE it recorded the settings, so
# the site had no record and its first update derived no provider and was refused ("would DROP HYPERDRIVE_SQL_MODE").
# Two fixes, both held here:
#   1. site add records the settings before every later step that can stop it (order in deploy/wfp/site).
#   2. a_provider_recover: a site with no provider on its record gets it from the host of the Hyperdrive config the
#      workspace records, through the one host table, so a plain update keeps HYPERDRIVE_SQL_MODE and OBJECT_CACHE_VERSIONS=0.
# Offline. api() is a stub; node asks the real provider table.
#   bash deploy/wfp/tests/provider-recover-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); WFP=$(cd "$HERE/.." && pwd); ROOT=$(cd "$WFP/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
PS_MODE=ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION
ID=0123456789abcdef0123456789abcdef
export WFP ROOT
. "$WFP/kind-a.sh"
. "$ROOT/deploy/lib/provider.sh"
HOST=aws-us-east-1-1.connect.psdb.cloud
API_MODE=ok
api() {
  case "$API_MODE" in
    ok) printf '{"result":{"name":"x","origin":{"scheme":"mysql","host":"%s","database":"d","user":"u"}}}\n200' "$HOST" ;;
    http) printf 'no\n500' ;;
    fail) return 1 ;;
  esac
}
# run <env assignments...>: the update's state after a_provider_recover then provider_apply, as one line
run() {
  ( unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE OBJECT_CACHE_VERSIONS DROP_SETTINGS
    SITE_KIND=a; REC_HD_ID=$ID
    for a in "$@"; do export "$a"; done
    a_provider_recover >/dev/null 2>&1; rrc=$?
    provider_apply a >/dev/null 2>&1; prc=$?
    echo "recover=$rrc apply=$prc prov=${HYPERDRIVE_PROVIDER:-} mode=${HYPERDRIVE_SQL_MODE:-} ocv=${OBJECT_CACHE_VERSIONS:-}" )
}

echo "1. a record with no provider: the provider comes from the recorded config's host"
r=$(run); ok "a PlanetScale host derives provider, mode and OCV=0 ($r)" "$([ "$r" = "recover=0 apply=0 prov=planetscale mode=$PS_MODE ocv=0" ] && echo 1 || echo 0)"
HOST=db.example.org; r=$(run); ok "a host with no known provider derives nothing, no error ($r)" "$([ "$r" = "recover=0 apply=0 prov= mode= ocv=" ] && echo 1 || echo 0)"
HOST=aws-us-east-1-1.connect.psdb.cloud
API_MODE=http; r=$(run); ok "a config that does not read derives nothing (the dropcheck then refuses) ($r)" "$([ "$r" = "recover=0 apply=0 prov= mode= ocv=" ] && echo 1 || echo 0)"
API_MODE=fail; r=$(run); ok "an api failure derives nothing ($r)" "$([ "$r" = "recover=0 apply=0 prov= mode= ocv=" ] && echo 1 || echo 0)"
API_MODE=ok

echo "2. what must NOT change"
r=$(run HYPERDRIVE_PROVIDER=azure); ok "a provider already set (this run or the record) is kept, not re-derived ($r)" "$(printf '%s' "$r" | grep -q 'prov=azure ' && echo 1 || echo 0)"
r=$(run DROP_SETTINGS=HYPERDRIVE_PROVIDER); ok "DROP_SETTINGS=HYPERDRIVE_PROVIDER is a drop on purpose: nothing derived ($r)" "$(printf '%s' "$r" | grep -q 'prov= ' && echo 1 || echo 0)"
r=$(run "DROP_SETTINGS=PHP_INI,HYPERDRIVE_PROVIDER"); ok "...also in a list ($r)" "$(printf '%s' "$r" | grep -q 'prov= ' && echo 1 || echo 0)"
r=$(run DROP_SETTINGS=HYPERDRIVE_SQL_MODE); ok "dropping another setting still derives the provider ($r)" "$(printf '%s' "$r" | grep -q 'prov=planetscale' && echo 1 || echo 0)"
r=$( ( unset HYPERDRIVE_PROVIDER; SITE_KIND=b-dosql; REC_HD_ID=$ID; a_provider_recover >/dev/null 2>&1; echo "prov=${HYPERDRIVE_PROVIDER:-}" ) ); ok "a b-dosql site derives nothing ($r)" "$([ "$r" = "prov=" ] && echo 1 || echo 0)"
r=$(run REC_HD_ID=zz); ok "a recorded id that is not 32 hex is never fetched: nothing derived ($r)" "$(printf '%s' "$r" | grep -q 'prov= ' && echo 1 || echo 0)"

echo "3. wiring: where the two fixes sit in deploy/wfp/site"
S="$WFP/site"
l_rec=$(grep -n 'record_settings "$(media_bucket "$s")"' "$S" | head -1 | cut -d: -f1)
l_bind=$(grep -n 'bindings.py" "$(bindings_site_arg' "$S" | head -1 | cut -d: -f1)
l_roll=$(grep -n 'write_rollback_artifact "$(media_bucket' "$S" | head -1 | cut -d: -f1)
ok "site add records the settings before the bindings check ($l_rec < $l_bind)" "$([ -n "$l_rec" ] && [ -n "$l_bind" ] && [ "$l_rec" -lt "$l_bind" ] && echo 1 || echo 0)"
ok "site add records the settings before the rollback artifact ($l_rec < $l_roll)" "$([ -n "$l_rec" ] && [ -n "$l_roll" ] && [ "$l_rec" -lt "$l_roll" ] && echo 1 || echo 0)"
ok "site add records the settings once" "$([ "$(grep -c 'record_settings "$(media_bucket "$s")"' "$S")" = 1 ] && echo 1 || echo 0)"
l_rcv=$(grep -n '^  a_provider_recover ||' "$S" | head -1 | cut -d: -f1)
l_app=$(grep -n '^  provider_apply "\$SITE_KIND"' "$S" | head -1 | cut -d: -f1)
l_keep=$(grep -n 'keep_settings "\$bucket"' "$S" | head -1 | cut -d: -f1)
ok "update derives the provider after keep_settings and before provider_apply ($l_keep < $l_rcv < $l_app)" "$([ -n "$l_rcv" ] && [ -n "$l_app" ] && [ -n "$l_keep" ] && [ "$l_keep" -lt "$l_rcv" ] && [ "$l_rcv" -lt "$l_app" ] && echo 1 || echo 0)"

[ "$fails" = 0 ] && echo "provider-recover-test: all ok" || { echo "provider-recover-test: $fails failed"; exit 1; }
