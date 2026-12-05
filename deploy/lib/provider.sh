# shellcheck shell=bash
# The database provider of an approach A (kind a) site, for the bash doors: deploy/wfp site add and site update,
# and deploy.sh VARIANT=a (#1721). The table is deploy/provision/provider-caps.mjs, the same one aVars and
# deploy/onboard read; this file only asks it (node), so no second list exists. Sourced, not run. Needs ROOT.

# provider_apply <variant>: check HYPERDRIVE_SQL_MODE, and when HYPERDRIVE_PROVIDER is set derive what the provider
# needs from the table, for any value the run did not set itself:
#   HYPERDRIVE_SQL_MODE     the provider's mode (PlanetScale: WP_SQL_MODE); a value the run sets is kept, and must be
#                           a comma list of allowed mode names (provider-caps.mjs, the one allowlist)
#   OBJECT_CACHE_VERSIONS   0 for a provider with no triggers (PlanetScale); an explicit 1 there is refused: with the
#                           flag on, every request reads a table that cannot exist and no page is edge-cached
# An unknown provider is refused, never a default. Exit 2 with the reason; 0 otherwise. Both are exported.
provider_apply() {
  local variant=${1:-a} caps="$ROOT/deploy/provision/provider-caps.mjs" p=${HYPERDRIVE_PROVIDER:-} t m
  if [ "$variant" != a ] && { [ -n "$p" ] || [ -n "${HYPERDRIVE_SQL_MODE:-}" ]; }; then
    echo "HYPERDRIVE_PROVIDER and HYPERDRIVE_SQL_MODE are for an approach A (kind a) site only, not $variant" >&2; return 2
  fi
  if [ -n "${HYPERDRIVE_SQL_MODE:-}" ]; then
    node "$caps" check-mode "$HYPERDRIVE_SQL_MODE" || return 2
  fi
  [ -n "$p" ] || return 0
  node "$caps" check-provider "$p" || return 2
  if [ -z "${HYPERDRIVE_SQL_MODE:-}" ]; then
    m=$(node "$caps" mode-for "$p") || return 2
    [ -z "$m" ] || { HYPERDRIVE_SQL_MODE=$m; export HYPERDRIVE_SQL_MODE; echo "  provider $p: HYPERDRIVE_SQL_MODE=$m (the provider's mode)"; }
  fi
  t=$(node "$caps" triggers "$p") || return 2
  if [ "$t" = 0 ]; then
    case "${OBJECT_CACHE_VERSIONS:-}" in
      "") OBJECT_CACHE_VERSIONS=0; export OBJECT_CACHE_VERSIONS; echo "  provider $p: OBJECT_CACHE_VERSIONS=0 (no triggers on this backend)" ;;
      0) ;;
      *) echo "OBJECT_CACHE_VERSIONS=${OBJECT_CACHE_VERSIONS} is refused for provider $p: it cannot make the versions triggers, and with the flag on no page is edge-cached. Set 0 (or leave it unset)." >&2; return 2 ;;
    esac
  fi
  export HYPERDRIVE_PROVIDER
}
