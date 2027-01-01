#!/bin/bash
# One site of the reference deployment (issue #35, deploy/wfp).
#   CLOUDFLARE_API_TOKEN=... deploy/wfp/site.sh up <name>
#   CLOUDFLARE_API_TOKEN=... deploy/wfp/site.sh down <name>
# up.sh and down.sh call it for each site; slice 3 makes it "site add/remove".
# The shared pieces (up.sh) must exist. b-dosql must be built (up.sh builds it).
#
# up, in the order of the #35 design (a KV entry must exist before its
# hostname is ever requested, or the "absent" answer is cached):
#   1. the site's Terraform workspace: media bucket, secrets, site map entry
#   2. the user Worker site-<name> in the namespace (b-dosql), with its secrets
#   3. the dispatcher copy wp-<name> on workers.dev: the site's hostname, and (#533) the daily
#      cron of its scheduled snapshot, with the site's SNAPSHOT_TOKEN
#   4. wait for the site, then install WordPress
# down, the other way round, each step checked against the API before the next:
#   1. the dispatcher copy (the hostname)   2. the user Worker
#   3. the bucket emptied, then the workspace destroyed (bucket, secrets, entry)
set -euo pipefail
. "$(dirname "$0")/lib.sh"
# shellcheck source=r2-name-retry.sh
. "$WFP/r2-name-retry.sh"
# shellcheck source=../install.sh
. "$ROOT/deploy/install.sh"  # install_wordpress: the one install check, shared with deploy.sh (#605, #811)
need_account
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
cmd=${1:-}; s=${2:-}
# #1889 D1: phase B needs its subdomain and zone before any write. Only up: a down uses the hostname and zone the workspace recorded (D4).
if [ "$cmd" = up ]; then need_phase_b || exit 2; fi
valid_site "$s" || { echo "usage: site.sh up|down <name> (lower case, digits, hyphens; 1 to 30; not probe, not auto)" >&2; exit 2; }
# #639, #693: full on a live site is refused before Terraform, the API, or the user Worker upload.
if [ "$cmd" = up ]; then obs_refuse_full "$s" || exit 2; dispatch_perf_log_var "$s" > /dev/null || exit 2; fi
# #736: FAULT_INJECT is refused before any step too (deploy/fault-inject.sh).
if [ "$cmd" = up ]; then fault_inject_var "$s" >/dev/null || exit 2; fi
# #764: conformance content is refused before any step too (deploy/conformance.sh).
if [ "$cmd" = up ]; then conformance_var "$s" || exit 2; fi
umask 077
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
mkdir -p "$GEN"
# #2182: no kv_namespace_id output (a failed up.sh leaves none) is an answer in our own words, not a raw Terraform error.
# #5244: the shared outputs are read once, here. A failed read is not "no such output": the command stops.
if ! shared_outputs_read; then
  echo "site.sh $cmd $s: nothing was changed (WFP_STATE=${WFP_STATE:-local})" >&2
  echo "If this stack keeps its state in R2, use WFP_STATE=r2 and the same state settings as setup." >&2
  if [ "$cmd" = up ]; then exit 2; fi
  exit 1
fi
if ! KV_ID=$(shared_output kv_namespace_id); then
  echo "site.sh $cmd $s: the shared stack has no kv_namespace_id output (run deploy/wfp/up.sh first; a failed up.sh leaves none); nothing was changed" >&2
  exit 1
