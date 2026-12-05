#!/usr/bin/env bash
# #1766: deploy/deploy.sh VARIANT=a derives HYPERDRIVE_PROVIDER from MYSQL_HOST (the one host table, provider-caps.mjs) and
# PLACEMENT from a PlanetScale direct host (the region table, deploy/onboard/derive.mjs), and says what it derived. An explicit
# value wins; a provider that disagrees with the host is refused; a placement that cannot be derived stays required with
# today's message. Runs the REAL deploy.sh behind the fence (deploy/tests/lib.sh); only the two table CLIs reach the real node,
# so a case that gets past its checks stops at the first real step (a stub, exit 97) and a refusal is exit 2.
#   bash deploy/tests/derive-doors-test.sh
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/derive-doors-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
# shellcheck source=SCRIPTDIR/lib.sh
. "$ROOT/deploy/tests/lib.sh"
FENCE="$T/fence"; fence_dir "$FENCE"
REAL_NODE=$(command -v node)
# The fenced node: the two table CLIs run for real, anything else is the fence (exit 97).
cat > "$FENCE/node" <<SH
#!/bin/sh
case "\$1" in
  */deploy/provision/provider-caps-cli.mjs|*/deploy/onboard/derive-cli.mjs) exec "$REAL_NODE" "\$@" ;;
esac
echo "STUB node called: a refusal did not fire" >&2
exit 97
SH
chmod +x "$FENCE/node"
PS_MODE=ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION
dep() { # dep <VAR=value...>: the real deploy.sh, variant a, behind the fence. Sets OUT and RC.
  OUT=$(env -i PATH="$FENCE:$PATH" HOME="$HOME" PHP_ENGINE=npm NAME="$REFUSE_NAME" ACCOUNT_ID=0123456789abcdef0123456789abcdef CLOUDFLARE_API_TOKEN=fake \
    VARIANT=a MYSQL_USER=u MYSQL_PASSWORD=pw MYSQL_DATABASE=d "$@" bash "$ROOT/deploy/deploy.sh" 2>&1); RC=$?
}
has() { grep -qF -- "$1" <<<"$OUT" && echo 1 || echo 0; }
past() { [ "$RC" != 2 ] && ! grep -q "refused\|needs PLACEMENT\|disagrees" <<<"$OUT" && echo 1 || echo 0; } # got past every check

echo "1. a PlanetScale host: provider, mode, versions flag and placement with nothing typed"
dep MYSQL_HOST=us-east.connect.psdb.cloud
ok "the run gets past the checks to the fence (rc $RC)" "$(past)"
ok "HYPERDRIVE_PROVIDER=planetscale is derived and printed" "$(has 'derived: HYPERDRIVE_PROVIDER=planetscale')"
ok "the provider's sql_mode follows ($PS_MODE)" "$(has "HYPERDRIVE_SQL_MODE=$PS_MODE")"
ok "OBJECT_CACHE_VERSIONS=0 follows" "$(has 'OBJECT_CACHE_VERSIONS=0')"
ok "PLACEMENT=aws:us-east-1 is derived and printed" "$(has 'derived: PLACEMENT=aws:us-east-1')"
dep MYSQL_HOST=GCP-US-CENTRAL1.connect.psdb.cloud.
ok "the host is normalised (case, trailing dot): PLACEMENT=gcp:us-central1" "$(has 'derived: PLACEMENT=gcp:us-central1')"

