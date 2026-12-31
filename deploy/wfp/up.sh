#!/bin/bash
# Day one of the reference deployment (issue #35, slice 2): from an account
# with Workers for Platforms on, the shared pieces and two b-dosql sites, every
# resource from this directory (Terraform for the data, the Wrangler configs
# rendered from the templates here for the Workers).
#
#   CLOUDFLARE_API_TOKEN=... ./deploy/wfp/up.sh
#
# Options: SITES (default "one two"; SITES=none makes the shared pieces and no site), BUILD=0 (use the b-dosql build that is
# there), WFP_STATE=r2 (Terraform state in the R2 state bucket; needs
# AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY for it), CHECK=0 (skip check.py),
# CACHE_PROBE=0 (skip the Workers Cache probe), RESULTS_DIR=<dir> (check.py keeps its record there; the default is a temp file
# outside the clone, so up.sh leaves the clone clean, #1933).
# WFP_SAAS_ZONE_ID and WFP_SAAS_FALLBACK (both, or neither): the SaaS home zone and its fallback hostname. Set, the shared
# stack also makes the */* route, the fallback record and the three WAF rulesets on that zone. Unset (the default), it
# makes none of them, and the last line says this deploy installed NO WAF (#1889).
# WFP_CUSTOM_DOMAIN=1 (phase B) needs WFP_SUBDOMAIN and WFP_ZONE_ID. None of these has a default.
# PURGE_BUDGET_RESIDENT=1 (mr1214 #2548): pf-purge-budget is the lead's resident on this account. Present, it is left as it is; absent, this run STOPS (exit 1)
# and never deploys it. A conformance box sets it, with SITES=none, to make its shared pieces (tests/conformance/box-job.sh box_shared_make).
# With SITES=none the build and the engine check are skipped: nothing built is uploaded without a site (a box has no build yet; its sites build themselves).
# The token needs Workers Scripts, Workers KV, Workers for Platforms and R2
# edit. No API Tokens permission: the bucket keys are temporary R2 credentials (#273).
#
# Order: the namespace and the site map, the outbound Worker (the dispatchers
# bind it), the account's purge budget pf-purge-budget when it is absent (the
# sites bind it, #699 part B), then each site (site.sh up), then the stale-entry
# probe and check.py. Remove it all with down.sh.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
need_account
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
# #1889: every value this run needs and has no default for is checked before the build and the first write.
need_phase_b || exit 2
saas_inputs up || exit 2
saas_zone_check || exit 2 # #1904: the zone is this account's and holds the fallback hostname
SITES=${SITES:-one two}
# #1934: SITES=none makes the shared pieces and no site (a newcomer who adds a site later with site add). Unset or empty
# keeps the default.
[ "$SITES" != none ] || SITES=
for s in $SITES; do valid_site "$s" || { echo "bad site name: $s" >&2; exit 2; }; done
# #639, #693: full on a live site is refused before the build and every upload. 1 and unset are unchanged.
for s in $SITES; do obs_refuse_full "$s" || exit 2; done
# #736: FAULT_INJECT is refused before the build and every upload too (deploy/fault-inject.sh).
for s in $SITES; do fault_inject_var "$s" >/dev/null || exit 2; done
# #764: conformance content is refused before the build and every upload too (deploy/conformance.sh).
for s in $SITES; do conformance_var "$s" || exit 2; done
report_logpush_jobs
umask 077
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
mkdir -p "$GEN"

# #394: the remote packs by default (0 opts out), before the build and every render read them.
remote_pack_defaults
# mr1214 #2548: with no site (SITES=none) nothing built is uploaded (the outbound Worker, the dispatchers and the probes carry no runtime build), so the
# build and the engine check are skipped: a box that makes only the shared pieces has no build yet, and its sites build themselves (site add, BUILD=1).
if [ -n "$SITES" ]; then
  build_lock || exit $? # #5157: held until up.sh ends, over every site.sh up; each of them takes its own site lock
  [ "${BUILD:-1}" = 0 ] || build_dosql
  # #827: with BUILD=0 the build came from elsewhere; it must be for the engine vendor/ holds now.
  # shellcheck source=../../runtime/engine.sh
  ( . "$APP/engine.sh" && engine_build_check "$APP" ) || exit 2
  # #5225: a staged cache that site.sh up refuses must stop the run here, before the shared part is applied.
  staged_cache_check || { echo "up.sh: REFUSED before any change: the staged OPcache is not usable" >&2; exit 2; }