fi
SUB=$(subdomain)
D=$(dispatcher_name "$s"); U=$(user_script "$s")
HOST="$(site_host "$s" "$SUB")"; ORIGIN="https://$HOST" # phase A workers.dev, phase B the Custom Domain (lib.sh)
# #1700: partly set or malformed Access values are refused before any change (#5244). Which site gets them is decided below,
# on the recorded hostname.
if [ "$cmd" = up ]; then access_gate_check || { echo "site.sh up $s: nothing was changed" >&2; exit 2; }; fi
# Phase B (#138): true attaches this site's Custom Domain (terraform); false
# (the default) is phase A, workers.dev only.
CD=$([ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] && echo true || echo false)
VARS=(-var "name=$s" -var "hostname=$HOST" -var "kv_namespace_id=$KV_ID" -var "custom_domain=$CD")
# #1319: a NEW kind a site (site add made its Hyperdrive config first, SITE_HD_ID). An existing site's kind and
# Hyperdrive id come from its state instead (lib.sh site_vars, REC_VARS), on up and on down.
SITE_KIND=${SITE_KIND:-b-dosql}
if [ "$cmd" = up ] && [ "$SITE_KIND" = a ]; then
  [[ "${SITE_HD_ID:-}" =~ ^[0-9a-f]{32}$ ]] || { echo "site.sh up: a kind a site needs SITE_HD_ID (deploy/wfp/site add makes the config)" >&2; exit 2; }
  VARS+=(-var "kind=a" -var "hyperdrive_id=$SITE_HD_ID")
fi
# #2085 (R5, R8): a failed terraform init stops the command in its own line. In a down it says what this remove already took
# (DOWN_DONE here, SITE_REMOVE_DONE_BEFORE from the first pass of a kind a remove), what is still there (read by name from the API,
# yes, no or unknown; no Terraform output, no API body), and that site remove must be run again.
DOWN_DONE=""
down_done() { DOWN_DONE="${DOWN_DONE}${DOWN_DONE:+, }$1"; }
down_init_stop() { # down_init_stop <where>
  echo "site $s: terraform init failed $1 (the registry or the state backend; read the error above, after the retries)" >&2
  echo "site $s: removed by this remove so far: ${SITE_REMOVE_DONE_BEFORE:+$SITE_REMOVE_DONE_BEFORE; then }${DOWN_DONE:-nothing in this pass}" >&2
  echo "site $s: parts of the site now (read by name from the API):" >&2
  remove_leftovers "$s"
  echo "site $s: NOT fully removed: run deploy/wfp/site remove $s again when the registry and the state answer" >&2
  exit 1
}
# #2165 (TM-FI1211-39): is there a workspace for this site? THREE answers, as has_ws in deploy/wfp/site: 0 yes (it is selected now),
# 1 no (the select failed AND the workspace list was read and does not hold it), 2 unreadable (the select failed and the list cannot
# be read, or the list holds the workspace so the select failed for another reason). A failed select alone is never read as "no
# workspace": the site's recorded hostname and Custom Domain are in that workspace, and a down that goes on without them removes the
# wrong site map entry and leaves the real one routing the hostname.
ws_state() { # ws_state <site>
  local l
  SITE_TF_WORKSPACE=""
  if tfr site workspace select "$1" >/dev/null 2>&1; then SITE_TF_WORKSPACE=$1; return 0; fi
  l=$(list_sites) || return 2
  if grep -qx "$1" <<<"$l"; then return 2; fi
  return 1
}
# The stop for answer 2: before the next delete, what this run removed, what is still up (read by name), how to run it again.
down_ws_stop() { # down_ws_stop <where>
  echo "site $s: the workspace could not be selected or listed $1 (neither 'no workspace' nor 'workspace gone'; read the error above)" >&2
  echo "site $s: removed by this remove so far: ${SITE_REMOVE_DONE_BEFORE:+$SITE_REMOVE_DONE_BEFORE; then }${DOWN_DONE:-nothing in this pass}" >&2
  echo "site $s: still up (read by name from the API):" >&2
  remove_leftovers "$s"
  echo "site $s: NOT fully removed: run deploy/wfp/site remove $s again when the state answers" >&2
  exit 1
}
# #5088: an up applies the site map entry and the data_hold output from THIS run's variables, which carry no hold, so an up over
# a held site (#515) removed the hold. Both records are read before this run makes a workspace, applies or uploads, and a hold
# or an unread record refuses (exit 2). The map: the hostname the workspace records, else the computed one; only a confirmed 404
# is "no entry". The state: only a workspace that exists; a state never applied, or from before data_hold, holds nothing.
up_unread() { echo "site.sh up $s: the recovery hold could not be read ($1); nothing was changed" >&2; exit 2; }
up_hold_check() {
  local l rec code key="$HOST" map="" state=""
  l=$(list_sites) || up_unread "the workspace list"
  if grep -qx "$s" <<<"$l"; then
    tfr site workspace select "$s" >/dev/null || up_unread "the site's workspace could not be selected"
    SITE_TF_WORKSPACE=$s
    rec=$(site_recorded) || up_unread "the site's Terraform state"
    [ -z "$rec" ] || key=${rec%% *}
    state=$(site_read output -raw data_hold) || { [ $? = 3 ] || up_unread "the site's Terraform state"; state=""; }
  fi
  if ! map=$(entry_field "$key" data_hold 2>/dev/null); then
    code=$(api_code GET "/storage/kv/namespaces/$KV_ID/values/$key") || code=000
    [ "$code" = 404 ] || up_unread "the site map entry $key, HTTP $code"
    map=""
  fi
  [ -n "$map$state" ] || return 0
  echo "site.sh up $s: REFUSED: a rollback's data restore failed, so the database may be PARTIAL (#515). The hold: site map ${map:-none}, Terraform state ${state:-none}. Nothing was changed." >&2
  print_restore_help "$s" "https://$key" "$(media_bucket "$s")" "$map" "$state"
  exit 2
}
site_lock "$s" || exit $? # #5089: up and down change the site
[ "$cmd" != up ] || up_hold_check

