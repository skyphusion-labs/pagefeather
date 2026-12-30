#!/bin/bash
# deploy/doctor --check <origin>   (psi1205, pagefeather#1723)
# The post-install check of ONE site: the instrument ggc.sh lacked when every page was BYPASS for hours.
#   SPIKE_TOKEN=<site operator token> [CHECK_KIND=a|b-dosql] [WOO_ACTIVE=0|1] [OBJECT_CACHE_VERSIONS=0|1] [VERSIONS_REQUIRED=0|1] \
#     deploy/doctor --check https://site.example
# Each check fails closed (a missing header, a non-200, a timeout or a body that does not parse is red):
#   1. operator GET of /, the shop (WooCommerce active) and one product page: x-d1-failures must be 0.
#      The shop and product paths follow the permalink mode the Store API shows (pagefeather#1799): path form
#      (pretty permalinks) is /shop/ and the product path; query form (plain permalinks, /?product=<slug>) is
#      /?post_type=product and /?product=<slug>. The only query form requested is exactly /?product=<slug>, slug a-z0-9-.
#   2. guest GET of each, twice: the second must answer cf-cache-status HIT (UPDATING, STALE, REVALIDATED also pass: served from the edge cache). A MISS or EXPIRED is read again until HIT or SITE_CHECK_HIT_WAIT_S (30 s; 0 = no wait), pagefeather#1960.
#   3. kind a: /_ocversions. The flag is the caller's OBJECT_CACHE_VERSIONS (0 or 1) when set; when unset it is the site's own
#      setting, objectCacheVersions in the /_ocversions answer (pagefeather#1840). There is no default in either direction: a
#      setting that cannot be read (non-200, a timeout, a body that does not parse, no or a bad objectCacheVersions) is red,
#      "could not check", never a pass. Flag on and the table not complete is red.
#      table false, with the Worker answering x-oc-versions: no-table (the #1720 fail-safe), is a WARN, unless
#      VERSIONS_REQUIRED=1 (pagefeather#2377; deploy/wfp/site post_check sets it, the bash twin of versionsRequired in
#      site-check.mjs): that door installs the table itself, so no table is a FAIL there. A standalone run keeps the WARN.
#      table true with a missing trigger is red always, and so is a trigger with no table (option writes fail, #5067).
#      A table with no row and no trigger (a failed install) is judged like no table, but it sends no x-oc-versions header.
#   4. active WooCommerce: the deployed build id must end in -wooprimed (#1830).
# Hardening: every curl call starts with -q, so the caller's curl config (~/.curlrc, CURL_HOME) cannot add -L, -v or anything else.
# An http:// origin is refused unless the host is localhost or 127.0.0.1. Reply values are printed as printable ASCII only.
# The token: one environment variable for this process (SPIKE_TOKEN), never an argument. It reaches curl through
# -K on stdin (a printf builtin), is unset before any other child runs, and no request that carries it follows a
# redirect (no -L). The origin is the one the caller names, never one read from a reply (the product page is a path).
# x-d1-first-failure holds SQL text, which can hold site data: it is cut to the error number and 120 characters,
# printed for the operator only, and withheld when CI is set. Never put it in docs/results.md.
# Exit: 0 every check passed (warnings allowed), 1 a check failed, 2 usage. Runs on macOS /bin/bash 3.2.
# Test: deploy/doctor-lib/tests/site-check-test.sh (a fake curl and a fake python3, no account).
set -u
# No pathname expansion: a path from a reply or a built-in path (/?post_type=product) holds ? and must never be a glob.
set -f
export LC_ALL=C
ORIGIN=${1:-}
case "$ORIGIN" in
  http://*|https://*) ;;
  *) echo "usage: SPIKE_TOKEN=... deploy/doctor --check <origin> (https://host, no path)" >&2; exit 2 ;;
esac
case "$ORIGIN" in
  *[!A-Za-z0-9.:/-]*|*://*/*) echo "check: the origin is a scheme and a host only (https://host[:port])" >&2; exit 2 ;;
esac
# http:// would send the token in clear text before any redirect: only a loopback host may use it (a local wrangler dev).
case "$ORIGIN" in
  http://*)
    h=${ORIGIN#http://}; h=${h%%:*}
    case "$h" in
      localhost|127.0.0.1) ;;
      *) echo "check: an http:// origin sends the token in clear text; use https:// (http:// is for localhost and 127.0.0.1 only)" >&2; exit 2 ;;
    esac ;;
