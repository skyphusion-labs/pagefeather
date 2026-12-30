#!/usr/bin/env bash
# #1987: ONE function, need_account in deploy/wfp/lib.sh, resolves the account for up.sh, down.sh, site and every other caller:
# BOTH ACCOUNT_ID and CLOUDFLARE_ACCOUNT_ID set and different stops (exit 2, both printed); else the one that is set, else the token's only account (derive-cli.mjs, #1745);
# several accounts stop and list them (exit 2); none of the three stops with exit 2 (no default). A caller's CLOUDFLARE_ACCOUNT_ID
# is never blanked. The PlanetScale service token is not in the derivation child's environment (#1749).
# Offline: the real up.sh, down.sh and lib.sh, the real derive-cli.mjs against fake-accounts-list.py. Then every mutant of lib.sh must go RED.
#   bash deploy/wfp/tests/account-resolve-test.sh
set -uo pipefail
MU=0; [ "${1:-}" != --mutants ] || MU=1; nm=0   # #5050: the mutants run only with --mutants, which CI passes
HERE=$(cd "$(dirname "$0")" && pwd -P)
ROOT=$(cd "$HERE/../../.." && pwd -P)
T=$(mktemp -d "${TMPDIR:-/tmp}/account-resolve-test.XXXXXX")
trap 'kill $apid 2>/dev/null; wait $apid 2>/dev/null; rm -rf "$T"' EXIT
python3 -I "$HERE/fake-accounts-list.py" "$T/aport" "$T/accts.json" & apid=$!
echo '[]' > "$T/accts.json"
for _ in $(seq 1 50); do [ -s "$T/aport" ] && break; sleep 0.1; done
A1=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; A2=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; CF=cccccccccccccccccccccccccccccccc
REAL_NODE=$(command -v node)
mkdir -p "$T/bin"
cat > "$T/bin/node" <<SH
#!/bin/sh
echo "tokenenv=\$(env | grep -c '^PLANETSCALE_SERVICE_TOKEN')" >> "$T/node.log"
exec "$REAL_NODE" "\$@"
SH
chmod +x "$T/bin/node"
# A clean environment for every probe: only what the case names.
# #2634: HOME is this test's own, so the terraform plugin cache the shared stack init fills is not one other scripts fill too.
mkdir -p "$T/home"
base() { env -i PATH="$T/bin:$PATH" HOME="$T/home" DERIVE_CF_API="http://127.0.0.1:$(cat "$T/aport")" "$@"; }
# probe <root> <VAR=value...>: lib.sh sourced, need_account called, the result printed as one line. Sets OUT and RC.
probe() {
  local r=$1; shift
  OUT=$(base "$@" bash -c '. "$0/deploy/wfp/lib.sh"; need_account; echo "RESULT acct=${ACCOUNT_ID:-} cf=${CLOUDFLARE_ACCOUNT_ID-UNSET} tf=${TF_VAR_account_id:-} api=$API"' "$r" 2>&1); RC=$?
}
FAILS=0; NAMES=""
ck() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; FAILS=$((FAILS+1)); NAMES="$NAMES|$1"; fi; }
has() { grep -qF -- "$1" <<<"$OUT" && echo 1 || echo 0; }
cases() {  # cases <root>: every check against the lib.sh and entry points under <root>
  local r=$1
  echo "[{\"id\":\"$A1\",\"name\":\"One\"}]" > "$T/accts.json"
  # 1. the documented path: only CLOUDFLARE_ACCOUNT_ID, run through the REAL up.sh and down.sh. Past need_account the next line stops on the missing API token.
  for s in up down; do
    OUT=$(base CLOUDFLARE_ACCOUNT_ID=$CF bash "$r/deploy/wfp/$s.sh" 2>&1); RC=$?
    ck "$s.sh with only CLOUDFLARE_ACCOUNT_ID gets past need_account (stops at the API token, not at ACCOUNT_ID)" "$([ "$(has 'CLOUDFLARE_API_TOKEN')" = 1 ] && [ "$(has 'set ACCOUNT_ID')" = 0 ] && echo 1 || echo 0)"
  done
  probe "$r" CLOUDFLARE_ACCOUNT_ID=$CF
  ck "only CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID, the export and TF_VAR_account_id all carry it, and the API base names it" "$([ $RC = 0 ] && [ "$(has "acct=$CF cf=$CF tf=$CF")" = 1 ] && [ "$(has "accounts/$CF")" = 1 ] && echo 1 || echo 0)"
  probe "$r" ACCOUNT_ID=$A2 CLOUDFLARE_ACCOUNT_ID=$CF
  ck "ACCOUNT_ID and CLOUDFLARE_ACCOUNT_ID both set and DIFFERENT: exit 2, both ids printed, no result" "$([ $RC = 2 ] && [ "$(has "$A2")" = 1 ] && [ "$(has "$CF")" = 1 ] && [ "$(has 'RESULT')" = 0 ] && echo 1 || echo 0)"
  for s in up down; do
    OUT=$(base ACCOUNT_ID=$A2 CLOUDFLARE_ACCOUNT_ID=$CF CLOUDFLARE_API_TOKEN=tok bash "$r/deploy/wfp/$s.sh" 2>&1); RC=$?
    ck "$s.sh with the two ids differing stops with exit 2 and both ids" "$([ $RC = 2 ] && [ "$(has "$A2")" = 1 ] && [ "$(has "$CF")" = 1 ] && echo 1 || echo 0)"
  done
  OUT=$(base ACCOUNT_ID=$A2 CLOUDFLARE_ACCOUNT_ID=$CF CLOUDFLARE_API_TOKEN=tok bash "$r/deploy/wfp/site" add one 2>&1); RC=$?
  ck "site with the two ids differing stops with exit 2 and both ids" "$([ $RC = 2 ] && [ "$(has "$A2")" = 1 ] && [ "$(has "$CF")" = 1 ] && echo 1 || echo 0)"
  OUT=$(base ACCOUNT_ID=$A2 CLOUDFLARE_ACCOUNT_ID=$CF bash -c '. "$0/deploy/wfp/lib.sh"; . "$0/deploy/wfp/lib.sh"; need_account; echo RESULT' "$r" 2>&1); RC=$?
  ck "the conflict survives a second source of lib.sh (it is read from the caller's values once)" "$([ $RC = 2 ] && [ "$(has RESULT)" = 0 ] && echo 1 || echo 0)"
  probe "$r" ACCOUNT_ID=$A2 CLOUDFLARE_ACCOUNT_ID=$A2
  ck "both set and EQUAL: fine" "$([ $RC = 0 ] && [ "$(has "acct=$A2 cf=$A2")" = 1 ] && echo 1 || echo 0)"
  probe "$r" ACCOUNT_ID=$A2
  ck "only ACCOUNT_ID set: used, and exported as CLOUDFLARE_ACCOUNT_ID" "$([ $RC = 0 ] && [ "$(has "acct=$A2 cf=$A2")" = 1 ] && echo 1 || echo 0)"
  probe "$r" ACCOUNT_ID=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB
  ck "uppercase ACCOUNT_ID: refused before use" "$([ $RC = 2 ] && [ "$(has 'ACCOUNT_ID must be')" = 1 ] && [ "$(has RESULT)" = 0 ] && echo 1 || echo 0)"
  probe "$r" CLOUDFLARE_ACCOUNT_ID=bad/path
  ck "path-shaped CLOUDFLARE_ACCOUNT_ID: refused before use" "$([ $RC = 2 ] && [ "$(has 'CLOUDFLARE_ACCOUNT_ID must be')" = 1 ] && [ "$(has RESULT)" = 0 ] && echo 1 || echo 0)"
  # 2. derive from the token
  rm -f "$T/accts.json.hits" "$T/node.log"
  probe "$r" CLOUDFLARE_API_TOKEN=tok PLANETSCALE_SERVICE_TOKEN=svc-zq7 PLANETSCALE_SERVICE_TOKEN_ID=svcid-zq7
  ck "a token that sees ONE account derives it, says so, and the API base names it" "$([ $RC = 0 ] && [ "$(has "derived: ACCOUNT_ID=$A1")" = 1 ] && [ "$(has "acct=$A1 cf=$A1 tf=$A1")" = 1 ] && [ "$(has "accounts/$A1")" = 1 ] && echo 1 || echo 0)"
  ck "the derivation child (node) ran with NO PlanetScale service token in its environment (#1749)" "$([ -s "$T/node.log" ] && [ "$(sort -u "$T/node.log" | tr '\n' ' ')" = "tokenenv=0 " ] && echo 1 || echo 0)"
  rm -f "$T/accts.json.hits"
  probe "$r" CLOUDFLARE_ACCOUNT_ID=$CF CLOUDFLARE_API_TOKEN=tok
  ck "a given CLOUDFLARE_ACCOUNT_ID makes no /accounts call" "$([ ! -s "$T/accts.json.hits" ] && [ "$(has "acct=$CF")" = 1 ] && echo 1 || echo 0)"
  # 3. two accounts stop and list
  echo "[{\"id\":\"$A1\",\"name\":\"One\"},{\"id\":\"$A2\",\"name\":\"Two\"}]" > "$T/accts.json"
  probe "$r" CLOUDFLARE_API_TOKEN=tok
  ck "a token that sees TWO accounts stops with exit 2 and lists both" "$([ $RC = 2 ] && [ "$(has "$A1")" = 1 ] && [ "$(has "$A2")" = 1 ] && [ "$(has 'RESULT')" = 0 ] && [ "$(has 'set ACCOUNT_ID')" = 0 ] && echo 1 || echo 0)"
  # 4. none of the three: no default, and nothing is blanked or invented
  probe "$r"
  ck "none of ACCOUNT_ID, CLOUDFLARE_ACCOUNT_ID or a token: exit 2 and the no-default message" "$([ $RC = 2 ] && [ "$(has 'set ACCOUNT_ID')" = 1 ] && echo 1 || echo 0)"
  OUT=$(base bash -c '. "$0/deploy/wfp/lib.sh"; echo "cf=${CLOUDFLARE_ACCOUNT_ID-UNSET}"' "$r" 2>&1)
  ck "with none set, lib.sh does not create an empty CLOUDFLARE_ACCOUNT_ID" "$(has 'cf=UNSET')"
  echo "[{\"id\":\"$A1\",\"name\":\"One\"}]" > "$T/accts.json"; : > "$T/accts.json.hits"
  OUT=$(base CLOUDFLARE_API_TOKEN=tok bash -c '. "$0/deploy/wfp/lib.sh"; echo "cf=${CLOUDFLARE_ACCOUNT_ID-UNSET}"' "$r" 2>&1)
  ck "sourcing lib.sh derives nothing and makes no /accounts call (the call is need_account's)" "$([ "$(has 'cf=UNSET')" = 1 ] && [ ! -s "$T/accts.json.hits" ] && echo 1 || echo 0)"
}
echo "A. the real tree"
cases "$ROOT"
echo "real tree: $FAILS failing"
[ "$FAILS" = 0 ] || { echo "$FAILS failing check(s)"; exit 1; }
# Mutants: each edit of lib.sh must turn at least one check RED, and must have LOADED (the old text occurs once).
mut=0; stayed=0
mutant() {  # mutant <name> <old> <new>
  nm=$((nm+1)); [ "$MU" = 1 ] || return 0
  local name=$1 old=$2 new=$3 M="$T/m-$1"
  rm -rf "$M"; mkdir -p "$M"; cp -R "$ROOT/deploy" "$M/deploy"
  if ! python3 -I - "$M/deploy/wfp/lib.sh" "$old" "$new" <<'PY'
import sys
p, a, b = sys.argv[1:4]
s = open(p).read()
if s.count(a) != 1:
    print("NOT LOADED: the old text occurs %d times" % s.count(a)); sys.exit(1)
open(p, "w").write(s.replace(a, b))
PY
  then echo "  FAIL mutant $name did not load"; FAILS=$((FAILS+1)); return; fi
  FAILS=0; NAMES=""
  cases "$M" > "$T/mut.out" 2>&1
  mut=$((mut+1))
  if [ "$FAILS" -gt 0 ]; then echo "  ok   mutant $name: RED ($FAILS check(s) failed; first: $(printf %s "${NAMES#|}" | cut -c1-110))"; else echo "  FAIL mutant $name STAYED GREEN"; stayed=$((stayed+1)); fi
  rm -rf "$M"
}
echo "C. mutants of lib.sh"
mutant no-format-check 'if [ -n "${!_acct_var:-}" ] && ! [[ "${!_acct_var}" =~ ^[0123456789abcdef]{32}$ ]]; then' 'if false; then'
mutant no-cf-map 'ACCOUNT_ID=${ACCOUNT_ID:-${CLOUDFLARE_ACCOUNT_ID:-}}' 'ACCOUNT_ID=${ACCOUNT_ID:-}'
mutant silent-precedence '  [ -z "$_ACCT_CONFLICT" ] || { echo "$_ACCT_CONFLICT" >&2; exit 2; }' '  :'
mutant conflict-after-merge 'if [ -z "${_ACCT_CONFLICT+x}" ]; then' 'if true; then'
mutant conflict-equal-stops '"$ACCOUNT_ID" != "$CLOUDFLARE_ACCOUNT_ID" ]; then' '"$ACCOUNT_ID" != "" ]; then'
mutant blank-cf 'if [ -n "$ACCOUNT_ID" ]; then export CLOUDFLARE_ACCOUNT_ID=$ACCOUNT_ID; fi' 'export CLOUDFLARE_ACCOUNT_ID=$ACCOUNT_ID'
mutant no-derive 'if [ -z "$ACCOUNT_ID" ] && [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then' 'if false; then'
mutant ps-token-leaks 'env -u PLANETSCALE_SERVICE_TOKEN -u PLANETSCALE_SERVICE_TOKEN_ID node' 'node'
mutant many-continue '      2) exit 2 ;;' '      2) : ;;'
mutant no-guard '(the reference deploy sources deploy/wfp/reference.env)" >&2; exit 2; }' '(the reference deploy sources deploy/wfp/reference.env)" >&2; }'
mutant api-stale '         [ -n "${WFP_API:-}" ] || API=https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID   # API was built at source time, before this' '         :'
mutant need-account-disabled 'need_account() {' 'need_account() { :; }; need_account_unused() {'
mutant derive-at-source 'need_account() {
  [ -z "$_ACCT_CONFLICT" ]' 'if [ -z "$ACCOUNT_ID" ] && [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then ACCOUNT_ID=$(node "$WFP/../onboard/derive-cli.mjs" account 2>/dev/null) || true; export CLOUDFLARE_ACCOUNT_ID=$ACCOUNT_ID; fi
need_account() {
  [ -z "$_ACCT_CONFLICT" ]'
if [ "$MU" = 1 ]; then echo "mutants: ran $nm of $nm in the list"; else echo "mutants: left out $nm (run with --mutants)"; fi
echo "$mut mutant(s), $stayed stayed green"
[ "$stayed" = 0 ] && { [ "$MU" = 0 ] || [ "$mut" -ge 12 ]; } || { echo "FAIL mutants"; exit 1; }
echo "0 failing check(s)"
