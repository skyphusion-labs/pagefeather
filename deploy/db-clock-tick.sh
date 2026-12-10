# shellcheck shell=bash
# DB_CLOCK_TICK (pq1210, #2099, TM-PQ1210-2): the database wait timing mode (runtime/db-clock.mjs; the var keeps its name). A
# MEASUREMENT for THROWAWAY sites. With the var on, EVERY request, with no token, records each MySQL statement's wait, its
# histogram and the in-flight counts on the perf line (no timer: the model is in runtime/db-clock.mjs, #2112). Not proven safe for
# a live site, and the runtime cannot know which site is live, so the rule is here, in the deploy (the same shape as
# deploy/heap-probe.sh). Allowed only when ALL hold:
#   - DB_CLOCK_TICK is "on" or "off"; unset renders nothing; anything else is refused. The runtime reads exactly "on";
#   - the variant is a (approach A, the MySQL path; the other tiers have no such statement path);
#   - THROWAWAY=1, so a site nobody marked fails CLOSED;
#   - a site NAME is given, and the site is not live: neither deploy/live-sites/<name>.env nor deploy/wfp/live-sites/<name>
#     exists. A run with no name is refused (it cannot be checked). "off" is allowed anywhere (it is the default).
# Only deploy/deploy.sh (approach A standalone) renders it. The WfP emitter (deploy/wfp/lib.sh) NEVER renders it and the
# one-click lint (deploy/provision/wrangler-toml.mjs ALLOWED_VARS) does not list it. Never recorded: a deploy without the
# var turns the mode off. A single request can turn the mode on without this var (spike token plus x-pf-db-clock: 1).
# Test: deploy/tests/db-clock-tick-test.sh.

# db_clock_tick_check <variant> <name>: exit status 2 and the reason on stderr when refused; 0 when allowed or unset.
db_clock_tick_check() {
  local v=${1:-} n=${2:-} root
  [ -n "${DB_CLOCK_TICK:-}" ] || return 0
  case "$DB_CLOCK_TICK" in on|off) ;; *) echo "DB_CLOCK_TICK must be on, off or unset, not ${DB_CLOCK_TICK}" >&2; return 2 ;; esac
  [ "$DB_CLOCK_TICK" = on ] || return 0
  [ "$v" = a ] || { echo "DB_CLOCK_TICK=on is for variant a (the MySQL statement path), not ${v:-unset}" >&2; return 2; }
  [ "${THROWAWAY:-}" = 1 ] || { echo "DB_CLOCK_TICK=on needs THROWAWAY=1 (it is a measurement that records every statement of every request; say the site is a throwaway)" >&2; return 2; }
  [ -n "$n" ] || { echo "DB_CLOCK_TICK=on needs the site's name, to check it is not a live site" >&2; return 2; }
  root=${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
  if [ -e "$root/deploy/live-sites/$n.env" ]; then echo "DB_CLOCK_TICK=on is for throwaways, and $n is a live site (deploy/live-sites/$n.env)" >&2; return 2; fi
  if [ -e "$root/deploy/wfp/live-sites/$n" ]; then echo "DB_CLOCK_TICK=on is for throwaways, and $n is a live site (deploy/wfp/live-sites/$n)" >&2; return 2; fi
  return 0
}

# db_clock_tick_line: the [vars] line (nothing when unset). Call db_clock_tick_check first.
db_clock_tick_line() {
  [ -z "${DB_CLOCK_TICK:-}" ] || echo "DB_CLOCK_TICK = \"$DB_CLOCK_TICK\""
}
