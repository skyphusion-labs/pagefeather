# shellcheck shell=bash
# deploy/wfp kind a (#1319): an approach A site in the dispatch namespace. PHP runs in the site's user Worker and
# the data is the owner's MySQL, reached through a Hyperdrive config made for this one site. Sourced by lib.sh.
#
# What a kind a site adds to a b-dosql site's parts (site add makes them, site remove reads each back gone):
#   the Hyperdrive config wp-wfp-<name>   query caching OFF; made through the API (hd_create), never Terraform,
#                                         so the database password goes to Hyperdrive and is in no state file.
#                                         OR (#1721, R1) the config deploy/onboard already made, ADOPTED by its id
#                                         (a_adopt_resolve): site add makes none, needs no database login, and site
#                                         remove deletes it by the id the workspace records
#   the KV namespace wp-wfp-<name>-oc     the object cache (#666), in the site workspace (terraform/site)
# The database itself is the owner's: deploy/wfp never makes, changes or drops it.
#
# Measured on #1310 (2026-11-22), the facts this rests on:
#   - a Hyperdrive binding on a namespace user Worker binds and answers at a plain Worker's cost: 9 ms a query
#     placed in SEA, against a westus2 database;
#   - [placement] region is accepted on a namespace upload and reads back {"mode": "targeted"}, though Cloudflare
#     documents only mode smart for user Worker uploads;
#   - the namespace's outbound Worker passes Hyperdrive and refuses a raw connect(), so the site must reach MySQL
#     only through Hyperdrive (it does: index-a-lean.js connects with the binding's own details);
#   - a Cron Trigger on a namespace script never fires, so the render has no [triggers] (render-conf.sh RENDER_WFP)
#     and the cron object re-arms itself with Durable Object alarms, which do fire there.

# a_build_default (#1931): `KIND=a site add` after up.sh finds a b-dosql build in $APP/build (up.sh makes that one), and
# a_build_check refuses it. When BUILD is unset or empty and the build is not approach A, build approach A, as BUILD=1
# does, and say so. An explicit BUILD=0 (use the build that is there) keeps the refusal; BUILD=1 builds anyway; an
# approach A build already there is used as it is. A kind b-dosql add never calls it. It only sets BUILD: site add runs
# build_a, the same a_build_check and the build record after it, so nothing here weakens a check.
a_build_default() {
  [ "${SITE_KIND:-}" = a ] && [ -z "${BUILD:-}" ] || return 0
  a_build_check >/dev/null 2>&1 && return 0
  echo "site: the build in $APP is not an approach A build (up.sh made a b-dosql build); building approach A (BUILD=1)"
  BUILD=1
}

# kind_check: KIND is unset, b-dosql or a. Prints the kind.
kind_check() {
  case "${KIND:-b-dosql}" in
    b-dosql|a) printf '%s\n' "${KIND:-b-dosql}" ;;
    *) echo "KIND must be b-dosql or a, not ${KIND}" >&2; return 2 ;;
  esac
}
hd_name() { echo "wp-wfp-$1"; }
oc_kv_title() { echo "wp-wfp-$1-oc"; }

# The account's Hyperdrive limit: 25 configs on Workers Paid, 10 on Free (Hyperdrive limits page, read 2026-11-22).
# One per kind a site, so the account holds about that many approach A sites, minus the configs it has already.
HYPERDRIVE_CONFIG_LIMIT=${HYPERDRIVE_CONFIG_LIMIT:-25}

# hd_configs: the account's Hyperdrive configs, one "<id> <name>" line each, from EVERY page (#1323: the list pages,
# 20 by default; one page counted at most 20, under the 25 limit). Exit 1 when any page cannot be read: a page that
# is not read is never counted as empty.
hd_configs() {
  local page=1 pages=1 out code body
  while [ "$page" -le "$pages" ]; do
    out=$(api GET "/hyperdrive/configs?per_page=100&page=$page") || return 1
    code=${out##*$'\n'}
    [ "$code" = 200 ] || { echo "the Hyperdrive config list cannot be read (page $page, HTTP $code)" >&2; return 1; }
    # "C <id> <name>" per config, then "P <total pages>". Anything else is an unread page.
    body=$(printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
d = json.load(sys.stdin); r = d.get("result"); t = (d.get("result_info") or {}).get("total_pages", 1)
# #1939: an account with no configs answers total_pages 0 (measured live 2026-12-08); that is taken ONLY on page 1 with an empty result.
if t == 0 and sys.argv[1] == "1" and r == [] and not isinstance(t, bool): t = 1
if d.get("success") is not True or not isinstance(r, list) or not isinstance(t, int) or not 1 <= t <= 100: sys.exit(1)
for c in r: print("C", c.get("id", ""), c.get("name", ""))
print("P", t)' "$page") || { echo "the Hyperdrive config list cannot be read (page $page)" >&2; return 1; }
    printf '%s\n' "$body" | sed -n 's/^C //p'
    pages=$(printf '%s\n' "$body" | sed -n 's/^P //p')
    page=$((page + 1))
  done
}
# hd_find <site>: the id of the site's config (by its name), or nothing. Exit 1 when the list cannot be read.
# Exit 1, naming every id, when MORE THAN ONE config carries the name: a delete by name could then take another
# deployment's config, and an update could bind the wrong one (ernst threat model, bw1129, item 2).
hd_find() {
  local l ids n; l=$(hd_configs) || return 1
  ids=$(printf '%s\n' "$l" | awk -v n="$(hd_name "$1")" '$2 == n { print $1 }')
  n=$(printf '%s' "$ids" | grep -c .)
  if [ "$n" -gt 1 ]; then
    echo "site $1: $n Hyperdrive configs are named $(hd_name "$1") ($(printf '%s' "$ids" | tr '\n' ' ' | sed 's/ $//')): refusing to pick one; delete the extras by id first" >&2
    return 1
  fi
  printf '%s' "$ids"; [ -z "$ids" ] || echo
}
# hd_state <site>: yes, no or unknown, for site_footprint.
# #1721: a config the site ADOPTED is not named wp-wfp-<site>, so it is also read by the id the run or the workspace
# records (SITE_HD_ID on an add, REC_HD_ID after site_vars).
hd_state() {
  local id rid="" c
  id=$(hd_find "$1" 2>/dev/null) || { echo unknown; return 0; }
  if [ -n "$id" ]; then echo yes; return 0; fi
  [ "${REC_SITE:-}" != "$1" ] || rid=${REC_HD_ID:-}
  [ -n "$rid" ] || rid=${SITE_HD_ID:-}
  if [[ "$rid" =~ ^[0-9a-f]{32}$ ]]; then
    c=$(api_code GET "/hyperdrive/configs/$rid")
    case "$c" in 200) echo yes ;; 404) echo no ;; *) echo unknown ;; esac
    return 0
  fi
  echo no
}
# oc_kv_state <site>: yes, no or unknown: the KV namespace wp-wfp-<site>-oc, by its title.
oc_kv_state() {
  local page=1 out code n
  while [ "$page" -le 50 ]; do
    out=$(api GET "/storage/kv/namespaces?per_page=100&page=$page") || { echo unknown; return 0; }
    code=${out##*$'\n'}; [ "$code" = 200 ] || { echo unknown; return 0; }
    n=$(printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
d = json.load(sys.stdin); r = d.get("result")
if d.get("success") is not True or not isinstance(r, list): print("bad"); sys.exit(0)
print("yes" if any(isinstance(x, dict) and x.get("title") == sys.argv[1] for x in r) else ("end" if len(r) < 100 else "more"))' "$(oc_kv_title "$1")")
    case "$n" in yes) echo yes; return 0 ;; end) echo no; return 0 ;; more) page=$((page + 1)) ;; *) echo unknown; return 0 ;; esac
  done
  echo unknown
}

