# shellcheck shell=bash
# HEAP_PROBE (hb1202, #1591, TM-HB1202 finding 13): the operator-only heap instrument (spikes/b2-wordpress/heap-reading.mjs,
# the /_heap route, the heapRead bridge message). It reads the wasm heap: numbers and code names only, never values. Even
# so it is a MEASUREMENT for THROWAWAY sites: it walks the heap on request and adds CPU. Off unless HEAP_PROBE=on; the
# Worker then ALSO needs a valid spike token on the request. Same rule as deploy/fault-inject.sh. Allowed only when ALL hold:
#   - HEAP_PROBE is "on" or "off"; unset renders nothing; anything else is refused;
#   - THROWAWAY=1, so a site nobody marked fails CLOSED;
#   - the site is not live: neither deploy/live-sites/<name>.env nor deploy/wfp/live-sites/<name> exists, and a run with
#     no name is refused (it cannot be checked). "off" is allowed anywhere (it is the default).
# Never recorded (deploy/wfp/site_settings.py MEASUREMENT): the next update without it turns it off.
# Test: deploy/tests/heap-probe-test.sh.

# heap_probe_check <name>: exit status 2 and the reason on stderr when refused; 0 when allowed or unset.
heap_probe_check() {
  local n=${1:-} root
  [ -n "${HEAP_PROBE:-}" ] || return 0
  case "$HEAP_PROBE" in on|off) ;; *) echo "HEAP_PROBE must be on, off or unset, not ${HEAP_PROBE}" >&2; return 2 ;; esac
  [ "$HEAP_PROBE" = on ] || return 0
  [ "${THROWAWAY:-}" = 1 ] || { echo "HEAP_PROBE=on needs THROWAWAY=1 (it is a measurement; say the site is a throwaway)" >&2; return 2; }
  [ -n "$n" ] || { echo "HEAP_PROBE=on needs the site's name, to check it is not a live site" >&2; return 2; }
  root=${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
  if [ -e "$root/deploy/live-sites/$n.env" ]; then echo "HEAP_PROBE=on is for throwaways, and $n is a live site (deploy/live-sites/$n.env)" >&2; return 2; fi
  if [ -e "$root/deploy/wfp/live-sites/$n" ]; then echo "HEAP_PROBE=on is for throwaways, and $n is a live site (deploy/wfp/live-sites/$n)" >&2; return 2; fi
  return 0
}

# heap_probe_line: the [vars] line (nothing when unset). Call heap_probe_check first.
heap_probe_line() {
  [ -z "${HEAP_PROBE:-}" ] || echo "HEAP_PROBE = \"$HEAP_PROBE\""
}
