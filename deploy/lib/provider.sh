# shellcheck shell=bash
# The database provider of an approach A (kind a) site, for the bash doors: deploy/wfp site add and site update,
# and deploy.sh VARIANT=a (#1721). The table is deploy/provision/provider-caps.mjs (asked through provider-caps-cli.mjs), the same one aVars and
# deploy/onboard read; this file only asks it (node), so no second list exists. Sourced, not run. Needs ROOT.

# The table is asked through provider-caps-cli.mjs, which always runs (it has no main-module test). Every answer is
# read by its POSITIVE word, never by exit 0 alone: a node that printed nothing (not found, a bad path, a crash that
# exits 0) is a refusal, so none of these fails open. Each returns 2 and says why.
caps_ask() { # caps_ask <cmd> <arg>: print node's stdout, or return 2
  local cli="$ROOT/deploy/provision/provider-caps-cli.mjs" o
  o=$(node "$cli" "$1" "$2") || return 2
  [ -n "$o" ] || { echo "provider table: no answer to $1 (empty output from $cli): refused" >&2; return 2; }
  printf '%s' "$o"
}
caps_check_mode() { local o; o=$(caps_ask check-mode "$1") || return 2; [ "$o" = mode-ok ] || { echo "provider table: check-mode gave no positive answer: refused" >&2; return 2; }; }
caps_check_provider() { local o; o=$(caps_ask check-provider "$1") || return 2; [ "$o" = provider-ok ] || { echo "provider table: check-provider gave no positive answer: refused" >&2; return 2; }; }
caps_mode_for() { local o; o=$(caps_ask mode-for "$1") || return 2; case "$o" in mode:*) printf '%s' "${o#mode:}" ;; *) echo "provider table: mode-for gave no positive answer: refused" >&2; return 2 ;; esac; }
caps_triggers() { local o; o=$(caps_ask triggers "$1") || return 2; case "$o" in 0|1) printf '%s' "$o" ;; *) echo "provider table: triggers must answer 0 or 1: refused" >&2; return 2 ;; esac; }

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
