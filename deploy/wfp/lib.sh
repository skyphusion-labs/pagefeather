# shellcheck shell=bash
# Shared by deploy/wfp/up.sh, down.sh and the tests (issue #35). Sourced, not run.
#
# Names (docs/research/wfp.md and the #35 slice 1 design):
#   the dispatch namespace          wp-wfp
#   the site map (KV)               wp-wfp-sites: hostname -> {"script", "cpuMs", "subRequests", "outbound", "build", "config_hash"}
#   the outbound Worker             wp-wfp-outbound
#   a site's user Worker            site-<name>, in the namespace (b-dosql)
#   a site's dispatcher (phase A)   wp-<name>, a normal Worker on workers.dev; ONE script and
#                                   ONE config template for every site, only the name differs
#   a site's media bucket           wp-wfp-<name>-media
#   the stale-entry probe           wp-probe, a dispatcher copy whose entry names a script
#                                   that does not exist (it must answer 404)
# Physical paths (pwd -P), so a clone under a symlinked path deploys from the same path a rollback
# mirror uses: a symlink in the config path changes the bundle esbuild writes (#507).
WFP=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
# object_time_vars (#703, #708): the same rule as deploy.sh.
# shellcheck source=../object-time.sh
. "$WFP/../object-time.sh"
# shellcheck source=../lib/wp-cli-endpoint.sh
. "$WFP/../lib/wp-cli-endpoint.sh" # #1258: refuse DEV_LOCAL, the local spike token, and the three seams
# shellcheck source=../lib/memory-reuse.sh
. "$WFP/../lib/memory-reuse.sh" # #603: PHP_MEMORY_REUSE and BOOT_GATE, one rule with deploy/a-settings.sh
# shellcheck source=SCRIPTDIR/../lib/remote-packs.sh
. "$WFP/../lib/remote-packs.sh" # #598: OPCACHE_REMOTE and SITE_REMOTE, their default and the pack step, one rule with deploy.sh b-dosql
# shellcheck source=../purge-budget/budget.sh
. "$WFP/../purge-budget/budget.sh" # #699 part B: PURGE_BUDGET_BIND and the binding render_user appends
ROOT=$(cd "$WFP/../.." && pwd -P)
# shellcheck source=../lib/tf-init.sh
. "$WFP/../lib/tf-init.sh" # #2085: tf_init, the one place that runs `terraform init` (retry, plugin cache)
# shellcheck source=../lib/provider.sh
. "$WFP/../lib/provider.sh" # #1721: provider_apply, the provider table (provider-caps.mjs) asked from bash
# The pinned Wrangler. A test points WR at a stub.
WR=${WR:-$ROOT/deploy/wr}
# A test sets APP to a stand-in tree. A deploy leaves it unset.
APP=${APP:-$ROOT/runtime}
GEN="$WFP/gen"
NAMESPACE=${NAMESPACE:-wp-wfp}
# cf1209 (pagefeather#2069): a run on an account that holds ANOTHER stack (a test account next to the production names) names its own
# pieces. Each has the production name as its default, so nothing changes unless the run sets it:
#   WFP_OUTBOUND       the outbound Worker (default wp-wfp-outbound)
#   WFP_SITEMAP_TITLE  the site map KV title (default wp-wfp-sites; terraform/shared reads TF_VAR_sitemap_title)
#   WFP_STATE_BUCKET   the R2 state bucket of WFP_STATE=r2 (default wp-on-cf-tfstate)
# A value that is not a lower-case name of 3 to 52 characters (a-z, 0-9, hyphen) stops the caller before any write (exit 2).
for _n in WFP_OUTBOUND WFP_SITEMAP_TITLE WFP_STATE_BUCKET WFP_PROBE; do
  if [ -n "${!_n:-}" ] && ! [[ "${!_n}" =~ ^[a-z0-9][a-z0-9-]{1,50}[a-z0-9]$ ]]; then echo "$_n is not a lower-case name of 3 to 52 characters (a-z, 0-9, hyphen): [${!_n}]. Nothing was changed." >&2; exit 2; fi
done
OUTBOUND=${WFP_OUTBOUND:-wp-wfp-outbound}
WFP_PROBE=${WFP_PROBE:-wp-probe}
case "$WFP_PROBE" in
  wp-probe|wp-wfp-probe-*) ;;
  *) echo "WFP_PROBE must be wp-probe or start with wp-wfp-probe-. Nothing was changed." >&2; exit 2 ;;
esac
if [ "$WFP_PROBE" = "$OUTBOUND" ]; then
  echo "WFP_PROBE and the outbound Worker must have different names. Nothing was changed." >&2
  exit 2
fi
STATE_BUCKET_WFP=${WFP_STATE_BUCKET:-wp-on-cf-tfstate}
if [ -n "${WFP_SITEMAP_TITLE:-}" ]; then export TF_VAR_sitemap_title=$WFP_SITEMAP_TITLE; else unset TF_VAR_sitemap_title; fi
# The account has NO default: a deploy that forgot it would otherwise send its
# API calls and its Terraform plan to someone else's account id. Each entry point
# calls need_account. The reference deploy sources deploy/wfp/reference.env.
# #1987: ONE place resolves it, for up.sh, down.sh, site and every other caller. ACCOUNT_ID and CLOUDFLARE_ACCOUNT_ID (the name the docs
# and onboard use) BOTH set and DIFFERENT is a STOP (exit 2, both ids printed): a stale ACCOUNT_ID in a shell is how a teardown hits the
# wrong account. Equal, or one set: that one. Neither: the token's only account (deploy/onboard/derive-cli.mjs, #1745: more than one stops
# and lists them, exit 2; none or a failed call falls through to the guard below). A caller's CLOUDFLARE_ACCOUNT_ID is never blanked.
# The conflict is read from the CALLER's two values, once, before the merge below (a second source of lib.sh sees merged values).
# DERIVE_CF_API is a test seam. The derivation child runs with the PlanetScale service token OUT of its environment (#1749).
if [ -z "${_ACCT_CONFLICT+x}" ]; then
  _ACCT_CONFLICT=""
  for _acct_var in ACCOUNT_ID CLOUDFLARE_ACCOUNT_ID; do
    if [ -n "${!_acct_var:-}" ] && ! [[ "${!_acct_var}" =~ ^[0123456789abcdef]{32}$ ]]; then
      _ACCT_CONFLICT="$_acct_var must be 32 lower-case hex characters. Nothing was changed."
      break
    fi
  done
  unset _acct_var
  if [ -z "$_ACCT_CONFLICT" ] && [ -n "${ACCOUNT_ID:-}" ] && [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] && [ "$ACCOUNT_ID" != "$CLOUDFLARE_ACCOUNT_ID" ]; then
    _ACCT_CONFLICT="ACCOUNT_ID ($ACCOUNT_ID) and CLOUDFLARE_ACCOUNT_ID ($CLOUDFLARE_ACCOUNT_ID) are both set and differ: unset the stale one, and nothing was changed"
  fi
fi
ACCOUNT_ID=${ACCOUNT_ID:-${CLOUDFLARE_ACCOUNT_ID:-}}
if [ -n "$ACCOUNT_ID" ]; then export CLOUDFLARE_ACCOUNT_ID=$ACCOUNT_ID; fi
need_account() {
  [ -z "$_ACCT_CONFLICT" ] || { echo "$_ACCT_CONFLICT" >&2; exit 2; }
  if [ -z "$ACCOUNT_ID" ] && [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
    local derive_rc=0 derived_account
    derived_account=$(env -u PLANETSCALE_SERVICE_TOKEN -u PLANETSCALE_SERVICE_TOKEN_ID node "$WFP/../onboard/derive-cli.mjs" account) || derive_rc=$?
    case "$derive_rc" in
      0) ACCOUNT_ID=$derived_account; export CLOUDFLARE_ACCOUNT_ID=$ACCOUNT_ID
         [ -n "${WFP_API:-}" ] || API=https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID   # API was built at source time, before this
         echo "derived: ACCOUNT_ID=$ACCOUNT_ID (the only account this token sees)" ;;
      2) exit 2 ;;
    esac
  fi
  [ -n "$ACCOUNT_ID" ] || { echo "set ACCOUNT_ID to the Cloudflare account id to deploy into (the reference deploy sources deploy/wfp/reference.env)" >&2; exit 2; }
  export TF_VAR_account_id=$ACCOUNT_ID
  if [ -n "${WFP_ZONE_ID:-}" ]; then export TF_VAR_zone_id=$WFP_ZONE_ID; fi
}
# #1889: NO default on this path names a zone, an account or a subdomain. The checks below stop with a message and
# return 2 (the caller does `|| exit 2`) before any write, API call or Terraform call.
# dns_name_ok <name>: a lower-case DNS name of two or more labels: no scheme, slash, space, or leading or trailing dot.
dns_name_ok() {
  local re='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
  [ "${#1}" -le 253 ] && [[ "$1" =~ $re ]]
}
# Phase B (WFP_CUSTOM_DOMAIN=1) needs its subdomain and its zone, valid, before the first write (D1, D2). Up and add run
# it; down never does (a site's recorded hostname and zone win on a remove, D4).
need_phase_b() {
  [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] || return 0
  [ -n "${WFP_SUBDOMAIN:-}" ] || { echo "WFP_CUSTOM_DOMAIN=1 needs WFP_SUBDOMAIN, the DNS name sites get a hostname under (for example sites.example.com); it has no default. Nothing was changed." >&2; return 2; }
  dns_name_ok "$WFP_SUBDOMAIN" || { echo "WFP_SUBDOMAIN is not a lower-case DNS name (no scheme, slash, space, or leading or trailing dot): [$WFP_SUBDOMAIN]. Nothing was changed." >&2; return 2; }
  [ -n "${WFP_ZONE_ID:-}" ] || { echo "WFP_CUSTOM_DOMAIN=1 needs WFP_ZONE_ID, the id of the zone that holds WFP_SUBDOMAIN; it has no default. Nothing was changed." >&2; return 2; }
  [[ "$WFP_ZONE_ID" =~ ^[0-9a-f]{32}$ ]] || { echo "WFP_ZONE_ID is not a zone id (32 lower-case hex characters): [$WFP_ZONE_ID]. Nothing was changed." >&2; return 2; }
}
# The SaaS zone (the route, the fallback record and the three WAF rulesets of terraform/shared) is OFF unless the operator
# names it: WFP_SAAS_ZONE_ID and WFP_SAAS_FALLBACK (the names deploy/provision/cli.mjs uses). Unset, empty and blank all
# mean off; anything else must be 32 lower-case hex / a lower-case DNS name, or it returns 2 (A2). The two go together on
# up (A4). The TF_VARs are exported only when set, and a TF_VAR the caller made is dropped first, so this is the one door.
# saas_inputs <up|down>: down checks the format only (a destroy needs neither value, E2).
saas_inputs() {
  local mode=${1:-up} z f
  unset TF_VAR_saas_zone_id TF_VAR_saas_fallback_hostname
  z=${WFP_SAAS_ZONE_ID:-}; f=${WFP_SAAS_FALLBACK:-}
  [[ "$z" =~ ^[[:space:]]*$ ]] && z=""
  [[ "$f" =~ ^[[:space:]]*$ ]] && f=""
  if [ -n "$z" ]; then
    [[ "$z" =~ ^[0-9a-f]{32}$ ]] || { echo "WFP_SAAS_ZONE_ID is not a zone id (32 lower-case hex characters): [$z]. Unset it for no SaaS zone. Nothing was changed." >&2; return 2; }
  fi
  if [ -n "$f" ]; then
    dns_name_ok "$f" || { echo "WFP_SAAS_FALLBACK is not a lower-case DNS name: [$f]. Unset it for no SaaS zone. Nothing was changed." >&2; return 2; }
  fi
  if [ "$mode" = up ]; then
    [ -z "$z" ] || [ -n "$f" ] || { echo "WFP_SAAS_ZONE_ID is set but WFP_SAAS_FALLBACK is not: a SaaS zone needs its fallback hostname (a name inside the zone); it has no default. Nothing was changed." >&2; return 2; }
    [ -z "$f" ] || [ -n "$z" ] || { echo "WFP_SAAS_FALLBACK is set but WFP_SAAS_ZONE_ID is not: the fallback hostname belongs to a SaaS zone, which needs its id; it has no default. Nothing was changed." >&2; return 2; }
  fi
  if [ -n "$z" ]; then export TF_VAR_saas_zone_id=$z; fi
  if [ -n "$f" ]; then export TF_VAR_saas_fallback_hostname=$f; fi
  return 0
}
# #1904: the SaaS zone must be this account's, and the fallback hostname must sit inside it. Only when a SaaS zone is set (up
# only, after saas_inputs up). GET /zones/<id> through api(); WFP_API is honoured (a test points it at a stub, so no token goes
# to the real API); the default base is the account's /client/v4 with the account path cut off, as a zone is not under it.
# shared_plan.py zone-check judges the answer: not 200, not parsable, success not true, another account, or a hostname that
# does not end with "." + the zone name is exit 2 with both values printed. Runs before the build and the first write.
# #1899: the same read gives the zone's plan (plan.legacy_id). free is free; pro, business and enterprise are pro; any other
# value, or none, is exit 2 (no guess, no silent Pro). The tier is exported as TF_VAR_saas_zone_plan, which terraform/shared
# uses to choose the WAF rulesets, and saas_tier_notice says what that tier skips. With no SaaS zone, no tier is exported.
saas_zone_check() {
  unset TF_VAR_saas_zone_plan
  [ -n "${TF_VAR_saas_zone_id:-}" ] || return 0
  local out code body tier zbase=${WFP_API:-https://api.cloudflare.com/client/v4}
  zbase=${zbase%/accounts/"$ACCOUNT_ID"}
  out=$(API=$zbase api GET "/zones/$TF_VAR_saas_zone_id") || { echo "REFUSED: the SaaS zone $TF_VAR_saas_zone_id could not be read (no answer from the API). Nothing was changed." >&2; return 2; }
  code=${out##*$'\n'}; body=${out%$'\n'*}
  tier=$(printf '%s' "$body" | python3 -I "$WFP/shared_plan.py" zone-check "$code" "$TF_VAR_saas_zone_id" "$ACCOUNT_ID" "${TF_VAR_saas_fallback_hostname:-}") || return 2
  case "$tier" in free|pro) ;; *) echo "REFUSED: the SaaS zone check gave no known plan tier ([$tier]). Nothing was changed." >&2; return 2 ;; esac
  saas_cf_check "$zbase" || return 2 # #1975: before the tier is exported, so a refusal leaves no TF_VAR_saas_zone_plan
  export TF_VAR_saas_zone_plan=$tier
  saas_tier_notice "$tier"
}
# #1975: Cloudflare for SaaS must be on for the zone, or the */* Worker route is refused (HTTP 400, code 100327) after the first
# writes. The read is GET /zones/<id>/custom_hostnames?per_page=1 (SSL and Certificates Read); shared_plan.py saas-check judges it.
# FROM DOCS, LIVE CHECK PENDING. Any answer that is not the documented success shape is exit 2, nothing changed.
saas_cf_check() {
  local out code body
  out=$(API=$1 api GET "/zones/$TF_VAR_saas_zone_id/custom_hostnames?per_page=1") || { echo "REFUSED: Cloudflare for SaaS on the SaaS zone $TF_VAR_saas_zone_id could not be confirmed (no answer from the API). Nothing was changed." >&2; return 2; }
  code=${out##*$'\n'}; body=${out%$'\n'*}
  printf '%s' "$body" | python3 -I "$WFP/shared_plan.py" saas-check "$code" "$TF_VAR_saas_zone_id"
}
# #1899: what the zone's plan tier installs, and every rule it skips, one line each (up.sh prints this before any write).
saas_tier_notice() {
  echo "WAF plan tier: $1 (the WAF rules are chosen by the zone's plan, deploy/wfp/README.md)"
  if [ "$1" = free ]; then
    echo "  skipped: managed ruleset (Cloudflare Managed Ruleset, WordPress rules): a Free zone is not entitled to it (HTTP 400)"
    echo "  skipped: rate limit xmlrpc.php POST flood: a Free zone allows 1 rate-limit rule, used for wp-login.php (a 2nd is HTTP 400, error 50001)"
    echo "  changed: rate limit wp-login.php: one rule, block over 5 requests per IP in 10s for 10s (Free cannot match on method, so GET counts, and allows no challenge or longer period)"
    echo "  added: custom rule block_xmlrpc: xmlrpc.php is blocked outright on Free in place of the flood limit"
  fi
}
API=${WFP_API:-https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID}

# A site name: lower case, digits and hyphens, 1 to 30 characters, no hyphen at
# either end (wp-wfp-<name>-media must stay a valid bucket name).
#
# A site's dispatcher is wp-<name>, so a name must not make the name of a SHARED
# Worker: wp-probe, wp-dispatch (the phase B dispatcher), wp-cacheprobe,
# wp-cacheprobe-direct, and wp-wfp-outbound (any wfp- name, which also keeps
# wp-wfp-<x> free for the project's own scripts and buckets). Without this,
# `site remove dispatch` would see a dispatcher and delete the shared one.
# tests/render-test.sh checks every shared Worker name in this tree is refused.
SHARED_WORKER_SITE_NAMES="probe dispatch cacheprobe cacheprobe-direct"
# #533/#540: "auto" is reserved too. A site's hand-taken snapshots (the update rollback) go to
# _snapshots/<site>/, and _snapshots/auto/ is where the scheduled snapshots go and expire after
# 35 days (terraform/site, snapshots-auto-35d). A site named auto would have its rollback
# snapshots expired, and mixed with the scheduled ones.
RESERVED_SITE_NAMES="auto"
valid_site() {
  [[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$ ]] || return 1
  case "$1" in wfp-*) return 1 ;; esac
  local n
  for n in $SHARED_WORKER_SITE_NAMES $RESERVED_SITE_NAMES; do [ "$1" != "$n" ] || return 1; done
}
user_script() { echo "site-$1"; }
dispatcher_name() { echo "wp-$1"; }
media_bucket() { echo "wp-wfp-$1-media"; }
# Semantic site search (#330, the vectorize-search descriptor of deploy/provision): the per-site
# Vectorize index, the same name and preset as wp-site-config.mjs searchIndexName and
# SEARCH_EMBED_PRESET, so the skyphusion-ai plugin finds the same index on either path.
search_index() { echo "wp-wfp-$1-search"; }
SEARCH_EMBED_PRESET="@cf/baai/bge-large-en-v1.5"
search_on() { [ -n "${WP_VECTORIZE_SEARCH:-}" ] && [ "${WP_VECTORIZE_SEARCH}" != off ]; }

# Phase B (#138, CR gated): the one shared dispatcher, and a site's hostname
# when it has a Custom Domain. WFP_SUBDOMAIN is the subdomain CR #138
# routes; WFP_CUSTOM_DOMAIN=1 selects phase B. The default is phase A
# (workers.dev), so these change nothing until the flag is set.
SHARED_DISPATCHER=${SHARED_DISPATCHER:-wp-dispatch}
WFP_SUBDOMAIN=${WFP_SUBDOMAIN:-} # no default (#1889): need_phase_b requires it for WFP_CUSTOM_DOMAIN=1
custom_host() { echo "$1.$WFP_SUBDOMAIN"; }

# A site's routed hostname and its site map key, decided in ONE place so the
# key and the route can never drift. Phase A: the per-site workers.dev
# dispatcher wp-<name>. Phase B: the site's Custom Domain <name>.<subdomain>.
site_host() { # site_host <site> <workers.dev subdomain>
  if [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ]; then custom_host "$1"; else echo "$(dispatcher_name "$1").$2.workers.dev"; fi
}

# The shared dispatcher config (phase B): the same ONE template as phase A,
# rendered with the fixed name wp-dispatch (it routes by request hostname, so
# nothing per-site). render_shared_dispatcher <kv namespace id>.
render_shared_dispatcher() { sed -e "s/@SITE@/dispatch/g" -e "s/@NAMESPACE@/$NAMESPACE/g" -e "s/@OUTBOUND@/$OUTBOUND/g" -e "s/@KV_ID@/$1/g" -e "s/@COMPAT@/$(compat_date)/g" "$WFP/dispatcher/wrangler.template.toml"; }

# The "build" field of a site's map entry (issue #35 slice 5): the rollback
# target for "site update". Uses kv_build.py, not an inline literal in a pipe.
# The number of rows in the object's SQLite (issue #35 slice 5), via
# /_dbexport: used to show data survived an update or a rollback.
row_count() { # row_count <origin> <token>
  local text
  text=$(printf 'header = "x-spike-token: %s"\n' "$2")
  curl_cfg "$text" -s -m 120 "$1/_dbexport" 2>/dev/null | grep -c . || true
}
entry_field() { # entry_field <site key> <field>
  local body
  body=$(api_get_200 "/storage/kv/namespaces/$KV_ID/values/$1") || return 1
  printf '%s' "$body" | python3 -I "$WFP/kv_build.py" "$2"
}
entry_build() { # entry_build <site>
  entry_field "$(site_key "$1")" build
}
# The "config_hash" field, recorded next to "build" (#421). Empty when the entry
# has none (a site recorded before that change). Same read as entry_build.
entry_config_hash() { # entry_config_hash <site>
  entry_field "$(site_key "$1")" config_hash
}
# The "data_hold" field (#515): the snapshot key when a rollback's data restore failed and the
# database is partial; "" otherwise. site update refuses while it is set.
entry_data_hold() { # entry_data_hold <site>
  entry_field "$(site_key "$1")" data_hold
}
# The recovery for a held site (#515), printed by a failed restore and by a refused update. No
# secret: the token is read from the workspace when the command runs. Each command names its key:
# a restore with no key takes the recorded hold, which can be another snapshot, or none.
print_restore_help() { # print_restore_help <site> <origin> <bucket> <snapshot key>...; empty and repeated keys are skipped
  local s=$1 origin=$2 bucket=$3 k keys=""
  if [ "${SITE_KIND:-}" = a ]; then
    echo "  clear the hold: an apply of the site's Terraform workspace $s with -var data_hold= (kind a: the restore commands refuse it)" >&2
    return 0
  fi
  shift 3
  for k in "$@"; do case " $keys " in *" $k "*) ;; *) keys="$keys${keys:+ }$k" ;; esac; done
  case "$keys" in *" "*) echo "  two keys: choose by what each snapshot holds." >&2 ;; esac
  for k in $keys; do
    echo "  restore it:  deploy/wfp/site restore $s $k   (restores $bucket/_snapshots/$k, then clears the hold)" >&2
    echo "  or by hand:  SPIKE_TOKEN=\"\$(cd deploy/wfp/terraform/site && unset TF_WORKSPACE && terraform workspace select $s >/dev/null && TF_WORKSPACE=$s terraform output -raw spike_token)\" python3 -I deploy/wfp/snapshot.py dbrestore $origin $bucket $k" >&2
    echo "               (then clear the hold: deploy/wfp/site restore $s $k, or an apply with -var data_hold=)" >&2
  done
}
# sha256 of the rendered user config and the sorted secret key names (#421).
# config_hash <rendered file> <secrets json>
# Prints 64 hex characters. A secret value is not hashed and is not printed.
config_hash() {
  PYTHONDONTWRITEBYTECODE=1 python3 -I "$WFP/config_hash.py" "$1" "$2"
}
# Why site update uploads (#421). One line, reasons separated by ", ", or empty
# when there is nothing to do. An empty live hash is "no recorded config hash"
# (upload once). A different hash is "config changed". A different build is
# "build changed". FORCE_UPLOAD=1 adds "forced".
# update_upload_reasons <new build> <live build> <new hash> <live hash>
update_upload_reasons() {
  local new=$1 live=$2 nh=$3 lh=$4 out=""
  if [ "$new" != "$live" ]; then out="build changed"; fi
  if [ -z "$lh" ]; then
    out="${out:+$out, }no recorded config hash"
  elif [ "$nh" != "$lh" ]; then
    out="${out:+$out, }config changed"
  fi
  if [ "${FORCE_UPLOAD:-0}" = 1 ]; then
    out="${out:+$out, }forced"
  fi
  printf '%s\n' "$out"
}
# The site map key (= hostname) of <site>: the recorded one when site_vars has
# read this site's workspace (REC_SITE), else the computed one.
site_key() { # site_key <site>
  if [ "${REC_SITE:-}" = "$1" ] && [ -n "${REC_HOST:-}" ]; then echo "$REC_HOST"; else site_host "$1" "$SUB"; fi
}
compat_date() { sed -n 's/^compatibility_date = "\(.*\)"/\1/p' "$APP/wrangler.toml" | head -1; }