fi

deploy_outbound() {
  log "outbound Worker $OUTBOUND"
  render_outbound > "$GEN/outbound.toml"
  wrangler_deploy "$GEN" "$W/outbound.log" --config outbound.toml || { tail -20 "$W/outbound.log"; exit 1; }
}
deploy_shared_dispatcher() { # needs KV_ID and the outbound Worker (its config binds both; a missing service target fails the deploy)
  log "shared dispatcher $SHARED_DISPATCHER"
  render_shared_dispatcher "$KV_ID" > "$GEN/$SHARED_DISPATCHER.toml"
  wrangler_deploy "$GEN" "$W/dispatch.log" --config "$SHARED_DISPATCHER.toml" || { tail -20 "$W/dispatch.log"; exit 1; }
}
tfr_init shared -input=false >/dev/null || { echo "up.sh: terraform init of the shared root failed (read the error above); nothing was changed" >&2; exit 1; }
DISPATCHER_DONE=0
OUTBOUND_DONE=0
# #1976: the SaaS `*/*` route points at the dispatcher, and Cloudflare refuses a route to a Worker that does not exist (HTTP 400, code
# 10019). The dispatcher's config needs the site map id, which the shared apply makes, and the outbound Worker its binding names. So
# with a SaaS zone set (phase A too) the shared apply is in TWO stages: (1) only the namespace and the site map, (2) the outbound Worker
# and the dispatcher, (3) the full apply, which makes the fallback record, the rulesets and last the route (#1907). Both applies go
# through shared_apply, so the no-delete guard reads each plan. No SaaS zone: one apply, as before.
if [ -n "${TF_VAR_saas_zone_id:-}" ]; then
  # Stage 1 is skipped when the state already holds the namespace and the site map (a rerun, or a state made before #1889 that holds the
  # five SaaS resources at un-indexed addresses): a -target call on that state fails ("Moved resource instances excluded by targeting"),
  # and the full apply below records the moves. A state that cannot be read stops the run here, before any write.
  STATE_ADDRS=$(shared_state_addrs) || { echo "REFUSED: the shared state could not be read, so a SaaS run cannot tell a fresh state from a pre-#1889 one. Nothing was changed." >&2; exit 2; }
  if grep -qx 'cloudflare_workers_for_platforms_dispatch_namespace.wfp' <<<"$STATE_ADDRS" && grep -qx 'cloudflare_workers_kv_namespace.sites' <<<"$STATE_ADDRS"; then
    log "shared, stage 1 skipped: the namespace and the site map are already in the state (the full apply below records any moves)"
  else
    log "shared, stage 1: namespace $NAMESPACE and the site map only (the dispatcher needs the site map id before the route)"
    shared_apply "$NAMESPACE" -target=cloudflare_workers_for_platforms_dispatch_namespace.wfp -target=cloudflare_workers_kv_namespace.sites || exit $?
  fi
  KV_ID=$(tfr shared output -raw kv_namespace_id)
  deploy_outbound; OUTBOUND_DONE=1
  deploy_shared_dispatcher; DISPATCHER_DONE=1
fi
log "shared: namespace $NAMESPACE and the site map${TF_VAR_saas_zone_id:+, then the SaaS zone resources (the route last)}"
# #1889 B1: plan to a file, refuse any delete (exit 2), apply that file.
shared_apply "$NAMESPACE" || exit $?
KV_ID=$(tfr shared output -raw kv_namespace_id)
SUB=$(subdomain)

