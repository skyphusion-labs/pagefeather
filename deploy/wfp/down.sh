#!/bin/bash
# Remove the reference deployment (issue #35): each site (site.sh down), the
# probe, the outbound Worker, then the shared pieces. Each removal is checked
# against the API (404) before the next step, like deploy/destroy.sh.
#
#   CLOUDFLARE_API_TOKEN=... ./deploy/wfp/down.sh
# SITES defaults to every site there is (deploy/wfp/site list: the Terraform
# workspaces), so the sites that site add and site remove left are removed too.
# PURGE_BUDGET_RESIDENT=1 (mr1214 #2548): the account's pf-purge-budget is the lead's resident and is KEPT, bound or not. CACHE_PROBE=0: no cache probe was
# made, so wp-cacheprobe and wp-cacheprobe-direct (account-wide names) are not removed. A conformance box sets both, with SITES='' (no site), in box_shared_down.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
need_account
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
# #1889 E2: the SaaS inputs are checked for format only; a destroy needs neither. Phase B is not checked: each site's
# recorded hostname and zone win on a remove (site.sh down).
saas_inputs down || exit 2
# #2164: an unreadable workspace list stops here, before any removal. It is a third answer, never "no sites": the next steps would
# remove the shared pieces (the namespace and the site map) while sites are still up.
if [ -z "${SITES+x}" ]; then
  LISTED=$(list_sites) || { echo "down.sh: the workspace list could not be read (terraform init or workspace list failed); nothing was removed" >&2; exit 1; }
  SITES=$(printf '%s\n' "$LISTED" | tr '\n' ' ')
fi
echo "sites: ${SITES:-none}"
for s in $SITES; do valid_site "$s" || { echo "bad site name: $s" >&2; exit 2; }; done
tfr_init shared -input=false >/dev/null || { echo "down.sh: terraform init of the shared root failed (read the error above); nothing was changed" >&2; exit 1; }
# #1908: before the first site goes. The state decides, not the inputs; a SaaS home in it needs WFP_SAAS_DOWN=<its zone id>.
saas_down_guard || exit 2
# #1983 B1: the state must hold this NAMESPACE (or none), before any removal.
shared_namespace_check || exit 2
# #1976: settle a pre-#1889 state's un-indexed SaaS addresses (a -target destroy fails on them), then read the state's addresses. An
# unreadable state stops here, before any site is removed, and is never read as "no SaaS route".
shared_settle_moves || { echo "the shared state could not be settled or read: nothing was removed" >&2; exit 2; }
STATE_ADDRS=$(shared_state_addrs) || { echo "the shared state could not be read: nothing was removed" >&2; exit 2; }
# #2182: the site map id. A failed up.sh leaves a shared state with no such output; that is an answer, not a raw Terraform error.
if ! KV_ID=$(tfr shared output -raw kv_namespace_id 2>/dev/null) || [ -z "$KV_ID" ]; then
  n_addrs=$(printf '%s\n' "$STATE_ADDRS" | grep -c . || true)
  echo "down.sh: the shared stack has no kv_namespace_id output (a failed up.sh leaves none), so no site map can be named; nothing was removed" >&2
  if [ "$n_addrs" = 0 ]; then echo "down.sh: the shared state holds no resources, so there is nothing left in it to remove" >&2
  else echo "down.sh: the shared state still holds $n_addrs resource address(es); none of them was removed (run deploy/wfp/up.sh to finish the stack, then down.sh)" >&2; fi
  exit 1
fi
SUB=$(subdomain)

for s in $SITES; do "$WFP/site.sh" down "$s"; done

# Phase B (#138): the ONE shared dispatcher wp-dispatch, after every site is
# down, because each site.sh down has detached its Custom Domain first (the CR
# #138 remove order: the hostname before the entry, and the dispatcher last).
# Phase A never deploys it, so this runs only with the flag.
# #1976: the dispatcher is also deployed for the SaaS home (the route needs it before it is made, in phase A too), so it goes when
# the state holds that route. The route goes FIRST (a targeted destroy of that one resource), then the Worker, then the rest of the
# stack: Cloudflare refuses a route to a missing Worker, and the dispatcher binds the site map and the namespace.
SAAS_ROUTE=0
if printf '%s\n' "$STATE_ADDRS" | grep -qx 'cloudflare_workers_route.saas_dispatch\[0\]'; then SAAS_ROUTE=1; fi
# A rerun after a partial down (the route gone from the state, the Worker delete failed) finds no route and still has the Worker. But
# the name wp-dispatch is one per account: another deployment's live dispatcher has it too. So on that path the Worker goes only when it
# is THIS deployment's: the state still holds SaaS zone resources, or its bindings name this namespace or this site map (read, like the
# purge budget's binders). Not ours, an answer that is not 200, or bindings that cannot be read: it is left, and the line says why.
DISP_DELETE=0
if [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] || [ "$SAAS_ROUTE" = 1 ]; then DISP_DELETE=1; fi
DISP_CODE=$(api_code GET "/workers/scripts/$SHARED_DISPATCHER")
if [ "$SAAS_ROUTE" = 1 ]; then
  log "SaaS home: the */* route first, then the dispatcher"
  shared_destroy -target=cloudflare_workers_route.saas_dispatch || exit 1