esac
TOK=${SPIKE_TOKEN:-}
unset SPIKE_TOKEN
if [ -z "$TOK" ]; then echo "check: SPIKE_TOKEN is not set (the site's operator token, in the environment of this one process)" >&2; exit 2; fi
case "$TOK" in
  *[!A-Za-z0-9._~+/=-]*) echo "check: SPIKE_TOKEN holds a character outside A-Za-z0-9._~+/=- ; refused (it goes into a curl config)" >&2; exit 2 ;;
esac
KIND=${CHECK_KIND:-a}
VERS=${OBJECT_CACHE_VERSIONS:-}
case "$VERS" in ""|0|1) ;; *) echo "check: OBJECT_CACHE_VERSIONS is 0 or 1 (or unset: the check reads the site's own setting)" >&2; exit 2 ;; esac
REQ=${VERSIONS_REQUIRED:-}
case "$REQ" in ""|0|1) ;; *) echo "check: VERSIONS_REQUIRED is 0 or 1" >&2; exit 2 ;; esac
case "$KIND" in a|b-dosql) ;; *) echo "check: CHECK_KIND is a or b-dosql" >&2; exit 2 ;; esac
case "${WOO_ACTIVE:-}" in ""|0|1) ;; *) echo "check: WOO_ACTIVE is 0 or 1" >&2; exit 2 ;; esac
T=${SITE_CHECK_TIMEOUT_S:-60}
SETTLE=${SITE_CHECK_SETTLE_S:-2}
# A guest page that answers MISS or EXPIRED on the second read is read again until HIT or this cap (pagefeather#1960): the edge
# cache fill can land a few seconds after the first read. 0 turns the wait off. Whole seconds; the step is 1 or more.
HIT_WAIT=${SITE_CHECK_HIT_WAIT_S:-30}
HIT_STEP=${SITE_CHECK_HIT_STEP_S:-3}
case "$HIT_WAIT" in ""|*[!0-9]*) echo "check: SITE_CHECK_HIT_WAIT_S is a whole number of seconds, 0 or more" >&2; exit 2 ;; esac
case "$HIT_STEP" in ""|*[!0-9]*|0|0[0-9]*) echo "check: SITE_CHECK_HIT_STEP_S is a whole number of seconds, 1 or more" >&2; exit 2 ;; esac
UA=pagefeather-site-check/1
W=$(mktemp -d "${TMPDIR:-/tmp}/pf-sitecheck.XXXXXX") || exit 2
chmod 700 "$W"
trap 'rm -rf "$W"' EXIT
fails=0
# san <text>: printable ASCII only. A reply value is printed through it, so a reply cannot move the cursor or recolor a terminal.
san() { printf '%s' "$1" | LC_ALL=C tr -cd ' -~'; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }
pass() { echo "PASS  $*"; }
warn() { echo "WARN  $*"; }

# fetch op|guest <path>: the status code on stdout; headers in $W/h, body in $W/b. A curl failure is 000.
fetch() {
  local code
  rm -f "$W/h" "$W/b"
  if [ "$1" = op ]; then
    code=$(printf 'header = "x-spike-token: %s"\n' "$TOK" | curl -q -s -K - -m "$T" -A "$UA" -D "$W/h" -o "$W/b" -w '%{http_code}' "$ORIGIN$2") || code=000
  else
    code=$(curl -q -s -m "$T" -A "$UA" -D "$W/h" -o "$W/b" -w '%{http_code}' "$ORIGIN$2") || code=000
  fi
  printf '%s' "$code"
}
# hdr <name>: the last value of a header in $W/h; exit 1 when the header is absent.
hdr() {
  awk -v n="$1" 'BEGIN { n = tolower(n) }
    { i = index($0, ":"); if (i && tolower(substr($0, 1, i - 1)) == n) { v = substr($0, i + 1); sub(/^[ \t]+/, "", v); sub(/[ \t\r]+$/, "", v); found = 1 } }
    END { if (found) print v; exit !found }' "$W/h" 2>/dev/null
}
# why_not_200 <label> <code>: names the redirect host of a 3xx, never follows it.
why_not_200() {
  local loc host
  case "$2" in
    3??) loc=$(hdr location) || loc=""
         host=$(san "$loc" | sed -e 's#^[A-Za-z][A-Za-z0-9+.-]*://##' -e 's#[/?#].*##')
         fail "$1: HTTP $2, a redirect to host [${host:-none}]; the check never follows one with the token (the site's recorded host may differ from its siteurl)" ;;
    000) fail "$1: no answer within ${T}s (a timeout or a connection failure)" ;;
    *) fail "$1: HTTP $2, not 200" ;;
  esac
}