# The dispatcher config for one site, from the ONE template: only @SITE@
# differs between sites (the test in tests/render-test.sh checks it).
render_dispatcher() { # render_dispatcher <site> <kv namespace id>
  sed -e "s/@SITE@/$1/g" -e "s/@NAMESPACE@/$NAMESPACE/g" -e "s/@OUTBOUND@/$OUTBOUND/g" -e "s/@KV_ID@/$2/g" -e "s/@COMPAT@/$(compat_date)/g" "$WFP/dispatcher/wrangler.template.toml"
}
# The scheduled snapshot (#533, design A', phase A). A SITE's dispatcher copy is the one template
# (render_dispatcher) plus a [vars] block naming its one user Worker and a daily cron; its
# scheduled() handler calls POST /_dbsnapshot on that site with SNAPSHOT_TOKEN, and the site dumps
# its database into its own bucket (_snapshots/auto/). Only site.sh up and "site schedule" render it;
# the stale-entry probe and the attacker probes keep the plain template (no cron).
#   SNAPSHOT_CRON        five cron fields, UTC (default "17 7 * * *", 07:17 UTC daily), or "off": an
#                        empty list, which removes the cron at the next deploy. A new or changed cron
#                        can take up to 15 minutes to arm (Cloudflare docs; 517 s measured on #533).
#   SNAPSHOT_TIMEOUT_MS  the wait for the site's answer, 1 to 840000 (default 60000).
# Both are read from the run's environment only, like PHP_INI.
snapshot_cron() {
  local c=${SNAPSHOT_CRON:-17 7 * * *}
  [ "$c" = off ] && return 0
  [[ "$c" =~ ^[0-9*/,-]+( [0-9*/,-]+){4}$ ]] || { echo "SNAPSHOT_CRON must be five cron fields or off, not ${c}" >&2; return 1; }
  printf '%s\n' "$c"
}
snapshot_timeout_ms() {
  local t=${SNAPSHOT_TIMEOUT_MS:-60000}
  if ! [[ "$t" =~ ^[1-9][0-9]{0,5}$ ]] || [ "$t" -gt 840000 ]; then echo "SNAPSHOT_TIMEOUT_MS must be an integer from 1 to 840000, not ${t}" >&2; return 1; fi
  printf '%s\n' "$t"
}
# Phase B (#533, option A): a site on a Custom Domain is served by the shared wp-dispatch, so it has
# no per-site dispatcher to carry the cron. "cron-only" renders the SAME copy wp-<site> with
# workers_dev = false (preview_urls is false in the template) and no route: it binds what a phase A
# copy binds and passes the same audit, but no request ever reaches it, so it is never a front
# door. Each per-site copy, either phase, is one cron of the account's limit (250 on Workers Paid).
# obs_render <site> (#767): the [observability] block of OBSERVABILITY, for BOTH the site's user Worker
# (render_user) and its dispatcher wp-<name> (render_site_dispatcher), under one rule: unset or 0 an explicit
# off, 1 events only (no request metadata), full with THROWAWAY=1 and never for a live site (obs_refuse_full).
# A dispatcher with logs on has its query strings redacted after its deploy too (obs_redact_site -).
obs_render() {
  local s=$1
  case "${OBSERVABILITY:-0}" in
    0) printf '\n[observability]\nenabled = false\n' ;;
    1) printf '\n[observability]\nenabled = true\nhead_sampling_rate = 1\n[observability.logs]\nenabled = true\ninvocation_logs = false\n' ;;
    full) [ "${THROWAWAY:-}" = 1 ] || { echo "OBSERVABILITY=full needs THROWAWAY=1 (it logs every request's URL, client IP and user agent; say the site is a throwaway, or use 1, events only)" >&2; return 1; }
          obs_refuse_full "$s" || return 2
          printf '\n[observability]\nenabled = true\nhead_sampling_rate = 1\n[observability.logs]\nenabled = true\ninvocation_logs = true\n' ;;
    *) echo "OBSERVABILITY must be 0, 1 (events only) or full (a throwaway only), not ${OBSERVABILITY}" >&2; return 1 ;;
  esac
}
render_site_dispatcher() { # render_site_dispatcher <site> <kv namespace id> [cron-only]
  local cron t pl
  case "${3:-}" in "" | cron-only) ;; *) echo "render_site_dispatcher: the mode is cron-only or nothing, not ${3}" >&2; return 1 ;; esac
  pl=$(dispatch_perf_log_var "$1") || return 2
  cron=$(snapshot_cron) || return 1
  t=$(snapshot_timeout_ms) || return 1
  if [ "${3:-}" = cron-only ]; then
    local r; r=$(render_dispatcher "$1" "$2") || return 1
    grep -qx 'workers_dev = true' <<<"$r" || { echo "render_site_dispatcher: the template has no workers_dev = true line to turn off" >&2; return 1; }
    printf '%s\n' "$r" | sed 's/^workers_dev = true$/# Phase B cron-only copy (#533): no workers.dev and no route; it only runs the cron.\nworkers_dev = false/'
  else
    render_dispatcher "$1" "$2"
  fi
  printf '\n# The scheduled snapshot of this one site (#533, lib.sh render_site_dispatcher).\n[vars]\nSNAPSHOT_SCRIPT = "%s"\nSNAPSHOT_TIMEOUT_MS = "%s"\n%s\n[triggers]\ncrons = [%s]\n' \
    "$(user_script "$1")" "$t" "${pl:+$pl$'\n'}" "${cron:+\"$cron\"}"
  # #767: the dispatcher's Workers Logs follow the site's OBSERVABILITY (they were never rendered: #605's
  # dispatcher side could not be read). The same rule as the user Worker.
  obs_render "$1"
}
# The cron-only copy (phase B, #533) must stay unreachable: after a deploy its workers.dev and
# preview URLs read back OFF, and no Custom Domain names it. Exit 1 on either, or when either read
# fails (an unread setting is never "off"). cron_copy_check <script>
cron_copy_check() {
  local sub dom
  sub=$(api GET "/workers/scripts/$1/subdomain") || return 1
  [ "${sub##*$'\n'}" = 200 ] || { echo "cron-only copy $1: its workers.dev setting cannot be read (HTTP ${sub##*$'\n'})" >&2; return 1; }
  printf '%s' "${sub%$'\n'*}" | python3 -I -c 'import json, sys
r = json.load(sys.stdin).get("result") or {}
sys.exit(0 if r.get("enabled") is False and r.get("previews_enabled") is not True else 1)' || { echo "cron-only copy $1: workers.dev or its preview URLs are ON" >&2; return 1; }
  dom=$(api GET "/workers/domains") || return 1
  [ "${dom##*$'\n'}" = 200 ] || { echo "cron-only copy $1: the Custom Domain list cannot be read (HTTP ${dom##*$'\n'})" >&2; return 1; }
  printf '%s' "${dom%$'\n'*}" | python3 -I -c 'import json, sys
r = json.load(sys.stdin).get("result")
sys.exit(0 if isinstance(r, list) and not any(isinstance(d, dict) and d.get("service") == sys.argv[1] for d in r) else 1)' "$1" || { echo "cron-only copy $1: a Custom Domain names it" >&2; return 1; }
}
# The --secrets-file JSON of a site's dispatcher copy (#533): its own SNAPSHOT_TOKEN only, from the
# site workspace (tfr site output -json on stdin). Fails when the workspace has none yet.
dispatcher_secrets_json() { # dispatcher_secrets_json <out file>
  python3 -I -c 'import json, os, sys
o = {k: v["value"] for k, v in json.load(sys.stdin).items()}
if not o.get("snapshot_token"):
    sys.exit("the site workspace has no snapshot_token (apply it first)")
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump({"SNAPSHOT_TOKEN": o["snapshot_token"]}, f)' "$1"
}
# The secret NAMES a namespace script holds (one per line), from the API; never a value.
ns_secret_names() { # ns_secret_names <script>
  api_get_200 "/workers/dispatch/namespaces/$NAMESPACE/scripts/$1/secrets" | python3 -I -c 'import json, sys
try:
    data = json.load(sys.stdin)
    r = data["result"] if data["success"] is True else None
except (KeyError, TypeError, ValueError):
    sys.exit(1)
if not isinstance(r, list):
    sys.exit(1)
for x in r:
    if isinstance(x, dict) and x.get("name"):
        print(x["name"])'
}
# The Workers Cache probe (CACHE_PROBE=1): render_cacheprobe <name> <true|false>.
# workers_dev false is the namespace copy, which has no workers.dev name.
render_cacheprobe() {
  local wd=$2
  sed -e "s/@NAME@/$1/g" -e "s/@WORKERS_DEV@/$wd/g" -e "s/@COMPAT@/$(compat_date)/g" "$WFP/cache-probe/wrangler.template.toml" \
    | { if [ "$wd" = false ]; then grep -v '^workers_dev'; else cat; fi; }
}
# The site map entry for an attacker probe: script, limits, and the outbound
# flag. CROSS_OUTBOUND=0 writes it false (an option to run the probes without
# the outbound Worker); unset or any other value writes true, unchanged.
probe_entry() { # probe_entry <script> <cpuMs> <subRequests>
  printf '{"script": "%s", "cpuMs": %s, "subRequests": %s, "outbound": %s}' \
    "$1" "$2" "$3" "$([ "${CROSS_OUTBOUND:-1}" = 0 ] && echo false || echo true)"
}

# The attacker probe (slice 4): render_cross <name> <bucket>.
render_cross() {
  sed -e "s/@NAME@/$1/g" -e "s/@BUCKET@/$2/g" -e "s/@COMPAT@/$(compat_date)/g" "$WFP/cross-probe/wrangler.template.toml"
}

wrangler_deploy() { # wrangler_deploy <dir> <logfile> <wrangler deploy args...>
  local dir=$1 log=$2; shift 2
  local i rc=0
  for i in $(seq 1 "${WRANGLER_RETRIES:-3}"); do
    if (cd "$dir" && "$WR" deploy "$@") > "$log" 2>&1; then return 0; else rc=$?; fi
    [ "$i" -lt "${WRANGLER_RETRIES:-3}" ] || break
    echo "  wrangler deploy ($*) failed (attempt $i of ${WRANGLER_RETRIES:-3}); retrying in ${WRANGLER_RETRY_S:-5}s (a re-deploy is idempotent)" >&2
    sleep "${WRANGLER_RETRY_S:-5}"
  done
  return "$rc"
}
render_outbound() {
  sed -e "s/@OUTBOUND@/$OUTBOUND/g" -e "s/@COMPAT@/$(compat_date)/g" "$WFP/outbound/wrangler.template.toml"
}

# pf-purge-budget (#699 part B), ONE per account: up.sh deploys it when absent, down.sh removes it only when nothing
# binds it (deploy/purge-budget/binders.py). Its template sits beside the Worker; the config is rendered into $GEN.
render_purge_budget() {
  sed -e "s/@COMPAT@/$(compat_date)/g" "$WFP/../purge-budget/wrangler.template.toml"
}

# The user Worker config: deploy/deploy.sh's b-dosql config, as a namespace
# script (no workers.dev name), with its own origin and media bucket.
# Turnstile (#340, the feature is #250/#308): opt-in. TURNSTILE_SITEKEY (public) goes in [vars];
# TURNSTILE_SECRET goes ONLY in the secrets JSON (site_secrets_json), read from the environment of
# the run. The site key must match the shape turnstile.mjs sanitizeSiteKey accepts, or render fails:
# it is written into the TOML. A site with neither stays as it was.
turnstile_vars() {
  [ -n "${TURNSTILE_SITEKEY:-}" ] || return 0
  [[ "$TURNSTILE_SITEKEY" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo "TURNSTILE_SITEKEY is not a Turnstile site key ([A-Za-z0-9_-], 1 to 64, as turnstile.mjs sanitizeSiteKey)" >&2; return 1; }
  echo "TURNSTILE_SITEKEY = \"$TURNSTILE_SITEKEY\""
  local f v
  for f in TURNSTILE_WOO TURNSTILE_LOGIN TURNSTILE_COMMENTS TURNSTILE_REGISTER TURNSTILE_WOO_REGISTER TURNSTILE_LOSTPASSWORD; do
    v=${!f:-}
    case "$v" in "") ;; off) echo "$f = \"off\"" ;; *) echo "$f must be off or unset, not $v" >&2; return 1 ;; esac
  done
}
# The --secrets-file JSON of a user Worker: WP_SALT, SPIKE_TOKEN and (#533) SNAPSHOT_TOKEN from the
# site workspace (tfr site output -json on stdin), plus TURNSTILE_SECRET when the run's environment has it (#340).
# Values go from stdin and the environment to the file only, never to argv or stdout.
site_secrets_json() { # site_secrets_json <out file>  (stdin: tfr site output -json)
  python3 -I -c 'import json, os, sys
o = {k: v["value"] for k, v in json.load(sys.stdin).items()}
s = {"WP_SALT": o["wp_salt"], "SPIKE_TOKEN": o["spike_token"]}
# #533: the key of the scheduled snapshot, once the workspace has it (a site recorded before #533
# gets it at its next update, which applies the workspace first).
if o.get("snapshot_token"):
    s["SNAPSHOT_TOKEN"] = o["snapshot_token"]
if os.environ.get("TURNSTILE_SECRET"):
    s["TURNSTILE_SECRET"] = os.environ["TURNSTILE_SECRET"]
# #765: the PDF invoice download key, from the workspace, only when PDF_INVOICE=on. A site recorded before #765
# gets it at its next update, which applies the workspace first. None is refused: no link is not a pass.
if os.environ.get("PDF_INVOICE") == "on":
    if not o.get("invoice_token"):
        sys.stderr.write("PDF_INVOICE=on but the site workspace has no invoice_token output (apply it first)\n")
        sys.exit(2)
    s["INVOICE_TOKEN"] = o["invoice_token"]
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(s, f)' "$1"
}
# PHP_INI (#394): optional php.ini overrides for ONE site, a JSON object of name to value, e.g.
#   PHP_INI='{"opcache.memory_consumption":"48"}' deploy/wfp/site update <name>
# index.js passes it to PHP at every boot (setPhpIniEntries, after its own defaults, so it wins).
# It goes into [vars] as compact JSON with sorted keys. Refused (the render fails): not a JSON
# object, empty, more than 32 entries, a name outside [A-Za-z0-9_.] (1 to 64), a value that is not a
# string or an integer, or a string with a quote, a backslash or a control character (the TOML is a
# literal string) or over 256 characters. Like TURNSTILE_*, it is read from the run's environment
# only: an update that does not pass it renders the site WITHOUT it.
php_ini_var() {
  [ -n "${PHP_INI:-}" ] || return 0
  PHP_INI="$PHP_INI" python3 -I -c 'import json, os, re, sys
def bad(m):
    print("PHP_INI: " + m, file=sys.stderr); sys.exit(1)
try:
    o = json.loads(os.environ["PHP_INI"])
except ValueError:
    bad("not JSON")
if not isinstance(o, dict) or not o: bad("must be a non-empty JSON object")
if len(o) > 32: bad("more than 32 entries")
for k, v in o.items():
    if not re.fullmatch(r"[A-Za-z0-9_.]{1,64}", k): bad("bad name %r" % k)
    if isinstance(v, bool) or not isinstance(v, (str, int)): bad("the value of %s must be a string or an integer" % k)
    if isinstance(v, str) and (len(v) > 256 or re.search(r"[\x00-\x1f\x7f\x27\x22\\]", v)): bad("bad value for %s" % k)
print("PHP_INI = %s" % chr(39) + json.dumps(o, separators=(",", ":"), sort_keys=True) + chr(39))'
}
# LAZY_CACHE_MB (#394, #218): the cap, in MiB, on the inflated copies of bundle files a request keeps
# (index.js LAZY_CACHE_BYTES, default 2 since #394, was 8). At the failing post-new INSERT the cache sat at its 8 MiB cap
# (op48led, 2026-11-13). A smaller cap trades re-inflation (CPU) for isolate memory. An integer from
# 1 to 64. Read from the run's environment only, like PHP_INI. Unset renders nothing (index.js keeps its default, 2).
lazy_cache_var() {
  local v=${LAZY_CACHE_MB:-}
  [ -n "$v" ] || return 0
  if ! [[ "$v" =~ ^[0-9]{1,2}$ ]] || [ "$v" -lt 1 ] || [ "$v" -gt 64 ]; then
    echo "LAZY_CACHE_MB must be an integer from 1 to 64, not ${v}" >&2; return 1
  fi
  echo "LAZY_CACHE_MB = \"$((10#$v))\""
}
# LAZY_ARENA (#394 step 2): "on" inflates bundle files into ONE reused arena per isolate instead of a
# new buffer per file (index.js, inflate-arena.mjs); ON by default since hb1202 #1607 (unset renders nothing and the runtime takes the default), `off` opts out. LAZY_ARENA_MB sizes
# the arena (an integer 1 to 64; unset: the LAZY_CACHE_MB size). Read from the run's environment only.
lazy_arena_var() {
  case "${LAZY_ARENA:-}" in
    "") ;;
    on|off) echo "LAZY_ARENA = \"${LAZY_ARENA}\"" ;;
    *) echo "LAZY_ARENA must be on, off or unset, not ${LAZY_ARENA}" >&2; return 1 ;;
  esac
  local v=${LAZY_ARENA_MB:-}
  [ -n "$v" ] || return 0
  if ! [[ "$v" =~ ^[0-9]{1,2}$ ]] || [ "$v" -lt 1 ] || [ "$v" -gt 64 ]; then
    echo "LAZY_ARENA_MB must be an integer from 1 to 64, not ${v}" >&2; return 1
  fi
  echo "LAZY_ARENA_MB = \"$((10#$v))\""
}
# HEADROOM_PROBE (#394): "on" enables the spike-gated GET /_headroom, which allocates in the PHP object's
# isolate until it dies (runtime/headroom.mjs). A measurement for THROWAWAY sites only: it ends
# the isolate. Off or unset: /_headroom answers 404. Read from the run's environment only.
# FAULT_INJECT (#730, #589 B): the operator-only post-INSERT fault injector. ONE rule with deploy/deploy.sh:
# deploy/fault-inject.sh (after-insert or sql-fail only, b-dosql, THROWAWAY=1, never a live site by either marker). A
# measurement flag (site_settings.py MEASUREMENT): never recorded, so the next update without it turns it off.
# fault_inject_var <site>: the [vars] line, nothing when unset; exit 2 with the reason when refused.
# engine_ensure (#771): resolve the PHP engine once, on first need (runtime/engine.sh), and export it, so
# the #642 engine check, the build (prepare.sh in build_dosql's subshell) and the recorded inputs all see the same
# pair. A resolution in a subshell is done again in the parent: the same answer, from the cache. Refusals before the
# first need never fetch. The default is the pinned lean engine; PHP_ENGINE=npm or PF_ENGINE_JS/WASM choose another.
engine_ensure() {
  [ -z "${PHP_ENGINE_RESOLVED:-}" ] || return 0
  # shellcheck source=../../runtime/engine.sh
  . "$WFP/../../runtime/engine.sh"
  engine_resolve || return 2
  echo "  PHP engine for this run: $PHP_ENGINE_RESOLVED${PF_ENGINE_WASM:+ ($PF_ENGINE_WASM)}" >&2
}
fault_inject_var() {
  # shellcheck source=../fault-inject.sh
  . "$WFP/../fault-inject.sh"
  ROOT="$WFP/../.." fault_check b-dosql "${1:-}" || return 2
  fault_line
}
# #764: the conformance content gate (deploy/conformance.sh): a build that carries the upstream suites' content
# (#759: it wipes the store) is for a throwaway that is not live. ONE rule with deploy/deploy.sh. Renders nothing.
# conformance_var <site>: exit 2 with the reason when refused.
conformance_var() {
  # shellcheck source=../conformance.sh
  . "$WFP/../conformance.sh"
  ROOT="$WFP/../.." conformance_check "${1:-}" || return 2
}
# HEAP_PROBE (hb1202, #1591): the heap instrument. ONE rule: deploy/heap-probe.sh (on or off; on needs THROWAWAY=1 and a site that is not live).
# heap_probe_var <site>: the [vars] line, nothing when unset; exit 2 with the reason when refused.
heap_probe_var() {
  # shellcheck source=../heap-probe.sh
  . "$WFP/../heap-probe.sh"
  ROOT="$WFP/../.." heap_probe_check "${1:-}" || return 2
  heap_probe_line
}
headroom_var() {
  case "${HEADROOM_PROBE:-}" in
    "") ;;
    on|off) echo "HEADROOM_PROBE = \"${HEADROOM_PROBE}\"" ;;
    *) echo "HEADROOM_PROBE must be on, off or unset, not ${HEADROOM_PROBE}" >&2; return 1 ;;
  esac
}
# PHP_RECYCLE (#394, experiment E1): "off" turns off the runtime recycle for MEMORY, so the PHP
# runtime is kept after a request whose WebAssembly memory passed RECYCLE_WASM_BYTES (100 MiB,
# index.js). A crashed runtime is still dropped (index.js: crashed || ...). With it off, nothing in
# our code bounds the WASM high-water: the module's own maximum is 2048 MiB, and with
# USE_ZEND_ALLOC=0 PHP's memory_limit is not enforced by Zend's allocator. The hard stop is the
# isolate reset, measured at about 188 MiB for WASM alone and 144 MiB with the bundle (#411).
# Read from the run's environment only, like PHP_INI. Unset keeps the recycle.
php_recycle_var() {
  case "${PHP_RECYCLE:-}" in
    "") ;;
    off) echo 'PHP_RECYCLE = "off"' ;;
    *) echo "PHP_RECYCLE must be off or unset, not ${PHP_RECYCLE}" >&2; return 1 ;;
  esac
}
# RECYCLE_WASM_MIB (#598): the PHP runtime recycle line, in MiB: after a request whose WebAssembly memory
# passed it, the runtime is dropped and the next request boots a fresh one (index.js, recycle-line.mjs). A heap
# that ends between the line and the point where Workers replaces the isolate keeps the dropped memory in the
# isolate, and the next boot stacks a second one (pf582t: 20 of 70 died with the line at 100). An integer from
# 64 to 240. Read from the run's environment only, like PHP_INI. Unset renders nothing (index.js keeps 100).
recycle_mib_var() {
  local v=${RECYCLE_WASM_MIB:-}
  [ -n "$v" ] || return 0
  if ! [[ "$v" =~ ^[0-9]{2,3}$ ]] || [ "$((10#$v))" -lt 64 ] || [ "$((10#$v))" -gt 240 ]; then
    echo "RECYCLE_WASM_MIB must be an integer from 64 to 240, not ${v}" >&2; return 1
  fi
  echo "RECYCLE_WASM_MIB = \"$((10#$v))\""
}
# PHP_MEMORY_REUSE and BOOT_GATE (#598, #705; index.js, memory-reuse.mjs, boot-gate.mjs). PHP_MEMORY_REUSE=on: a
# recycled PHP runtime hands its WebAssembly memory to the next boot, so the isolate never holds two. BOOT_GATE=on:
# a boot beside retired memory that, with an admin request's high-water, passes the budget answers a known 503.
# Each is on or unset (unset: off, today's path). The gate is only valid WITH reuse: alone it refuses every reboot
# until GC, the measured 503 storm. So the valid sets are: neither, PHP_MEMORY_REUSE alone, or both. Read from
# the run's environment only, like PHP_INI.
memory_reuse_vars() {
  memory_reuse_check || return 1
  memory_reuse_lines
}
# CRON_INTERVAL_MS (#479): how often the object's alarm runs the WordPress cron leg (index.js,
# default 60000). A store move holds the cron by rendering a long interval for its window: in #479 M2
# an idle store's Action Scheduler kept writing wp_actionscheduler_logs during an export, so the
# copy could not be proved complete. An integer from 60000 (one minute, the default) to 86400000
# (one day). Read from the run's environment only, like PHP_INI. Unset renders nothing.
cron_interval_var() {
  local v=${CRON_INTERVAL_MS:-}
  [ -n "$v" ] || return 0
  if ! [[ "$v" =~ ^[0-9]{5,8}$ ]] || [ "$((10#$v))" -lt 60000 ] || [ "$((10#$v))" -gt 86400000 ]; then
    echo "CRON_INTERVAL_MS must be an integer from 60000 to 86400000, not ${v}" >&2; return 1
  fi
  echo "CRON_INTERVAL_MS = \"$((10#$v))\""
}
# PAGE_CACHE_PRODUCT_TTL (#628, page-cache-ttl.mjs): seconds a WooCommerce product, shop or category page
# stays fresh at the edge, with stale-while-revalidate cut to match (other pages keep 120 and 600).
# The lead's ruling (2026-11-15, after the #628 C2 verdict: quantity staleness about 120 s to about 30 s,
# no loss of HIT share, no new purges): a STORE renders 30 by default; a site that is not a store renders
# nothing. A store is what the build primes (woo_active_for_build: WOO_ACTIVE, or woocommerce in
# IMPORT_PLUGINS or PLUGINS). PAGE_CACHE_PRODUCT_TTL overrides it: an integer from 5 to 600, anything else
# refused before any step. It is a RECORDED site setting (SITE_SETTINGS), so an update keeps an override.
page_cache_product_var() {
  local v=${PAGE_CACHE_PRODUCT_TTL:-} woo
  if [ -z "$v" ]; then
    woo=$(woo_active_for_build) || return 1
    [ "$woo" = 1 ] || return 0
    v=30
  fi
  if ! [[ "$v" =~ ^[0-9]{1,3}$ ]] || [ "$((10#$v))" -lt 5 ] || [ "$((10#$v))" -gt 600 ]; then
    echo "PAGE_CACHE_PRODUCT_TTL must be an integer from 5 to 600, not ${v}" >&2; return 1
  fi
  echo "PAGE_CACHE_PRODUCT_TTL = \"$((10#$v))\""
}
# PAGE_CACHE_TTL (#759 pass 2; deploy/page-cache-ttl.sh, the same rule as deploy.sh): the edge page cache seconds
# (0 = off). Rendered only when set; a RECORDED setting, so an update keeps it, and DROP_SETTINGS=PAGE_CACHE_TTL
# returns the site to the default (120). Refused (the render fails) outside 0 to 86400.
page_cache_ttl_var() {
  # shellcheck source=../page-cache-ttl.sh
  . "$WFP/../page-cache-ttl.sh"
  page_cache_ttl_check || return 1
  page_cache_ttl_line
}
# PAGE_CACHE_ZONE_TTL (#5069; deploy/page-cache-ttl.sh): the life of a page at a zone cache. Rendered only when set; a
# RECORDED setting. Refused (the render fails) outside 1 to 31536000.
page_cache_zone_ttl_var() {
  # shellcheck source=../page-cache-ttl.sh
  . "$WFP/../page-cache-ttl.sh"
  page_cache_zone_ttl_check || return 1
  page_cache_zone_ttl_line
}
# OPCACHE_MC (#610, runtime/opcache-size.mjs): a STORE renders "64", the runtime's OPcache shared memory;
# every other site renders nothing and keeps 48. The store rule is woo_active_for_build, as page_cache_product_var. Not a
# recorded setting: it follows the build. An explicit PHP_INI opcache.memory_consumption still wins in the runtime.
opcache_mc_var() {
  local woo; woo=$(woo_active_for_build) || return 1
  [ "$woo" = 1 ] || return 0
  echo 'OPCACHE_MC = "64"'
}
# The four per-route headroom gates (#1008 step 2): index.js defines each one unless its var is "off"
# (APP_PASSWORD_HEADROOM, PRODUCT_HEADROOM, COMMENT_HEADROOM, NAV_HEADROOM; index.js, the b-dosql defines). Before
# this, nothing rendered them, so an arm that sets one off ran with it on. Only "off" renders; unset renders nothing
# (the gate stays on, byte for byte as before). A measurement flag (site_settings.py MEASUREMENT): never recorded.
HEADROOM_GATES="APP_PASSWORD_HEADROOM PRODUCT_HEADROOM COMMENT_HEADROOM NAV_HEADROOM"
headroom_off_vars() {
  local v
  for v in $HEADROOM_GATES; do
    case "${!v:-}" in
      "") ;;
      off) echo "$v = \"off\"" ;;
      *) echo "$v must be off or unset, not ${!v}" >&2; return 1 ;;
    esac
  done
}
# MEM_LEDGER (#394, mem-ledger.mjs): "on" logs the isolate memory ledger on every request and at
# every cron leg start; "off" or unset leaves it to operator requests (x-mem-ledger: 1). Read from
# the run's environment only, like PHP_INI. Unset renders nothing (byte for byte as before).
mem_ledger_var() {
  case "${MEM_LEDGER:-}" in
    "") ;;
    on|off) echo "MEM_LEDGER = \"${MEM_LEDGER}\"" ;;
    *) echo "MEM_LEDGER must be on, off or unset, not ${MEM_LEDGER}" >&2; return 1 ;;
  esac
}
# #394 L1 (OPCACHE_SPLIT=1): the object fetches the OPcache boot packs through an ASSETS binding,
# and /_pf/ must reach the Worker first (which refuses it), or the asset router would serve the
# site's compiled PHP to anyone (#412). Nothing is added when the build is not split.
# #563: an OPCACHE_REMOTE=1 build needs the same binding and /_pf/ first: its packs hold ALL of the
# site's compiled PHP. opcache_remote_var refuses the two flags together.
opcache_split_assets() {
  case "${OPCACHE_SPLIT:-0}" in
    0) [ "${OPCACHE_REMOTE:-0}" = 1 ] && printf '\nbinding = "ASSETS"\nrun_worker_first = ["/_pf/*"]'; true ;;
    1) printf '\nbinding = "ASSETS"\nrun_worker_first = ["/_pf/*"]' ;;
    *) echo "OPCACHE_SPLIT must be 0 or 1, not ${OPCACHE_SPLIT}" >&2; return 1 ;;
  esac
}
# remote_assets_check <rendered config> [app dir] (#569): refuse (exit 2) an upload of a remote build
# (OPCACHE_REMOTE or SITE_REMOTE) whose config lacks the ASSETS binding or /_pf/ first, or whose
# config and build disagree on SITE_REMOTE. Called before every user-script upload of a site build.
remote_assets_check() {
  python3 -I "$WFP/remote_assets_check.py" "$1" "${2:-$APP}"
}
# The remote tuning knobs (#563, #569), each rendered only when set, only with its flag, and only in the
# range index.js accepts (intEnv): REMOTE_FETCH_CAP (the soft cap, 0 to 1000), REMOTE_HOLD_KIB (0 to
# 65536) need OPCACHE_REMOTE=1; SITE_FETCH_CAP (the hard cap, 0 to 1000), SITE_HOLD_KIB (0 to 65536),
# SITE_RETRY_MS (0 to 5000) need SITE_REMOTE=1. Recorded settings (#558): a Free site keeps a lower cap.
remote_tuning_vars() {
  local name max flag v out=""
  for spec in REMOTE_FETCH_CAP:1000:OPCACHE_REMOTE REMOTE_HOLD_KIB:65536:OPCACHE_REMOTE SITE_FETCH_CAP:1000:SITE_REMOTE SITE_HOLD_KIB:65536:SITE_REMOTE SITE_RETRY_MS:5000:SITE_REMOTE; do
    IFS=: read -r name max flag <<< "$spec"
    v=${!name:-}
    [ -n "$v" ] || continue
    if ! [[ "$v" =~ ^[0-9]{1,5}$ ]] || [ "$((10#$v))" -gt "$max" ]; then echo "$name must be an integer from 0 to $max, not $v" >&2; return 1; fi
    [ "${!flag:-0}" = 1 ] || { echo "$name needs $flag=1" >&2; return 1; }
    out=${out:+$out$'\n'}"$name = \"$((10#$v))\""
  done
  [ -z "$out" ] || printf '%s\n' "$out"
}
# REQUEST_FRAMES (#352): on wraps each PHP request in a request frame on the undo log (it opens at the
# first write), so an isolate reset rolls the whole request back. ON BY DEFAULT since #589 part 1 (run8,
# 2026-11-16: 50 of 50 writes killed after their INSERT were rolled back with frames on, and all 50 kept while
# the client was told they failed without). Unset renders on; off is the escape hatch; anything else fails.
request_frames_var() {
  case "${REQUEST_FRAMES:-}" in
    "") echo 'REQUEST_FRAMES = "on"' ;;
    on|off) echo "REQUEST_FRAMES = \"${REQUEST_FRAMES}\"" ;;
    *) echo "REQUEST_FRAMES must be on, off or unset, not ${REQUEST_FRAMES}" >&2; return 1 ;;
  esac
}
# SITE_TITLE (#1098): the blog title a new install stores. Unset renders nothing,
# and /_install then uses SITE_NAME (the site add name). Recorded (#558), so an
# update keeps a title the run set. Applied only at install. An installed site
# keeps the title its owner set in WordPress.
site_title_var() {
  local t=${SITE_TITLE:-}
  [ -n "$t" ] || return 0
  SITE_TITLE="$t" node "$APP/install-title.mjs" --toml
}
# WOO_EXTRAS (#667): off forces order attribution, usage tracking, marketplace suggestions
# and remote logging off (php/woo-extras.php, pre_option_*). Unset renders nothing, so
# WooCommerce's own defaults stay. Analytics is not this switch. Recorded (#558).
# deploy.sh has the same rule for variants that do not go through render_user.
woo_extras_var() {
  case "${WOO_EXTRAS:-}" in
    "") ;;
    off) echo 'WOO_EXTRAS = "off"' ;;
    *) echo "WOO_EXTRAS must be off or unset, not ${WOO_EXTRAS}" >&2; return 1 ;;
  esac
}
# PACK_STORE (#3212): on, off or unset (deploy/lib/pack-store.sh). The pack store in the site's Durable Object (#3176). Unset renders
# nothing here: Workers for Platforms is Paid, so the Free default of deploy.sh does not apply. Recorded (#558).
pack_store_wfp_var() {
  ( PACK_STORE_DEFAULT=; . "$WFP/../lib/pack-store.sh"; pack_store_var )
}
# DEMO_LOCK: on marks a public demo store. The runtime sets PAGEFEATHER_DEMO_STORE
# (site-lock.mjs) so php/demo-store-notice.php prints the Pagefeather demo copy on
# the home page. Mail is refused (sendEmail). Unset renders nothing. Recorded (#558).
demo_lock_var() {
  local site=${1:-}
  case "${DEMO_LOCK:-}" in
    ""|on) ;;
    *) echo "DEMO_LOCK must be on or unset, not ${DEMO_LOCK}" >&2; return 1 ;;
  esac
  if [ "${DEMO_LOCK:-}" = on ] || wfp_demo_site "$site"; then
    echo 'DEMO_LOCK = "on"'
  fi
}
# The outbound Worker is part of the WfP site path. Keep its network policy
# in place. The plugin bridge requires direct TCP sockets.
wfp_smtp_check() {
  [ -n "${SMTP_PLUGIN_RELAY:-}" ] || return 0
  if [ "${DEMO_LOCK:-}" = on ] || wfp_demo_site "$1"; then
    echo 'SMTP_PLUGIN_RELAY cannot be used for a demo site' >&2
  else
    echo 'SMTP_PLUGIN_RELAY is unavailable on WfP with an Outbound Worker' >&2
  fi
  return 2
}