[ "$OUTBOUND_DONE" = 1 ] || deploy_outbound

# #699 part B: ONE purge budget per account, shared by every namespace and every deploy.sh site. Created when absent;
# a present one is left as it is (its state is the account's). Unreadable: not deployed, and the sites keep part A's
# own rules (fail-open), never a guess.
log "purge budget $PURGE_BUDGET_SCRIPT (one per account, #699)"
case "$(purge_budget_present)" in
  yes) echo "  present: left as it is" ;;
  no)
    # mr1214 #2548 (threat model MUST 12): PURGE_BUDGET_RESIDENT=1 says the budget is a resident the lead deploys, never this run: absent is a stop.
    [ "${PURGE_BUDGET_RESIDENT:-0}" != 1 ] || { echo "  $PURGE_BUDGET_SCRIPT is absent and PURGE_BUDGET_RESIDENT=1: it is the lead's resident, this run does not deploy it. Deploy it first (deploy/purge-budget), then run this again." >&2; exit 1; }
    render_purge_budget > "$GEN/purge-budget.toml"
    wrangler_deploy "$GEN" "$W/purge-budget.log" --config purge-budget.toml || { tail -20 "$W/purge-budget.log"; exit 1; }
    [ "$(purge_budget_present)" = yes ] || { echo "  $PURGE_BUDGET_SCRIPT was deployed but does not read back" >&2; exit 1; }
    echo "  deployed, and read back" ;;
  *) echo "  its presence could NOT be read: not deployed; the sites keep part A's own rules (fail-open)" >&2 ;;
esac

# Phase B (#138): the ONE shared dispatcher wp-dispatch, deployed once before
# any site, because each site's Custom Domain attaches to it (the service must
# exist at attach time). Phase A deploys a per-site dispatcher in site.sh
# instead, so this is skipped. Nothing here routes a zone; the Custom Domains
# are the CR #138 live-apply step.
# #1976: with a SaaS zone it was already deployed before the route, and is not deployed twice.
if [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] && [ "$DISPATCHER_DONE" != 1 ]; then
  deploy_shared_dispatcher
fi

# #5088: site.sh up refuses a held site. Say which site stopped the run; the sites after it are not deployed.
for s in $SITES; do
  "$WFP/site.sh" up "$s" || { rc=$?; echo "up.sh: STOPPED at site $s (site.sh up exit $rc; read its message above). The sites after it were not deployed." >&2; exit "$rc"; }
done

# The stale-entry probe (#35 condition b): a dispatcher copy whose entry names
# a script that is not in the namespace must answer 404 not-deployed. The entry
# is written before the hostname exists, as for a site.
log "probe $WFP_PROBE: an entry for a script that does not exist"
PROBE_HOST="$WFP_PROBE.$SUB.workers.dev"
c=$(api_code PUT "/storage/kv/namespaces/$KV_ID/values/$PROBE_HOST" -H 'content-type: text/plain' --data '{"script": "site-probe", "outbound": true}')
[ "$c" = 200 ] || { echo "the probe entry was not written (HTTP $c)" >&2; exit 1; }
render_dispatcher "${WFP_PROBE#wp-}" "$KV_ID" > "$GEN/$WFP_PROBE.toml"
wrangler_deploy "$GEN" "$W/probe.log" --config "$WFP_PROBE.toml" || { tail -20 "$W/probe.log"; exit 1; }