# A CA enables AWS discovery for new configs. Cloud SQL needs an explicit provider.
a_managed_mysql_prepare() {
  local answer
  MYSQL_HYPERDRIVE_SSLMODE=
  if [ -z "${HYPERDRIVE_PROVIDER:-}" ] && [ -n "${MYSQL_HOST:-}" ] && [ -n "${MYSQL_CA_CERTIFICATE_ID:-}" ]; then
    answer=$(caps_ask provider-from-host "$MYSQL_HOST") || return 2
    if [ "$answer" = host-provider:aws ]; then
      HYPERDRIVE_PROVIDER=aws
      export HYPERDRIVE_PROVIDER
    fi
  fi
  case "${HYPERDRIVE_PROVIDER:-}" in aws|gcp) ;; *) return 0 ;; esac
  provider_from_host || return 2
  if [ -z "${ADOPT_HD_ID:-}" ]; then managed_mysql_prepare || return 2; fi
}

# a_inputs_check: the inputs of a kind a site add, before any step. The database is named by MYSQL_HOST,
# MYSQL_PORT (3306), MYSQL_DATABASE and MYSQL_USER; MYSQL_PASSWORD goes to Hyperdrive only. PLACEMENT is required
# (render-conf.sh placement_check, the same rule as deploy.sh): the Worker runs next to the database (#1054).
a_inputs_check() {
  local v
  # #1364: before the database checks, so a bad bound stops the add before any step.
  ( . "$WFP/../db-query-timeout.sh" && db_query_timeout_check ) || return 2
  # #1721: an ADOPTED config (a_adopt_resolve) carries the database login inside Hyperdrive, so no MYSQL_USER or
  # MYSQL_PASSWORD is needed; the host, database and user are read back from the config.
  local need="MYSQL_HOST MYSQL_DATABASE MYSQL_USER MYSQL_PASSWORD"
  [ -z "${ADOPT_HD_ID:-}" ] || need="MYSQL_HOST MYSQL_DATABASE MYSQL_USER"
  for v in $need; do
    [ -n "${!v:-}" ] || { echo "KIND=a needs $v (the owner's MySQL database)" >&2; return 2; }
  done
  [[ "$MYSQL_HOST" =~ ^[A-Za-z0-9.-]{1,253}$ ]] || { echo "MYSQL_HOST must be a host name" >&2; return 2; }
  [[ "${MYSQL_PORT:-3306}" =~ ^[0-9]{1,5}$ ]] || { echo "MYSQL_PORT must be a port number" >&2; return 2; }
  # The pattern lives in a single-quoted variable: unquoted, bash expands $- inside
  # the bracket to the shell's option flags and the hyphen drops out (#1773).
  local db_re='^[A-Za-z0-9_$][A-Za-z0-9_$-]{0,63}$'   # no leading hyphen: never an option word
  [[ "$MYSQL_DATABASE" =~ $db_re ]] || { echo "MYSQL_DATABASE must be a database name" >&2; return 2; }
  [[ "$MYSQL_USER" =~ ^[A-Za-z0-9_.@-]{1,80}$ ]] || { echo "MYSQL_USER must be a user name" >&2; return 2; }
  [ -n "${PLACEMENT:-}" ] || { echo "KIND=a needs PLACEMENT, the database region (for example aws:us-east-1), so the site runs next to it (#1054)" >&2; return 2; }
  ( . "$WFP/../render-conf.sh" >/dev/null 2>&1; placement_check ) || return 2
  # ALLOW_KIND_A_CUSTOM_DOMAIN=1: operator override for an apex Custom Domain on kind a
  # (ggc.sh Type A cutover, #1471). Default remains refuse.
  [ "${WFP_CUSTOM_DOMAIN:-0}" != 1 ] || [ "${ALLOW_KIND_A_CUSTOM_DOMAIN:-0}" = 1 ] || { echo "KIND=a runs on phase A (workers.dev) only for now: WFP_CUSTOM_DOMAIN=1 is refused (#1319); the operator override is ALLOW_KIND_A_CUSTOM_DOMAIN=1 (#1471)" >&2; return 2; }
  # #1889 D1: the Hyperdrive config is made before site.sh up, so phase B's subdomain and zone are checked here too.
  if [ "${WFP_CUSTOM_DOMAIN:-0}" = 1 ]; then need_phase_b || return 2; fi
  return 0
}
# hd_limit_check: refuse before any step when the account has no Hyperdrive config left for one more site.
hd_limit_check() {
  local l n; l=$(hd_configs) || return 2
  n=$(printf '%s\n' "$l" | grep -c . || true)
  if [ "$n" -ge "$HYPERDRIVE_CONFIG_LIMIT" ]; then
    echo "the account has $n Hyperdrive configs, its limit is $HYPERDRIVE_CONFIG_LIMIT (Workers Paid; HYPERDRIVE_CONFIG_LIMIT): no config is left for this site. Nothing was changed." >&2
    return 2
  fi
  echo "  Hyperdrive configs: $n of $HYPERDRIVE_CONFIG_LIMIT used; this site takes one"
}
# #2078: the POST is NOT marked --cf-idempotent: a retry after a lost success would make a second config (or answer a name clash), so a 5xx stays the caller's failure.
# hd_create <site>: make the site's config, query caching off, then read it back. Prints the id.
# cf_curl sends the token through curl config on stdin and the request body from a private file.
hd_create() {
  local s=$1 out code id
  out=$(python3 -I -c 'import json, os, sys
body = {"name": sys.argv[1], "caching": {"disabled": True}, "origin": {"scheme": "mysql",
  "host": os.environ["MYSQL_HOST"], "port": int(os.environ.get("MYSQL_PORT") or 3306), "database": os.environ["MYSQL_DATABASE"],
  "user": os.environ["MYSQL_USER"], "password": os.environ["MYSQL_PASSWORD"]}}
if sys.argv[2]:
    body["mtls"] = {"sslmode": sys.argv[2], "ca_certificate_id": sys.argv[3]}
print(json.dumps(body))' "$(hd_name "$s")" "${MYSQL_HYPERDRIVE_SSLMODE:-}" "${MYSQL_CA_CERTIFICATE_ID:-}" \
    | api POST "/hyperdrive/configs" -H "Content-Type: application/json" --data-binary @-) || return 1
  code=${out##*$'\n'}
  id=$(printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, re, sys
try: d = json.load(sys.stdin)
except ValueError: sys.exit(1)
i = (d.get("result") or {}).get("id", "") if d.get("success") is True else ""
if not re.fullmatch(r"[0-9a-f]{32}", i or ""):
    print("; ".join(str(e.get("code")) + " " + str(e.get("message", ""))[:160] for e in d.get("errors") or []), file=sys.stderr); sys.exit(1)
print(i)') || { echo "site $s: the Hyperdrive config was NOT made (HTTP $code; the database refused the login, or the token has no Hyperdrive Edit)" >&2; return 1; }
  hd_readback "$s" "$id" || return 1
  printf '%s\n' "$id"
}
# hd_readback <site> <id> [adopted]: the config is there, under the site's name, MySQL, with caching off. An ADOPTED
# config keeps the name onboard gave it (#1721): the name is not judged, the scheme and caching are.
hd_readback() {
  local out code
  out=$(api GET "/hyperdrive/configs/$2") || return 1
  code=${out##*$'\n'}
  [ "$code" = 200 ] || { echo "site $1: Hyperdrive config $2 does not read back (HTTP $code)" >&2; return 1; }
  printf '%s' "${out%$'\n'*}" | python3 -I -c 'import ipaddress, json, sys
r = json.load(sys.stdin).get("result") or {}
origin = r.get("origin") or {}
ok = (sys.argv[2] == "adopted" or r.get("name") == sys.argv[1]) and origin.get("scheme") == "mysql" and (r.get("caching") or {}).get("disabled") is True
provider = sys.argv[3]
required = "VERIFY_IDENTITY" if provider in ("aws", "gcp") else None
if provider == "gcp":
    host = origin.get("host")
    if not isinstance(host, str) or not host:
        sys.exit(1)
    try:
        ipaddress.IPv4Address(host)
    except ValueError:
        pass
    else:
        required = "VERIFY_CA"
if required:
    tls = r.get("mtls") or {}
    ca_id = tls.get("ca_certificate_id")
    ok = ok and tls.get("sslmode") == required and bool(ca_id) and (not sys.argv[4] or ca_id == sys.argv[4])
sys.exit(0 if ok else 1)' "$(hd_name "$1")" "${3:-}" "${HYPERDRIVE_PROVIDER:-}" "${MYSQL_CA_CERTIFICATE_ID:-}" || { echo "site $1: Hyperdrive config $2 reads back with an unexpected name, scheme, cache or TLS setting" >&2; return 1; }
  if [ "${3:-}" = adopted ]; then echo "  Hyperdrive config $2 (adopted, made by deploy/onboard): MySQL, query caching off (read back)" >&2
  else echo "  Hyperdrive config $(hd_name "$1") ($2): MySQL, query caching off (read back)" >&2; fi
}
# hd_delete <site>: delete the site's config (found by name, so a config left by a failed add goes too), then
# read it back 404. Nothing to delete is fine.
# hd_skip_b: 0 only for a site whose workspace is KNOWN to be b-dosql (SITE_B_KNOWN=1, from site_vars REC_KIND) AND
# when the token is refused the Hyperdrive list (HTTP 403, #1590). A b-dosql site has no Hyperdrive config by design,
# and the documented deploy token has no Hyperdrive Read, so a remove must not need it. Every other case reads and
# fails closed as before: a kind a site, a site with no workspace (a failed kind a add), a 5xx, a readable list.
hd_skip_b() {
  [ "${SITE_B_KNOWN:-0}" = 1 ] || return 1
  [ "$(api_code GET "/hyperdrive/configs?per_page=1")" = 403 ]
}
# #1721: a config the site ADOPTED (the one deploy/onboard made) is not named wp-wfp-<site>. It is deleted by the id the
# workspace records (REC_HD_ID, lib.sh site_vars), as well as the one found by name; each is read back gone.
hd_delete() {
  local s=$1 id rid="" ids code n=0 d
  if hd_skip_b; then echo "  Hyperdrive config $(hd_name "$s"): not read (b-dosql site, none by design; the token has no Hyperdrive Read)"; return 0; fi
  id=$(hd_find "$s") || { echo "  the Hyperdrive config list cannot be read: stopping" >&2; return 1; }
  [ "${REC_SITE:-}" != "$s" ] || rid=${REC_HD_ID:-}
  [[ "$rid" =~ ^[0-9a-f]{32}$ ]] || rid=""
  ids=$id
  [ -z "$rid" ] || [ "$rid" = "$id" ] || ids=${ids:+$ids$'\n'}$rid
  [ -n "$ids" ] || { echo "  Hyperdrive config $(hd_name "$s"): none"; return 0; }
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    code=$(api_code DELETE "/hyperdrive/configs/$d")
    case "$code" in 200|404) ;; *) echo "  Hyperdrive config $d (site $s): the delete answered HTTP $code: stopping" >&2; return 1 ;; esac
    gone "Hyperdrive config $d (site $s)" "/hyperdrive/configs/$d" || return 1
    n=$((n + 1))
  done <<< "$ids"
}

# a_adopt_resolve <site>: R1 (#1721). Before a_inputs_check. When HYPERDRIVE_ID is in the environment, or ONBOARD_ENV names
# the file deploy/onboard wrote (--out), the site ADOPTS that Hyperdrive config: site add makes none, and needs no
# MYSQL_USER or MYSQL_PASSWORD (the admin login lives only inside Hyperdrive, on no disk). The file is PARSED
# (adopt_env.py: known keys, each value checked, never sourced). Sets ADOPT_HD_ID, and from the file or the config:
# HYPERDRIVE_SQL_MODE and HYPERDRIVE_PROVIDER (unless the run set them; a different value is refused), PLACEMENT (when the run
# set none; the run's own wins), then MYSQL_HOST,
# MYSQL_PORT, MYSQL_DATABASE and MYSQL_USER, read back from the config (non-secret; Cloudflare never returns the
# password). The config must be MySQL with query caching off. Without either input: nothing, the old MYSQL_* path.
a_adopt_resolve() {
  local lines k v out code parsed f_mode="" f_prov="" f_place="" have_mode=0 have_prov=0 cname="" owner trc
  ADOPT_HD_ID=""; ADOPT_PS_ORG=""; ADOPT_PS_DB=""; ADOPT_AZ_DB=""; ADOPT_AZ_USER=""
  [ -n "${ONBOARD_ENV:-}" ] || [ -n "${HYPERDRIVE_ID:-}" ] || return 0
  # The login is not needed and not wanted in any child (every call below, the build, wrangler, Terraform): it goes
  # out of this run first, before the first request.
  if [ -n "${MYSQL_PASSWORD:-}" ]; then unset MYSQL_PASSWORD; echo "  adopt: MYSQL_PASSWORD is not used (the adopted config holds the login) and is removed from this run"; fi
  lines=$(python3 -I "$WFP/adopt_env.py" "${ONBOARD_ENV:-}") || return 2
  while read -r k v; do
    case "$k" in
      HYPERDRIVE_ID) ADOPT_HD_ID=$v ;;
      SQL_MODE) f_mode=$v; have_mode=1 ;;
      PROVIDER) f_prov=$v; have_prov=1 ;;
      PLACEMENT) f_place=$v ;;
      PS_ORG) ADOPT_PS_ORG=$v ;;      # #1749: the database onboard made (adopt_env.py: all three or none)
      PS_DATABASE) ADOPT_PS_DB=$v ;;
      AZ_DATABASE) ADOPT_AZ_DB=$v ;;  # #2305: the Azure database and user onboard made (adopt_env.py: both with MADE_BY, or none)
      AZ_USER) ADOPT_AZ_USER=$v ;;
    esac
  done <<< "$lines"
  [[ "$ADOPT_HD_ID" =~ ^[0-9a-f]{32}$ ]] || { echo "adopt: no valid HYPERDRIVE_ID" >&2; ADOPT_HD_ID=""; return 2; }
  # psi1205 (#1745): PLACEMENT from the onboard file (derived there from the PlanetScale region) when the run set none. The
  # run's own PLACEMENT wins. The value was checked in adopt_env.py; a_inputs_check runs placement_check on it again.
  if [ -z "${PLACEMENT:-}" ] && [ -n "$f_place" ]; then
    PLACEMENT=$f_place; export PLACEMENT
    echo "  adopt: PLACEMENT $PLACEMENT (from the onboard file)"
  fi
  if [ "$have_prov" = 1 ]; then
    if [ -n "${HYPERDRIVE_PROVIDER:-}" ] && [ "$HYPERDRIVE_PROVIDER" != "$f_prov" ]; then
      echo "adopt: HYPERDRIVE_PROVIDER in the environment differs from PROVIDER in the onboard file; refused" >&2; ADOPT_HD_ID=""; return 2
    fi
    HYPERDRIVE_PROVIDER=$f_prov; export HYPERDRIVE_PROVIDER
  fi
  if [ "$have_mode" = 1 ] && [ -n "$f_mode" ]; then
    if [ -n "${HYPERDRIVE_SQL_MODE:-}" ] && [ "$HYPERDRIVE_SQL_MODE" != "$f_mode" ]; then
      echo "adopt: HYPERDRIVE_SQL_MODE in the environment differs from SQL_MODE in the onboard file; refused" >&2; ADOPT_HD_ID=""; return 2
    fi
    HYPERDRIVE_SQL_MODE=$f_mode; export HYPERDRIVE_SQL_MODE
    # A mode with no provider would leave OBJECT_CACHE_VERSIONS on: say which input is missing.
    [ -n "${HYPERDRIVE_PROVIDER:-}" ] || { echo "adopt: the onboard file has SQL_MODE but no PROVIDER (an older onboard): set HYPERDRIVE_PROVIDER (planetscale), so OBJECT_CACHE_VERSIONS is derived" >&2; ADOPT_HD_ID=""; return 2; }
  fi
  out=$(api GET "/hyperdrive/configs/$ADOPT_HD_ID") || { ADOPT_HD_ID=""; return 2; }
  code=${out##*$'\n'}
  [ "$code" = 200 ] || { echo "adopt: Hyperdrive config $ADOPT_HD_ID does not read (HTTP $code); nothing was changed" >&2; ADOPT_HD_ID=""; return 2; }
  parsed=$(printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, re, sys
r = json.load(sys.stdin).get("result") or {}
o = r.get("origin") or {}
if o.get("scheme") != "mysql" or (r.get("caching") or {}).get("disabled") is not True:
    sys.exit(1)
for k, v in (("HOST", o.get("host")), ("DATABASE", o.get("database")), ("USER", o.get("user")), ("PORT", o.get("port") or 3306)):
    if not isinstance(v, (str, int)) or isinstance(v, bool) or "\n" in str(v) or " " in str(v):
        sys.exit(1)
    print(k, v)
n = r.get("name")
print("NAME", n if isinstance(n, str) and re.fullmatch(r"[A-Za-z0-9._-]{1,64}", n) else "?")') || { echo "adopt: Hyperdrive config $ADOPT_HD_ID is not a MySQL config with query caching off, or has no host, database and user; nothing was changed" >&2; ADOPT_HD_ID=""; return 2; }
  while read -r k v; do
    case "$k" in
      HOST) a_adopt_take MYSQL_HOST "$v" || return 2 ;;
      DATABASE) a_adopt_take MYSQL_DATABASE "$v" || return 2 ;;
      USER) a_adopt_take MYSQL_USER "$v" || return 2 ;;
      PORT) a_adopt_take MYSQL_PORT "$v" || return 2 ;;
      NAME) cname=$v ;;
    esac
  done <<< "$parsed"
  # N7: a config named wp-wfp-<site> belongs to the site of that name (a remove finds and deletes it by that name).
  # Adopting one that belongs to ANOTHER site would let this site's remove delete that site's database config.
  case "$cname" in
    wp-wfp-*) [ "$cname" = "$(hd_name "${1:-}")" ] || { echo "adopt: Hyperdrive config $ADOPT_HD_ID is named $cname, which belongs to another site; refused" >&2; ADOPT_HD_ID=""; return 2; } ;;
  esac
  # #1786: a config id belongs to ONE site. The bindings audit takes the recorded id as the site's own, so a second site
  # adopting it would put two sites on one database login, and removing one would delete the other's config. Refused
  # before anything is made when another workspace records it; fail closed when the workspaces cannot be read.
  owner=$(a_adopt_taken_by "$ADOPT_HD_ID" "${1:-}"); trc=$?
  case "$trc" in
    0) echo "adopt: Hyperdrive config $ADOPT_HD_ID is already recorded by site $owner; a config belongs to one site, so it is refused. Nothing was changed." >&2; ADOPT_HD_ID=""; return 2 ;;
    1) ;;
    *) echo "adopt: the other sites' workspaces could not be read, so it cannot be shown that Hyperdrive config $ADOPT_HD_ID is free; refused (fail closed). Nothing was changed." >&2; ADOPT_HD_ID=""; return 2 ;;
  esac
  echo "  adopt: Hyperdrive config $ADOPT_HD_ID (MySQL, query caching off, read back): host ${MYSQL_HOST}, database ${MYSQL_DATABASE}"
}
# a_provider_recover (#1794): site update, kind a, after keep_settings and before provider_apply. A site whose record has no
# HYPERDRIVE_PROVIDER (made before the record held it, or an add that stopped before it recorded) would otherwise render
# no HYPERDRIVE_SQL_MODE and be refused by the dropcheck. The provider is derived from the host of the Hyperdrive config
# the workspace records (REC_HD_ID), through the one host table (provider_from_host), exactly as site add derives it.
# Not run when the run or the record already holds a provider, or DROP_SETTINGS names HYPERDRIVE_PROVIDER. A config that
# cannot be read, or a host with no known provider, derives nothing: the dropcheck then refuses, as it did.
a_provider_recover() {
  local out code host
  [ "${SITE_KIND:-}" = a ] && [ -z "${HYPERDRIVE_PROVIDER:-}" ] || return 0
  [[ "${DROP_SETTINGS:-}" =~ (^|[[:space:],])HYPERDRIVE_PROVIDER($|[[:space:],]) ]] && return 0
  [[ "${REC_HD_ID:-}" =~ ^[0-9a-f]{32}$ ]] || return 0
  out=$(api GET "/hyperdrive/configs/$REC_HD_ID") || return 0
  code=${out##*$'\n'}
  [ "$code" = 200 ] || { echo "  provider: the site's Hyperdrive config does not read (HTTP $code); no provider is derived" >&2; return 0; }
  host=$(printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
h = ((json.load(sys.stdin).get("result") or {}).get("origin") or {}).get("host")
if isinstance(h, str) and h and all(c.isalnum() or c in ".-" for c in h):
    print(h)') || return 0
  [ -n "$host" ] || return 0
  provider_from_host "$host" || return 2
}
# a_adopt_taken_by <id> <self>: prints the site (not <self>) whose workspace records Hyperdrive config <id> and returns 0;
# 1 when none does; 2 when the workspaces cannot be listed. A workspace whose state cannot be read is 2 too (fail closed).
# SITE_TF_WORKSPACE names each workspace for one command (#5089), so the selected workspace on disk is not changed.
a_adopt_taken_by() {
  local sites o hd js
  sites=$(list_sites) || return 2
  while read -r o; do
    [ -n "$o" ] && [ "$o" != "$2" ] || continue
    # `output -json` answers rc 0 for every honest "none" (an empty or kind b workspace, a state with no hyperdrive_id) and a
    # non-zero rc only when the state cannot be read: that is a refusal, never "records none" (-raw cannot tell them apart).
    js=$(SITE_TF_WORKSPACE=$o tfr site output -json 2>/dev/null) || return 2
    hd=$(printf '%s' "$js" | python3 -I -c 'import json, sys
v = (json.load(sys.stdin).get("hyperdrive_id") or {}).get("value")
print(v if isinstance(v, str) else "")') || return 2
    [ "$hd" = "$1" ] && { printf '%s' "$o"; return 0; }
  done <<< "$sites"
  return 1
}
# a_adopt_take <var> <value>: set the variable from the config, or refuse when the run set a different one.
a_adopt_take() {
  if [ -n "${!1:-}" ] && [ "${!1}" != "$2" ]; then
    echo "adopt: $1 in the environment differs from the adopted config's value; refused" >&2; ADOPT_HD_ID=""; return 1
  fi
  printf -v "$1" '%s' "$2"; export "${1?}"
}

# bindings_args <site>...: the bindings.py arguments (#1786), one per line: <site>=<id> when the site's workspace records
# a Hyperdrive id (32 hex), else <site> (the name rule). A failed workspace select records nothing: the select and the
# output are ONE chain, so a site is never audited with the previous site's id.
bindings_args() {
  local s hd
  for s in "$@"; do
    hd=$(tfr site workspace select "$s" >/dev/null 2>&1 && SITE_TF_WORKSPACE=$s tfr site output -raw hyperdrive_id 2>/dev/null) || hd=""
    if [[ "$hd" =~ ^[0-9a-f]{32}$ ]]; then printf '%s=%s\n' "$s" "$hd"; else printf '%s\n' "$s"; fi
  done
}
# bindings_site_arg <site>: the bindings.py argument for the one site `site add` just made (#1786): its id only for a
# kind a add that made or adopted one; a SITE_HD_ID left in the environment never reaches a kind b add.
bindings_site_arg() {
  if [ "${SITE_KIND:-}" = a ] && [[ "${SITE_HD_ID:-}" =~ ^[0-9a-f]{32}$ ]]; then printf '%s=%s' "$1" "$SITE_HD_ID"; else printf '%s' "$1"; fi
}

# kind_a_grants_check <origin> <token>: the grants guard (#1545). GET /_sqlimport?grants=1 answers, through the site's
# Hyperdrive binding, the grants of the MySQL user the site connects as and its DATABASE(); grants_check.py refuses a
# user that reaches any schema but MYSQL_DATABASE. FAIL CLOSED: a timeout, a 404, a 409, any non-200 or a body that
# is not JSON is a refusal (exit 1). What is asked again is pf_grants_retry (deploy/lib/grants-guard.sh, one rule with
# deploy.sh): a 5xx or no answer, three tries; a 404 that is not the runtime's own (the edge or the dispatcher does not
# route the new site yet), ten tries, 90 s of waits.
# The token reaches curl through -K on stdin, never argv. The reply goes to a mode-600 temp file and is removed.
# shellcheck source=../lib/grants-guard.sh
. "$WFP/../lib/grants-guard.sh"
kind_a_grants_check() {
  local origin=$1 token=$2 f hf code try=0 rc=1 werr snip
  GRANTS_READ_FAILED=0
  f=$(mktemp); chmod 600 "$f"
  hf=$(mktemp); chmod 600 "$hf"
  while :; do
    try=$((try + 1))
    code=$(printf 'header = "x-spike-token: %s"\n' "$token" | curl -q -s -K - -m 90 -A wp-on-cf-grants/1 -D "$hf" -o "$f" -w '%{http_code}' "$origin/_sqlimport?grants=1") || code=000
    pf_grants_retry "$code" "$try" "$f" || break
    sleep "${GRANTS_RETRY_S:-10}"
  done
  if [ "$code" != 200 ]; then
    # Diagnostic (mr1214 D2): what the site said. Only the RESPONSE is logged: its status, its x-wfp-error header (a
    # dispatcher code such as no-site or not-deployed), and the first 200 bytes of its body with every non-printable
    # byte turned into a space. No request header, no token, no URL query beyond the fixed path is ever logged.
    werr=$(LC_ALL=C tr -d '\r' < "$hf" 2>/dev/null | awk -F': ' 'tolower($1) == "x-wfp-error" { print $2; exit }' | LC_ALL=C tr -cd 'A-Za-z0-9_.-' | head -c 64)
    snip=$(head -c 200 "$f" 2>/dev/null | LC_ALL=C tr -c '[:print:]' ' ')
    echo "grants guard: GET /_sqlimport?grants=1 answered HTTP $code after $try tries; x-wfp-error: ${werr:-none}; body: $snip" >&2
    echo "grants guard: the grants could not be read, so the site is refused (fail closed)" >&2
    # shellcheck disable=SC2034  # read by site.sh, which sources this file
    GRANTS_READ_FAILED=1
  else
    # az1212 #2305 (ernst F5, F6): on Azure one server holds many sites, so the strict rules (the privilege allowlist, no
    # GRANT OPTION, no pattern in the schema name) judge the user.
    if [ "${HYPERDRIVE_PROVIDER:-}" = azure ]; then python3 -I "$WFP/grants_check.py" "$MYSQL_DATABASE" --azure < "$f" && rc=0
    else python3 -I "$WFP/grants_check.py" "$MYSQL_DATABASE" < "$f" && rc=0; fi
  fi
  rm -f "$f" "$hf"
  return "$rc"
}
# kind_a_refuse <site>: after site_vars. restore and schedule are b-dosql's: they restore the object's own
# SQLite, or arm its snapshot cron. A kind a site's data is the owner's MySQL, so each is refused before any
# step. site import is allowed for kind a: it runs deploy/import.sh with VARIANT=a (Hyperdrive /_sqlimport),
# not the SQLite path. site update is allowed for kind a (#1502, the #1319 follow-up): it rebuilds approach A
# and re-uploads the user Worker. It does not read or write MySQL.
kind_a_refuse() {
  [ "${REC_KIND:-b-dosql}" = a ] || return 0
  echo "site $1 is kind a (approach A, the owner's MySQL): this command works on a b-dosql site's own database and is refused. Nothing was changed." >&2
  return 2
}
# kind_a_placement_recorded <settings.json>: the placement stored on the settings record, or nothing.
# A missing file is nothing. This is not a region from the live script settings.
kind_a_placement_recorded() {
  [ -n "${1:-}" ] && [ -f "$1" ] || return 0
  python3 -I -c 'import json, sys
try:
    d = json.load(open(sys.argv[1]))
except (OSError, ValueError):
    raise SystemExit(0)
v = d.get("placement") if isinstance(d, dict) else ""
if isinstance(v, str) and v:
    print(v)' "$1"
}
# kind_a_stamp_placement <settings.json> <placement>: write the placement this run rendered.
# The live GET often returns no region (#1310, measured 2026-11-22).
kind_a_stamp_placement() {
  [ -n "${2:-}" ] || return 0
  [ -f "$1" ] || return 1
  python3 -I -c 'import json, sys
p, v = sys.argv[1], sys.argv[2]
d = json.load(open(p))
if not isinstance(d, dict):
    raise SystemExit(1)
d["placement"] = v
json.dump(d, open(p, "w"), sort_keys=True)' "$1" "$2"
}
# kind_a_prior_placement_line <site>
# The [placement] line a kind a rollback puts back.
# Set only when this run named PLACEMENT. kind_a_placement then skips the live read.
# A live region, smart, or host wins. Else a recorded region or smart.
# Recorded host has no host name, so the line stays empty.
# Empty means the rollback keeps this run's [placement].
kind_a_prior_placement_line() {
  local s=$1 out code line rec
  [ -n "${WFP_PLACEMENT_RUN:-}" ] || return 0
  out=$(api GET "/workers/dispatch/namespaces/$NAMESPACE/scripts/$(user_script "$s")/settings") || out=""
  code=${out##*$'\n'}
  if [ "$code" = 200 ]; then
    line=$(printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, re, sys
try:
    d = json.load(sys.stdin)
except ValueError:
    raise SystemExit(0)
r = d.get("result") if isinstance(d, dict) else None
p = r.get("placement") if isinstance(r, dict) else None
if not isinstance(p, dict):
    p = {}
region = p.get("region") if isinstance(p.get("region"), str) else ""
mode = p.get("mode") if isinstance(p.get("mode"), str) else ""
host = p.get("host") if isinstance(p.get("host"), str) else ""
if region and re.match(r"^(aws|gcp|azure):[a-z0-9-]{2,40}$", region):
    sys.stdout.write("region = " + json.dumps(region) + "\n")
elif mode == "smart":
    sys.stdout.write("mode = \"smart\"\n")
else:
    if host and ":" not in host and re.match(r"^[A-Za-z0-9.-]{1,253}$", host):
        host = host + ":3306"
    if host and re.match(r"^[A-Za-z0-9.-]{1,253}:[0-9]{1,5}$", host):
        sys.stdout.write("host = " + json.dumps(host) + "\n")
') || line=""
    if [ -n "$line" ]; then
      printf '%s\n' "$line"
      return 0
    fi
  fi
  rec=${KIND_A_RECORDED_PLACEMENT:-}
  case "$rec" in
    smart) printf '%s\n' 'mode = "smart"' ;;
    aws:*|gcp:*|azure:*)
      [[ "$rec" =~ ^(aws|gcp|azure):[a-z0-9-]{2,40}$ ]] || return 0
      printf 'region = "%s"\n' "$rec"
      ;;
    *)
      # Recorded host stores the word host, not the host name.
      # Any other value is empty. The rollback keeps this run's block.
      ;;
  esac
}
# kind_a_stamp_placement_record <bucket> <work dir>
# A no-op update does not upload. Write PLACEMENT onto the settings record
# when this run resolved one and the record differs. Kind a only.
# 0 stamped, already set, or not this case. 1 the write failed.
kind_a_stamp_placement_record() {
  local have
  [ "${SITE_KIND:-b-dosql}" = a ] || return 0
  [ -n "${PLACEMENT:-}" ] || return 0
  [ "${SETTINGS_RECORDED:-0}" = 1 ] || return 0
  [ -f "$2/settings.json" ] || return 1
  have=$(kind_a_placement_recorded "$2/settings.json")
  [ "$have" = "$PLACEMENT" ] && return 0
  kind_a_stamp_placement "$2/settings.json" "$PLACEMENT" || return 1
  python3 -I "$WFP/site_settings.py" put "$1" "$2/settings.json" || return 1
  echo "  placement recorded ($PLACEMENT)"
}
# kind_a_take_recorded <site> <why>: use KIND_A_RECORDED_PLACEMENT when it is set.
# 0 taken. 1 nothing recorded. 2 recorded, and placement_check refuses it.
# Recorded host needs MYSQL_HOST. A missing host is a refusal. Do not report success.
kind_a_take_recorded() {
  local s=$1 why=$2 rec
  rec=${KIND_A_RECORDED_PLACEMENT:-}
  [ -n "$rec" ] || return 1
  if [ "$rec" = host ]; then
    if ! [[ "${MYSQL_HOST:-}" =~ ^[A-Za-z0-9.-]{1,253}$ ]] || ! [[ "${MYSQL_PORT:-3306}" =~ ^[0-9]{1,5}$ ]]; then
      echo "site $s: the recorded placement is host. Set MYSQL_HOST and MYSQL_PORT, or set PLACEMENT to a region. Nothing was changed." >&2
      PLACEMENT=
      return 2
    fi
  fi
  PLACEMENT=$rec
  if ! ( . "$WFP/../render-conf.sh" >/dev/null 2>&1; placement_check ); then
    echo "site $s: the recorded placement $rec is not a value this render accepts. Set PLACEMENT. Nothing was changed." >&2
    PLACEMENT=
    return 2
  fi
  echo "site $s: placement $PLACEMENT (recorded settings). $why"
  return 0
}
# kind_a_placement <site>: the placement a kind a update renders. This run's PLACEMENT wins when it is set.
# Else a region, smart, or host that the live script settings actually return.
# A live host string is host or host:port. No port means 3306.
# A live body of {} or {"mode":"targeted"} has no region (measured #1310, 2026-11-22).
# Then the recorded placement. Exit 2 when none of these is a value placement_check accepts.
# The caller has changed nothing yet. Do not say the live GET returned a region when it did not.
kind_a_placement() {
  local s=$1 out code parsed kind value rc hp pp
  local prior_mysql_host_set=0 prior_mysql_port_set=0 prior_mysql_host= prior_mysql_port=
  if [ -n "${PLACEMENT:-}" ]; then
    ( . "$WFP/../render-conf.sh" >/dev/null 2>&1; placement_check ) || return 2
    echo "site $s: placement $PLACEMENT (this run)"
    return 0
  fi
  out=$(api GET "/workers/dispatch/namespaces/$NAMESPACE/scripts/$(user_script "$s")/settings") || {
    rc=0
    kind_a_take_recorded "$s" "The live settings cannot be read." || rc=$?
    [ "$rc" = 0 ] && return 0
    [ "$rc" = 2 ] && return 2
    echo "site $s: kind a update needs PLACEMENT, and the live settings cannot be read. Nothing was changed." >&2
    return 2
  }
  code=${out##*$'\n'}
  if [ "$code" != 200 ]; then
    rc=0
    kind_a_take_recorded "$s" "The live settings answered HTTP $code." || rc=$?
    [ "$rc" = 0 ] && return 0
    [ "$rc" = 2 ] && return 2
    echo "site $s: kind a update needs PLACEMENT, and the live settings answered HTTP $code. Nothing was changed." >&2
    return 2
  fi
  parsed=$(printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
try:
    d = json.load(sys.stdin)
except ValueError:
    raise SystemExit(1)
r = d.get("result") if isinstance(d, dict) else None
p = r.get("placement") if isinstance(r, dict) else None
if p is None:
    p = {}
if not isinstance(p, dict):
    raise SystemExit(1)
region = p.get("region") if isinstance(p.get("region"), str) else ""
mode = p.get("mode") if isinstance(p.get("mode"), str) else ""
host = p.get("host") if isinstance(p.get("host"), str) else ""
if region:
    print("region")
    print(region)
elif mode == "smart":
    print("smart")
    print("smart")
elif host:
    print("host")
    print(host)
elif mode in ("", "targeted"):
    print("absent")
    print(mode or "empty")
else:
    raise SystemExit(1)') || {
    rc=0
    kind_a_take_recorded "$s" "The live settings could not be read as placement." || rc=$?
    [ "$rc" = 0 ] && return 0
    [ "$rc" = 2 ] && return 2
    echo "site $s: kind a update needs PLACEMENT. The live script settings have no placement region. Set PLACEMENT (for example aws:us-east-1). Nothing was changed." >&2
    return 2
  }
  kind=$(printf '%s\n' "$parsed" | sed -n '1p')
  value=$(printf '%s\n' "$parsed" | sed -n '2p')
  case "$kind" in
    region|smart)
      PLACEMENT=$value
      if ! ( . "$WFP/../render-conf.sh" >/dev/null 2>&1; placement_check ); then
        echo "site $s: the live placement $value is not a value this render accepts. Set PLACEMENT. Nothing was changed." >&2
        PLACEMENT=
        return 2
      fi
      echo "site $s: placement $PLACEMENT (live script settings)"
      return 0
      ;;
    host)
      hp=$value
      pp=3306
      if [[ "$value" == *:* ]]; then
        hp=${value%%:*}
        pp=${value#*:}
      fi
      if [ -z "$hp" ] || [ -z "$pp" ] || [[ "$pp" == *:* ]]; then
        echo "site $s: the live placement host is not a host and port. Set PLACEMENT. Nothing was changed." >&2
        PLACEMENT=
        return 2
      fi
      # Save the caller values first. A refused host puts them back.
      # Do not clear a value the operator set. update --all runs many sites.
      if [ "${MYSQL_HOST+x}" = x ]; then prior_mysql_host_set=1; prior_mysql_host=$MYSQL_HOST; fi
      if [ "${MYSQL_PORT+x}" = x ]; then prior_mysql_port_set=1; prior_mysql_port=$MYSQL_PORT; fi
      MYSQL_HOST=$hp
      MYSQL_PORT=$pp
      PLACEMENT=host
      if ! ( . "$WFP/../render-conf.sh" >/dev/null 2>&1; placement_check ); then
        echo "site $s: the live placement host ${value} is not a host name this render accepts. Set PLACEMENT. Nothing was changed." >&2
        PLACEMENT=
        if [ "$prior_mysql_host_set" = 1 ]; then MYSQL_HOST=$prior_mysql_host; else unset MYSQL_HOST; fi
        if [ "$prior_mysql_port_set" = 1 ]; then MYSQL_PORT=$prior_mysql_port; else unset MYSQL_PORT; fi
        return 2
      fi
      echo "site $s: placement $PLACEMENT (live script settings)"
      return 0
      ;;
    absent)
      rc=0
      kind_a_take_recorded "$s" "The live script settings have no region (placement ${value})." || rc=$?
      [ "$rc" = 0 ] && return 0
      [ "$rc" = 2 ] && return 2
      echo "site $s: kind a update needs PLACEMENT. The live script settings have no region (placement ${value}). No placement is recorded. Set PLACEMENT (for example aws:us-east-1). This update records it. Nothing was changed." >&2
      return 2
      ;;
    *)
      echo "site $s: kind a update needs PLACEMENT. The live script settings have no placement region. Set PLACEMENT (for example aws:us-east-1). Nothing was changed." >&2
      return 2
      ;;
  esac
}
# kind_a_wait_build <origin> <token> <want>
# Kind a serves PHP in the user Worker. /_build and /_evict live on the b-dosql
# PhpRuntime object. Polling them never sees this upload, so verify fails and the
# update rolls the Worker back (#1502). /_cron-build is the user Worker build
# (a-cron.mjs). It returns worker. This does not call the object, and it does not evict.
kind_a_wait_build() {
  wait_build_probe "$@" _cron-build worker 'worker build'
}
# kind_a_demo_lock <site>: a file deploy/wfp/demo-sites/<name> forces DEMO_LOCK=on (#1499).
# The file is optional. This tree may not have it yet. No file leaves DEMO_LOCK as it is
# (the recorded value, or this run's).
kind_a_demo_lock() {
  [ -n "${1:-}" ] || return 0
  [ -f "$WFP/demo-sites/$1" ] || return 0
  DEMO_LOCK=on
  echo "site $1: demo-sites marker sets DEMO_LOCK=on"
}