# render_user_parts <site> <origin> (#328 PR 2): compute every fragment the wranglerToml
# emitter needs. Prints one JSON object on stdout. Exit codes match the old helpers.
# mail-from.mjs and http-allow.mjs stay the mail and allow-list sources.
render_user_parts() {
  local s=$1 origin=$2 mail_binding mail_vars http_allow ts_vars php_env
  wfp_smtp_check "$s" || return $?
  # WFP_PHP_ENV (#434): a measurement build may set USE_ZEND_ALLOC=1 so memory_get_usage reads
  # Zend's own numbers. JSON only, no single quote (it sits in a TOML literal string).
  php_env=${WFP_PHP_ENV:-'{"USE_ZEND_ALLOC":"0"}'}
  case $php_env in *"'"*|*$'\n'*) echo "WFP_PHP_ENV must not hold a single quote or a newline" >&2; return 1 ;; esac
  # #1056: MAIL_ALLOWED_TO (a recorded setting) becomes the binding's allowed_destination_addresses.
  mail_binding=$(SITE_ORIGIN="$origin" MAIL_FROM="${MAIL_FROM:-}" MAIL_ALLOWED_TO="${MAIL_ALLOWED_TO:-}" node "$APP/mail-from.mjs" --binding) || return 1
  mail_vars=$(SITE_ORIGIN="$origin" MAIL_FROM="${MAIL_FROM:-}" MAIL_FROM_NAME="${MAIL_FROM_NAME:-}" MAIL_ALLOWED_TO="${MAIL_ALLOWED_TO:-}" node "$APP/mail-from.mjs" --vars) || return 1
  # #564: http_allow_mode=unset means this run and the record left the list unset.
  # site update's local -x turns that into an empty value, and empty denies every host,
  # so the helper must not see the variable. No mode means the caller's own environment
  # (site add and up.sh).
  if [ "${http_allow_mode:-env}" = unset ]; then
    http_allow=$(env -u HTTP_ALLOW_HOSTS node "$APP/http-allow.mjs") || return 1
  else
    http_allow=$(node "$APP/http-allow.mjs") || return 1
  fi
  ts_vars=$(turnstile_vars) || return 1
  # PHP_INI (#394) joins the Turnstile lines, so a site without it renders byte for byte as before.
  local split_assets; split_assets=$(opcache_split_assets) || return 1
  local php_ini; php_ini=$(php_ini_var) || return 1
  [ -z "$php_ini" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$php_ini
  local lazy_cache; lazy_cache=$(lazy_cache_var) || return 1
  [ -z "$lazy_cache" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$lazy_cache
  local lazy_arena; lazy_arena=$(lazy_arena_var) || return 1
  [ -z "$lazy_arena" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$lazy_arena
  local headroom; headroom=$(headroom_var) || return 1
  [ -z "$headroom" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$headroom
  local php_recycle; php_recycle=$(php_recycle_var) || return 1
  [ -z "$php_recycle" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$php_recycle
  local recycle_mib; recycle_mib=$(recycle_mib_var) || return 1
  [ -z "$recycle_mib" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$recycle_mib
  local mem_reuse; mem_reuse=$(memory_reuse_vars) || return 1
  [ -z "$mem_reuse" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$mem_reuse
  local mem_ledger; mem_ledger=$(mem_ledger_var) || return 1
  local hr_off; hr_off=$(headroom_off_vars) || return 1  # #1008
  [ -z "$hr_off" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$hr_off
  local page_cache_product; page_cache_product=$(page_cache_product_var) || return 1
  [ -z "$mem_ledger" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$mem_ledger
  [ -z "$page_cache_product" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$page_cache_product
  local page_cache_ttl; page_cache_ttl=$(page_cache_ttl_var) || return 1
  [ -z "$page_cache_ttl" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$page_cache_ttl
  local page_cache_zone; page_cache_zone=$(page_cache_zone_ttl_var) || return 1
  [ -z "$page_cache_zone" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$page_cache_zone
  local access_vars; access_vars=$(access_gate_vars) || return 1 # #1700: nothing when ACCESS_AUD and ACCESS_TEAM are unset
  [ -z "$access_vars" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$access_vars
  local opcache_mc; opcache_mc=$(opcache_mc_var) || return 1
  [ -z "$opcache_mc" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$opcache_mc
  local cron_interval; cron_interval=$(cron_interval_var) || return 1
  [ -z "$cron_interval" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$cron_interval
  local oc_remote; oc_remote=$(opcache_remote_var) || return 1
  [ -z "$oc_remote" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$oc_remote
  local site_remote; site_remote=$(site_remote_var) || return 1
  [ -z "$site_remote" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$site_remote
  local rtune; rtune=$(remote_tuning_vars) || return 1
  [ -z "$rtune" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$rtune
  local rqframes; rqframes=$(request_frames_var) || return 1
  [ -z "$rqframes" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$rqframes
  local site_title; site_title=$(site_title_var) || return 1
  [ -z "$site_title" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$site_title
  # #765: PDF_INVOICE is on, off or unset (deploy/pdf-invoice.sh); this site is b-dosql.
  ( . "$WFP/../pdf-invoice.sh"; pdf_invoice_check b-dosql ) || return 1
  local woo_extras; woo_extras=$(woo_extras_var) || return 1
  [ -z "$woo_extras" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$woo_extras
  local pack_store; pack_store=$(pack_store_wfp_var) || return 1
  [ -z "$pack_store" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$pack_store
  local demo_lock; demo_lock=$(demo_lock_var "$s") || return 1
  [ -z "$demo_lock" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$demo_lock
  # FAULT_INJECT (#730): the throwaway-only post-INSERT fault, the same rule as deploy.sh (deploy/fault-inject.sh).
  local fault; fault=$(fault_inject_var "$s") || return 2
  conformance_var "$s" || return 2  # #764: the last guard, on the inputs this render builds from
  [ -z "$fault" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$fault
  local heap_probe; heap_probe=$(heap_probe_var "$s") || return 2  # hb1202 (#1591): the heap instrument, throwaway only
  [ -z "$heap_probe" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$heap_probe
  local otime; otime=$(object_time_vars) || return 1
  [ -z "$otime" ] || ts_vars=${ts_vars:+$ts_vars$'\n'}$otime
  # Sentinel printf keeps trailing newlines that $(...) would strip. Capture the
  # helper's status before the sentinel so a refusal still fails this function.
  local purge_suffix status
  purge_suffix=$(purge_budget_toml_suffix; status=$?; printf x; exit "$status") || return $?
  purge_suffix=${purge_suffix%x}
  # $(...) strips trailing newlines. Keep them: the old render_user wrote these
  # blocks straight to stdout, so the golden ends with the obs newline.
  local obs
  obs=$(obs_render "$s"; status=$?; printf x; exit "$status") || return $?
  obs=${obs%x}
  local search_block=
  if search_on; then
    search_block=$(printf '\n[ai]\nbinding = "AI"\n[[vectorize]]\nbinding = "SEARCH_INDEX"\nindex_name = "%s"\n' "$(search_index "$s")"; printf x)
    search_block=${search_block%x}
  fi
  local browser_block=
  # PDF_INVOICE (#765): Browser Rendering for PDF order invoices, the same switch as deploy.sh (deploy/pdf-invoice.sh).
  # Metered, so opt-in. Its download key INVOICE_TOKEN goes in with the other secrets (the secrets JSON).
  if [ "${PDF_INVOICE:-}" = on ]; then
    browser_block=$(printf '\n[browser]\nbinding = "BROWSER"\n'; printf x)
    browser_block=${browser_block%x}
  fi
  # Hand fragments to python as env (newlines stay intact). JSON is the transport to wranglerToml.
  RU_SITE="$s" RU_ORIGIN="$origin" RU_NAMESPACE="$NAMESPACE" RU_COMPAT="$(compat_date)" \
  RU_SCRIPT="$(user_script "$s")" RU_MEDIA="$(media_bucket "$s")" \
  RU_PHP_ENV="$php_env" RU_MAIL_BINDING="$mail_binding" RU_MAIL_VARS="$mail_vars" \
  RU_HTTP_ALLOW="$http_allow" RU_TS_VARS="$ts_vars" RU_SPLIT_ASSETS="$split_assets" \
  RU_PURGE_SUFFIX="$purge_suffix" RU_OBS="$obs" RU_SEARCH="$search_block" RU_BROWSER="$browser_block" \
  RU_PHP_LOCATION="${PHP_LOCATION:-enam}" \
  python3 -c 'import json,os
keys=("site","origin","namespace","compat","script","media","php_env","mail_binding","mail_vars","http_allow","ts_vars","split_assets","purge_suffix","obs","search","browser","php_location")
print(json.dumps({k: os.environ.get("RU_"+k.upper(), "") for k in keys}))'
}

# #5244: the shared root's outputs, read once per command and kept in this shell. A failed read is not an answer: the
# command stops. The answer can hold secret values: it is never exported or printed, and python reads it on stdin.
unset SHARED_OUTPUTS # never taken from the environment
shared_outputs_read() { # 0 kept; 2 the read failed or the answer is not a JSON object
  local j err rc=0
  unset SHARED_OUTPUTS
  # Terraform's stderr is kept apart from the JSON: a warning must not break the read, and a failure shows its last lines.
  err=$(mktemp "${TMPDIR:-/tmp}/shared-out.XXXXXX") || { echo "the shared Terraform outputs did not read (no temporary file)" >&2; return 2; }
  j=$(tfr shared output -json 2>"$err") || rc=$?
  if [ "$rc" != 0 ]; then
    echo "the shared Terraform outputs did not read (terraform output -json failed):" >&2
    tail -n 8 "$err" >&2
    rm -f "$err"; return 2
  fi
  rm -f "$err"
  printf '%s' "$j" | python3 -I -c 'import json, sys
sys.exit(0 if isinstance(json.load(sys.stdin), dict) else 1)' 2>/dev/null || { echo "the shared Terraform outputs did not read (the answer is not a JSON object)" >&2; return 2; }
  SHARED_OUTPUTS=$j
}
shared_output() { # shared_output <name>: one string output of the kept answer; 1 when it is not there
  printf '%s' "${SHARED_OUTPUTS:-}" | python3 -I -c 'import json, sys
x = json.load(sys.stdin).get(sys.argv[1])
x = x.get("value") if isinstance(x, dict) else None
if not isinstance(x, str) or not x:
    sys.exit(1)
sys.stdout.write(x)' "$1" 2>/dev/null
}

# #1700: the Worker verifies the Cloudflare Access token before any wp-admin or wp-login.php script. It needs the
# audience of the admin Access application and the team name, as the plain vars ACCESS_AUD and ACCESS_TEAM (the
# renderers write them when set, deploy/lib/wp-cli-endpoint.sh). They come from terraform/shared (access.tf) ONLY when
# access_enabled is true, and only for the site served at the hostname the application covers: Access covers one
# hostname, and a Worker told to check a token its other sites never get would lock their admin. Neither set, nothing
# is checked. A value the operator already exports wins. Exits 2 when the outputs do not read, or when the values are
# only partly there or malformed.
#
# access_gate_values prints "aud team hostname" from the kept answer, or "- - -" when there is no audience
# (access_enabled is false, or the state is from before these outputs). It does not compare the hostname; it prints it in
# the form of access_host_form.
access_gate_values() {
  printf '%s' "${SHARED_OUTPUTS:-}" | python3 -I -c '
import json, re, sys
d = json.load(sys.stdin)
def refuse(what):
    sys.exit("access_gate_env: " + what + " (#1700)")
def v(k):
    x = d.get(k)
    if x is None:
        return None
    if not isinstance(x, dict):
        refuse("the output " + k + " is malformed")
    return x.get("value")
def is_(x, pattern):
    return isinstance(x, str) and re.fullmatch(pattern, x) is not None
aud = v("wp_admin_access_app_aud")
if aud is None:
    print("- - -")
    sys.exit(0)
team, host = v("wp_admin_access_team"), v("wp_admin_access_hostname")
if not is_(aud, r"[A-Za-z0-9]{16,128}"):
    refuse("the Access application\x27s audience is malformed")
if not is_(team, r"[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?"):
    refuse("access_team is missing or malformed")
label = r"[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?"
if isinstance(host, str):
    host = host.lower()
    host = host[:-1] if host.endswith(".") else host
if not is_(host, r"(%s\.)+%s" % (label, label)):
    refuse("the Access application\x27s hostname is missing or malformed")
print(aud, team, host)'
}

# What to do after a refusal of the values.
access_gate_repair() {
  echo "set the Access values of the shared stack (access_team, tenant_hostname), run deploy/wfp/up.sh again to apply it, then repeat this command" >&2
}

# One form for a hostname compare: lower case, no last dot.
access_host_form() { local h; h=$(printf '%s' "$1" | LC_ALL=C tr '[:upper:]' '[:lower:]'); printf '%s' "${h%.}"; }

# access_gate_check: the values are complete and well formed. For the start of add and update, before anything is made.
# Values the operator exports are checked here too, by the renderer's own check: one alone, or a malformed one, stops.
access_gate_check() {
  if [ -n "${ACCESS_AUD:-}" ] || [ -n "${ACCESS_TEAM:-}" ]; then access_gate_vars > /dev/null; return; fi
  [ -n "${SHARED_OUTPUTS:-}" ] || shared_outputs_read || return 2
  access_gate_values > /dev/null || { access_gate_repair; return 2; }
}

# DROP_SETTINGS can name the two vars, but a run that has values for them still renders them: say so.
access_drop_note() {
  local list=" ${DROP_SETTINGS:-} " n kept=""
  list=${list//[,$'\t\n']/ }
  for n in ACCESS_AUD ACCESS_TEAM; do
    case "$list" in *" $n "*) [ -z "${!n:-}" ] || kept="$kept $n" ;; esac
  done
  [ -z "$kept" ] || log "site: DROP_SETTINGS names$kept, but this run still sets them (from the shared stack or your export): nothing is removed" >&2
}

#   access_gate_env <hostname>
access_gate_env() {
  local host aud team ahost vals
  host=$(access_host_form "$1")
  # update --all runs every site in this one shell: what an earlier site was given is dropped first, so only the
  # covered site renders the vars. Values the operator exported are never ours to drop.
  if [ -n "${ACCESS_GATE_DERIVED:-}" ]; then unset ACCESS_AUD ACCESS_TEAM ACCESS_GATE_DERIVED; fi
  if [ -n "${ACCESS_AUD:-}" ] || [ -n "${ACCESS_TEAM:-}" ]; then access_gate_vars > /dev/null || return; access_drop_note; return 0; fi
  [ -n "${SHARED_OUTPUTS:-}" ] || shared_outputs_read || return 2
  vals=$(access_gate_values) || { access_gate_repair; return 2; }
  read -r aud team ahost <<< "$vals"
  [ "$aud" != - ] || return 0 # no audience: nothing to pass
  [ "$ahost" = "$host" ] || { log "site: the Access application covers $ahost, not $host: no Access token check for this site" >&2; return 0; }
  export ACCESS_AUD=$aud ACCESS_TEAM=$team
  ACCESS_GATE_DERIVED=1
  access_drop_note
}

# The [vars] lines of the gate (#1700): ACCESS_AUD and ACCESS_TEAM, as given. Unset prints nothing, so a site without the
# gate renders byte for byte as before. A value of the wrong shape is refused, never written. Both or neither: a Worker told
# half of it would refuse every admin request.
access_gate_vars() {
  [ -n "${ACCESS_AUD:-}" ] || [ -n "${ACCESS_TEAM:-}" ] || return 0
  [[ "${ACCESS_AUD:-}" =~ ^[A-Za-z0-9]{16,128}$ ]] || { echo "ACCESS_AUD must be the Access application's AUD tag, and set together with ACCESS_TEAM (#1700)" >&2; return 2; }
  [[ "${ACCESS_TEAM:-}" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || { echo "ACCESS_TEAM must be one lower-case label, the team name, and set together with ACCESS_AUD (#1700)" >&2; return 2; }
  printf 'ACCESS_AUD = "%s"\nACCESS_TEAM = "%s"\n' "$ACCESS_AUD" "$ACCESS_TEAM"
}

render_user() { # render_user <site> <origin>
  # #1258: the same refusal as deploy.sh and render-conf.sh. Nothing here renders DEV_LOCAL.
  wp_cli_local_seam_check || return 2
  # #1319: a kind a site is approach A: the SAME render deploy.sh uses for variant a (render-conf.sh, RENDER_WFP=1).
  if [ "${SITE_KIND:-b-dosql}" = a ]; then render_user_a "$@"; return $?; fi
  # #1364: the per-query bound is the Hyperdrive bridges. A b-dosql site has no such query.
  if [ -n "${DB_QUERY_TIMEOUT_MS:-}" ]; then
    echo "DB_QUERY_TIMEOUT_MS is for a kind a site (approach A), not b-dosql" >&2
    return 2
  fi
  # #328 PR 2: wranglerToml in Node is the TOML emitter; this is a thin call.
  # render_user_parts runs in a Node-spawned bash. That child sees only exported
  # env. site update keeps http_allow_mode as a non-exported local (#564), and
  # purge_budget_decide sets PURGE_BUDGET_BIND in this shell without export (#699).
  # Pass both on the node line so the child matches this shell.
  http_allow_mode="${http_allow_mode:-env}" \
  PURGE_BUDGET_BIND="${PURGE_BUDGET_BIND-}" \
  node "$ROOT/deploy/provision/wrangler-toml.mjs" --toml "$1" "$2"
}
# render_user_a <site> <origin> (#1319): the user Worker of a kind a site. render-conf.sh render_conf with
# VARIANT=a and RENDER_WFP=1 (the namespace script site-<name>, no workers.dev, no [triggers]), so deploy.sh's
# approach A and this one render the same lines from one source; deploy/tests/a-render-test.sh diffs the two.
# Then deploy/wfp's own [observability] block (obs_render). out() is the site workspace's (site.sh): it gives
# hyperdrive_id and oc_kv_id. A subshell, so render-conf.sh and a-settings.sh define nothing in this shell.
render_user_a() {
  local s=$1 origin=$2 conf rc=0
  wfp_smtp_check "$s" || return $?
  local setting
  for setting in PHP_INI REMOTE_HOLD_KIB; do
    [ -z "${!setting:-}" ] || { echo "$setting is not rendered for a kind a site: unset it and retry" >&2; return 2; }
  done
  local demo_lock=${DEMO_LOCK:-}
  case "$demo_lock" in
    ""|on) ;;
    *) echo "DEMO_LOCK must be on or unset, not ${demo_lock}" >&2; return 1 ;;
  esac
  if wfp_demo_site "$s"; then demo_lock=on; fi
  # #1526: site update's local -x turns an unset HTTP_ALLOW_HOSTS into an empty one, and render-conf.sh writes a
  # set-but-empty value (empty denies every host). http_allow_mode=unset (#564) means the list is unset: hide it here, as render_user does.
  # PACK_STORE_DEFAULT is deploy.sh's, never this door's (Workers for Platforms is Paid): clear it here, as pack_store_wfp_var does for kind b (#3222).
  conf=$( { [ "${http_allow_mode:-env}" != unset ] || unset HTTP_ALLOW_HOSTS; } && PACK_STORE_DEFAULT= && . "$WFP/../a-settings.sh" && . "$WFP/../observability.sh" && . "$WFP/../render-conf.sh" &&
    DEMO_LOCK=$demo_lock NAME=$s VARIANT=a LOCATION=${PHP_LOCATION:-enam} SITE_ORIGIN=$origin COMPAT=$(compat_date) BUCKET=$(media_bucket "$s") AI=0 \
      RENDER_WFP=1 RENDER_SCRIPT=$(user_script "$s") && cd "$APP" && render_conf ) || rc=$?
  [ "$rc" = 0 ] || return "$rc"
  printf '%s\n' "$conf"
  obs_render "$s"
}
# wfp_live_site <name>: a Workers for Platforms site marked live
# (deploy/wfp/live-sites/<name>). Presence is the marker. No setting and no
# secret is stored there. deploy/live-sites/ does not fit these sites: that
# directory is the b-dosql CODE_ONLY contract (its README, deploy-workers.yml).
wfp_live_site() {
  [ -n "${1:-}" ] && [ -f "$WFP/live-sites/$1" ]
}
# wfp_demo_site <name>: a public WfP example site whose Worker must render the demo lock and notice.
wfp_demo_site() {
  [ -n "${1:-}" ] && [ -f "$WFP/demo-sites/$1" ]
}
# obs_live_site <name>: the one predicate for the OBSERVABILITY=full refusal.
# Clause 1 is a deploy/live-sites/<name>.env file (b-dosql, #639).
# Clause 2 is deploy/wfp/live-sites/<name> (Workers for Platforms, #693).
# Keep both clauses in this one function. Do not add a second refusal.
obs_live_site() {
  [ -n "${1:-}" ] || return 1
  [ -e "$WFP/../live-sites/$1.env" ] && return 0
  wfp_live_site "$1"
}
# DISPATCH_PERF_LOG (#605): "on" makes the site's dispatcher log a shape-only line when a request carries the
# operator's x-perf-id (the id, the path, the times), so a slow request joins the dispatcher exactly: query strings
# are redacted in Workers Logs, so an id in the URL never arrives. A measurement for a THROWAWAY that is not live
# (the OBSERVABILITY=full rule, obs_live_site); never recorded (site_settings.py MEASUREMENT).
# dispatch_perf_log_var <site>: the [vars] line, nothing when unset; exit 2 with the reason when refused.
dispatch_perf_log_var() {
  case "${DISPATCH_PERF_LOG:-}" in
    "") return 0 ;;
    on) ;;
    *) echo "DISPATCH_PERF_LOG must be on or unset, not ${DISPATCH_PERF_LOG}" >&2; return 2 ;;
  esac
  [ "${THROWAWAY:-}" = 1 ] || { echo "DISPATCH_PERF_LOG is a measurement: it needs THROWAWAY=1" >&2; return 2; }
  [ -n "${1:-}" ] || { echo "DISPATCH_PERF_LOG needs the site's name, to check it is not a live site" >&2; return 2; }
  if obs_live_site "$1"; then echo "DISPATCH_PERF_LOG is a measurement, and $1 is a live site" >&2; return 2; fi
  echo 'DISPATCH_PERF_LOG = "on"'
}
# obs_refuse_full <name>: OBSERVABILITY=full is refused for a live site (#639, #693).
# Invocation logs record each request's URL, and a store's query strings hold
# order keys and logins. 1 (events only), 0 and unset are not refused. A name
# with neither marker is not refused here (THROWAWAY=1 still gates the render).
# Returns 2 when refused, before any upload or build.
obs_refuse_full() {
  [ "${OBSERVABILITY:-}" = full ] || return 0
  obs_live_site "$1" || return 0
  local where
  if [ -e "$WFP/../live-sites/$1.env" ]; then
    where="deploy/live-sites/$1.env"
  else
    where="deploy/wfp/live-sites/$1"
  fi
  echo "OBSERVABILITY=full logs every request's URL, client IP and user agent, and $1 is a live site ($where): use 1 (events only)" >&2
  return 2
}
# obs_conf_on <rendered config>: true when the config turns Workers Logs on ([observability] enabled = true).
obs_conf_on() {
  awk '/^\[observability\][[:space:]]*$/ {o=1; next} /^\[/ {o=0} o && /^[[:space:]]*enabled[[:space:]]*=[[:space:]]*true[[:space:]]*$/ {on=1} END {exit on ? 0 : 1}' "$1"
}
# obs_redact_site <namespace> <script> <rendered config> (#639): when the config just uploaded turns the
# logs on, redact the query string in the script's Workers Logs and read it back, or turn the logs OFF
# and return 1 (obs_settings.py redact-or-off: fail closed). Every event carries the request URL, and
# full adds the invocation logs, so both need it: before #639 only update with OBSERVABILITY=1 redacted,
# so a full site, every site add, and every rollback re-deploy logged URLs with their query strings (a
# store's order keys and logins). The CONFIG decides, not the env: a rollback uploads a saved config,
# and a re-upload is what needs the redaction set again. Logs off: nothing to redact, no call.
obs_redact_site() {
  obs_conf_on "$3" || return 0
  python3 -I "$WFP/obs_settings.py" redact-or-off "$1" "$2"
}
# The site's search index, as Vectorize answers it (#338): present (200); gone (404, or 410 with
# error 3005 "vectorize.index.deleted", which is how v2 answers a DELETED index, measured on
# fdprobe1112e 2026-11-12); otherwise "unknown <code>", never read as gone.
search_index_state() { # search_index_state <site>
  local out code
  out=$(api GET "/vectorize/v2/indexes/$(search_index "$1")"); code=${out##*$'\n'}
  case "$code" in
    200) echo present ;;
    404) echo gone ;;
    410) if printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
try: d = json.load(sys.stdin)
except ValueError: sys.exit(1)
sys.exit(0 if any(isinstance(e, dict) and e.get("code") == 3005 for e in (d.get("errors") or [])) else 1)'; then echo gone; else echo "unknown 410"; fi ;;
    *) echo "unknown $code" ;;
  esac
}
# #1915 (TM-FI1211-21 to 26): the NAME of the search index (wp-wfp-<site>-search) is not proof that the index is this site's. A removed
# site, or another stack on the same account, can leave one that holds content. An index is bound only when this run made it or one
# of these proves it is this site's:
#   1. its description is this site's marker (search_marker), written in the create call itself; the marker is a hash of the site
#      workspace's own snapshot_token, which a later site of the same name (a new workspace) does not have; or
#   2. a site made before this fix has no marker: its LIVE user Worker in this namespace already binds this very index
#      (search_bound_live). A leftover index has no live Worker bound to it, so a new site does not meet this.
# Anything else is a REFUSAL (return 2, before any upload, nothing written). The operator's choice is WFP_SEARCH_REPLACE_INDEX=<the exact
# index name>: that index is deleted, made again with the marker, and bound only when it reads 0 vectors.
search_marker() { # search_marker <site>: the marker of the site's workspace (it must be selected); fails when the token cannot be read
  local t h
  t=$(tfr site output -raw snapshot_token 2>/dev/null) && [ -n "$t" ] || return 1
  h=$(printf 'pf-search-marker\n%s' "$t" | python3 -I -c 'import hashlib, sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest()[:32])') || return 1
  printf 'pagefeather-site:%s:%s' "$1" "$h"
}
# The description a present index carries (empty: it has none). Returns 1 when it cannot be read (not 200, not JSON, no result): an unreadable
# description is its own answer, never "no marker" (RV-2188-ERNST-1 S1, TM-FI1211-25).
search_index_desc() { # search_index_desc <site>
  local out; out=$(api GET "/vectorize/v2/indexes/$(search_index "$1")")
  [ "${out##*$'\n'}" = 200 ] || return 1
  printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
try: r = json.load(sys.stdin)["result"]
except (ValueError, KeyError, TypeError): sys.exit(1)
if not isinstance(r, dict): sys.exit(1)
d = r.get("description")
if d is not None and not isinstance(d, str): sys.exit(1)
print(d if isinstance(d, str) else "")'
}
# 0 when the site's live user Worker already binds the index (a vectorize binding with this index_name); 1 otherwise or unreadable.
search_bound_live() { # search_bound_live <site>
  local out; out=$(api GET "/workers/dispatch/namespaces/$NAMESPACE/scripts/$(user_script "$1")/bindings")
  [ "${out##*$'\n'}" = 200 ] || return 1
  printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
try: r = json.load(sys.stdin)["result"]
except (ValueError, KeyError, TypeError): sys.exit(1)
sys.exit(0 if isinstance(r, list) and any(isinstance(b, dict) and b.get("type") == "vectorize" and b.get("index_name") == sys.argv[1] for b in r) else 1)' "$(search_index "$1")"
}
# The vectors an index holds (Vectorize index info), or nothing when it cannot be read.
search_index_vectors() { # search_index_vectors <site>
  local out; out=$(api GET "/vectorize/v2/indexes/$(search_index "$1")/info")
  [ "${out##*$'\n'}" = 200 ] || return 0
  printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
try: v = json.load(sys.stdin)["result"]["vectorCount"]
except (ValueError, KeyError, TypeError): sys.exit(0)
print(v if isinstance(v, int) and not isinstance(v, bool) else "")'
}
# The create: the create call is the lock. 0 made (and read back with the marker), 2 refused (the index exists: 409 or an "exists"
# error), 1 anything else. An index it made and could not read back is removed again (TM-FI1211-26). #2078: not marked --cf-idempotent:
# a retry after a lost success answers "exists" (4xx), which is a refusal here.
search_index_create() { # search_index_create <site> <marker>
  local n out c b st d; n=$(search_index "$1")
  out=$(api POST "/vectorize/v2/indexes" -H 'content-type: application/json' --data "{\"name\":\"$n\",\"description\":\"$2\",\"config\":{\"preset\":\"$SEARCH_EMBED_PRESET\"}}")
  c=${out##*$'\n'}; b=${out%$'\n'*}
  case "$c" in
    200|201) ;;
    409) echo "search index $n: the create answered 409, so the index exists and this run did not make it; refused" >&2; return 2 ;;
    *) if grep -qi 'already exist' <<<"$b"; then echo "search index $n: the create answered $c (already exists), so this run did not make it; refused" >&2; return 2; fi
       echo "search index $n: create answered $c; stopping" >&2; return 1 ;;
  esac
  st=$(search_index_state "$1"); d=$(search_index_desc "$1") || d=""
  if [ "$st" != present ] || [ "$d" != "$2" ]; then
    echo "search index $n: not readable with its marker after the create ($st); removing the index this run made" >&2
    api DELETE "/vectorize/v2/indexes/$n" > /dev/null || true
    return 1
  fi
  echo "  search index $n made ($SEARCH_EMBED_PRESET)"
}
ensure_search_index() { # ensure_search_index <site>: 0 bound or made, 2 refused (an index that is not proven this site's), 1 cannot be made or read
  local n st m d; n=$(search_index "$1")
  st=$(search_index_state "$1")
  m=$(search_marker "$1") || m=""
  case "$st" in
    gone)
      [ -n "$m" ] || { echo "search index $n: the site's marker cannot be made (the workspace has no readable snapshot_token); stopping before the create" >&2; return 1; }
      search_index_create "$1" "$m"; return $? ;;
    present) ;;
    *) echo "search index $n: $st; stopping" >&2; return 1 ;;
  esac
  d=$(search_index_desc "$1") || { echo "search index $n: its description could not be read; stopping (an unreadable description is not a missing marker)" >&2; return 1; }
  if [ -n "$m" ] && [ "$d" = "$m" ]; then echo "  search index $n exists (its marker is this site's)"; return 0; fi
  if [ -z "$d" ] && search_bound_live "$1"; then echo "  search index $n exists (no marker: made before #1915; this site's live Worker already binds it)"; return 0; fi
  if [ "${WFP_SEARCH_REPLACE_INDEX:-}" = "$n" ]; then
    echo "  search index $n: WFP_SEARCH_REPLACE_INDEX names it, so it is deleted and made again"
    [ -n "$m" ] || { echo "search index $n: the site's marker cannot be made; nothing was deleted" >&2; return 1; }
    api DELETE "/vectorize/v2/indexes/$n" > /dev/null || true
    [ "$(search_index_state "$1")" = gone ] || { echo "search index $n: NOT gone after the delete; stopping" >&2; return 1; }
    search_index_create "$1" "$m" || return $?
    if [ "$(search_index_vectors "$1")" != 0 ]; then
      echo "search index $n: the new index does not read 0 vectors; removing it and stopping" >&2
      api DELETE "/vectorize/v2/indexes/$n" > /dev/null || true
      return 1
    fi
    return 0
  fi
  local why="it has no marker, and no live Worker of this site binds it"
  [ -z "$d" ] || why="its marker is another site"
  echo "search index $n already exists and is not proven to be this site (the proof is the site marker, or, for a site made before #1915, its live Worker already binding the index; here $why). It may hold another site content, so it is NOT bound and nothing was uploaded." >&2
  echo "  To replace it on purpose, set WFP_SEARCH_REPLACE_INDEX=$n (the exact name): that deletes the index and makes a new one for this site." >&2
  return 2
}
# What the site's RECORDED settings say about search (#1785): on, off, none (no record) or unreadable.
search_recorded() { # search_recorded <site>
  local f rc=0 b; f=$(mktemp) || { echo unreadable; return 0; }
  b=$(media_bucket "$1")
  python3 -I "$WFP/site_settings.py" get "$b" "$f" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    3) echo none ;;
    0) python3 -I -c 'import json, sys
try: v = json.load(open(sys.argv[1]))["settings"].get("WP_VECTORIZE_SEARCH", "")
except (ValueError, KeyError, AttributeError, OSError): print("unreadable"); sys.exit(0)
if isinstance(v, dict): v = v.get("value", "") if v.get("set") is True else ""
print("on" if isinstance(v, str) and v not in ("", "off") else "off")' "$f" ;;
    *) echo unreadable ;;
  esac
  rm -f "$f"
}
# Remove the site's search index when it has one, whatever WP_VECTORIZE_SEARCH says now (a site
# added with it on and removed with it off must not leave its index). Then it must read 404.
# #1785: a token with no Vectorize Read answers the read with HTTP 403. That ONE answer goes on, and only when the
# recorded settings show search off (or none is recorded and search is off now): the index is then NOT checked, which
# is said, and SEARCH_UNCHECKED_FILE (when set) is marked so the caller never prints "every part is gone". When search
# was on, it stops with LEFT BEHIND. Every other answer stops as before.
remove_search_index() { # remove_search_index <site>
  local n st rec; n=$(search_index "$1")
  st=$(search_index_state "$1")
  case "$st" in
    gone) echo "  search index $n: none"; return 0 ;;
    present) ;;
    "unknown 403")
      rec=$(search_recorded "$1")
      if [ "$rec" = off ] || { [ "$rec" = none ] && ! search_on; }; then
        if [ "$rec" = off ]; then why="the recorded settings show search off"; else why="no settings are recorded, so search is treated as off"; fi
        echo "  search index $n: could not check search: HTTP 403 (the token has no Vectorize Read); $why, so the remove goes on and the search index was NOT checked" >&2
        echo "$rec" > "${SEARCH_UNCHECKED_FILE:-/dev/null}"
        return 0
      fi
      echo "LEFT BEHIND: search index $n: $st, so it could not be checked (the token has no Vectorize Read) and search was not recorded as off (recorded: $rec). Delete it with a token that has Vectorize Edit, then run site remove again." >&2
      return 1 ;;
    *) echo "search index $n: $st; stopping" >&2; return 1 ;;
  esac
  api DELETE "/vectorize/v2/indexes/$n" > /dev/null || true
  st=$(search_index_state "$1")
  case "$st" in gone) echo "  search index $n is gone (404, or 410 vectorize.index.deleted)" ;; *) echo "  search index $n is NOT gone ($st): stopping" >&2; return 1 ;; esac
}

# WOO_ACTIVE for the OPcache priming (#313), from the build inputs only: an explicit WOO_ACTIVE
# (0 or 1) wins; else 1 when woocommerce is in the site plugin set (IMPORT_PLUGINS or PLUGINS),
# else 0. Never from the local dev state.
woo_active_for_build() {
  case "${WOO_ACTIVE:-}" in 0|1) echo "$WOO_ACTIVE"; return 0 ;; "") ;; *) echo "WOO_ACTIVE must be 0 or 1, not $WOO_ACTIVE" >&2; return 2 ;; esac
  case " ${IMPORT_PLUGINS:-} ${PLUGINS:-} " in *" woocommerce "*) echo 1 ;; *) echo 0 ;; esac
}
# A site update must not ship a build the live site cannot run (#377). On 2026-11-12 a plain
# `site update ggc-test` (no content inputs, no WOO_ACTIVE) replaced the store's build with stock
# WordPress and an OPcache without WooCommerce (615 files, not 2131): every request answered 503
# "The site restarted". Two refusals, before any snapshot, build or upload:
#   - the live Store API answers 200 (WooCommerce is active) and this build would not prime it;
#     an answer that is neither 200 nor 404 needs an explicit WOO_ACTIVE (it cannot tell), and
#     WOO_ACTIVE=1 there needs a build that primes it (upload_primes_woo says which build does);
#   - the live build id ends in a content id (-c<8 hex>, build.sh: made with PLUGINS, THEMES or
#     IMPORT_CONTENT) and this run has no content input. ALLOW_PLAIN_BUILD=1 replaces them on
#     purpose. A build id set by hand (BUILD_ID_OVERRIDE) carries no content id; the Store API
#     refusal still holds there.
# The recorded build can be older than the live one (#5089: an update that stopped after its upload), so the id that the live
# site reports is checked too. When that id cannot be read and the entry has no config hash, a plain build is refused.
# CONTENT_MARK is not the hash of any config. It stands in config_hash from the mark before an upload WITH content inputs until a
# verified record replaces it, so a plain update is refused while the live site still answers with the old build (#5089).
CONTENT_MARK=0000000000000000000000000000000000000000000000000000000000000000
# update_inputs_check <recorded build id> <Store API code> <woo 0|1> <content inputs 0|1> [<live build id> <recorded config hash>]
update_inputs_check() {
  local recorded=$1 code=$2 woo=$3 content=$4 live=${5-} hash=${6-recorded} which id
  case "$code" in
    200) [ "$woo" = 1 ] || { echo "WooCommerce is active on the live site (Store API 200), but this build would not prime it: the OPcache would ship without WooCommerce and the store would run out of memory on every request (#313). Pass the site's content inputs (IMPORT_PLUGINS with woocommerce) or WOO_ACTIVE=1." >&2; return 2; } ;;
    404) ;;
    *) [ -n "${WOO_ACTIVE:-}" ] || { echo "the Store API check answered $code, neither 200 nor 404, so it cannot tell whether WooCommerce is active: set WOO_ACTIVE=0 or 1" >&2; return 2; }
       [ "${WOO_ACTIVE:-}" != 1 ] || [ "$woo" = 1 ] || { echo "the Store API check answered $code and WOO_ACTIVE=1 says that the site is a store, but this build would not prime WooCommerce." >&2; return 2; } ;;
  esac
  [ "$content" = 0 ] && [ "${ALLOW_PLAIN_BUILD:-0}" != 1 ] || return 0
  if [ "$hash" = "$CONTENT_MARK" ]; then
    echo "a content upload (PLUGINS, THEMES or IMPORT_CONTENT) was STARTED by an earlier update and not verified. It may not have arrived; if it did or does, a plain build would ship stock WordPress over it. Run the update again with the same content inputs, or with ALLOW_PLAIN_BUILD=1 to drop them on purpose." >&2
    return 2
  fi
  for which in recorded live; do
    id=$recorded; [ "$which" = recorded ] || id=$live
    if content_id "$id"; then
      echo "the $which build $id was made with content inputs (PLUGINS, THEMES or IMPORT_CONTENT), and this run has none: it would ship stock WordPress without the site's theme, plugins and mu-plugins. Pass the same content inputs, or ALLOW_PLAIN_BUILD=1 to drop them on purpose." >&2
      return 2
    fi
  done
  if [ -z "$live" ] && [ -z "$hash" ]; then
    echo "the build id that the live site reports could not be read, and the site map entry has no config hash (an update can have stopped after its upload), so the live build can be one with content inputs. Pass the site's content inputs, or ALLOW_PLAIN_BUILD=1 when the site has none." >&2
    return 2
  fi
}
# A site update builds from this tree. A dirty tree makes a -dirty build that nobody can rebuild or
# read back: ggc's live build a0889bfcf082-dirty (2026-11-12) left no record of what it held, so its
# content inputs could not be checked before the update replaced it (#377). Refused unless
# ALLOW_DIRTY=1. tree_clean_check [git dir]
tree_clean_check() {
  local d=${1:-$ROOT} st
  st=$(git -C "$d" status --porcelain 2>/dev/null) || { echo "cannot read the git status of $d" >&2; return 2; }
  [ -z "$st" ] || [ "${ALLOW_DIRTY:-0}" = 1 ] || { echo "the tree $d has uncommitted changes, so the build would be -dirty (not reproducible). Commit or stash them, or ALLOW_DIRTY=1 on purpose:" >&2; echo "$st" | head -10 >&2; return 2; }
}
# 1 when this run has a content input (the rule content-id.py uses), else 0.
content_inputs_set() { if [ -n "${PLUGINS:-}${THEMES:-}${IMPORT_CONTENT:-}" ]; then echo 1; else echo 0; fi; }
# True when a build id ends in a content id (build.sh), so the build was made with content inputs.
content_id() { [[ "${1-}" =~ -c[0-9a-f]{8}(-wooprimed)?$ ]]; }
# The id of the build staged in $APP/build, "" when none is staged.
staged_build_id() { sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js" 2>/dev/null || true; }
# 1 when the build that this run uploads has content. BUILD=0 uploads the staged build, so its id decides (#5215): the run's
# inputs can be unset, or be the recorded ones, over a staged build that is not made from them. Else the run's inputs.
upload_has_content() { if [ "${BUILD-}" != 0 ]; then content_inputs_set; elif content_id "$(staged_build_id)"; then echo 1; else echo 0; fi; }
# "<files> <floor> <WooCommerce files> <WooCommerce floor>" of the staged OPcache (#5225): opcache.zip plus the packs of the
# staged build id, counted by runtime/opcache-check.py, which holds the floors.
staged_cache_counts() { python3 -I "$APP/opcache-check.py" --staged "$APP/build" "$(staged_build_id)"; }
# A failed priming leaves the empty opcache.zip of build.sh in the staged build: 2 when the cache is under the total floor,
# missing or unreadable.
staged_cache_check() {
  local c total min rest
  c=$(staged_cache_counts) || return 2
  read -r total min rest <<<"$c"
  [ "$total" -ge "$min" ] || { echo "the staged OPcache in $APP/build holds $total files, under the floor of $min (runtime/opcache-check.py): the priming did not finish; build again" >&2; return 2; }
}
# The WooCommerce count of the staged OPcache, for a refusal message.
staged_cache_note() {
  local c total min n wmin
  c=$(staged_cache_counts 2>/dev/null) || return 0
  read -r total min n wmin <<<"$c"
  echo "The staged OPcache holds $n WooCommerce files (floor $wmin)."
}
# 1 when the build this run uploads has WooCommerce primed, else 0 (#5215). With BUILD=0 the staged build is uploaded, so the
# variables of this run say nothing about it, and neither does its id: the id is written before the priming runs. The
# WooCommerce files in its OPcache decide (#5225).
upload_primes_woo() {
  local woo c total min n wmin
  woo=$(woo_active_for_build) || return 2
  if [ "${BUILD-}" = 0 ]; then
    c=$(staged_cache_counts) || return 2
    read -r total min n wmin <<<"$c"
    woo=0; [ "$n" -lt "$wmin" ] || woo=1
  fi
  echo "$woo"
}
# The HTTP code of the site's Store API index (200: WooCommerce active, 404: not), 000 on no answer.
store_api_code() { curl -q -s -o /dev/null -m 60 -w '%{http_code}' "$1/?rest_route=/wc/store/v1" 2>/dev/null || true; }
# The recorded build inputs of a site (#379, build_inputs.py): _build/inputs.json and the content
# tree _build/<content id>.tar.gz in the site's own media bucket (private outside uploads/).
# use_recorded_inputs <bucket> <work dir>, called by update_one, which declares the inputs
# (PLUGINS, THEMES, IMPORT_THEMES, IMPORT_PLUGINS, IMPORT_MU_PLUGINS, WOO_ACTIVE, IMPORT_CONTENT,
# SUITE, THEME_SUITE) local -x,
# so a recorded value set here stays inside that one update (update --all runs many).
#   no record:                    nothing changes; this run's inputs are recorded after the update
#   a record, a run with no input: the recorded inputs are set and the content tree is fetched
#   a record, different inputs:    refused (2) unless REPLACE_INPUTS=1; the differences are printed
# Sets REC_TREE to the recorded tree key when this run uses it, else "".
use_recorded_inputs() {
  local b=$1 w=$2 rec="$2/inputs.json" rc=0
  REC_TREE=""
  python3 -I "$WFP/build_inputs.py" get "$b" "$rec" || rc=$?
  case "$rc" in
    0) ;;
    3) echo "  no recorded build inputs yet (a site from before #379): this run's inputs are recorded after the update"; return 0 ;;
    *) echo "cannot read the recorded build inputs of $b; refused" >&2; return 2 ;;
  esac
  # #642: the engine, checked in BOTH branches below. It is a file, so the recorded inputs cannot
  # bring it back; an update that builds another engine (or none: npm) is refused unless
  # ENGINE_UPGRADE=1 or REPLACE_INPUTS=1. The content checks below still apply.
  engine_ensure || { echo "the PHP engine cannot be resolved; refused" >&2; return 2; }
  rc=0; python3 -I "$WFP/build_inputs.py" engine-check "$rec" > "$w/engine" 2>&1 || rc=$?
  case "$rc" in
    0) ;;
    4) if [ "${ENGINE_UPGRADE:-0}" = 1 ]; then echo "  ENGINE_UPGRADE=1: the engine changes:"; cat "$w/engine"
       elif [ "${REPLACE_INPUTS:-0}" = 1 ]; then echo "  REPLACE_INPUTS=1: the engine changes:"; cat "$w/engine"
       else echo "this run would build another engine than the site runs; refused. Use the recorded engine (PHP_ENGINE=npm, or PF_ENGINE_JS and PF_ENGINE_WASM), or rerun with ENGINE_UPGRADE=1 to change the engine and keep the recorded content inputs." >&2; cat "$w/engine" >&2; return 2; fi ;;
    *) echo "cannot check the recorded engine; refused:" >&2; cat "$w/engine" >&2; return 2 ;;
  esac
  if [ "$(content_inputs_set)" = 0 ] && [ -z "${WOO_ACTIVE:-}" ]; then
    local tree; tree=$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1])).get("tree", ""))' "$rec")
    if [ -n "$tree" ]; then
      [[ "$tree" =~ ^_build/c[0-9a-f]{8}\.tar\.gz$ ]] || { echo "the recorded content tree key is not _build/c<8 hex>.tar.gz: $tree; refused" >&2; return 2; }
      python3 -I "$WFP/build_inputs.py" tree-get "$b" "$tree" "$w" > /dev/null || { echo "cannot fetch the recorded content tree $b/$tree; refused" >&2; return 2; }
      REC_TREE=$tree
    fi
    eval "$(python3 -I "$WFP/build_inputs.py" exports "$rec" "$w/wp-content")"
    echo "  using the recorded build inputs: WOO_ACTIVE=${WOO_ACTIVE:-} PLUGINS='${PLUGINS:-}' THEMES='${THEMES:-}' SUITE='${SUITE:-}' THEME_SUITE='${THEME_SUITE:-}' IMPORT_THEMES='${IMPORT_THEMES:-}' IMPORT_PLUGINS='${IMPORT_PLUGINS:-}' IMPORT_MU_PLUGINS='${IMPORT_MU_PLUGINS:-}' tree ${tree:-none}"
    return 0
  fi
  rc=0; python3 -I "$WFP/build_inputs.py" compare "$rec" > "$w/diff" || rc=$?
  case "$rc" in
    0) echo "  this run's inputs equal the recorded ones" ;;
    4) if [ "${REPLACE_INPUTS:-0}" = 1 ]; then echo "  REPLACE_INPUTS=1: the recorded inputs are replaced:"; cat "$w/diff"
       else echo "this run's build inputs differ from the recorded ones; refused (REPLACE_INPUTS=1 replaces them on purpose):" >&2; cat "$w/diff" >&2; return 2; fi ;;
    *) echo "cannot compare with the recorded build inputs; refused" >&2; return 2 ;;
  esac
}
# The per-site settings (#558, site_settings.py): render_user reads PHP_INI, LAZY_CACHE_MB and the
# rest from the run's environment only, so an update that did not export one DROPPED it (ggc-test
# lost its PHP_INI pin on 2026-11-14). A good add or update records them in the site's bucket
# (_build/settings.json); an update keeps them unless the run sets a new value or DROP_SETTINGS
# names them. SITE_SETTINGS is the list; the caller declares them local -x.
# HTTP_ALLOW_HOSTS (#564) is in this list and is recorded with presence (site_settings.py):
# unset is the default list, and set, including empty, is that exact list. site update
# remembers which one this run is, in http_allow_mode, before local -x collapses unset
# into empty. Empty denies every host, so a drop sets the mode to unset.
SITE_SETTINGS="PHP_INI LAZY_CACHE_MB LAZY_ARENA LAZY_ARENA_MB PHP_RECYCLE RECYCLE_WASM_MIB PHP_MEMORY_REUSE BOOT_GATE CRON_INTERVAL_MS TURNSTILE_SITEKEY TURNSTILE_WOO TURNSTILE_LOGIN TURNSTILE_COMMENTS TURNSTILE_REGISTER TURNSTILE_WOO_REGISTER TURNSTILE_LOSTPASSWORD MAIL_FROM MAIL_FROM_NAME MAIL_ALLOWED_TO SMTP_PLUGIN_RELAY PHP_LOCATION WP_VECTORIZE_SEARCH OPCACHE_SPLIT OPCACHE_REMOTE SITE_REMOTE REMOTE_FETCH_CAP REMOTE_HOLD_KIB SITE_FETCH_CAP SITE_HOLD_KIB SITE_RETRY_MS REQUEST_FRAMES WOO_EXTRAS PACK_STORE PAGE_CACHE_PRODUCT_TTL HTTP_ALLOW_HOSTS OBJECT_CALL_DEADLINE_S OBJECT_START_BY_S OBJECT_DISCONNECT_SHED PDF_INVOICE PAGE_CACHE_TTL PAGE_CACHE_ZONE_TTL OBSERVABILITY SITE_TITLE DB_QUERY_TIMEOUT_MS DEMO_LOCK HYPERDRIVE_SQL_MODE OBJECT_CACHE_VERSIONS HYPERDRIVE_PROVIDER"
# The measurement flags (HEADROOM_PROBE MEM_LEDGER WFP_PHP_ENV, site_settings.py MEASUREMENT) are
# never recorded: ON only for the run that exports them; the next update without one turns it off.
# A setting render_user reads that is not in this list is DROPPED by an update that does not export
# it: config-hash-test.sh derives the env names render_user's helpers read and fails on a new one.
# keep_settings <bucket> <work dir>: merge the recorded settings into this run's environment. Sets
# SETTINGS_RECORDED (1 or 0). Exit 0 merged or none recorded, 2 refused (unreadable, a missing
# secret, a bad DROP_SETTINGS, or a key this build does not know, #1285). REPLACE_INPUTS=1
# drops an unknown key and names it. A known key is kept. The record is not written again
# without a key that this run did not name.
# python_floor_check: site update needs Python 3.11 or later, because a rollback reads the rendered config with
# tomllib (site_settings.py rollback-conf, #1385). Refuse before shared init, the build or any upload, so an older
# python3 (macOS ships 3.9) never fails half way through a rollback. 0 ok, 2 refused (with the version found).
python_floor_check() {
  python3 -I -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null && return 0
  echo "site update needs Python 3.11 or later (a rollback reads the config with tomllib, #1385); this python3 is $(python3 -V 2>&1 | head -1 || echo missing). Nothing was changed." >&2
  return 2
}
keep_settings() {
  local b=$1 rec="$2/settings.json" rc=0 m
  SETTINGS_RECORDED=0
  python3 -I "$WFP/site_settings.py" get "$b" "$rec" || rc=$?
  case "$rc" in
    0) ;;
    3) echo "  no recorded settings yet (a site from before #558): the live bindings are checked before the upload"; return 0 ;;
    *) echo "cannot read the recorded settings of $b; refused" >&2; return 2 ;;
  esac
  SETTINGS_RECORDED=1
  # #564: an unset HTTP_ALLOW_HOSTS is empty inside site update's local -x. Hide that
  # empty value from merge, or it would look like a run that denies every host.
  if [ "${http_allow_mode:-env}" = unset ]; then
    m=$(env -u HTTP_ALLOW_HOSTS python3 -I "$WFP/site_settings.py" merge "$rec") || { echo "the recorded settings of $b cannot be kept; refused" >&2; return 2; }
  else
    m=$(python3 -I "$WFP/site_settings.py" merge "$rec") || { echo "the recorded settings of $b cannot be kept; refused" >&2; return 2; }
  fi
  eval "$m"
}
# access_live_check <user script>: site.sh up. Refuses (2) to take the Access token check from the live Worker without
# DROP_SETTINGS. Only a 404 with the code for "script not found" is a Worker not made yet (#5291). The bindings hold setting
# values: they go by stdin, never printed.
access_live_check() {
  local out code
  out=$(api GET "/workers/dispatch/namespaces/$NAMESPACE/scripts/$1/bindings") || out=000
  code=${out##*$'\n'}
  [[ $code =~ ^[0-9]{3}$ ]] || code=000
  if [ "$code" = 404 ] && printf '%s' "${out%$'\n'*}" | python3 -I "$WFP/site_settings.py" script-absent; then return 0; fi
  [ "$code" = 200 ] || { echo "the live bindings of $1 cannot be read (HTTP $code), so a removed Access check cannot be ruled out; refused" >&2; return 2; }
  printf '%s' "${out%$'\n'*}" | python3 -I "$WFP/site_settings.py" accesscheck || return 2
}

# settings_dropcheck <user script> <rendered config> <secrets json> <work dir>: refuse (exit 2) an
# upload that would drop a setting or a secret the LIVE script has, unless DROP_SETTINGS names it.
settings_dropcheck() {
  local out
  out=$(api GET "/workers/dispatch/namespaces/$NAMESPACE/scripts/$1/bindings")
  [ "${out##*$'\n'}" = 200 ] || { echo "the live bindings of $1 cannot be read (HTTP ${out##*$'\n'}), so a dropped setting cannot be ruled out; refused" >&2; return 2; }
  printf '%s' "${out%$'\n'*}" > "$4/live-bindings.json"
  python3 -I "$WFP/site_settings.py" dropcheck "$2" "$4/live-bindings.json" "$3" || return 2
}
# record_settings <bucket> <work dir>: after a good add or update, record this run's settings.
record_settings() {
  # #564: http_allow_mode=unset records "absent" (the default list), not an empty list.
  if [ "${http_allow_mode:-env}" = unset ]; then
    env -u HTTP_ALLOW_HOSTS python3 -I "$WFP/site_settings.py" env-json > "$2/settings-rec.json" || return 1
  else
    python3 -I "$WFP/site_settings.py" env-json > "$2/settings-rec.json" || return 1
  fi
  # #1502: kind a. The live script settings often have no region (#1310). Record the placement
  # this run rendered so the next update can reuse it.
  if [ "${SITE_KIND:-b-dosql}" = a ] && [ -n "${PLACEMENT:-}" ]; then
    kind_a_stamp_placement "$2/settings-rec.json" "$PLACEMENT" || return 1
  fi
  python3 -I "$WFP/site_settings.py" put "$1" "$2/settings-rec.json" || return 1
  echo "  settings recorded in $1/_build/settings.json ($(python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); print(" ".join(sorted(d["settings"])) or "none", "| secrets:", " ".join(d["secrets"]) or "none")' "$2/settings-rec.json"))"
}
# record_build_inputs <bucket> <build id> <work dir>: after a good upload, record this run's inputs.
# The content tree is packed from IMPORT_CONTENT and stored under its content id, unless this run
# used that same recorded tree (REC_TREE).
record_build_inputs() {
  local b=$1 id=$2 w=$3 cid key="" woo want
  # Hash the two trees and the WOO value that build.sh used. On kind a, the bundled
  # plugins can differ from the plugins active during priming (#2511).
  if [ -f "$APP/build/build-woo" ]; then
    IFS= read -r woo < "$APP/build/build-woo" || return 1
  else
    # Older b-dosql builds set WOO from the priming flag (#1003).
    woo=$(woo_active_for_build) || return 1
  fi
  cid=$(cd "$APP" && WOO=$woo python3 -I content-id.py build/wordpress/wp-content build/public/wp-content) || return 1
  # A build id that carries a content id must carry THIS one, or the record would describe other
  # content than the site runs: refused, so the update reports its inputs as not recorded.
  if [[ "$id" =~ -(c[0-9a-f]{8})(-wooprimed)?$ ]]; then
    want=${BASH_REMATCH[1]}
    [ "$cid" = "$want" ] || { echo "  record: the tree's content id ${cid:-none} is not the content id of the build id $id ($want); the inputs are NOT recorded (#1003)" >&2; return 1; }
  fi
  if [ -n "${IMPORT_CONTENT:-}" ] && [ -n "$cid" ]; then
    key="_build/$cid.tar.gz"
    if [ "${REC_TREE:-}" != "$key" ]; then
      python3 -I "$WFP/build_inputs.py" pack "$IMPORT_CONTENT" "$w/tree.tar.gz" || return 1
      python3 -I "$WFP/build_inputs.py" tree-put "$b" "$key" "$w/tree.tar.gz" || return 1
    fi
  fi
  engine_ensure || return 1
  python3 -I "$WFP/build_inputs.py" env-json "$cid" "$key" "$id" > "$w/record.json" || return 1
  # Keep the prior inventory until the new settings and build have been checked.
  # A stale inventory remains readable for recovery and fails manifest-read.
  if [ -f "$w/inputs.json" ]; then
    python3 -I "$WFP/build_inputs.py" manifest-retain "$w/inputs.json" "$w/record.json" > "$w/retained.json" || return 1
    mv "$w/retained.json" "$w/record.json" || return 1
  fi
  python3 -I "$WFP/build_inputs.py" put "$b" "$w/record.json" || return 1
  echo "  build inputs recorded in $b/_build/inputs.json (content ${cid:-none}, tree ${key:-none})"
}
# Build b-dosql (runtime), as deploy/deploy.sh does: PHP
# WebAssembly, WordPress, the precompiled OPcache (local wrangler dev).
build_dosql() {
  log "build b-dosql (runtime)"
  local woo; woo=$(woo_active_for_build) || return 2
  echo "OPcache priming: WOO_ACTIVE=$woo (explicit, or woocommerce in IMPORT_PLUGINS/PLUGINS)"
  ( cd "$APP"
    [ -d node_modules ] || npm ci --silent
    # Every build regenerates the loader (#394, #446): prepare.sh rebuilds vendor/ from the pinned
    # package and applies every patch. Running it only when vendor/php_8_3.js was missing kept an
    # old loader in a tree that had built before, so a new loader patch never reached a deploy
    # (measured on pf394a, 2026-11-13: the heap patch build showed the stock 111 and 133 MiB stairs).
    # No pipe: a pipe takes tail's status and would hide a failed patch assert, shipping the old loader.
    engine_ensure || { echo "the PHP engine cannot be resolved"; exit 1; }
    ./prepare.sh || { echo "prepare.sh failed: the loader was not rebuilt"; exit 1; }
    # WOO_ACTIVE reaches build.sh too, so the build id says whether it is primed (#377).
    # WOO follows it (#451): WooCommerce is in the bundle only when the site runs it. A plain site
    # (no WOO_ACTIVE=1, no woocommerce in PLUGINS or IMPORT_PLUGINS) builds without its 11 MiB of
    # site.zip, which #411 measured costs isolate memory too. Both come from the recorded inputs,
    # so -wooprimed in the build id says whether WooCommerce is bundled, and a later update without
    # new inputs rebuilds the same way. A store keeps it: update_inputs_check refuses a build
    # without WooCommerce for a site whose Store API answers (#377). Approach a builds through
    # deploy/deploy.sh, which leaves WOO at build.sh's default (bundled): a Hyperdrive store keeps it.
    # No pipe (#464): a pipe takes tail's status, so a failed build.sh went on to opcache.sh with a
    # half-built tree. The log is outside build/, which build.sh rewrites.
    local blog; blog=$(mktemp)
    WOO=$woo WOO_ACTIVE=$woo ./build.sh > "$blog" || { echo "build.sh failed:"; tail -25 "$blog"; rm -f "$blog"; exit 1; }
    tail -1 "$blog"; rm -f "$blog"
    WOO_ACTIVE=$woo DEV_ENV=dosql-local ./opcache.sh > build/opcache.log 2>&1 || { echo "opcache.sh failed:"; tail -25 build/opcache.log; exit 1; }
    tail -1 build/opcache.log
    # The split (#394 L1), the remote OPcache packs (#563) and the remote site packs (#569): the ONE pack step,
    # shared with deploy/deploy.sh b-dosql (deploy/lib/remote-packs.sh).
    remote_pack_build "$woo" || exit 1 ) || return 1
  # The subshell status is checked (#313): under "site update --all" (if "$fn") set -e is off, and
  # a failed opcache.sh used to fall through to the size check with the EMPTY opcache.zip that
  # build.sh starts, and that bundle was uploaded.
  bundle_size_check
}
# build_a (#1319): the approach A build of a kind a site, the same build deploy.sh runs for variant a with OPCACHE_A=1
# (a-settings.sh a_build_primed): prepare.sh, then opcache-a.sh (the D1 engine primes the OPcache with WooCommerce,
# then ENGINE=a), then the packs. The defaults are deploy.sh's (a_remote_pack_defaults: the packs on, primed). Only the
# primed path: the Docker path (OPCACHE_A=0) is deploy.sh's. A subshell, so a-settings.sh defines nothing here.
build_a() {
  log "build approach A (runtime, ENGINE=a, primed)"
  a_remote_pack_defaults
  [ "${OPCACHE_A:-0}" = 1 ] || { echo "KIND=a builds primed only (OPCACHE_A=1, the default); OPCACHE_A=0 is deploy.sh's Docker path" >&2; return 2; }
  ( . "$WFP/../a-settings.sh" && a_settings_check a ) || return 2
  # #5226: the same derivation as build_dosql, so the build primes what the inputs check saw. A store also bundles WooCommerce
  # (opcache-a.sh refuses WOO_ACTIVE=1 with WOO=0). For a plain site WOO stays unset, and opcache-a.sh then passes
  # WOO=0: the build has no WooCommerce.
  local woo; woo=$(woo_active_for_build) || return 2
  echo "OPcache priming: WOO_ACTIVE=$woo (explicit, or woocommerce in IMPORT_PLUGINS/PLUGINS)"
  ( cd "$APP"
    [ -d node_modules ] || npm ci --silent
    engine_ensure || { echo "the PHP engine cannot be resolved"; exit 1; }
    ./prepare.sh || { echo "prepare.sh failed: the loader was not rebuilt"; exit 1; }
    # shellcheck source=../a-settings.sh
    . "$WFP/../a-settings.sh"
    [ "$woo" != 1 ] || export WOO=1
    WOO_ACTIVE=$woo a_build_primed || exit 1 ) || return 1
  bundle_size_check
}
# a_build_check: the build in $APP is an approach A build (its id carries -a), before a kind a add uploads it.
a_build_check() {
  local id; id=$(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js" 2>/dev/null || true)
  case "$id" in *-a-*) echo "  build $id (approach A)" ;; *) echo "KIND=a: the build in $APP is not an approach A build (${id:-none}); run with BUILD=1" >&2; return 2 ;; esac
}
# staged_build_check <kind>: BUILD=0 on site update (#1669) deploys the build staged in $APP/build, so the
# staged build must be usable BEFORE anything changes. Returns 2 with the reason when it holds no build, when a
# kind a build is not an approach A build, when a b-dosql build has no opcache.log (the same test as site add), or
# when its OPcache is under the total floor (staged_cache_check), or when the engine it was built for is not the one
# vendor/ holds (engine_build_check).
staged_build_check() {
  local kind=${1:-} id
  id=$(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js" 2>/dev/null || true)
  [ -n "$id" ] || { echo "BUILD=0: no build is staged in $APP/build (no build id); nothing to deploy: stage one, or run without BUILD=0 to rebuild" >&2; return 2; }
  # #1670 M1: the staged build is whatever this clone built LAST, not a build of THIS site. The operator names the build: BUILD_ID must equal the staged id, so a wrong build/ is refused.
  [ "${BUILD_ID-}" = "$id" ] || { echo "BUILD=0: name the build you mean to deploy: BUILD_ID must equal the staged build id $id in $APP/build (BUILD_ID is '${BUILD_ID-}'); nothing was changed" >&2; return 2; }
  if [ "$kind" = a ]; then a_build_check || return 2
  else [ -f "$APP/build/opcache.log" ] || { echo "BUILD=0: the staged build $id in $APP/build is not a b-dosql build (no opcache.log)" >&2; return 2; }
  fi
  staged_cache_check || return 2
  ( . "$APP/engine.sh" && engine_build_check "$APP" ) || return 2
  echo "  staged build $id: deployed in place, not rebuilt"
}
# build0_all_check <site|--all>: BUILD=0 deploys the ONE build staged in $APP/build (#1669), so `site update --all` with BUILD=0 would put that one build on every site of the kind. Refused,
# exit 2 before the first site and before any change (#1670 M1). One site with BUILD=0 is allowed and needs BUILD_ID (staged_build_check).
build0_all_check() {
  [ "${BUILD-}" = 0 ] && [ "${1-}" = "--all" ] || return 0
  echo "site update --all with BUILD=0 is refused: it would deploy ONE staged build to every site. Name one site and the build: BUILD=0 BUILD_ID=<staged build id> site update <name>. Nothing was changed." >&2
  return 2
}
# The rollback artifact of one site update (#464). save_live_build <live build id> <dest dir> copies
# $APP/build to <dest>/build only when build/ IS the live build of the site being updated: its
# build-id.js equals the build id the site map records for that site. build/ is whatever this clone
# built LAST, which can be another site (a run that updates several sites from one clone) or an
# older build. Saving that one made a failed update re-deploy ANOTHER site's code over this site.
# A -dirty id does not name its content (two dirty trees share it), so it is never trusted.
# Returns 1 with the reason on stdout when there is no artifact; the update then rolls back the
# data only and says to deploy the old build by hand.
save_live_build() {
  local live=$1 dest=$2 have=""
  [ -f "$APP/build/build-id.js" ] && have=$(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js")
  if [ -z "$live" ] || [ "$live" = unknown ]; then echo "the site map records no live build"; return 1; fi
  case "$live" in *-dirty*) echo "the live build $live is from a dirty tree, so its id does not name its code"; return 1 ;; esac
  if [ "$have" != "$live" ]; then echo "build/ holds ${have:-no build}, not this site's live build $live"; return 1; fi
  cp -a "$APP/build" "$dest/build" || { echo "the copy of build/ failed"; return 1; }
  echo "$live"
}
# rollback_build_ok <saved build id> <live build id>: 0 only when both are set and equal (#464).
# Checked again right before the rollback re-deploy, so no path re-deploys a build that is not
# this site's live one.
rollback_build_ok() { [ -n "$1" ] && [ "$1" != unknown ] && [ "$1" = "$2" ]; }
# The rollback tree of one site update (#466): the code that was live, in <dest dir>, with its own
# build/, vendor/ and Worker sources. save_rollback_tree <bucket> <live build id> <dest dir> takes
# the site's own artifact _build/artifact/<live id>.tar.gz first (rollback_artifact.py, which
# refuses an artifact that does not hold that build), else build/ when it IS the live build
# (save_live_build), with this tree's vendor/ and sources. Prints the live id on stdout, the
# source on stderr. Returns 1 with the reason on stdout when there is neither; the update then
# rolls back the data only, as before.
save_rollback_tree() {
  local b=$1 live=$2 dest=$3 rc=0 why f
  if [ -n "$live" ] && [ "$live" != unknown ]; then
    mkdir -p "$dest/art"
    python3 -I "$WFP/rollback_artifact.py" get "$b" "$live" "$dest/art" >&2 || rc=$?
    if [ "$rc" = 0 ]; then
      mv "$dest/art"/* "$dest/" && rmdir "$dest/art" || { echo "the fetched artifact did not move into place"; return 1; }
      echo "  the rollback code is the site's own artifact $b/_build/artifact/$live.tar.gz" >&2
      echo "$live"; return 0
    fi
    rm -rf "$dest/art"
    [ "$rc" = 3 ] && echo "  no rollback artifact of $live in $b yet" >&2
  fi
  why=$(save_live_build "$live" "$dest") || { echo "$why; and no usable artifact of it in $b"; return 1; }
  cp -a "$APP/vendor" "$dest/vendor" || { echo "the copy of vendor/ failed"; return 1; }
  for f in "$APP"/*.js "$APP"/*.mjs "$APP/package.json" "$APP/package-lock.json"; do
    [ -f "$f" ] && { cp -p "$f" "$dest/" || { echo "the copy of $f failed"; return 1; }; }
  done
  # #1995: the engine's modules (index.js imports ./index/*.mjs).
  if [ -d "$APP/index" ]; then
    mkdir -p "$dest/index" || { echo "the copy of index/ failed"; return 1; }
    for f in "$APP"/index/*.mjs; do
      [ -f "$f" ] && { cp -p "$f" "$dest/index/" || { echo "the copy of $f failed"; return 1; }; }
    done
  fi
  echo "  the rollback code is build/ (this clone built the live build last) with this tree's vendor/ and sources" >&2
  echo "$live"
}
# rollback_deploy_dir <saved dir>: build a mirror of the repo layout in a new private temp dir and
# move the saved rollback tree into it at the app's own path (<mirror>/runtime), with a
# copy of $APP/node_modules and, when WR is this repo's deploy/wr, a copy of deploy/wr and
# deploy/tools (#507). Prints "<mirror>TAB<app dir>TAB<wrangler>"; the caller removes <mirror>.
# Why: wrangler bundles with module paths relative to the directory it runs in (deploy/tools and
# node_modules both show up in the bundle), and esbuild names an anonymous default export of
# index.js after its directory. From a temp dir elsewhere the bundle came out with other strings in
# it. In the mirror, every relative path and name is the original's, so the bundle and its modules
# are byte-equal to the original deploy's (rollback-slim-test.sh). Copies, not hard links: nothing
# a rollback runs can write through into the real trees.
rollback_deploy_dir() {
  local saved=$1 rb rel app wr=$WR
  case "$APP" in "$ROOT"/*) rel=${APP#"$ROOT"/} ;; *) rel=$(basename "$APP") ;; esac
  rb=$(mktemp -d) || return 1; chmod 700 "$rb"
  rb=$(cd "$rb" && pwd -P) || return 1   # physical, as ROOT is: see the note at WFP=
  app="$rb/$rel"; mkdir -p "$app"
  if ! mv "$saved"/* "$app"/; then rm -rf "$rb"; return 1; fi
  if [ -d "$APP/node_modules" ]; then
    python3 -I -c 'import shutil, sys; shutil.copytree(sys.argv[1], sys.argv[2], symlinks=True)' "$APP/node_modules" "$app/node_modules" || { echo "  the copy of node_modules failed" >&2; rm -rf "$rb"; return 1; }
  fi
  if [ "$WR" = "$ROOT/deploy/wr" ] && [ -x "$ROOT/deploy/tools/node_modules/.bin/wrangler" ]; then
    mkdir -p "$rb/deploy/wfp"; cp -p "$ROOT/deploy/wr" "$rb/deploy/wr"
    # #1410: the mirror's deploy/wr re-applies the log redaction after the deploy, with the obs_settings.py next to it.
    cp -p "$ROOT/deploy/wfp/obs_settings.py" "$rb/deploy/wfp/obs_settings.py" || { echo "  the copy of deploy/wfp/obs_settings.py failed" >&2; rm -rf "$rb"; return 1; }
    # #2078: obs_settings.py calls the Cloudflare API through deploy/lib/cf_retry.py (../lib from its own directory).
    mkdir -p "$rb/deploy/lib"; cp -p "$ROOT/deploy/lib/cf_retry.py" "$rb/deploy/lib/cf_retry.py" || { echo "  the copy of deploy/lib/cf_retry.py failed" >&2; rm -rf "$rb"; return 1; }
    python3 -I -c 'import shutil, sys; shutil.copytree(sys.argv[1], sys.argv[2], symlinks=True)' "$ROOT/deploy/tools" "$rb/deploy/tools" || { echo "  the copy of deploy/tools failed" >&2; rm -rf "$rb"; return 1; }
    wr="$rb/deploy/wr"
  fi
  printf '%s\t%s\t%s\n' "$rb" "$app" "$wr"
}
# write_rollback_artifact <bucket> <build id> [previous build id]: after a good update or add, store
# what was deployed ($APP: build/, vendor/, sources) as _build/artifact/<id>.tar.gz, then prune
# every artifact but this one and the previous build (#466). It never fails the caller's result:
# without an artifact, the next update has no code rollback (data only), which is safe.
write_rollback_artifact() {
  local b=$1 id=$2 prev=${3:-} w
  w=$(mktemp -d); chmod 700 "$w"
  if python3 -I "$WFP/rollback_artifact.py" pack "$APP" "$id" "$w/a.tar.gz" && python3 -I "$WFP/rollback_artifact.py" put "$b" "$id" "$w/a.tar.gz"; then
    python3 -I "$WFP/rollback_artifact.py" prune "$b" "$id" "$prev" || echo "  WARNING: the old rollback artifacts in $b were not all pruned" >&2
  else
    echo "  WARNING: no rollback artifact of $id was stored in $b: if the NEXT update fails, its code is not rolled back (the data is)" >&2
  fi
  rm -rf "$w"
  return 0
}
# The Worker size limit is 64 MiB uncompressed (docs/guide/cost.md; measured:
# 72 MB refused). Four files make almost all of a b-dosql upload: build/site.zip
# (WordPress and the site's plugins), build/opcache.zip, and the PHP wasm with
# its loader. A store with WooCommerce and Rank Math measured 61.46 MiB of
# them (2026-11-11, skyphusion-labs/ggc#101): about 2.5 MiB from the limit, so
# one plugin bump could stop its next upload. Stop BEFORE an upload above
# BUNDLE_MAX_MIB (default 62), and say which file is how big. A missing file is
# an error, never a small bundle.
bundle_size_check() { # bundle_size_check [app dir]
  python3 - "${1:-$APP}" "${BUNDLE_MAX_MIB:-62}" <<'PY'
import os, sys
app, cap = sys.argv[1], float(sys.argv[2])
parts = ["build/site.zip", "build/opcache.zip", "vendor/php_8_3.wasm", "vendor/php_8_3.js"]
missing = [p for p in parts if not os.path.isfile(os.path.join(app, p))]
if missing:
    sys.exit("bundle size: missing " + ", ".join(missing) + " (build first)")
sizes = {p: os.path.getsize(os.path.join(app, p)) for p in parts}
mib = sum(sizes.values()) / 1048576
detail = ", ".join("%s %.2f MiB" % (os.path.basename(p), s / 1048576) for p, s in sizes.items())
if mib > cap:
    sys.exit("bundle size: %.2f MiB is over the %.0f MiB gate (Worker limit 64 MiB): %s" % (mib, cap, detail))
print("bundle size: %.2f MiB of the %.0f MiB gate (%s)" % (mib, cap, detail))
PY
}

# A curl -K config on a mode-600 file from mktemp, never on argv. The file is
# removed by an EXIT trap when the curl subshell ends, including when curl
# fails. macOS /bin/bash 3.2 leaks one descriptor for every process
# substitution until the enclosing function returns, so these scripts do not
# use that form (#580, #581). curl_cfg <config text> [curl args...]
curl_cfg() {
  local text=$1 cfg q
  shift
  cfg=$(mktemp "${TMPDIR:-/tmp}/pf-curlk.XXXXXX")
  chmod 600 "$cfg" || { rm -f "$cfg"; return 1; }
  printf '%s' "$text" > "$cfg" || { rm -f "$cfg"; return 1; }
  # The path is written into the trap text now. Bash runs an EXIT trap after it
  # has dropped the function's locals, so a "$cfg" there is unset and set -u
  # skips the rm, which leaves the secret on disk when curl fails.
  q=$(printf '%q' "$cfg")
  (
    trap "rm -f $q" EXIT
    curl -q -K "$cfg" "$@"
  )
}
# API calls go through cf_curl (#2078): the token through curl config on stdin, and the bounded retry rule
# (5xx, Cloudflare 10002, 429, a drop, a timeout) of deploy/lib/cf-api.sh.
# shellcheck source=../lib/cf-api.sh
. "$WFP/../lib/cf-api.sh"
api() { # api [--cf-idempotent] <method> <path> [curl args...]: prints the body, then a line with the HTTP code
  local idem=""; if [ "${1:-}" = --cf-idempotent ]; then idem=$1; shift; fi
  local m=$1 p=$2; shift 2
  cf_curl $idem -s -m 60 -X "$m" -w '\n%{http_code}' "$API$p" "$@"
}
api_code() { api "$@" | tail -1; }
# The API applies the retry rule. Only pass a successful HTTP read to a body parser.
api_get_200() {
  local reply code
  reply=$(api GET "$@") || return 1
  code=${reply##*$'\n'}
  [[ $code =~ ^[0-9]{3}$ ]] || code=000
  [ "$code" = 200 ] || { printf 'Cloudflare GET could not be read (HTTP %s)\n' "$code" >&2; return 1; }
  printf '%s' "${reply%$'\n'*}"
}

# #1950: account and zone Logpush jobs send their own datasets. A normal
# deploy token may not be able to list them. Never print the API body.
report_logpush_scope() {
  local label=$1 path=$2 body count
  if ! body=$(CF_RETRY_TRIES=1 api_get_200 "$path" --connect-timeout 3 -m 5 2>/dev/null) ||
    ! count=$(printf '%s' "$body" | python3 -I -c '
import json, sys
reply = json.load(sys.stdin)
if not isinstance(reply, dict) or reply.get("success") is not True or not isinstance(reply.get("result"), list):
    sys.exit(1)
print(len(reply["result"]))
' 2>/dev/null); then
    printf 'Logpush jobs could not be listed for %s. Check them separately.\n' "$label" >&2
  elif [ "$count" -gt 0 ]; then
    printf 'Logpush for %s lists %s job(s). Workers Logs redaction does not cover these jobs.\n' "$label" "$count" >&2
  fi
}
report_logpush_jobs() {
  local zbase=${WFP_API:-https://api.cloudflare.com/client/v4} zone="" saas=${TF_VAR_saas_zone_id:-}
  zbase=${zbase%/accounts/"$ACCOUNT_ID"}
  report_logpush_scope account /logpush/jobs
  if [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ]; then
    zone=$WFP_ZONE_ID
    API=$zbase report_logpush_scope "zone $zone" "/zones/$zone/logpush/jobs"
  fi
  if [ -n "$saas" ] && [ "$saas" != "$zone" ]; then
    API=$zbase report_logpush_scope "SaaS zone $saas" "/zones/$saas/logpush/jobs"
  fi
}
# The bounded gone checks (#789, deploy/lib/gone-wait.sh): a just-deleted script can read back as present for 30 s
# or more, so each check polls up to GONE_WAIT_S (90) and an unreadable read (000, 5xx, unknown) is never gone.
# shellcheck source=../lib/gone-wait.sh
. "$WFP/../lib/gone-wait.sh"
# shellcheck source=kind-a.sh
. "$WFP/kind-a.sh" # #1319: kind a, approach A in the namespace
gone_api_state() { gone_http_state "$(api_code GET "$1")"; }
# gone <what> <API path>: 404 (polled), or stop with the last state. Used by site.sh down and down.sh.
gone() {
  if wait_gone gone_api_state "$2"; then echo "  $1 is gone (API 404)$(gone_waited_note)"; return 0; fi
  echo "  $1 is NOT gone (API $GONE_LAST) after ${GONE_WAITED} s: stopping" >&2; exit 1
}
# ns_gone <what> <script>: gone from the namespace by ns_script_state (polled), or stop with the last state.
ns_gone() {
  if wait_gone ns_script_state "$2"; then echo "  $1 is gone (not in the namespace list; the single GET is 404 or an empty record)$(gone_waited_note)"; return 0; fi
  echo "  $1 is NOT known to be gone ($GONE_LAST) after ${GONE_WAITED} s: stopping" >&2; exit 1
}
# A script in the namespace: present, gone or unknown. The HTTP status of the
# single GET is NOT enough: after a DELETE it can answer 200 with success true
# and a record whose script id is null (a ghost, seen live 2026-11-06 on
# site-one), while the namespace list no longer has it and a second DELETE
# answers 10007 "This Worker does not exist". So: gone when the list does not
# have it AND the single GET is 404 or a ghost; present when either has it;
# unknown when the list cannot be read.
ns_script_state() { # ns_script_state <script>
  local t; t=$(mktemp -d)
  api GET "/workers/dispatch/namespaces/$NAMESPACE/scripts?per_page=1000" > "$t/list"
  api GET "/workers/dispatch/namespaces/$NAMESPACE/scripts/$1" > "$t/one"
  # #1983: when the list cannot be read, ask whether the NAMESPACE is there. A namespace 404 with code 100119 means it and its scripts are gone:
  # a rerun after a partial shared destroy must not stop at "unknown" on a script of a namespace that no longer exists.
  api GET "/workers/dispatch/namespaces/$NAMESPACE" > "$t/ns"
  local res
  res=$(python3 - "$1" "$t/list" "$t/one" "$t/ns" <<'PY'
import json, sys
name = sys.argv[1]
def read(p):
    lines = open(p).read().rsplit("\n", 1)
    body, code = (lines[0], lines[1].strip()) if len(lines) == 2 else ("", lines[0].strip())
    try:
        return code, json.loads(body)
    except ValueError:
        return code, None
lc, l = read(sys.argv[2]); oc, o = read(sys.argv[3]); nc, n = read(sys.argv[4])
if lc != "200" or not isinstance(l, dict) or not isinstance(l.get("result"), list):
    # A generic 404 does not prove the namespace is gone.
    errors = n.get("errors") if isinstance(n, dict) else None
    missing = isinstance(errors, list) and any(isinstance(e, dict) and e.get("code") == 100119 for e in errors)
    print("gone-ns" if nc == "404" and missing else "unknown"); sys.exit()
def ids(x):
    return {x.get("id"), (x.get("script") or {}).get("id")} if isinstance(x, dict) else set()
in_list = any(name in ids(x) for x in l["result"])
if oc == "404":
    one = "absent"
elif oc == "200" and isinstance(o, dict) and isinstance(o.get("result"), dict):
    one = "present" if name in ids(o["result"]) else "ghost"
else:
    one = "unknown"
if in_list or one == "present":
    print("present")
elif one in ("absent", "ghost"):
    print("gone")
else:
    print("unknown")
PY
)
  rm -rf "$t"
  # #1983 B1: even with the expected namespace 404, the namespace must belong to this deployment: the state no longer
  # holds a namespace, or every one it holds is named $NAMESPACE. NAMESPACE is an input (default wp-wfp); a wrong one reads 404 too while the
  # script sits in the real namespace, and that must still stop. A state that cannot be read is unknown.
  if [ "$res" = gone-ns ]; then
    local names n ok=1
    names=$(shared_state_ns_names) || ok=0
    for n in $names; do [ "$n" = "$NAMESPACE" ] || ok=0; done
    if [ "$ok" = 1 ]; then res=gone; else res=unknown; fi
  fi
  echo "$res"
}
# A NEW KV namespace can refuse writes for a while: on 2026-11-06 the entry
# PUT right after the shared apply answered 404 10013 "namespace not found",
# while a GET of the namespace already answered (the second day one). So
# before a site writes its entry: a test write, retried on 404 or 5xx for
# KV_READY_S (180) s, then the test key deleted. Any other answer fails at once.
kv_wait_writable() { # kv_wait_writable <namespace id>
  local t0=$SECONDS c
  while :; do
    c=$(api_code PUT "/storage/kv/namespaces/$1/values/wfp-ready-probe" -H 'content-type: text/plain' --data 1) || c=000
    if [ "$c" = 200 ]; then
      c=$(api_code DELETE "/storage/kv/namespaces/$1/values/wfp-ready-probe") || c=000
      [ "$c" = 200 ] || { echo "site map: the test key was written but its DELETE answered HTTP $c" >&2; return 1; }
      echo "  site map writable after $((SECONDS - t0)) s"
      return 0
    fi
    case "$c" in
      404|5??|000) ;;
      *) echo "site map $1: a test write answered HTTP $c" >&2; return 1 ;;
    esac
    [ $((SECONDS - t0)) -lt "${KV_READY_S:-180}" ] || { echo "site map $1 still refuses writes after ${KV_READY_S:-180} s (HTTP $c)" >&2; return 1; }
    sleep "${KV_READY_STEP:-5}"
  done
}
# The dispatcher script must exist before wait_site. wrangler_deploy retries, and a
# retry in the log is not the script (#783, the pf756m2 add). Fail, and say so,
# when the account does not have it. dispatcher_script_present <script name>
# #2078: each GET already has cf_curl's retry. On top of that, a 5xx, a 000 (no answer) or a 404 (a script deployed
# seconds ago can read back late) is polled for DISPATCHER_WAIT_S (60) s, every DISPATCHER_WAIT_STEP (5) s, like the
# site map probe above. When the bound runs out the add fails as before: a 404 is still "not on the account" (#783).
# Any other code fails at once. The clock and the sleep are wait_now and wait_sleep, so a test drives them.
dispatcher_script_present() {
  local c t0; t0=$(wait_now)
  while :; do
    c=$(api_code GET "/workers/scripts/$1") || c=000
    if [ "$c" = 200 ]; then
      echo "  dispatcher $1 is on the account (API 200)$([ "$(($(wait_now) - t0))" -gt 0 ] && echo " after $(($(wait_now) - t0)) s")"
      return 0
    fi
    case "$c" in 404|5??|000) ;; *) break ;; esac
    [ "$(($(wait_now) - t0))" -lt "${DISPATCHER_WAIT_S:-60}" ] || break
    echo "  dispatcher $1: API $c; asking again in ${DISPATCHER_WAIT_STEP:-5} s" >&2
    wait_sleep "${DISPATCHER_WAIT_STEP:-5}"
  done
  echo "dispatcher $1 is not on the account after deploy (API $c); not waiting for the site" >&2
  return 1
}
# Wait for a new site to answer from its OWN user Worker, not from the
# platform or the dispatcher (the #92 trap: any answer is not "ready").
# Seen 2026-11-06 (the third day one): site two's first answer was a 404, and
# one second later the dispatcher answered "not deployed" (x-wfp-error
# not-deployed: the entry was read, but the namespace did not have the new
# script yet). The probe is GET /_dbping with no spike token. The site's spike
# gate (runtime/index.js, the Worker and the object) answers an
# untokened /_* with status 403 and the body "forbidden", and nothing else:
#   return new Response('forbidden', { status: 403 })
# A 401 is accepted only when the body is those same bytes (#783). Cloudflare's
# edge uses 403 and 401 too, with the body "error code: <n>" (1104 on the
# pf756m2 add). That is not the site: keep waiting to the cap, then fail and
# name the code.
#   ready:    2xx or 3xx, with no x-wfp-error; or 401 or 403 whose body is exactly "forbidden"
#   retried:  no answer, 404, 5xx, any other 401 or 403, x-wfp-error no-site or not-deployed
#   fails at once: x-wfp-error bad-entry or dispatch (a configuration fault)
# Bound SITE_WAIT (300) s, every SITE_WAIT_STEP (10) s; a timeout prints the last answer.
# The time wait_site waits for a new site to answer. Phase B's FIRST deploy
# must cover the Advanced Certificate issuance for a new Custom Domain, which
# can exceed 15 min (Cloudflare docs: a new hostname has no certificate until
# the pack is active, so TLS fails until then). Phase A has no certificate, so
# it stays short. SITE_WAIT overrides either.
site_wait_cap() { echo "${SITE_WAIT:-$([ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] && echo 1800 || echo 300)}"; }
# The clock and the sleep of wait_site, as two functions a test can redefine after it sources
# this file (#319): the test then drives a fake clock by request count, so a loaded box cannot
# move a case across a bound. The defaults are the real ones: $SECONDS and sleep.
wait_now() { echo "$SECONDS"; }
wait_sleep() { sleep "$1"; }
# The bytes of the site's spike gate. runtime/index.js, both copies:
#   if (url.pathname.startsWith('/_') && !spikeOk) return new Response('forbidden', { status: 403 });
site_gate_body() { printf '%s' 'forbidden'; }
# Print the integer when the whole body is "error code: <n>" (a Cloudflare edge
# error). Surrounding whitespace is ignored. Anything else prints nothing.
edge_error_code() {
  local b="$1"
  b=${b//$'\r'/}
  while :; do
    case $b in
      [[:space:]]*) b=${b#?} ;;
      *) break ;;
    esac
  done
  while :; do
    case $b in
      *[[:space:]]) b=${b%?} ;;
      *) break ;;
    esac
  done
  case $b in
    'error code: '[0-9]*)
      b=${b#error code: }
      case $b in
        *[!0-9]*|'') return 0 ;;
        *) printf '%s' "$b" ;;
      esac
      ;;
  esac
}
wait_site() { # wait_site <origin>
  local t0 t code err body body_raw edge cap said_tls=0 said_dispatch=0 last_edge="" site_up
  t0=$(wait_now)
  cap=$(site_wait_cap)
  t=$(mktemp -d)
  while :; do
    code=$(curl -q -s -o "$t/b" -D "$t/h" -w '%{http_code}' -m 60 "$1/_dbping?nocache=$RANDOM$RANDOM" 2>/dev/null) || code=000
    err=$(tr -d '\r' < "$t/h" 2>/dev/null | awk -F': ' 'tolower($1) == "x-wfp-error" { print $2 }')
    # The sentinel keeps a trailing newline, which $(...) would strip. The gate
    # match is exact ("forbidden"); the edge match allows surrounding whitespace.
    body_raw=$(head -c 80 "$t/b" 2>/dev/null || true; printf x)
    body_raw=${body_raw%x}
    body=$(printf '%s' "$body_raw" | tr -s '\n\r\t' ' ')
    edge=$(edge_error_code "$body_raw")
    # bad-entry is a malformed site map entry: a fault at once. dispatch is any error from
    # the namespace script, and a brand-new site's FIRST cold boot can give one before it
    # answers (#294: fdprobe1111c answered 502 dispatch once, then served). So a dispatch
    # error is retried for WFP_DISPATCH_GRACE seconds (default 120) before it is a fault.
    case "$err" in
      bad-entry) echo "the dispatcher answered $code $err: a configuration fault, not a delay ($body)" >&2; rm -rf "$t"; return 1 ;;
      dispatch)
        if [ $(($(wait_now) - t0)) -ge "${WFP_DISPATCH_GRACE:-120}" ]; then
          echo "the dispatcher answered $code $err for ${WFP_DISPATCH_GRACE:-120} s: a fault in the site script, not a cold boot ($body)" >&2; rm -rf "$t"; return 1
        fi
        [ "${said_dispatch:-0}" = 1 ] || { echo "  the site script errored ($code $err); retrying for up to ${WFP_DISPATCH_GRACE:-120} s (a first cold boot)"; said_dispatch=1; } ;;
    esac
    site_up=0
    if [ -z "$err" ]; then
      if [[ "$code" =~ ^(2..|3..)$ ]]; then
        site_up=1
      elif [[ "$code" =~ ^(401|403)$ ]] && [ "$body_raw" = "$(site_gate_body)" ]; then
        site_up=1
      fi
    fi
    if [ "$site_up" = 1 ]; then
      echo "  the site answered HTTP $code after $(($(wait_now) - t0)) s"
      rm -rf "$t"; return 0
    fi
    if [ -n "$edge" ]; then last_edge=$edge; fi
    # Phase B first deploy: a new Custom Domain's Advanced Certificate may still
    # be issuing, so TLS is not ready and curl reads 000 or a 52x edge code.
    # That is a delay, not a fault: say so once and keep waiting to the cap.
    if [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] && [ "$said_tls" = 0 ] && [[ "$code" =~ ^(000|522|523|525|526)$ ]]; then
      echo "  waiting for TLS on $1 (the Advanced Certificate may still be issuing; up to ${cap}s)"
      said_tls=1
    fi
    if [ $(($(wait_now) - t0)) -ge "$cap" ]; then
      if [ -n "$last_edge" ]; then
        echo "the site did not answer in ${cap} s; last: HTTP $code${err:+, x-wfp-error $err}, Cloudflare edge error code: $last_edge, body: $body" >&2
      else
        echo "the site did not answer in ${cap} s; last: HTTP $code${err:+, x-wfp-error $err}, body: $body" >&2
      fi
      [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] && echo "  if the Advanced Certificate for $1 is still issuing, re-run up.sh once it is active: the data plane persists and the install completes on the re-run" >&2
      rm -rf "$t"; return 1
    fi
    wait_sleep "${SITE_WAIT_STEP:-10}"
  done
}
# Which parts of a site exist, from the API only (no Terraform): one line
# each, "<part> <state>": dispatcher yes|no, script present|gone|unknown
# (ns_script_state), entry yes|no, bucket yes|no; any other HTTP answer is
# "unknown". Needs KV_ID and SUB. "site add" refuses unless every part is
# absent; "site remove" checks that every part is absent after.
site_footprint() { # site_footprint <name>
  local s=$1 c
  if [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] || { [ "${REC_SITE:-}" = "$s" ] && [ "${REC_CD:-}" = true ]; }; then
    # Phase B: the per-site routing is the Custom Domain, not a per-site Worker; the site's
    # cron-only copy wp-<site> (#533) carries its scheduled snapshot.
    # #2085 (R9): a read that fails is "unknown <code>", never "no".
    local dout dcode
    dout=$(api GET "/workers/domains"); dcode=${dout##*$'\n'}
    if [ "$dcode" != 200 ]; then echo "domain unknown $dcode"
    elif grep -q "\"$(site_key "$s")\"" <<<"${dout%$'\n'*}"; then echo "domain yes"; else echo "domain no"; fi
    c=$(api_code GET "/workers/scripts/$(dispatcher_name "$s")")
    case "$c" in 200) echo "cron yes" ;; 404) echo "cron no" ;; *) echo "cron unknown $c" ;; esac
  else
    c=$(api_code GET "/workers/scripts/$(dispatcher_name "$s")")
    case "$c" in 200) echo "dispatcher yes" ;; 404) echo "dispatcher no" ;; *) echo "dispatcher unknown $c" ;; esac
  fi
  echo "script $(ns_script_state "$(user_script "$s")")"
  if [ -z "${KV_ID:-}" ]; then
    # #2085 (R9): the shared state was not read (its init failed), so the site map id is not known: the entry is unknown, never skipped.
    echo "entry unknown no-site-map-id"
  else
    c=$(api_code GET "/storage/kv/namespaces/$KV_ID/values/$(site_key "$s")")
    case "$c" in 200) echo "entry yes" ;; 404) echo "entry no" ;; *) echo "entry unknown $c" ;; esac
  fi
  c=$(api_code GET "/r2/buckets/$(media_bucket "$s")")
  case "$c" in 200) echo "bucket yes" ;; 404) echo "bucket no" ;; *) echo "bucket unknown $c" ;; esac
  # The search index (#330): a part when WP_VECTORIZE_SEARCH is on, or whenever one exists.
  # #1785: an unreadable index carries its HTTP code ("search unknown 403"), as every unreadable part does.
  c=$(search_index_state "$s")
  case "$c" in present) echo "search yes" ;; gone) ! search_on || echo "search no" ;; *) echo "search unknown ${c#unknown }" ;; esac
  # #1319: kind a's Hyperdrive config and object cache namespace, by name: for a kind a add (SITE_KIND), a recorded
  # kind a site (site_vars, REC_KIND), and EVERY remove (FOOTPRINT_KIND_A=1, set by site remove): a kind a add that
  # failed before its workspace leaves a config holding one of the account's 25, and a remove must find it whatever
  # the run says. A b-dosql add's footprint makes no call for them.
  if [ "${SITE_KIND:-b-dosql}" = a ] || [ "${FOOTPRINT_KIND_A:-0}" = 1 ] || { [ "${REC_SITE:-}" = "$s" ] && [ "${REC_KIND:-}" = a ]; }; then
    hd_skip_b || echo "hyperdrive $(hd_state "$s")"
    echo "ockv $(oc_kv_state "$s")"
  fi
}
# Who wrote a site's map entry (#294): "core" when it is the provisioning core's (cli.mjs or the
# provisioning Worker: its entry has a "kind" field, and this package's Terraform entry never
# does), "workspace" for any other entry, "none" when there is none, "unknown" when it cannot be
# read. deploy/wfp/site remove refuses a core site BEFORE any change: it has parts this package
# does not make or know (a per-site KV namespace, descriptor resources), so a remove here could
# only ever be half of one.
entry_by_core() { # entry_by_core <name>; needs KV_ID and SUB
  local out code
  out=$(api GET "/storage/kv/namespaces/$KV_ID/values/$(site_key "$1")")
  code=${out##*$'\n'}
  case "$code" in
    404) echo none; return 0 ;;
    200) ;;
    *) echo unknown; return 0 ;;
  esac
  printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
try: d = json.loads(sys.stdin.read())
except ValueError: print("unknown"); sys.exit(0)
print("core" if isinstance(d, dict) and "kind" in d else "workspace")'
}
# remove_leftovers <site>: what of a site is still there NOW, for a remove that stopped (#2085, R9, R10). From the API only, by name, through
# site_footprint: one line per part, "<part>: yes | no | unknown <HTTP code>". A part that could not be read is unknown, never no. It runs no
# terraform output, show or state command and prints no API body, so no token, password or database host from the state can reach the log.
# The result is on stderr. Needs the account and token; KV_ID may be empty (the entry is then unknown).
remove_leftovers() {
  local s=$1 fp
  valid_site "$s" 2>/dev/null || { echo "  (the site name is not valid, so no part is read)" >&2; return 0; }
  fp=$(FOOTPRINT_KIND_A=1 site_footprint "$s" 2>/dev/null) || fp=""
  if [ -z "$fp" ]; then echo "  every part: unknown (the API could not be read)" >&2; return 0; fi
  printf '%s\n' "$fp" | sed -E -e 's/^([a-z]+) unknown ([^ ]+)$/  \1: unknown \2/' -e 's/^([a-z]+) (yes|no|present|gone)$/  \1: \2/' -e 's/^([a-z]+) unknown$/  \1: unknown/' >&2
  echo "  (yes or present: still there; no or gone: not there; unknown: could not be read, so it may be there)" >&2
}
# These two read the text through a here-string, never `printf | grep -q`: under pipefail a grep that stops at the first
# non-matching line can leave printf writing to a closed pipe, and its SIGPIPE (141) then turns "found a part that is
# still there" into "every part is absent" (#3386). A here-string has no writer process whose status can count.
footprint_absent() { # footprint_absent <footprint text>: 0 when every part is absent
  ! grep -qvE '^(dispatcher no|domain no|cron no|script gone|entry no|bucket no|search no|hyperdrive no|ockv no)$' <<<"$1"
}
footprint_present() { # footprint_present <footprint text>: 0 when every part is there
  ! grep -qvE '^(dispatcher yes|domain yes|cron yes|script present|entry yes|bucket yes|search yes|hyperdrive yes|ockv yes)$' <<<"$1"
}
# What a site's workspace RECORDS: its hostname, whether it has a Custom
# Domain, and that domain's zone. Prints "<hostname> <true|false> <zone_id|->",
# or nothing when the workspace records no hostname (a site that was never
# applied). Needs the site's workspace selected. For an existing site these
# win over the computed ones (site_host, WFP_CUSTOM_DOMAIN, the zone_id
# default): a site can be added with its own apex on its own zone (ggc.sh on
# the ggc.sh zone), and an update, import or remove that recomputed them
# would re-key its site map entry and replace its Custom Domain on another
# zone, which takes the site off its domain.
# site_read <terraform args...>: one read of the selected site workspace (#4921). 0: read, on stdout. 3: there is nothing to read (a workspace
# that was never applied has no state file; the output is not in the state). 1: the read failed, said here. A failed read is never "there is none".
site_read() {
  local err out rc=0
  err=$(mktemp) || { echo "site state: no temporary file; nothing was changed" >&2; return 1; }
  out=$(tfr site "$@" 2>"$err") || rc=$?
  if [ "$rc" != 0 ]; then
    if grep -qE 'No state file was found|No outputs found|Output "[a-z0-9_]+" not found' "$err"; then rc=3
    else cat "$err" >&2; echo "site state: terraform $* failed (read the error above); nothing was changed" >&2; rc=1; fi
  fi
  rm -f "$err"
  [ "$rc" != 0 ] || printf '%s\n' "$out"
  return "$rc"
}
site_recorded() {
  local host cd=false zone=- sl
  host=$(site_read output -raw hostname) || { [ $? = 3 ] || return 1; host=""; }
  case "$host" in *[!A-Za-z0-9.-]*|"") return 0 ;; esac
  # The whole list is read first: a pipe into grep -q reads a match as absent when terraform is still writing (pipefail).
  sl=$(site_read state list) || { [ $? = 3 ] || return 1; sl=""; }
  if grep -qxF 'cloudflare_workers_custom_domain.site[0]' <<<"$sl"; then
    cd=true
    zone=$(tfr site state show -no-color 'cloudflare_workers_custom_domain.site[0]' 2>/dev/null | sed -n 's/^ *zone_id *= *"\([0-9a-f]*\)"$/\1/p' | head -1)
    [ -n "$zone" ] || { echo "site_recorded: the Custom Domain in the state has no zone_id; stopping" >&2; return 1; }
  fi
  echo "$host $cd $zone"
}
# site_b_known: 0 only when site_vars READ the state and found no object cache namespace (a b-dosql site).
site_b_known() { [ "${REC_KIND:-}" = b-dosql ] && [ "${REC_STATE_LISTED:-0}" = 1 ]; }
# The -var arguments for an EXISTING site: the recorded values when there are
# some, else the computed ones (phase A, or WFP_CUSTOM_DOMAIN). Sets the
# globals REC_HOST, REC_CD and REC_VARS. Needs the site's workspace selected.
site_vars() { # site_vars <site> <workers.dev subdomain> <kv id>
  local rec zone
  rec=$(site_recorded) || return 1
  if [ -n "$rec" ]; then
    read -r REC_HOST REC_CD zone <<< "$rec"
  else
    REC_HOST=$(site_host "$1" "$2"); zone=-
    REC_CD=$([ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ] && echo true || echo false)
  fi
  REC_SITE=$1
  REC_VARS=(-var "name=$1" -var "hostname=$REC_HOST" -var "kv_namespace_id=$3" -var "custom_domain=$REC_CD")
  [ "$zone" = - ] || REC_VARS+=(-var "zone_id=$zone")
  # The recorded data hold (#515) goes to every apply, so an apply that does not mean to clear it
  # keeps it. Only "site restore" clears it (a later -var data_hold= wins).
  local hold; hold=$(site_read output -raw data_hold) || { [ $? = 3 ] || return 1; hold=""; }
  case "$hold" in *[!A-Za-z0-9._/-]*) hold="" ;; esac
  REC_VARS+=(-var "data_hold=$hold")
  # #1319: the kind is the state's (its object cache namespace), never the run's, so an update or a remove cannot
  # flip it; and the recorded Hyperdrive id goes to every apply, so no apply drops it.
  # #1590: b-dosql is only KNOWN when the state list itself succeeded and has no oc[0] (REC_STATE_LISTED=1). A list
  # that FAILED leaves REC_KIND at its default but not known, so site_b_known stays false and nothing is skipped.
  REC_KIND=b-dosql; REC_STATE_LISTED=0; REC_HD_ID=""
  local sl
  if sl=$(site_read state list); then REC_STATE_LISTED=1; else [ $? = 3 ] || return 1; sl=""; fi
  if grep -qxF 'cloudflare_workers_kv_namespace.oc[0]' <<<"$sl"; then
    REC_KIND=a
    local hd; hd=$(tfr site output -raw hyperdrive_id 2>/dev/null) || hd=""
    [[ "$hd" =~ ^[0-9a-f]{32}$ ]] || { echo "site_vars: a kind a site with no recorded Hyperdrive id; stopping" >&2; return 1; }
    REC_HD_ID=$hd  # #1721: a remove deletes this config by its id too (an adopted onboard config is not named wp-wfp-<site>)
    REC_VARS+=(-var "kind=a" -var "hyperdrive_id=$hd")
  fi
}
# The sites: the Terraform workspaces of terraform/site, without "default".
list_sites() {
  # Loud on failure (#338): a silent exit 1 here hid a missing state credential.
  tfr_init site -input=false >/dev/null 2>&1 || {
    echo "list_sites: terraform init of deploy/wfp/terraform/site failed (WFP_STATE=${WFP_STATE:-local}; with r2 it needs the R2 state credentials AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY loaded)" >&2
    return 1
  }
  # #1786: a failed `workspace list` is a failure, never an empty list (an adopt reads "no sites" as "this id is free").
  # A site with zero workspaces is still rc 0 with empty output.
  local ws
  ws=$(tfr site workspace list) || { echo "list_sites: terraform workspace list of deploy/wfp/terraform/site failed" >&2; return 1; }
  printf '%s\n' "$ws" | tr -d ' *' | grep -v '^default$' | grep -v '^$' || true
}
# A site answers its OWN title through its dispatcher: HTTP 200 and the page
# <title> contains <want>. Used by cross.sh's setup-green gate (issue #35).
site_title_ok() { # site_title_ok <url> <want>
  local body code title
  body=$(curl -q -s -m 60 -w '\n%{http_code}' "$1" 2>/dev/null) || return 1
  code=${body##*$'\n'}; body=${body%$'\n'*}
  [ "$code" = 200 ] || return 1
  title=$(printf '%s' "$body" | sed -n 's/.*<title>\([^<]*\)<\/title>.*/\1/p' | head -1)
  case "$title" in *"$2"*) return 0 ;; *) return 1 ;; esac
}
# Poll the deployed build. Exit 4 if the final probe could not resolve or connect
# to the host. Other verification failures keep exit 1.
# build_field <name>: the string value of one field of the JSON object on stdin, or nothing.
build_field() {
  python3 -I -c 'import json, sys
try:
    value = json.load(sys.stdin).get(sys.argv[1])
except (ValueError, AttributeError):
    value = None
if isinstance(value, str):
    print(value)' "$1"
}
# live_build_once <origin> <token> <kind>: the build id that the live site reports now, one read on the route of the kind.
# No wait and no /_evict. Nothing (or a failed status) means it could not be read.
live_build_once() {
  local text response
  text=$(printf 'header = "x-spike-token: %s"\n' "$2")
  if [ "$3" = a ]; then
    response=$(curl_cfg "$text" -s -m 30 "$1/_cron-build" 2>/dev/null) || return 1
    printf '%s' "$response" | build_field worker
  else
    response=$(curl_cfg "$text" -s -m 30 "$1/_build" 2>/dev/null) || return 1
    printf '%s' "$response" | build_field build
  fi
}
wait_build_probe() { # <origin> <token> <want> <path> <field> <label>
  local t0=$SECONDS b next_evict=${BUILD_EVICT_AFTER:-20} evicted=0 text response curl_rc
  text=$(printf 'header = "x-spike-token: %s"\n' "$2")
  while :; do
    curl_rc=0
    case "$4" in
      _build) response=$(curl_cfg "$text" -s -m 30 "$1/_build" 2>/dev/null) || curl_rc=$? ;;
      _cron-build) response=$(curl_cfg "$text" -s -m 30 "$1/_cron-build" 2>/dev/null) || curl_rc=$? ;;
    esac
    b=""
    if [ "$curl_rc" = 0 ]; then
      b=$(printf '%s' "$response" | build_field "$5")
    fi
    [ "$b" = "$3" ] && { echo "  $6 $b live after $((SECONDS - t0)) s"; return 0; }
    case "$curl_rc" in
      5|6|7)
        if [ $((SECONDS - t0)) -ge "${BUILD_WAIT:-180}" ]; then
          echo "could not reach $1 to read $6 (exit status $curl_rc from curl)" >&2
          return 4
        fi
        ;;
      *)
        if [ $((SECONDS - t0)) -ge "${BUILD_WAIT:-180}" ]; then
          echo "the new $6 $3 did not go live in ${BUILD_WAIT:-180} s (last: ${b:-none})" >&2
          return 1
        fi
        # pagefeather#4105: the object can come back on the OLD version while the new one still spreads, so one evict is not
        # enough. After the first, only an old build that ANSWERS is evicted again: no answer can be the new build booting.
        # A repeat needs a full interval before BUILD_WAIT, so that a rollback does not start inside its drain (#4110).
        if [ "$4" = "_build" ] && { [ "$evicted" = 0 ] || { [ -n "$b" ] && [ $((SECONDS - t0 + ${BUILD_EVICT_AFTER:-20})) -le "${BUILD_WAIT:-180}" ]; }; } && [ $((SECONDS - t0)) -ge "$next_evict" ]; then
          echo "  the old build still runs after $((SECONDS - t0)) s; calling /_evict (best-effort)" >&2
          curl_cfg "$text" -s -o /dev/null -m 30 "$1/_evict" || true
          evicted=1; next_evict=$((SECONDS - t0 + ${BUILD_EVICT_AFTER:-20}))
        fi
        ;;
    esac
    sleep "${BUILD_POLL_S:-3}"
  done
}

