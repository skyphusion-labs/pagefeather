# shellcheck shell=bash
# The database provider of an approach A (kind a) site, for the bash doors: deploy/wfp site add and site update,
# and deploy.sh VARIANT=a (#1721). The table is deploy/provision/provider-caps.mjs (asked through provider-caps-cli.mjs), the same one aVars and
# deploy/onboard read; this file only asks it (node), so no second list exists. Sourced, not run. Needs ROOT.

# The table is asked through provider-caps-cli.mjs, which always runs (it has no main-module test). Every answer is
# read by its POSITIVE word, never by exit 0 alone: a node that printed nothing (not found, a bad path, a crash that
# exits 0) is a refusal, so none of these fails open. Each returns 2 and says why.
caps_ask() { # caps_ask <cmd> <arg>: print node's stdout, or return 2
  local cli="$ROOT/deploy/provision/provider-caps-cli.mjs" o
  o=$(node "$cli" "$@") || return 2
  [ -n "$o" ] || { echo "provider table: no answer to $1 (empty output from $cli): refused" >&2; return 2; }
  printf '%s' "$o"
}
caps_check_mode() { local o; o=$(caps_ask check-mode "$1") || return 2; [ "$o" = mode-ok ] || { echo "provider table: check-mode gave no positive answer: refused" >&2; return 2; }; }
caps_check_provider() { local o; o=$(caps_ask check-provider "$1") || return 2; [ "$o" = provider-ok ] || { echo "provider table: check-provider gave no positive answer: refused" >&2; return 2; }; }
caps_mode_for() { local o; o=$(caps_ask mode-for "$1") || return 2; case "$o" in mode:*) printf '%s' "${o#mode:}" ;; *) echo "provider table: mode-for gave no positive answer: refused" >&2; return 2 ;; esac; }
caps_triggers() { local o; o=$(caps_ask triggers "$1") || return 2; case "$o" in 0|1) printf '%s' "$o" ;; *) echo "provider table: triggers must answer 0 or 1: refused" >&2; return 2 ;; esac; }

# provider_from_host (#1766): the provider of a variant a site from MYSQL_HOST, by the one host table (provider-caps.mjs,
# an exact `.connect.psdb.cloud` suffix is PlanetScale). With HYPERDRIVE_PROVIDER unset it is derived and printed; an explicit
# value wins, and one that disagrees with the host is refused (resolveProvider, as deploy/provision/cli.mjs does). A host
# with no known suffix derives nothing. Exit 2 with the reason on a refusal. Run before provider_apply.
provider_from_host() {
  local h=${1:-${MYSQL_HOST:-}} p=${HYPERDRIVE_PROVIDER:-} o  # #1794: an optional host argument (site update reads the recorded config's host)
  [ -n "$h" ] || return 0
  if [ -n "$p" ]; then
    o=$(caps_ask resolve-provider "$p" "$h") || return 2
    case "$o" in resolved:*) return 0 ;; *) echo "provider table: resolve-provider gave no positive answer: refused" >&2; return 2 ;; esac
  fi
  o=$(caps_ask provider-from-host "$h") || return 2
  # Keep existing unlabelled RDS sites on their old path until the operator supplies the CA.
  if [ "$o" = host-provider:aws ] && [ -z "${MYSQL_CA_CERTIFICATE_ID:-}" ]; then return 0; fi
  case "$o" in
    host-provider:) return 0 ;;
    host-provider:*) HYPERDRIVE_PROVIDER=${o#host-provider:}; export HYPERDRIVE_PROVIDER
      echo "  derived: HYPERDRIVE_PROVIDER=$HYPERDRIVE_PROVIDER (MYSQL_HOST $h is a $HYPERDRIVE_PROVIDER host)" ;;
    *) echo "provider table: provider-from-host gave no positive answer: refused" >&2; return 2 ;;
  esac
}
# Validate new public AWS and Cloud SQL origins before provisioning.
managed_mysql_prepare() {
  local answer
  MYSQL_HYPERDRIVE_SSLMODE=
  case "${HYPERDRIVE_PROVIDER:-}" in
    aws|gcp) ;;
    *) return 0 ;;
  esac
  if [ -n "${MYSQL_ACCESS_CLIENT_ID:-}${MYSQL_ACCESS_CLIENT_SECRET:-}" ]; then
    echo "the aws and gcp providers need a public MySQL endpoint" >&2; return 2
  fi
  answer=$(caps_ask managed-mysql "$HYPERDRIVE_PROVIDER" "${MYSQL_HOST:-}" "${MYSQL_PORT:-3306}" "${MYSQL_CA_CERTIFICATE_ID:-}") || return 2
  case "$answer" in
    sslmode:VERIFY_IDENTITY|sslmode:VERIFY_CA) MYSQL_HYPERDRIVE_SSLMODE=${answer#sslmode:} ;;
    *) echo "provider table: managed-mysql gave no SSL mode: refused" >&2; return 2 ;;
  esac
}

