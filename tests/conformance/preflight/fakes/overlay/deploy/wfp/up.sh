#!/bin/bash
# preflight fake of deploy/wfp/up.sh as a BOX calls it (box-job.sh box_shared_make): the shared pieces and NO site, NO purge budget (it is the lead's resident,
# threat model MUST 12). It checks the call shape the real script reads and records every create under the job root (calls.log) for the owned-names check.
[ "${SITES-unset}" = none ] && [ "${BUILD:-}" = 0 ] && [ "${CHECK:-}" = 0 ] && [ "${CACHE_PROBE:-}" = 0 ] || { echo "up.sh: the box did not call it with SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0" >&2; exit 2; }
[ "${PURGE_BUDGET_RESIDENT:-}" = 1 ] || { echo "up.sh: PURGE_BUDGET_RESIDENT=1 is not set: a box must leave pf-purge-budget to the lead" >&2; exit 2; }
[ -n "${NAMESPACE:-}" ] && [ -n "${WFP_OUTBOUND:-}" ] && [ -n "${WFP_SITEMAP_TITLE:-}" ] && [ -n "${WFP_PROBE:-}" ] && [ -n "${WFP_STATE_BUCKET:-}" ] || { echo "up.sh: a stack name is missing" >&2; exit 2; }
[ "${WFP_STATE:-}" = r2 ] && [ -n "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] || { echo "up.sh: WFP_STATE=r2 needs the AWS key pair" >&2; exit 2; }
r=${PF_PREFLIGHT_ROOT:?}; mkdir -p "$r/fake-stack"
{ echo "create namespace $NAMESPACE"; echo "create kv-namespace $WFP_SITEMAP_TITLE"; echo "create worker $WFP_OUTBOUND"; echo "create worker $WFP_PROBE"; } >> "$r/calls.log"
: > "$r/fake-stack/shared"
echo "up: shared pieces only (SITES=none)"