# Poll the object's running build. If it has not flipped by BUILD_EVICT_AFTER,
# call /_evict, and again every BUILD_EVICT_AFTER while the old build still answers, up to BUILD_WAIT (#35, #4105).
wait_build() { # <origin> <token> <want>
  wait_build_probe "$@" _build build build
}
# Run <updater-fn> over the sites in order, STOP at the first failure: the
# sites after the failed one are NOT reached, so a bad version never rolls
# across the estate (issue #35 slice 5). Prints a summary; returns 1 if any
# failed.
update_all() { # update_all <updater-fn> <site>...
  local fn=$1; shift
  local rc=0 done_list="" failed="" left="" site
  for site in "$@"; do
    if [ "$rc" = 0 ]; then
      # The failed site's own code is kept (#515: 3 is a failed data restore, the site is held).
      if "$fn" "$site"; then done_list="$done_list $site"; else rc=$?; [ "$rc" != 0 ] || rc=1; failed=" $site"; fi
    else left="$left $site"; fi
  done
  echo "update --all: updated:${done_list:- none}; failed:${failed:- none}; not reached:${left:- none}"
  return "$rc"
}
subdomain() {
  local reply code value
  # api uses cf_curl's bounded retries for this GET.
  if reply=$(api GET /workers/subdomain); then
    code=${reply##*$'\n'}
    if [ "$code" = 200 ] && value=$(printf '%s' "${reply%$'\n'*}" | python3 -I -c '
import json, re, sys
try:
    d = json.load(sys.stdin)
    name = d["result"]["subdomain"] if d["success"] is True else None
except (KeyError, TypeError, ValueError):
    sys.exit(1)
if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", name):
    sys.exit(1)
print(name)
'); then
      printf '%s\n' "$value"
      return 0
    fi
  else
    code=000
  fi
  [[ $code =~ ^[0-9]{3}$ ]] || code=000
  printf 'cannot read the workers.dev subdomain (HTTP %s)\n' "$code" >&2
  return 1
}

# Terraform: tfr <root> <args...> in deploy/wfp/terraform/<root>. WFP_STATE=r2
# keeps the state in the R2 state bucket (wp-on-cf-tfstate, key
# wfp-ref/<root>.tfstate; a site workspace adds its own prefix), as deploy/ does.
# tfr_backend <root>: with WFP_STATE=r2, (re)write the backend override of that root; with local state, refuse (return 2) one this run did not write (#2124).
# tfr and tfr_init both call it, before the command.
tfr_backend() {
  local r=$1
  if [ "${WFP_STATE:-local}" = r2 ]; then
    # cf1209 N1: the file is (re)written whenever it is not the one THIS run's bucket and account name. A stale file from an earlier run on the same clone
    # (another bucket or account) is replaced, never honoured; terraform init then refuses a changed backend instead of reading the other stack's state.
    local want; want=$(cat <<HCL
terraform {
  backend "s3" {
    bucket                      = "$STATE_BUCKET_WFP"
    key                         = "wfp-ref/$r.tfstate"
    region                      = "auto"
    endpoints                   = { s3 = "https://$ACCOUNT_ID.r2.cloudflarestorage.com" }
    use_path_style              = true
    use_lockfile                = true
    skip_s3_checksum            = true
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
  }
}
HCL
)
    [ "$(cat "$WFP/terraform/$r/backend_override.tf" 2>/dev/null)" = "$want" ] || printf '%s\n' "$want" > "$WFP/terraform/$r/backend_override.tf"
  elif [ -e "$WFP/terraform/$r/backend_override.tf" ] || [ -L "$WFP/terraform/$r/backend_override.tf" ]; then
    # #2124 (TM-FI1211-40): the local branch writes no override, so one that is here is from an earlier WFP_STATE=r2 run on this clone (or from someone else).
    # Terraform would still honour it and read and write that R2 state under a run that looks local. Refuse, before any terraform call. It is NOT removed:
    # the .terraform dir of the root still names the R2 backend, and an init after a delete can move or copy state.
    echo "$WFP/terraform/$r/backend_override.tf exists and this run (WFP_STATE=${WFP_STATE:-local}) did not write it: it is from an earlier WFP_STATE=r2 run and terraform would use that R2 state. Nothing was run. Set WFP_STATE=r2 (with the state bucket credentials) to use that state on purpose, or move the file and the root's .terraform dir away yourself to use local state." >&2
    return 2
  fi
}
# tfr_init <root> [init flags]: the ONLY way deploy/wfp runs `terraform init` (#2085). It writes the backend override ONCE, before the first
# attempt, then tf_init (deploy/lib/tf-init.sh) retries a registry or network failure only. Callers pass -input=false and no -reconfigure, so a
# changed backend is refused, not followed. The caller checks the status in its own line.
tfr_init() {
  local r=$1; shift
  tfr_backend "$r" || return $?
  (unset TF_WORKSPACE; tf_init "$WFP/terraform/$r" "$@")  # #5089: init creates the workspace that TF_WORKSPACE names
}
tfr() {
  local r=$1; shift
  # A `tfr <root> init` that is not spelled tfr_init still goes through the helper (the callers outside deploy/ are not changed by #2085).
  if [ "${1:-}" = init ]; then shift; tfr_init "$r" "$@"; return; fi
  # #5089: one clone has ONE selected-workspace file, so a second command moves it under the first. A data command of the site
  # root names its workspace (SITE_TF_WORKSPACE) for that one call. TF_WORKSPACE is never exported: the shared root has no such
  # workspace (its outputs read empty), and "workspace" and "init" must see the real selection ("workspace delete" is the
  # one exception, below).
  # A data command of the site root with no workspace named would take the selected one, which another command can move.
  if [ "$r" = site ] && [ -z "${SITE_TF_WORKSPACE:-}" ] && [ "${1:-}" != workspace ]; then
    echo "tfr site ${1:-}: no workspace named (SITE_TF_WORKSPACE is empty); terraform did not run" >&2
    return 2
  fi
  tfr_backend "$r" || return $?
  (cd "$WFP/terraform/$r" || exit 1
   # #5159: terraform refuses to delete the selected workspace, and another command of this clone can select it at any time, so
   # the delete names default for this one call.
   if [ "$r" = site ] && [ "${1:-} ${2:-}" = "workspace delete" ]; then TF_WORKSPACE=default terraform "$@"
   elif [ "$r" = site ] && [ "${1:-}" != workspace ] && [ -n "${SITE_TF_WORKSPACE:-}" ]; then TF_WORKSPACE=$SITE_TF_WORKSPACE terraform "$@"
   else unset TF_WORKSPACE; terraform "$@"; fi)
}
# The workspace of the site this process works on; "" is none. Only the site commands set it.
unset SITE_TF_WORKSPACE
# shellcheck source=../lib/file-lock.sh
. "$WFP/../lib/file-lock.sh" # the lock of a site below, and build_lock (#5157)
# #5089: one changing command per site. The lock is flock on fd 9 of a file in the operator's home, so it holds across clones of
# one operator on ONE host, not across hosts or users (#5083). It ends when the command and the processes it started end, kill
# -9 included. A child site.sh inherits fd 9 and locks the same open file again, so it does not wait for its parent. A process
# that can outlive the command must not keep it: runtime/run.sh closes fd 9 for the local server of a build.
# site_lock <site>: 0 held, 2 another command holds it or the name is not a site name, 1 the lock could not be made.
site_lock() {
  local dir path rc=0
  valid_site "$1" || { echo "bad site name: $1" >&2; return 2; }
  [ -n "${HOME:-}" ] && [ "$HOME" != / ] || { echo "site $1: HOME is needed for the site lock; nothing was changed" >&2; return 1; }
  dir="$HOME/.pagefeather/wfp-site-locks"
  (umask 077; mkdir -p "$dir") || { echo "site $1: $dir could not be made; nothing was changed" >&2; return 1; }
  path="$dir/${ACCOUNT_ID:-none}-$1.lock"
  if ! lock_holds 9 "$path"; then
    exec 9>>"$path" || { echo "site $1: $path could not be opened; nothing was changed" >&2; return 1; }
  fi
  lock_now 9 || rc=$?
  [ "$rc" != 0 ] || return 0
  exec 9>&-
  [ "$rc" = 75 ] || { echo "site $1: the site lock could not be taken; nothing was changed" >&2; return 1; }
  echo "site $1: another command is changing this site (lock $path; lsof $path shows the process that holds it). Run this one again when it ends; nothing was changed" >&2
  return 2
}
site_unlock() { exec 9>&-; }
# The shared stack apply (#1889 B1): up.sh NEVER deletes on it. Plan to a file, read the plan as JSON, refuse (return 2)
# when any resource change holds a delete (a replace holds one), and apply THAT plan file. The usual way in: the SaaS
# inputs missing on a state that holds the route, the record and the WAF rulesets, which would remove them.
# shared_apply <namespace>; the caller ran tfr shared init. Terraform's own error is printed when it fails (C2).
# #1976: shared_apply <namespace> [extra plan args]. The extra args are the stage-1 -target pair (the namespace and the site map),
# so the guard and the apply see only what the targeted plan holds; the full call passes none.
shared_apply() {
  local d rc=0 ns=$1; shift
  d=$(mktemp -d "${TMPDIR:-/tmp}/wfp-shared.XXXXXX") || return 1
  # #1899: the tier up.sh read is passed as -var, the last word: a terraform.tfvars or TF_CLI_ARGS_plan cannot override it.
  local tierv=()
  [ -z "${TF_VAR_saas_zone_plan:-}" ] || tierv=(-var "saas_zone_plan=$TF_VAR_saas_zone_plan")
  if ! tfr shared plan -input=false -no-color -out="$d/plan" -var "namespace=$ns" ${tierv[@]+"${tierv[@]}"} "$@" > "$d/plan.log" 2>&1; then
    cat "$d/plan.log" >&2; rm -rf "$d"; return 1
  fi
  if ! tfr shared show -json "$d/plan" > "$d/plan.json" 2> "$d/show.log"; then
    cat "$d/show.log" >&2; rm -rf "$d"; return 1
  fi
  python3 -I "$WFP/shared_plan.py" guard "$d/plan.json" || rc=$?
  if [ "$rc" != 0 ]; then rm -rf "$d"; return "$rc"; fi
  if ! tfr shared apply -input=false -no-color "$d/plan" > "$d/apply.log" 2>&1; then
    cat "$d/apply.log" >&2; rm -rf "$d"; return 1
  fi
  rm -rf "$d"
}
# The first step of down.sh (#1908): down.sh destroys the WHOLE shared state, so it reads the state (terraform show -json), not
# the inputs, and lets it go only when the state holds the dispatch namespace and the site map, or WFP_SAAS_DOWN names the zone
# id(s) the other resources sit in (shared_plan.py down-guard). Otherwise it prints every resource that would go and returns 2.
# An unreadable state returns 2 too. Nothing is removed before this returns 0. No prompt: a script and CI cannot answer one.
# saas_down_guard; the caller ran tfr shared init.
saas_down_guard() {
  local d rc=0
  d=$(mktemp -d "${TMPDIR:-/tmp}/wfp-down.XXXXXX") || return 2
  if ! tfr shared show -json > "$d/state.json" 2> "$d/show.log"; then
    cat "$d/show.log" >&2; echo "the shared state could not be read: nothing was removed" >&2; rm -rf "$d"; return 2
  fi
  python3 -I "$WFP/shared_plan.py" down-guard "$d/state.json" "${WFP_SAAS_DOWN:-}" || rc=$?
  rm -rf "$d"
  [ "$rc" = 0 ] || return 2
}
# #1976: the managed resource addresses of the shared state, one a line. Returns 1 (and prints why) when the state cannot be read:
# never "none", so an unreadable state can not read as "no SaaS route". A state with nothing in it prints nothing and returns 0.
shared_state_addrs() {
  local out
  out=$(tfr shared show -json 2>/dev/null) || { echo "the shared state could not be read (terraform show -json failed)" >&2; return 1; }
  printf '%s' "$out" | python3 -I "$WFP/shared_plan.py" state-addrs
}
# #1976: a state made before #1889 holds the five SaaS resources at un-indexed addresses (route, record, three rulesets), and the
# moved blocks carry them to [0] on the next untargeted plan. A -target call on such a state fails ("Moved resource instances excluded
# by targeting"). So down.sh settles the moves first with `terraform state mv`, the very move the moved blocks make: it changes the
# state's addresses only, no API call and no infrastructure. Returns 2 when the state cannot be read.
SAAS_OLD_ADDRS="cloudflare_workers_route.saas_dispatch cloudflare_dns_record.saas_fallback cloudflare_ruleset.waf_managed cloudflare_ruleset.waf_custom cloudflare_ruleset.waf_ratelimit"
shared_settle_moves() {
  local addrs a
  addrs=$(shared_state_addrs) || return 2
  for a in $SAAS_OLD_ADDRS; do
    if grep -qx "$a" <<<"$addrs"; then
      echo "  state: moving $a to $a[0] (made before #1889; the moved block does the same on the next apply)"
      tfr shared state mv "$a" "$a[0]" >/dev/null || return 2
    fi
  done
}
# #1976 B2: is the Worker wp-dispatch this deployment's? Prints why; 0 ours, 1 another deployment's, 2 cannot be told (never delete).
shared_dispatcher_owner() { # shared_dispatcher_owner <script> <namespace> <kv id>
  ACCOUNT_ID=$ACCOUNT_ID python3 -I "$WFP/shared_dispatcher.py" owner "$1" "$2" "$3"
}
# #1983 B1: the recorded names of the dispatch namespaces in the shared state, one a line; returns 1 when the state cannot be read.
shared_state_ns_names() {
  local out
  out=$(tfr shared show -json 2>/dev/null) || { echo "the shared state could not be read (terraform show -json failed)" >&2; return 1; }
  printf '%s' "$out" | python3 -I "$WFP/shared_plan.py" state-ns-names
}
# #1983 B1: down.sh's first check, before any removal: the state's recorded namespace must be $NAMESPACE (an input, default wp-wfp). Returns 2
# (nothing removed) when the state holds a namespace with another name, or cannot be read.
shared_namespace_check() {
  local names n
  names=$(shared_state_ns_names) || return 2
  for n in $names; do
    [ "$n" = "$NAMESPACE" ] || { echo "REFUSED: the shared state holds the dispatch namespace [$n], but NAMESPACE is [$NAMESPACE]. Set NAMESPACE=$n (or run against the right state). Nothing was removed." >&2; return 2; }
  done
}
# #1983: terraform destroy of the shared stack, with a bounded retry of ONE known eventual-consistency refusal. Cloudflare refuses to delete
# the fallback DNS record for a while after the zone's fallback origin is destroyed (HTTP 400, code 1039, "configured as a fallback
# origin"); it clears on its own (measured live 2026-12-08: the origin read 404 a minute later). Terraform is idempotent, so the
# destroy is run again, only on that refusal, every SHARED_DESTROY_POLL_S (10) up to SHARED_DESTROY_WAIT_S (180, 1 to 600) seconds. Any
# other failure stops at once, and a refusal that outlasts the bound stops the run with the terraform output: it is never a silent success.
# shared_destroy [extra terraform destroy args]
shared_destroy() {
  local cap=${SHARED_DESTROY_WAIT_S:-180} poll=${SHARED_DESTROY_POLL_S:-10} t0=$SECONDS lg rc n=0
  [[ "$cap" =~ ^[0-9]+$ ]] && [ "$cap" -ge 1 ] && [ "$cap" -le 600 ] || { echo "SHARED_DESTROY_WAIT_S must be 1 to 600 seconds, not $cap" >&2; return 2; }
  [[ "$poll" =~ ^[1-9][0-9]*$ ]] || { echo "SHARED_DESTROY_POLL_S must be a whole number of seconds, 1 or more, not $poll" >&2; return 2; }
  lg=$(mktemp "${TMPDIR:-/tmp}/wfp-destroy.XXXXXX") || return 1
  while :; do
    n=$((n + 1)); rc=0
    tfr shared destroy -input=false -no-color -auto-approve -var "namespace=$NAMESPACE" "$@" > "$lg" 2>&1 || rc=$?
    if [ "$rc" = 0 ]; then rm -f "$lg"; return 0; fi
    if python3 -I "$WFP/shared_plan.py" fallback-1039 < "$lg"; then
      # the bound is checked BEFORE sleeping and calling again, so the run overruns it by at most one terraform destroy
      if [ $((SECONDS - t0 + poll)) -gt "$cap" ]; then
        cat "$lg" >&2; rm -f "$lg"
        echo "REFUSED: the destroy was still refused with code 1039 (the record is a fallback origin) after $((SECONDS - t0)) s and $n tries: not a success. Run down.sh again later." >&2
        return 1
      fi
      echo "  destroy refused with code 1039 (the record is still a fallback origin, a delay on Cloudflare's side): try $n, waiting ${poll} s (bound ${cap} s)" >&2
      sleep "$poll"
      continue
    fi
    cat "$lg" >&2; rm -f "$lg"; return "$rc"
  done
}
# The last line of up.sh (C1): what edge security this deploy installed. Read from Terraform's outputs, never assumed.
saas_summary() {
  local n
  if [ -z "${TF_VAR_saas_zone_id:-}" ]; then
    echo "WAF: no SaaS zone set: this deploy installed NO WAF or rate-limit rules (set WFP_SAAS_ZONE_ID and WFP_SAAS_FALLBACK; see deploy/wfp/README.md, Limits)"
    return 0
  fi
  if n=$(tfr shared output -json 2>/dev/null | python3 -I "$WFP/shared_plan.py" waf-count); then
    if [ "${TF_VAR_saas_zone_plan:-}" = free ]; then
      echo "WAF: SaaS zone $TF_VAR_saas_zone_id (Free plan): $n of 2 rulesets (custom, rate limit) held by Terraform; no managed ruleset on Free (see deploy/wfp/README.md, Limits, for what they do not cover)"
    else
      echo "WAF: SaaS zone $TF_VAR_saas_zone_id: $n of 3 rulesets (managed, custom, rate limit) held by Terraform (see deploy/wfp/README.md, Limits, for what they do not cover)"
    fi
  else
    echo "WAF: SaaS zone $TF_VAR_saas_zone_id: the rulesets Terraform holds could NOT be read"
  fi
}
log() { printf '\n== %s\n' "$*"; }

# r2_temp_mint <bucket> <ttl s> <cred file>: mint a temporary credential for that one bucket into
# <cred file> (r2_temp.py, #273), for r2-empty.sh and media.sh as R2_CRED_FILE. Returns 1 if it
# cannot. r2_temp_refresh_cmd <same>: the R2_CRED_REFRESH command that mints a fresh one into the
# same file on a refusal. The deploy token needs R2 Storage Write and no API Tokens permission.
r2_temp_mint() { python3 -I "$WFP/r2_temp.py" mint "$1" "$2" "$3"; }
r2_temp_refresh_cmd() { printf 'python3 -I %q mint %q %q %q' "$WFP/r2_temp.py" "$1" "$2" "$3"; }
# down_empty_bucket <site>: empty the site's media bucket before its workspace is destroyed.
# Uses the workspace already selected. Only when the bucket exists: a down creates nothing. The
# empty runs with a temporary credential that reaches only that bucket (#273), minted here from
# the deploy token, so no token is made in the account and none is left in the state: it expires
# after R2_TEMP_TTL (3600 s) and cannot be revoked alone. r2-empty.sh mints a fresh one on a
# refusal. R2_EMPTY overrides the empty script (tests).
down_empty_bucket() {
  local s=$1 B rc=0 cf ttl=${R2_TEMP_TTL:-3600}
  B=$(media_bucket "$s")
  if [ "$(api_code GET "/r2/buckets/$B")" != 200 ]; then
    echo "  bucket $B does not exist: nothing to empty"; return 0
  fi
  cf=$(mktemp); chmod 600 "$cf"
  r2_temp_mint "$B" "$ttl" "$cf" || { rm -f "$cf"; echo "site $s: no temporary credential for $B, so it was not emptied" >&2; return 1; }
  R2_CRED_FILE=$cf R2_CRED_REFRESH=$(r2_temp_refresh_cmd "$B" "$ttl" "$cf") \
    "${R2_EMPTY:-$ROOT/deploy/variants/r2-empty.sh}" "$(tfr site output -raw r2_endpoint)" "$B" || rc=$?
  rm -f "$cf" "$cf.flock" "$cf.minted"
  [ "$rc" = 0 ] || echo "  emptying $B failed (exit $rc); its temporary credential expires within $ttl s" >&2
  return "$rc"
}

# Carry an enrolled inventory only after both records have been written.
# Legacy sites have no inventory and need no additional write.
carry_package_manifest() {
  local b=$1 w=$2 site=$3 dbref=$4
  [ -f "$w/inputs.json" ] || return 0
  python3 -I -c 'import json,sys; sys.exit(0 if "package_manifest" in json.load(open(sys.argv[1])) else 1)' "$w/inputs.json" || return 0
  python3 -I "$WFP/build_inputs.py" manifest-carry "$w/inputs.json" "$w/record.json" "$w/settings-rec.json" "$site" "$dbref" > "$w/carried.json" || return 1
  python3 -I "$WFP/build_inputs.py" put "$b" "$w/carried.json" || return 1
}
