# shellcheck shell=bash
# BOOT_SQL_PREFETCH (bq1211, #2201, #2246, TM-BQ1211 P10): the boot statement prefetch (runtime/boot-prefetch.mjs). An
# EXPERIMENT for THROWAWAY sites: the Worker runs the boot statements ahead of PHP. The runtime reads exactly "on" from the
# Worker var, never a header and never a query string, so this deploy rule is the only switch. Allowed only when ALL hold:
#   - BOOT_SQL_PREFETCH is "on" or "off"; unset renders nothing; anything else is refused. The value is never printed;
#   - the variant is a (approach A, the MySQL path; the other tiers have no such statement path). Any other variant is refused;
#   - THROWAWAY=1, so a site nobody marked fails CLOSED.
# "off" renders NOTHING, the same as unset (the runtime default is off). Only deploy/deploy.sh (approach A standalone) renders
# it. The WfP emitter (deploy/wfp/lib.sh) NEVER renders it and the one-click lint (deploy/provision/wrangler-toml.mjs
# ALLOWED_VARS) does not list it. Never recorded: a deploy without it turns the prefetch off.
# Test: deploy/tests/boot-sql-prefetch-test.sh.

# shellcheck source=SCRIPTDIR/lib/live-site.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/live-site.sh"

# boot_sql_prefetch_check <variant> <name>: exit status 2 and the reason on stderr when refused; 0 when allowed or unset.
boot_sql_prefetch_check() {
  local v=${1:-} n=${2:-} marker
  [ -n "${BOOT_SQL_PREFETCH:-}" ] || return 0
  case "$BOOT_SQL_PREFETCH" in on|off) ;; *) echo "BOOT_SQL_PREFETCH must be on, off or unset (the value is not shown)" >&2; return 2 ;; esac
  [ "$BOOT_SQL_PREFETCH" = on ] || return 0
  [ "$v" = a ] || { echo "BOOT_SQL_PREFETCH=on is for variant a (the MySQL statement path), not ${v:-unset}" >&2; return 2; }
  [ "${THROWAWAY:-}" = 1 ] || { echo "BOOT_SQL_PREFETCH=on needs THROWAWAY=1 (it is an experiment; say the site is a throwaway)" >&2; return 2; }
  [ -n "$n" ] || { echo "BOOT_SQL_PREFETCH=on needs a site name" >&2; return 2; }
  if marker=$(live_site_marker "$n"); then
    echo "BOOT_SQL_PREFETCH=on is refused for $n because it is a live site ($marker)" >&2
    return 2
  elif [ "$?" != 1 ]; then
    return 2
  fi
  return 0
}

# boot_sql_prefetch_line: the [vars] line, only for on (off and unset render nothing). Call boot_sql_prefetch_check first.
boot_sql_prefetch_line() {
  [ "${BOOT_SQL_PREFETCH:-}" != on ] || echo 'BOOT_SQL_PREFETCH = "on"'
}