# placement_from_host (#1766): PLACEMENT for a PlanetScale direct host `<region>.connect.psdb.cloud`, from the region table in
# deploy/onboard/derive.mjs. An explicit PLACEMENT wins. Not a PlanetScale host, or a region not in the table: nothing is set
# and the caller's own "PLACEMENT is required" message stands (a region not in the table also says why on stderr).
placement_from_host() {
  local h=${MYSQL_HOST:-} o rc=0
  [ -z "${PLACEMENT:-}" ] && [ -n "$h" ] || return 0
  o=$(node "$ROOT/deploy/onboard/derive-cli.mjs" placement-from-host "$h") || rc=$?
  case "$rc" in
    0) [ -n "$o" ] || { echo "derive: placement-from-host gave no answer: refused" >&2; return 2; }
       PLACEMENT=$o; export PLACEMENT; echo "  derived: PLACEMENT=$PLACEMENT (the PlanetScale region of MYSQL_HOST $h)" ;;
    3) return 0 ;;
    *) echo "derive: placement-from-host failed (exit $rc): refused" >&2; return 2 ;;
  esac
}

# #4514: a NEW approach A site gets the WordPress-safe sql_mode when the run set none (the MySQL 8 default refuses the
# WordPress tables). $1 is non-empty when the run set HYPERDRIVE_SQL_MODE, an empty value too: that is kept. For site
# add only, after provider_apply; an update keeps what the site recorded.
sql_mode_new_site() {
  local o
  [ -z "${1:-}" ] && [ -z "${HYPERDRIVE_SQL_MODE:-}" ] || return 0
  o=$(caps_ask default-mode "") || return 2
  case "$o" in mode:?*) ;; *) echo "provider table: default-mode gave no positive answer: refused" >&2; return 2 ;; esac
  HYPERDRIVE_SQL_MODE=${o#mode:}; export HYPERDRIVE_SQL_MODE
  echo "  new site: HYPERDRIVE_SQL_MODE=$HYPERDRIVE_SQL_MODE (the default; set it empty for none)"
}

# #4909: deploy.sh VARIANT=a when the run set no HYPERDRIVE_SQL_MODE. One GET of the live Worker settings chooses it,
# before any change: no Worker and no recorded inputs is a new site (the default), a live Worker keeps its value or its
# none, and every other case is refused, because the database can hold data. Only the value of HYPERDRIVE_SQL_MODE
# leaves the parser. $1 = the Terraform dir, $2 = NAME. Needs CF_API, cf_curl and recorded_deploy_inputs.
sql_mode_refuse() {
  echo "HYPERDRIVE_SQL_MODE: $1. The run gave no mode and the database can hold data, so deploy.sh does not choose one. Set HYPERDRIVE_SQL_MODE to the value the site had, or set HYPERDRIVE_SQL_MODE= (empty) for none. Nothing was changed. (#4909)" >&2
  return 2
}
SQL_MODE_PARSE='
import json, re, sys
def out(s):
    print(s)
    sys.exit(0)
body, _, status = sys.stdin.buffer.read().decode("utf-8", "replace").rpartition("\n")
if status == "404":
    out("absent")
if status != "200":
    out("status " + status if re.fullmatch("[1-9][0-9]{2}", status) else "failed")
try:
    reply = json.loads(body)
    bindings = reply["result"]["bindings"]
    assert reply["success"] is True and isinstance(bindings, list)
    found = [b for b in bindings if b.get("name") == "HYPERDRIVE_SQL_MODE"]
    if not found:
        out("mode ")
    assert len(found) == 1 and found[0]["type"] == "plain_text" and "\n" not in found[0]["text"]
    out("mode " + found[0]["text"])