# 1. operator
op_check() { # path
  local code f first
  code=$(fetch op "$1")
  if [ "$code" != 200 ]; then why_not_200 "operator GET $1" "$code"; return; fi
  if ! f=$(hdr x-d1-failures); then fail "operator GET $1: no x-d1-failures header (the answer cannot be judged; fail closed)"; return; fi
  case "$f" in
    ''|*[!0-9]*) fail "operator GET $1: x-d1-failures is [$(san "$f")], not a number"; return ;;
  esac
  if [ "$f" != 0 ]; then
    fail "operator GET $1: x-d1-failures is $f"
    if first=$(hdr x-d1-first-failure); then
      first=$(san "$first")
      if [ -n "${CI:-}${GITHUB_ACTIONS:-}" ]; then
        echo "      first failure: withheld (CI is set; it can hold site data)"
      else
        errno=$(printf '%s' "$first" | sed -n 's/.*errno[ =:]*\([0-9][0-9]*\).*/\1/p' | head -1)
        echo "      first failure${errno:+ (errno $errno)}: $(printf '%s' "$first" | cut -c1-120)"
        echo "      (this can hold site data: do not paste it into docs/results.md or an issue)"
      fi
    fi
    return
  fi
  pass "operator GET $1: x-d1-failures 0"
  if nv=$(hdr x-oc-versions); then [ "$nv" = no-table ] && NO_TABLE=1; fi
}
# 2. guest, twice. MISS or EXPIRED on the second read: read again until HIT or the cap (HIT_WAIT), then judge the last answer.
# HIT, UPDATING, STALE and REVALIDATED are served from the edge cache (a page past its TTL answers UPDATING while it renews): a pass.
# BYPASS, DYNAMIC, an absent header or a non-200 fail at once, with no wait.
guest_check() { # path
  local code st cc up waited=0 step
  code=$(fetch guest "$1")
  if [ "$code" != 200 ]; then why_not_200 "guest GET $1 (first)" "$code"; return; fi
  [ "$SETTLE" = 0 ] || sleep "$SETTLE"
  code=$(fetch guest "$1")
  if [ "$code" != 200 ]; then why_not_200 "guest GET $1 (second)" "$code"; return; fi
  while :; do
    st=$(hdr cf-cache-status) || st=""
    up=$(printf '%s' "$st" | tr a-z A-Z)
    case "$up" in MISS|EXPIRED) ;; *) break ;; esac
    [ "$waited" -lt "$HIT_WAIT" ] || break
    step=$HIT_STEP; [ $((HIT_WAIT - waited)) -ge "$step" ] || step=$((HIT_WAIT - waited))
    sleep "$step"; waited=$((waited + step))
    code=$(fetch guest "$1")
    if [ "$code" != 200 ]; then why_not_200 "guest GET $1 (second, read again after ${waited} s)" "$code"; return; fi
  done
  cc=$(hdr cache-control) || cc=""
  case "$up" in
    HIT|UPDATING|STALE|REVALIDATED)
      pass "guest GET $1: second answer cf-cache-status $up$([ "$up" = HIT ] || echo ' (served from the edge cache)')$([ "$waited" = 0 ] || echo " after $waited s")" ;;
    *) fail "guest GET $1: second answer is not a HIT (cf-cache-status [$(san "${st:-absent}")], cache-control [$(san "${cc:-absent}")]); the page is not edge-cached. Read x-d1-failures as the operator (check 1) for the cause" ;;
  esac
}