echo "2. an explicit value wins"
dep MYSQL_HOST=us-east.connect.psdb.cloud PLACEMENT=aws:eu-west-1
ok "an explicit PLACEMENT is kept and not announced as derived (rc $RC)" "$([ "$(has 'derived: PLACEMENT')" = 0 ] && [ "$(past)" = 1 ] && echo 1 || echo 0)"
dep MYSQL_HOST=us-east.connect.psdb.cloud HYPERDRIVE_PROVIDER=planetscale
ok "an explicit provider that agrees is kept and not announced as derived (rc $RC)" "$([ "$(has 'derived: HYPERDRIVE_PROVIDER')" = 0 ] && [ "$(has "HYPERDRIVE_SQL_MODE=$PS_MODE")" = 1 ] && echo 1 || echo 0)"
dep MYSQL_HOST=us-east.connect.psdb.cloud HYPERDRIVE_SQL_MODE=NO_ZERO_DATE
ok "an explicit sql_mode is kept (the provider's mode is not written over it)" "$([ "$(has "HYPERDRIVE_SQL_MODE=$PS_MODE")" = 0 ] && [ "$(has 'derived: HYPERDRIVE_PROVIDER=planetscale')" = 1 ] && echo 1 || echo 0)"

echo "3. a provider that disagrees with the host is refused (exit 2, before any step)"
dep MYSQL_HOST=us-east.connect.psdb.cloud HYPERDRIVE_PROVIDER=azure
ok "azure on a PlanetScale host: refused (rc $RC)" "$([ "$RC" = 2 ] && [ "$(has 'disagrees')" = 1 ] && echo 1 || echo 0)"
dep MYSQL_HOST=db.example.com HYPERDRIVE_PROVIDER=planetscale PLACEMENT=aws:us-east-1
ok "planetscale on a host that is not one: refused (rc $RC)" "$([ "$RC" = 2 ] && [ "$(has 'disagrees')" = 1 ] && echo 1 || echo 0)"

echo "4. nothing derivable: the placement stays required, with today's message"
dep MYSQL_HOST=db.example.com
ok "a plain host and no PLACEMENT: refused with the existing message (rc $RC)" "$([ "$RC" = 2 ] && [ "$(has 'approach A needs PLACEMENT for an external MySQL')" = 1 ] && [ "$(has 'derived:')" = 0 ] && echo 1 || echo 0)"
dep MYSQL_HOST=aws.connect.psdb.cloud
ok "the anycast host (no region): refused, with the reason (rc $RC)" "$([ "$RC" = 2 ] && [ "$(has 'approach A needs PLACEMENT')" = 1 ] && [ "$(has 'not in the placement table')" = 1 ] && echo 1 || echo 0)"
dep MYSQL_HOST=mars-1.connect.psdb.cloud
ok "a PlanetScale region not in the table: refused, with the reason (rc $RC)" "$([ "$RC" = 2 ] && [ "$(has 'approach A needs PLACEMENT')" = 1 ] && [ "$(has 'not in the placement table')" = 1 ] && echo 1 || echo 0)"
dep MYSQL_HOST=us-east.connect.psdb.cloud.example.com
ok "a look-alike host derives nothing: provider and placement refused as for a plain host (rc $RC)" "$([ "$RC" = 2 ] && [ "$(has 'derived:')" = 0 ] && echo 1 || echo 0)"
dep MYSQL_HOST=db.example.com PLACEMENT=aws:us-east-1
ok "a plain host with an explicit PLACEMENT is untouched: no provider derived, no sql_mode written (rc $RC)" "$([ "$(has 'derived:')" = 0 ] && [ "$(has HYPERDRIVE_SQL_MODE)" = 0 ] && [ "$(past)" = 1 ] && echo 1 || echo 0)"

echo "5. other variants are untouched"
OUT=$(env -i PATH="$FENCE:$PATH" HOME="$HOME" PHP_ENGINE=npm NAME="$REFUSE_NAME" ACCOUNT_ID=0123456789abcdef0123456789abcdef CLOUDFLARE_API_TOKEN=fake VARIANT=b-dosql MYSQL_HOST=us-east.connect.psdb.cloud bash "$ROOT/deploy/deploy.sh" 2>&1)
ok "b-dosql with a MYSQL_HOST derives nothing" "$([ "$(has 'derived:')" = 0 ] && echo 1 || echo 0)"

[ "$fails" = 0 ] && echo "derive-doors-test: all ok" || { echo "derive-doors-test: $fails failed"; exit 1; }