fi
if [ "$DISP_DELETE" = 0 ]; then
  if [ "$DISP_CODE" = 200 ]; then
    if printf '%s\n' "$STATE_ADDRS" | grep -Eq '^cloudflare_(dns_record\.saas_fallback|ruleset\.waf_|custom_hostname_fallback_origin\.saas)'; then
      DISP_DELETE=1; echo "  $SHARED_DISPATCHER: the state still holds SaaS zone resources, so it is this deployment's"
    else
      set +e; WHY=$(shared_dispatcher_owner "$SHARED_DISPATCHER" "$NAMESPACE" "$KV_ID"); ORC=$?; set -e
      case "$ORC" in
        0) DISP_DELETE=1; echo "  $SHARED_DISPATCHER: $WHY" ;;
        1) echo "  KEPT: $SHARED_DISPATCHER is another deployment's, so it is not removed: $WHY" ;;
        *) echo "  KEPT: $SHARED_DISPATCHER could not be shown to be this deployment's, so it is not removed: $WHY" >&2 ;;
      esac
    fi
  elif [ "$DISP_CODE" != 404 ]; then
    echo "  KEPT: GET $SHARED_DISPATCHER answered HTTP $DISP_CODE, which is not read as a reason to delete it" >&2
  fi
fi
if [ "$DISP_DELETE" = 1 ]; then
  log "shared dispatcher $SHARED_DISPATCHER"
  (cd "$ROOT/deploy" && "$ROOT/deploy/wr" delete --name "$SHARED_DISPATCHER" --force) > /dev/null 2>&1 || true
  gone "shared dispatcher $SHARED_DISPATCHER" "/workers/scripts/$SHARED_DISPATCHER"
fi

log "probe $WFP_PROBE"
(cd "$ROOT/deploy" && "$ROOT/deploy/wr" delete --name "$WFP_PROBE" --force) > /dev/null 2>&1 || true
gone "dispatcher $WFP_PROBE" "/workers/scripts/$WFP_PROBE"
api DELETE "/storage/kv/namespaces/$KV_ID/values/$WFP_PROBE.$SUB.workers.dev" > /dev/null || true
gone "probe entry" "/storage/kv/namespaces/$KV_ID/values/$WFP_PROBE.$SUB.workers.dev"

# mr1214 #2548: CACHE_PROBE=0 (the same switch up.sh reads) says this deployment made no cache probe, so none is removed: wp-cacheprobe and
# wp-cacheprobe-direct are account-wide names, not this box's. Unset or 1 is the old behaviour.
if [ "${CACHE_PROBE:-1}" = 1 ]; then
log "cache probe (if any)"
for w in wp-cacheprobe wp-cacheprobe-direct; do
  (cd "$ROOT/deploy" && "$ROOT/deploy/wr" delete --name "$w" --force) > /dev/null 2>&1 || true
  gone "Worker $w" "/workers/scripts/$w"
done
api DELETE "/workers/dispatch/namespaces/$NAMESPACE/scripts/site-cacheprobe?force=true" > /dev/null || true
ns_gone site-cacheprobe site-cacheprobe
api DELETE "/storage/kv/namespaces/$KV_ID/values/wp-cacheprobe.$SUB.workers.dev" > /dev/null || true
gone "cache probe entry" "/storage/kv/namespaces/$KV_ID/values/wp-cacheprobe.$SUB.workers.dev"
else echo "cache probe: CACHE_PROBE=0, none was made, none is removed"; fi

log "outbound Worker $OUTBOUND"
(cd "$ROOT/deploy" && "$ROOT/deploy/wr" delete --name "$OUTBOUND" --force) > /dev/null 2>&1 || true
gone "outbound Worker" "/workers/scripts/$OUTBOUND"

log "shared: the site map and namespace $NAMESPACE"
shared_destroy || exit 1
gone "namespace $NAMESPACE" "/workers/dispatch/namespaces/$NAMESPACE"
gone "site map $KV_ID" "/storage/kv/namespaces/$KV_ID"
# #699 part B: the account's purge budget goes only when NOTHING binds it: no site in any namespace, no deploy.sh site.
# Checked by reading every script's bindings (binders.py), never assumed. Kept otherwise, and the reason is printed.
log "purge budget $PURGE_BUDGET_SCRIPT (one per account, #699)"
if [ "${PURGE_BUDGET_RESIDENT:-0}" = 1 ]; then
  # mr1214 #2548 (threat model MUST 12): the budget is the lead's resident on this account; a box's down never removes it, bound or not.
  echo "  KEPT: PURGE_BUDGET_RESIDENT=1, the account's resident is never removed by this run"
elif [ "$(purge_budget_present)" = no ]; then
  echo "  not there"
else
  set +e; binders=$(python3 -I "$ROOT/deploy/purge-budget/binders.py"); brc=$?; set -e
  case "$brc" in
    0)
      (cd "$ROOT/deploy" && "$ROOT/deploy/wr" delete --name "$PURGE_BUDGET_SCRIPT" --force) > /dev/null 2>&1 || true
      gone "purge budget $PURGE_BUDGET_SCRIPT" "/workers/scripts/$PURGE_BUDGET_SCRIPT" ;;
    1) echo "  KEPT: still bound: $binders" ;;
    *) echo "  KEPT: who binds it could not be read, so it is not removed: $binders" >&2 ;;
  esac
fi
rm -f "$GEN"/*.toml
echo "down: every name above is gone (the purge budget only when nothing binds it)"
