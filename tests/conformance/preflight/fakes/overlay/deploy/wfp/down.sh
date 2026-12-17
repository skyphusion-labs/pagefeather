#!/bin/bash
# preflight fake of deploy/wfp/down.sh as a BOX calls it (box-job.sh box_shared_down): no site, no cache probe, the purge budget KEPT; removes what the fake up.sh made.
[ "${SITES-unset}" = "" ] && [ "${CACHE_PROBE:-}" = 0 ] && [ "${PURGE_BUDGET_RESIDENT:-}" = 1 ] || { echo "down.sh: the box did not call it with SITES='' CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1" >&2; exit 2; }
r=${PF_PREFLIGHT_ROOT:?}
[ -e "$r/fake-stack/shared" ] || { echo "down.sh: nothing to remove" >&2; exit 1; }
{ echo "delete worker $WFP_PROBE"; echo "delete worker $WFP_OUTBOUND"; echo "delete kv-namespace $WFP_SITEMAP_TITLE"; echo "delete namespace $NAMESPACE"; } >> "$r/calls.log"
rm -f "$r/fake-stack/shared"
echo "down: every name above is gone (the purge budget only when nothing binds it)"