# #5141: an up over a site that was applied before keeps what its workspace records (hostname, Custom Domain, zone, kind,
# Hyperdrive id: lib.sh site_vars), as update, import, remove and down do. A computed hostname would re-key the site map
# entry and move the Custom Domain. A run that asks for a different phase or kind is refused. A workspace with no recorded
# hostname (a new site) keeps this run's values.
# Terraform saves the root outputs of a first apply that FAILED too, so a half-made site has a recorded hostname. Its two signs:
# a hostname outside workers.dev with no Custom Domain in the state (up makes such a hostname only with the Custom Domain), and a
# recorded Hyperdrive id with no kind a object cache namespace.
up_refuse() { echo "site.sh up $s: REFUSED: $1. Nothing was changed." >&2; exit 2; }
up_recorded() {
  local l rec v hd half_a=""
  l=$(list_sites) || up_refuse "the workspace list could not be read"
  grep -qx "$s" <<<"$l" || return 0
  SITE_TF_WORKSPACE=$s
  tfr site workspace select "$s" >/dev/null || up_refuse "the site's workspace could not be selected"
  rec=$(site_recorded) || exit 1
  [ -n "$rec" ] || return 0
  site_vars "$s" "$SUB" "$KV_ID" || exit 1
  if [ "$REC_KIND" != a ]; then
    hd=$(site_read output -raw hyperdrive_id) || { [ $? = 3 ] || exit 1; hd=""; }
    [[ "$hd" =~ ^[0-9a-f]{32}$ ]] && half_a=1
  fi
  if [ -n "$half_a" ]; then
    [ "$SITE_KIND" = a ] || up_refuse "the first apply of this kind a site did not finish, and this run is kind b-dosql (run it again with SITE_KIND=a)"
  elif [ "$REC_KIND" = a ]; then
    [ "$SITE_KIND" = a ] || up_refuse "the site is recorded as kind a, and up deploys kind b-dosql over it (use deploy/wfp/site update $s)"
  else
    [ "$SITE_KIND" != a ] || up_refuse "the site is recorded as kind b-dosql, and this run has SITE_KIND=a"
  fi
  if [ "$REC_CD" != true ]; then
    case "$REC_HOST" in
      *.workers.dev)
        [ "${WFP_CUSTOM_DOMAIN:-0}" != 1 ] || up_refuse "the site is recorded on $REC_HOST with no Custom Domain, and this run has WFP_CUSTOM_DOMAIN=1; up does not move a site (run it without WFP_CUSTOM_DOMAIN)" ;;
      *)
        [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] && [ "$REC_HOST" = "$HOST" ] || up_refuse "the site is recorded on $REC_HOST and its Custom Domain was not made (a first apply that failed); run it again with WFP_CUSTOM_DOMAIN=1 and the WFP_SUBDOMAIN of that hostname"
        # This run's own half-made site: this run's values, and the recorded hold.
        for v in "${REC_VARS[@]}"; do case "$v" in data_hold=*) VARS+=(-var "$v") ;; esac; done
        return 0 ;;
    esac
  fi
  HOST=$REC_HOST; ORIGIN="https://$HOST"; CD=$REC_CD; VARS=("${REC_VARS[@]}")
  [ -z "$half_a" ] || VARS+=(-var "kind=a" -var "hyperdrive_id=$SITE_HD_ID")
  if [ "$CD" = true ]; then WFP_CUSTOM_DOMAIN=1; else WFP_CUSTOM_DOMAIN=0; fi
}
[ "$cmd" != up ] || up_recorded
# #1700: ACCESS_AUD and ACCESS_TEAM, only with access_enabled and only for the covered hostname: the recorded one, when the
# site has one. Still before the first write.
if [ "$cmd" = up ]; then access_gate_env "$HOST" || { echo "site.sh up $s: nothing was changed" >&2; exit 2; }; fi
# #5280: this run must not take the Access check from a live Worker unsaid. On each up: a Worker can be there with no
# workspace in the list (#5291).
if [ "$cmd" = up ]; then access_live_check "$U" || { echo "site.sh up $s: nothing was changed" >&2; exit 2; }; fi