except Exception:
    out("unreadable")
'
sql_mode_live() {
  local answer kept mode
  [ -z "${HYPERDRIVE_SQL_MODE+x}" ] || return 0
  answer=$(set -o pipefail; cf_curl -s -m 30 -w '\n%{http_code}' "$CF_API/accounts/$ACCOUNT_ID/workers/scripts/$2/settings" | python3 -I -c "$SQL_MODE_PARSE") || answer=failed
  case "$answer" in
    absent)
      kept=$(recorded_deploy_inputs "$1" "$2") || { sql_mode_refuse "there is no Worker $2 and the recorded inputs of the site cannot be read"; return 2; }
      [ -z "$kept" ] || { sql_mode_refuse "the site $2 has recorded inputs but there is no Worker $2"; return 2; }
      sql_mode_new_site "" ;;
    "mode ") echo "  live Worker $2: no HYPERDRIVE_SQL_MODE, so none" ;;
    "mode "*)
      mode=${answer#mode }
      caps_check_mode "$mode" || { sql_mode_refuse "the value on the live Worker $2 is not allowed"; return 2; }
      HYPERDRIVE_SQL_MODE=$mode; export HYPERDRIVE_SQL_MODE
      echo "  live Worker $2: HYPERDRIVE_SQL_MODE=$mode (kept)" ;;
    "status "*) sql_mode_refuse "the read of the settings of Worker $2 answered HTTP ${answer#status }" ;;
    unreadable) sql_mode_refuse "the settings of Worker $2 could not be read from the answer (HTTP 200)" ;;
    *) sql_mode_refuse "the read of the settings of Worker $2 failed" ;;
  esac
}

# provider_apply <variant>: check HYPERDRIVE_SQL_MODE, and when HYPERDRIVE_PROVIDER is set derive what the provider
# needs from the table, for any value the run did not set itself:
#   HYPERDRIVE_SQL_MODE     the provider's mode (PlanetScale: WP_SQL_MODE); a value the run sets is kept, and must be
#                           a comma list of allowed mode names (provider-caps.mjs, the one allowlist)
#   OBJECT_CACHE_VERSIONS   0 for a provider with no triggers (PlanetScale); an explicit 1 there is refused: with the
#                           flag on, every request reads a table that cannot exist and no page is edge-cached
# An unknown provider is refused, never a default. Exit 2 with the reason; 0 otherwise. Both are exported.
provider_apply() {
  local variant=${1:-a} p=${HYPERDRIVE_PROVIDER:-} t m
  if [ "$variant" != a ] && { [ -n "$p" ] || [ -n "${HYPERDRIVE_SQL_MODE:-}" ]; }; then
    echo "HYPERDRIVE_PROVIDER and HYPERDRIVE_SQL_MODE are for an approach A (kind a) site only, not $variant" >&2; return 2
  fi
  if [ -n "${HYPERDRIVE_SQL_MODE:-}" ]; then
    caps_check_mode "$HYPERDRIVE_SQL_MODE" || return 2
  fi
  [ -n "$p" ] || return 0
  caps_check_provider "$p" || return 2
  if [ -z "${HYPERDRIVE_SQL_MODE:-}" ]; then
    m=$(caps_mode_for "$p") || return 2
    [ -z "$m" ] || { HYPERDRIVE_SQL_MODE=$m; export HYPERDRIVE_SQL_MODE; echo "  provider $p: HYPERDRIVE_SQL_MODE=$m (the provider's mode)"; }
  fi
  t=$(caps_triggers "$p") || return 2
  if [ "$t" = 0 ]; then
    case "${OBJECT_CACHE_VERSIONS:-}" in
      "") OBJECT_CACHE_VERSIONS=0; export OBJECT_CACHE_VERSIONS; echo "  provider $p: OBJECT_CACHE_VERSIONS=0 (no triggers on this backend)" ;;
      0) ;;
      *) echo "OBJECT_CACHE_VERSIONS=${OBJECT_CACHE_VERSIONS} is refused for provider $p: it cannot make the versions triggers, and with the flag on no page is edge-cached. Set 0 (or leave it unset)." >&2; return 2 ;;
    esac
  fi
  export HYPERDRIVE_PROVIDER
}