NO_TABLE=0
paths="/"
product=""
woo=${WOO_ACTIVE:-}
# The Store API is the one read that says whether WooCommerce is on and names a product (as a guest, no token).
if [ "$woo" != 0 ]; then
  code=$(fetch guest "/wp-json/wc/store/v1/products?per_page=1")
  if [ -z "$woo" ]; then
    case "$code" in
      200) woo=1 ;;
      404) woo=0 ;;
      *) fail "WooCommerce detection: GET /wp-json/wc/store/v1/products answered [$code], neither 200 nor 404; set WOO_ACTIVE=0 or 1 to say which"; woo=0 ;;
    esac
  fi
  if [ "$woo" = 1 ]; then
    if [ "$code" != 200 ]; then
      fail "product page: GET /wp-json/wc/store/v1/products answered [$code] (WooCommerce is on); no product page to check"
    elif pout=$(python3 -I -c 'import json, re, sys
try:
    d = json.load(sys.stdin)
    p = d[0].get("permalink") if isinstance(d, list) and d and isinstance(d[0], dict) else ""
except Exception:
    raise SystemExit(3)
if not isinstance(p, str):
    p = ""
h = re.match(r"^https?://[^/?#]+(.*)\Z", p, re.S)
if h and "?" in h.group(1):
    # query form (plain permalinks): exactly /?product=<slug>, nothing else
    print("Q" + (h.group(1) if re.fullmatch(r"/\?product=[a-z0-9][a-z0-9-]{0,199}", h.group(1)) else ""))
else:
    m = re.match(r"^https?://[^/]+(/[A-Za-z0-9._~%/-]*)?\Z", p)
    print("P" + ((m.group(1) or "") if m else ""))' < "$W/b"); then
      # Only the PATH of the permalink is used: the origin is the one the caller named, never one read from a reply.
      # The first character of the answer is the permalink mode: P path form (pretty permalinks), Q query form (plain permalinks).
      mode=${pout:0:1}; product=${pout:1}
      shop=/shop/
      # Plain mode: the shop page is not /shop/ (a correct 404) but the product archive, a constant path (no site data in it).
      if [ "$mode" = Q ]; then shop="/?post_type=product"; fi
      paths="/ $shop"
      # Site data chose this path, so the operator token goes only to a plain product path (a stricter rule): it starts with /, has
      # no empty segment (//), no . or .. segment, no % and no backslash or control character (the charset above leaves those out),
      # and its first segment does not start with _.
      if [ -z "$product" ] && [ "$mode" = Q ]; then warn "product page: the permalink is a query that is not exactly ?product=<slug> (a-z, 0-9, -); it was not requested"
      elif [ -z "$product" ]; then warn "product page: the store has no product with a usable permalink, so none was checked"
      elif [ "$mode" = Q ]; then
        # The only query form: /?product=<slug>. The slug is checked again here, so the rule does not rest on the python3 step alone.
        slug=${product#"/?product="}
        qbad=0
        [ "$product" = "/?product=$slug" ] || qbad=1
        case "$slug" in ""|-*|*[!a-z0-9-]*) qbad=1 ;; esac
        [ "${#slug}" -le 200 ] || qbad=1
        if [ "$qbad" = 1 ]; then warn "product page: the permalink is a query that is not exactly ?product=<slug> (a-z, 0-9, -); it was not requested"; product=""; fi
      else
        ppbad=0
        [ "${#product}" -le 200 ] || ppbad=1
        case "$product" in /_*) ppbad=1 ;; esac
        case "$product" in *//*) ppbad=1 ;; esac
        case "$product" in */.|*/./*) ppbad=1 ;; esac
        case "$product" in */..|*/../*) ppbad=1 ;; esac
        case "$product" in *%*) ppbad=1 ;; esac
        if [ "$ppbad" = 1 ]; then warn "product page: the permalink path is not a plain product path; it was not requested"; product=""; fi
      fi
      if [ -n "$product" ]; then paths="$paths $product"; fi
    else
      fail "product page: the Store API answer did not parse (fail closed)"
      paths="/ /shop/"
    fi
    if [ "$code" = 200 ]; then
      case "$KIND" in
        a) build_path=/_cron-build; build_field=worker ;;
        b-dosql) build_path=/_build; build_field=build ;;
      esac
      build_status=$(fetch op "$build_path")
      if [ "$build_status" = 200 ] && build=$(python3 -I -c 'import json, re, sys
try:
    build = json.load(sys.stdin).get(sys.argv[1])
    if isinstance(build, str) and re.fullmatch(r"[a-zA-Z0-9._-]+", build):
        print(build)
        sys.exit(0)
except (ValueError, AttributeError):
    pass
sys.exit(1)' "$build_field" < "$W/b"); then
        case "$build" in
          *-wooprimed) pass "WooCommerce OPcache: the deployed build is primed" ;;
          *) fail "WooCommerce OPcache: WooCommerce is active on an unprimed build. Rebuild and deploy with WOO_ACTIVE=1" ;;
        esac
      else
        fail "WooCommerce OPcache: cannot verify the build id from $build_path (HTTP $build_status); check the deployed build and the operator token"
      fi
    fi
  fi
fi
echo "site check $ORIGIN (kind $KIND, WooCommerce $woo)"
for p in $paths; do op_check "$p"; done
for p in $paths; do guest_check "$p"; done

# 3. kind a: the options versions table
if [ "$KIND" = a ]; then
  code=$(fetch op "/_ocversions")
  if [ "$code" != 200 ]; then why_not_200 "could not check the versions table: operator GET /_ocversions" "$code"
  else
    st=$(python3 -I -c 'import json, sys
try:
    d = json.load(sys.stdin)
    assert d.get("ok") is True and isinstance(d.get("table"), bool) and isinstance(d.get("complete"), bool)
except Exception:
    raise SystemExit(3)
f = d.get("objectCacheVersions")
names = [n for n in d.get("triggers") or [] if isinstance(n, str)]
whole = all(any(n.endswith("_v_options_" + k) for n in names) for k in ("ai", "au", "ad"))
old = d["table"] and not d["complete"] and d.get("stale") and whole
t = "X" if not d["table"] and d.get("triggers") else "I" if d.get("inert") else "S" if old else "T" if d["table"] else "F"
print(t + ("T" if d["complete"] else "F") + ("o" if f == "on" else "f" if f == "off" else "u"))' < "$W/b") || st=bad
    case "$st" in
      TT?) pass "/_ocversions: the versions table and its triggers are complete" ;;
      X??) fail "/_ocversions: triggers are there and the versions table is not, so every option write fails (MySQL 1146). Fix now: POST /_ocversions?op=install" ;;
      bad) fail "could not check the versions table: /_ocversions answer did not parse as {ok:true, table, complete} (fail closed)" ;;
      S??) # every trigger is there, some with an old body (#5067): with the flag off nothing reads them
         if [ "$VERS" = 0 ] || { [ -z "$VERS" ] && [ "${st:2:1}" = f ]; }; then warn "/_ocversions: old triggers, not used while the flag is off (POST /_ocversions?op=install makes them again)"
         else fail "/_ocversions: table true, complete false (an old trigger): the object cache empties more often than it must. Fix: POST /_ocversions?op=install"
         fi ;;
      TF?) fail "/_ocversions: table true, complete false (a missing or old trigger, or no version row): the object cache can keep stale options or do nothing. Fix: POST /_ocversions?op=install" ;;
      *) # no table, or the table alone with no row and no trigger (I, #5067): is the flag on? The caller's value wins; else the site's own setting (the third character); no default.
         v=$VERS; vsrc="OBJECT_CACHE_VERSIONS=$VERS (the caller's value)"
         if [ -z "$v" ]; then
           case "$st" in
             ??o) v=1; vsrc="the site has OBJECT_CACHE_VERSIONS on" ;;
             ??f) v=0; vsrc="the site has OBJECT_CACHE_VERSIONS off" ;;
           esac
         fi
         if [ -z "$v" ]; then fail "could not check the versions table: /_ocversions has no table, and the answer does not say whether the site has OBJECT_CACHE_VERSIONS on or off (no objectCacheVersions of on or off); set OBJECT_CACHE_VERSIONS=0 or 1 to say which"
         elif [ "$v" = 0 ]; then pass "/_ocversions: no versions table, $vsrc (options stay per request)"
         elif [ "${st:0:1}" = I ] && [ "$REQ" = 1 ]; then fail "/_ocversions: $vsrc and the versions table has no row and no trigger, so it does nothing; this door installs them itself, so the install failed. Run the update again (after a long transaction on wp_options), or set OBJECT_CACHE_VERSIONS=0 for a provider that cannot make triggers"
         elif [ "${st:0:1}" = I ]; then warn "/_ocversions: $vsrc and the versions table has no row and no trigger, so options stay per request (safe). Finish with POST /_ocversions?op=install"
         elif [ "$NO_TABLE" = 1 ] && [ "$REQ" = 1 ]; then fail "/_ocversions: $vsrc and there is no versions table (the Worker answers x-oc-versions: no-table); this door installs the table itself, so a missing table is a failed or inert install (a provider that cannot make triggers), not a safe state. Set OBJECT_CACHE_VERSIONS=0 and run the update again, or finish with POST /_ocversions?op=install"
         elif [ "$NO_TABLE" = 1 ]; then warn "/_ocversions: $vsrc and there is no versions table; the Worker answers x-oc-versions: no-table, so options stay per request (safe). Set OBJECT_CACHE_VERSIONS=0 to say so"
         else fail "/_ocversions: $vsrc and the table is incomplete (table false); the Worker does not answer x-oc-versions: no-table, so every request reads a missing table and no page is edge-cached. Set OBJECT_CACHE_VERSIONS=0 or install the table (POST /_ocversions?op=install)"
         fi ;;
    esac
  fi
else
  echo "SKIP  /_ocversions: kind $KIND has no versions table"
fi

if [ "$fails" -gt 0 ]; then echo "site check: FAILED ($fails)"; exit 1; fi
echo "site check: passed"