# down: an existing site's workspace records its hostname, Custom Domain and
# zone (lib.sh site_vars); those win, so a remove of a site on its own apex
# detaches and deletes exactly what it has.
if [ "$cmd" = down ]; then
  tfr_init site -input=false >/dev/null || down_init_stop "at the start of this down"
  wsr=0; ws_state "$s" || wsr=$?
  [ "$wsr" != 2 ] || down_ws_stop "at the start of this down"
  if [ "$wsr" = 0 ]; then
    site_vars "$s" "$SUB" "$KV_ID" || exit 1
    HOST=$REC_HOST; ORIGIN="https://$HOST"; CD=$REC_CD; VARS=("${REC_VARS[@]}"); if [ "$REC_KIND" = a ]; then SITE_KIND=a; elif site_b_known; then export SITE_B_KNOWN=1; fi
    [ "$CD" = true ] && WFP_CUSTOM_DOMAIN=1
    tfr site workspace select default >/dev/null
    SITE_TF_WORKSPACE=""
  fi
fi
# The id of the built bundle (build.sh writes build/build-id.js), recorded in
# the entry so "site update" has a rollback target (issue #35 slice 5). The
# config hash is recorded after the upload, once the rendered config and the
# secret key names exist (#421).
BUILD_ID=$(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js" 2>/dev/null || true); BUILD_ID=${BUILD_ID:-unknown}
# #5208: up uploads the staged build over the site, so over a verified build (the entry has a config hash, the content mark too)
# it runs the same inputs check as site update. A site with no hash (a first apply or an upload that did not finish) is refused
# only where a recorded or live content build would be replaced by a plain one, so the run that finishes it still goes on.
# site.sh never builds: the staged id says whether this run has content (#5215). No entry (a new site): no check.
up_inputs_check() {
  local build hash live="" tok="" content=0 code=404 woo=0 st
  # #5225: a failed priming leaves an empty OPcache in the staged build. A new site is refused too.
  staged_cache_check || up_refuse "this run would upload the staged build $BUILD_ID, and its OPcache is not usable"
  if ! build=$(entry_field "$HOST" build 2>/dev/null); then
    st=$(api_code GET "/storage/kv/namespaces/$KV_ID/values/$HOST") || st=000
    [ "$st" = 404 ] || up_refuse "the site map entry $HOST could not be read, HTTP $st"
    return 0
  fi
  hash=$(entry_field "$HOST" config_hash 2>/dev/null) || up_refuse "the site map entry $HOST could not be read"
  if [ -n "${SITE_TF_WORKSPACE:-}" ]; then tok=$(tfr site output -raw spike_token 2>/dev/null) || tok=""; fi
  [ -z "$tok" ] || live=$(live_build_once "$ORIGIN" "$tok" "$SITE_KIND") || live=""
  ! content_id "$BUILD_ID" || content=1
  if [ -n "$hash" ]; then
    code=$(store_api_code "$ORIGIN"); woo=$(BUILD=0 upload_primes_woo) || exit 2 # up always uploads the staged build
  else
    hash=none # no Store API check and no refusal for an unreadable live id
  fi
  update_inputs_check "$build" "$code" "$woo" "$content" "$live" "$hash" \
    || up_refuse "this run would upload the staged build $BUILD_ID. Build with the site's content inputs (up.sh), or use deploy/wfp/site update $s. A store needs a staged build with a primed OPcache (WOO_ACTIVE=1 at the build). $(staged_cache_note)"
}
[ "$cmd" != up ] || up_inputs_check
out() { tfr site output -raw "$1"; }
ws() { tfr_init site -input=false >/dev/null && tfr site workspace select -or-create "$s" >/dev/null && SITE_TF_WORKSPACE=$s; }

if [ "$cmd" = up ]; then
  log "site $s: data plane and site map entry (workspace $s)"
  kv_wait_writable "$KV_ID"
  ws || { echo "site $s: terraform init or the workspace select failed (read the error above); nothing was made by this step" >&2; exit 1; }
  # #1547: an add right after a remove of the same name meets R2's one-minute name block (code 10073): retry on that code only, bounded.
  apply_r2_name_retry "$W/apply.err" tfr site apply -input=false -auto-approve "${VARS[@]}" -var "build=$BUILD_ID"

  log "site $s: user Worker $U in $NAMESPACE"
  CONF="$APP/wrangler.deploy.wfp-$s.toml"
  purge_budget_decide "site $s" # #699 part B
  render_user "$s" "$ORIGIN" > "$CONF"
  tfr site output -json | site_secrets_json "$W/secrets.json"
  # WP_VECTORIZE_SEARCH (#330): the binding needs its index to exist at deploy.
  if search_on; then ensure_search_index "$s" || { rc=$?; rm -f "$W/secrets.json"; exit "$rc"; }; fi # #1915: 2 is a refusal (an index not proven this site's), passed on as it is, before any upload
  # #569: a remote build is never uploaded without its ASSETS binding and /_pf/ first.
  remote_assets_check "$CONF" "$APP" || { rm -f "$W/secrets.json"; exit 2; }
  bundle_size_check || exit 1
  (cd "$APP" && "$ROOT/deploy/wr" deploy --config "$CONF" --dispatch-namespace "$NAMESPACE" --secrets-file "$W/secrets.json") > "$W/user.log" 2>&1 \
    || { rm -f "$W/secrets.json"; tail -20 "$W/user.log"; exit 1; }
  # #639: logs on (OBSERVABILITY 1 or full): redact the query strings now, before the dispatcher routes
  # the site, or turn the logs off and stop the add (fail closed, lib.sh obs_redact_site).
  obs_redact_site "$NAMESPACE" "$U" "$CONF" || { rm -f "$W/secrets.json"; echo "site $s: the user Worker is UPLOADED but not routed, and its query-string redaction did NOT read back, so its logs are now OFF (or could not be turned off: read the line above); the add stops" >&2; exit 1; }
  # The salts exist only after the workspace apply above, so the hash is a second
  # apply. It records the hash next to the build id. If this apply fails, the
  # entry has no hash and the next site update uploads once.
  CH=$(config_hash "$CONF" "$W/secrets.json") || { rm -f "$W/secrets.json"; exit 1; }
  rm -f "$W/secrets.json"
  tfr site apply -input=false -auto-approve "${VARS[@]}" -var "build=$BUILD_ID" -var "config_hash=$CH" >/dev/null
  grep -E 'Total Upload|Current Version' "$W/user.log" || true

  if [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ]; then
    log "site $s: phase B, routed by the shared $SHARED_DISPATCHER and this site's Custom Domain $HOST (attached by the workspace apply above)"
    log "site $s: its cron-only copy $D (no route, no workers.dev), for the scheduled snapshot (#533)"
    render_site_dispatcher "$s" "$KV_ID" cron-only > "$GEN/$D.toml" || exit 1
    tfr site output -json | dispatcher_secrets_json "$W/disp-secrets.json"
    wrangler_deploy "$GEN" "$W/disp.log" --config "$D.toml" --secrets-file "$W/disp-secrets.json" || { rm -f "$W/disp-secrets.json"; tail -20 "$W/disp.log"; exit 1; }
    rm -f "$W/disp-secrets.json"
    # #783: a retried wrangler deploy is not proof the script exists. Do not wait without it.
    dispatcher_script_present "$D" || exit 1
    obs_redact_site - "$D" "$GEN/$D.toml" || { echo "site $s: the cron-only copy $D is DEPLOYED, but its query-string redaction did NOT read back, so its logs are now OFF (or could not be turned off: check). Run site schedule $s to retry." >&2; exit 1; }
    cron_copy_check "$D" || exit 1
    echo "  $D: workers.dev and previews off, no Custom Domain (read back)"
  else
    if [ "$SITE_KIND" = a ]; then
      # #1319: no scheduled snapshot: /_dbsnapshot dumps a b-dosql site's own SQLite, and a kind a site's data is the
      # owner's MySQL (the owner backs it up). The empty list also clears a cron.
      log "site $s: dispatcher $D (kind a: no scheduled snapshot)"
      SNAPSHOT_CRON=off render_site_dispatcher "$s" "$KV_ID" > "$GEN/$D.toml" || exit 1
    else
    log "site $s: dispatcher $D, with the scheduled snapshot of this site (#533)"
    render_site_dispatcher "$s" "$KV_ID" > "$GEN/$D.toml" || exit 1
    fi
    tfr site output -json | dispatcher_secrets_json "$W/disp-secrets.json"
    wrangler_deploy "$GEN" "$W/disp.log" --config "$D.toml" --secrets-file "$W/disp-secrets.json" || { rm -f "$W/disp-secrets.json"; tail -20 "$W/disp.log"; exit 1; }
    rm -f "$W/disp-secrets.json"
    # #783: a retried wrangler deploy is not proof the script exists. Do not wait without it.
    dispatcher_script_present "$D" || exit 1
    grep -q "$ORIGIN" "$W/disp.log" || { echo "the dispatcher did not deploy to $ORIGIN:" >&2; tail -5 "$W/disp.log" >&2; exit 1; }
    # #767: logs on (OBSERVABILITY 1 or full): the dispatcher's query strings are redacted too, or its logs go off.
    obs_redact_site - "$D" "$GEN/$D.toml" || { echo "site $s: the dispatcher $D is DEPLOYED, but its query-string redaction did NOT read back, so its logs are now OFF (or could not be turned off: check). Run site schedule $s to retry." >&2; exit 1; }
  fi

  log "site $s: wait for $ORIGIN (the site itself, lib.sh wait_site), then install"
  wait_site "$ORIGIN"
  # #1545: a kind a add refuses a MySQL user whose grants reach past MYSQL_DATABASE, BEFORE the install writes to it.
  # Exit 42 tells site add to run the remove (a refusal leaves nothing). Only token-gated paths answer until then.
  if [ "$SITE_KIND" = a ]; then
    kind_a_grants_check "$ORIGIN" "$(out spike_token)" || { [ "${GRANTS_READ_FAILED:-0}" = 1 ] && { echo "site $s: the grants guard could not read the grants (HTTP status above); REFUSED, nothing was installed" >&2; exit 43; }; echo "site $s: the MySQL user is REFUSED (the grants guard, #1545); nothing was installed" >&2; exit 42; }
    echo "  grants guard: the MySQL user reaches $MYSQL_DATABASE only (read back through the site's Hyperdrive binding)"
  fi
  # #605: the SAME install check as deploy.sh (deploy/install.sh install_wordpress, #811), so the two cannot drift.
  # The one-read check here stopped a site add whose install had worked (an answer cut off in transit, TAG
  # 11162233) and passed an answer that said installed false. install_wordpress posts until the envelope's out
  # says installed true or "already" (a repeated /_install on an installed site answers "already"), retries 403,
  # 5xx, no answer and a body that is not one JSON value within INSTALL_WAIT_S, and fails at once on a JSON
  # answer that did not install. The secrets reach curl through -K, never argv; its messages never print them.
  if [ "${WOO_ACTIVE:-0}" = 1 ]; then
    log "site $s: install WordPress, then activate WooCommerce (deploy/install.sh; same as deploy.sh #661)"
  fi
  ( SPIKE_TOKEN=$(out spike_token); ADMIN_PASSWORD=$(out admin_password); export SPIKE_TOKEN ADMIN_PASSWORD
    install_wordpress "$ORIGIN" || exit 1
    if [ "${WOO_ACTIVE:-0}" = 1 ]; then
      activate_woocommerce "$ORIGIN" || exit 1
    fi
    # #1319: kind a's options versions table (#734), as deploy.sh installs it for variant a.
    if [ "$SITE_KIND" = a ] && [ "${OBJECT_CACHE_VERSIONS:-1}" != 0 ]; then
      ( . "$ROOT/deploy/a-settings.sh" && a_ocv_install "$ORIGIN" "$SPIKE_TOKEN" ) || exit 1
    fi ) || { echo "site $s: WordPress install or WooCommerce activation failed at $ORIGIN (deploy/install.sh); stopping" >&2; exit 1; }
  echo "site $s: up at $ORIGIN"
elif [ "$cmd" = down ]; then
  if [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ]; then
    log "site $s: phase B, detach the Custom Domain $HOST first (CR #138 remove order: the hostname before the entry)"
    tfr_init site -input=false >/dev/null || down_init_stop "before the Custom Domain was detached"
    wsr=0; ws_state "$s" || wsr=$?
    [ "$wsr" != 2 ] || down_ws_stop "before the Custom Domain was detached"
    if [ "$wsr" = 0 ]; then
      tfr site destroy -input=false -auto-approve "${VARS[@]}" -target=cloudflare_workers_custom_domain.site >/dev/null || true
    fi
    log "site $s: its cron-only copy $D (#533)"
    case "$(api_code GET "/workers/scripts/$D")" in
      200) (cd "$ROOT/deploy" && "$ROOT/deploy/wr" delete --name "$D" --force) > "$W/del.log" 2>&1 || tail -5 "$W/del.log"
           gone "cron-only copy $D" "/workers/scripts/$D"; down_done "cron-only copy $D" ;;
      404) echo "  no cron-only copy $D (a phase B site made before #533 has none)" ;;
      *) echo "  the cron-only copy $D cannot be read: stopping" >&2; exit 1 ;;
    esac
  else
    log "site $s: dispatcher $D (the hostname first)"
    (cd "$ROOT/deploy" && "$ROOT/deploy/wr" delete --name "$D" --force) > "$W/del.log" 2>&1 || tail -5 "$W/del.log"
    gone "dispatcher $D" "/workers/scripts/$D"; down_done "dispatcher $D"
  fi

  log "site $s: user Worker $U"
  api DELETE "/workers/dispatch/namespaces/$NAMESPACE/scripts/$U?force=true" > /dev/null || true
  # Not by the single GET's status (a deleted script can read 200 there): lib.sh ns_script_state, polled (#789).
  ns_gone "user Worker $U" "$U"; down_done "user Worker $U"

  log "site $s: search index (after the user Worker that binds it)"
  remove_search_index "$s" || exit 1; down_done "search index"

  # #1749: deploy/wfp/site remove deletes the site's PlanetScale database between this point (the user Worker is gone) and the
  # Hyperdrive config and workspace below, so it asks for a stop here and runs this down again for the rest. Every other
  # caller (down.sh, isolation.sh, site add) leaves it unset and reaches no database.
  [ "${DOWN_STOP_BEFORE_HD:-0}" != 1 ] || { log "site $s: stopped before the Hyperdrive config, as asked; the caller runs the rest"; exit 0; }

  # #1319: the Hyperdrive config wp-wfp-<name>, after the user Worker that binds it, on EVERY down: by its name, so a
  # config left by a failed kind a add (no workspace, no recorded kind) goes too, and (#1721) by the id the workspace
  # records, which is the only place an ADOPTED config's id is kept. So it goes BEFORE the workspace: were the delete to
  # fail after the workspace was gone, a second remove could no longer find an adopted config (N6). The workspace holds
  # the id as a variable only, no Hyperdrive resource, so nothing in it needs the config to exist.
  log "site $s: Hyperdrive config $(hd_name "$s") (and the config the workspace records), before the workspace"
  hd_delete "$s" || { echo "site $s: the Hyperdrive config was NOT removed and the workspace is still there, so run site remove $s again (it reads the recorded id)" >&2; exit 1; }
  down_done "Hyperdrive config"

  log "site $s: media bucket emptied, then the workspace destroyed"
  # A down never creates: no workspace means no data plane to remove.
  tfr_init site -input=false >/dev/null || down_init_stop "after the parts listed above were removed, before the bucket and the workspace"
  wsr=0; ws_state "$s" || wsr=$?
  [ "$wsr" != 2 ] || down_ws_stop "after the parts listed above were removed, before the bucket and the workspace"
  if [ "$wsr" = 0 ]; then
    # Empty the bucket with a temporary credential that can reach only that
    # bucket (lib.sh down_empty_bucket, #273).
    down_empty_bucket "$s"
    tfr site destroy -input=false -auto-approve "${VARS[@]}" >/dev/null
    # The selection must not name a deleted workspace: an init then makes it again (local state) or fails (r2 state).
    tfr site workspace select default >/dev/null || true
    tfr site workspace delete "$s" >/dev/null || { echo "site $s: its Terraform resources are destroyed, but its empty workspace was NOT deleted (read the terraform error above). Run deploy/wfp/site remove $s again: it deletes the workspace." >&2; exit 1; }
    SITE_TF_WORKSPACE="" # a read of a deleted workspace by name makes it again
    # A deleted workspace must not stay the selected one.
    tfr site workspace select default >/dev/null || echo "  site $s: the workspace is deleted, but default could not be selected (read the terraform error above)" >&2
  else
    echo "  no workspace $s: no data plane to remove (checked below)"
  fi
  gone "site map entry $HOST" "/storage/kv/namespaces/$KV_ID/values/$HOST"
  gone "bucket $(media_bucket "$s")" "/r2/buckets/$(media_bucket "$s")"
  # #1319: the object cache namespace went with the workspace; read back by its title. A b-dosql site has none and reads
  # "none". (The Hyperdrive config is deleted BEFORE the workspace: see above.)
  {
    log "site $s: object cache namespace $(oc_kv_title "$s")"
    case "$(oc_kv_state "$s")" in
      no) echo "  object cache namespace $(oc_kv_title "$s"): none (read back)" ;;
      *) echo "  object cache namespace $(oc_kv_title "$s") is NOT known to be gone: stopping" >&2; exit 1 ;;
    esac
  }
  rm -f "$APP/wrangler.deploy.wfp-$s.toml" "$GEN/$D.toml"
  echo "site $s: down"
else
  echo "usage: site.sh up|down <name>" >&2; exit 2
fi