# The Workers Cache probe (docs/research/wfp.md open (b)): the same tiny cached Worker in
# the namespace (behind wp-cacheprobe) and as a normal Worker (the control).
if [ "${CACHE_PROBE:-1}" = 1 ]; then
  log "cache probe: site-cacheprobe in $NAMESPACE, behind wp-cacheprobe; control wp-cacheprobe-direct"
  render_cacheprobe site-cacheprobe false > "$GEN/site-cacheprobe.toml"
  (cd "$GEN" && "$ROOT/deploy/wr" deploy --config site-cacheprobe.toml --dispatch-namespace "$NAMESPACE") > "$W/cp1.log" 2>&1 || { tail -20 "$W/cp1.log"; exit 1; }
  c=$(api_code PUT "/storage/kv/namespaces/$KV_ID/values/wp-cacheprobe.$SUB.workers.dev" -H 'content-type: text/plain' --data '{"script": "site-cacheprobe", "outbound": true}')
  [ "$c" = 200 ] || { echo "the cache probe entry was not written (HTTP $c)" >&2; exit 1; }
  render_dispatcher cacheprobe "$KV_ID" > "$GEN/wp-cacheprobe.toml"
  wrangler_deploy "$GEN" "$W/cp2.log" --config wp-cacheprobe.toml || { tail -20 "$W/cp2.log"; exit 1; }
  render_cacheprobe wp-cacheprobe-direct true > "$GEN/wp-cacheprobe-direct.toml"
  wrangler_deploy "$GEN" "$W/cp3.log" --config wp-cacheprobe-direct.toml || { tail -20 "$W/cp3.log"; exit 1; }
fi

# Every script binds only its own resources (bindings.py, #35 slice 4).
log "bindings: read back from the API"
# #1786: a kind a site is audited against the Hyperdrive id its workspace records (an adopted onboard config is not named
# wp-wfp-<site>); a site with none recorded keeps the name rule.
BARGS=(); while IFS= read -r a; do [ -n "$a" ] && BARGS+=("$a"); done <<< "$(bindings_args $SITES)"  # no process substitution (macOS bash 3.2)
# #1934: with no site there is nothing to read back (bindings.py needs one site).
if [ -n "$SITES" ]; then
  # #1959: terraform/site is initialized only by a site deploy, so the select belongs here, never on the SITES=none path
  (cd "$WFP/terraform/site" && terraform workspace select default >/dev/null)
  NAMESPACE=$NAMESPACE OUTBOUND=$OUTBOUND KV_ID=$KV_ID python3 -I "$WFP/bindings.py" "${BARGS[@]}"
else echo "  no site: nothing to read back"; fi

if [ "${CHECK:-1}" = 1 ] && [ -z "$SITES" ]; then
  echo "check.py: skipped (SITES=none: it checks sites)"
elif [ "${CHECK:-1}" = 1 ]; then
  log "check.py"
  # The site secrets go to check.py in a file of this run (0600), not in argv.
  for s in $SITES; do
    { tfr site workspace select "$s" >/dev/null && SITE_TF_WORKSPACE=$s tfr site output -json; } \
      | python3 -c 'import json, sys; o = {k: v["value"] for k, v in json.load(sys.stdin).items()}; print(json.dumps({"site": sys.argv[1], "host": o.get("hostname", ""), "admin_password": o["admin_password"], "spike_token": o["spike_token"]}))' "$s"
  done > "$W/sites.jsonl"
  (cd "$WFP/terraform/site" && terraform workspace select default >/dev/null)
  CACHE_PROBE=${CACHE_PROBE:-1} SUB=$SUB NAMESPACE=$NAMESPACE KV_ID=$KV_ID SITES_FILE="$W/sites.jsonl" WFP_CUSTOM_DOMAIN=${WFP_CUSTOM_DOMAIN:-0} WFP_SUBDOMAIN="$WFP_SUBDOMAIN" WFP_PROBE="$WFP_PROBE" python3 -I "$WFP/check.py"
fi
echo
# The hostname each workspace records (#5141: an existing site keeps its own), else the computed one.
if [ -n "$SITES" ]; then
  printf 'up:'
  for s in $SITES; do
    h=$(cd "$WFP/terraform/site" && TF_WORKSPACE=$s terraform output -raw hostname 2>/dev/null) || h=""
    printf ' https://%s' "${h:-$(site_host "$s" "$SUB")}"
  done
  echo
else echo "up: shared pieces only (SITES=none); add a site with deploy/wfp/site add"; fi
saas_summary
