#!/bin/bash
# Create, update and read the shopdemo AI Search instance from shopdemo.ai-search.json (CR skyphusion-labs/fleet-chezmoi#2879).
#   shopdemo-ai-search.sh apply | window-open | window-close | status  [path-to-json]
# It manages ONE instance in ONE account. The instance id, the origin and the account id are constants below, and the
# script stops before any API call when the JSON or the account differs (N6): a copy of the ggc-sh contract would
# otherwise re-point the live store index through the full PUT. The JSON must also keep the demo's safe shape (public
# endpoint off in the file, chat and MCP disabled, cache off); window-open is the only way to turn the endpoint on.
# The token is read from SHOPDEMO_AI_SEARCH_TOKEN and goes through the shared retrying helper cf_curl (deploy/lib/cf-api.sh,
# #2078), which sends it to curl as a config on stdin, never in argv, and never prints it. The helper retries 5xx, 429 and
# drops (not a POST on 5xx); it returns the last answer as it is, so a retry never turns a non-200 into a success.
# Every answer must be HTTP 200 with success true or the script exits 1 (SM-13). The one exception is a 404 on the first
# GET of `apply`, which means "create it". PUT replaces public_endpoint_params and source_params whole, so every write
# sends the whole contract. Field names are from the Cloudflare AI Search API reference (see README.md).
set -euo pipefail

INSTANCE_ID=shopdemo
ORIGIN=https://shopdemo-sm1218.pftest-75dlo.site
TEST_ACCOUNT=32ce15b8adb82f5a85b67d6c46b28177
NAMESPACE=default
API=https://api.cloudflare.com/client/v4

dir=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../lib/cf-api.sh
. "$dir/../../lib/cf-api.sh"
cmd=${1:-}
json=${2:-$dir/shopdemo.ai-search.json}

die() { echo "shopdemo-ai-search: $*" >&2; exit 1; }

case "$cmd" in
  apply | window-open | window-close | status) ;;
  *) echo "usage: $0 apply | window-open | window-close | status [path-to-json]" >&2; exit 2 ;;
esac

# The account: the constant. CLOUDFLARE_ACCOUNT_ID, when set, must equal it.
if [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] && [ "$CLOUDFLARE_ACCOUNT_ID" != "$TEST_ACCOUNT" ]; then
  die "CLOUDFLARE_ACCOUNT_ID is not the test account this script is written for; refusing"
fi
ACCOUNT=$TEST_ACCOUNT
[ -f "$json" ] || die "no such file: $json"

# contract <mode> [enabled]: validate the JSON, and for post or put print the request body.
contract() {
  python3 -I - "$json" "$INSTANCE_ID" "$ORIGIN" "$@" <<'PY'
import json, sys
path, want_id, origin, mode = sys.argv[1:5]
enabled = sys.argv[5] if len(sys.argv) > 5 else None
try:
    d = json.load(open(path))
except (OSError, ValueError) as e:
    sys.exit("shopdemo-ai-search: cannot read the JSON: %s" % e)
def bad(msg):
    sys.exit("shopdemo-ai-search: JSON refused: " + msg)
if d.get("id") != want_id:
    bad("id is %r, this script manages %r only" % (d.get("id"), want_id))
if d.get("source") != origin:
    bad("source is %r, this script manages %r only" % (d.get("source"), origin))
if d.get("type") != "web-crawler":
    bad("type must be web-crawler")
if d.get("cache") is not False:
    bad("cache must be false")
if d.get("rewrite_query") is not False:
    bad("rewrite_query must be false")
p = d.get("public_endpoint_params")
if not isinstance(p, dict):
    bad("public_endpoint_params is missing")
if p.get("enabled") is not False:
    bad("public_endpoint_params.enabled must be false in the file (window-open turns it on)")
if p.get("authorized_hosts") != [origin]:
    bad("authorized_hosts must be exactly the demo origin")
if (p.get("chat_completions_endpoint") or {}).get("disabled") is not True:
    bad("chat_completions_endpoint.disabled must be true")
if (p.get("mcp") or {}).get("disabled") is not True:
    bad("mcp.disabled must be true")
if (p.get("search_endpoint") or {}).get("disabled") is not False:
    bad("search_endpoint.disabled must be false")
do = ((d.get("source_params") or {}).get("web_crawler") or {}).get("discover_options") or {}
if do.get("include_external_links") is not False or do.get("include_subdomains") is not False:
    bad("discover_options.include_external_links and include_subdomains must be false")
if p.get("rate_limit") != {"requests": 60, "period_ms": 60000, "technique": "sliding"}:
    bad("rate_limit must be 60 per 60000 ms sliding")
if {"field_name": "stock_quantity", "data_type": "number"} not in (d.get("custom_metadata") or []):
    bad("custom_metadata must hold stock_quantity as number")
if mode == "check":
    sys.exit(0)
if enabled is not None:
    p["enabled"] = (enabled == "true")
if mode == "put":
    d.pop("id")
print(json.dumps(d))
PY
}

# Everything above and this line run before any API call.
contract check >/dev/null
[ -n "${SHOPDEMO_AI_SEARCH_TOKEN:+SET}" ] || die "SHOPDEMO_AI_SEARCH_TOKEN is required"

T=$(mktemp -d "${TMPDIR:-/tmp}/shopdemo-ai-search.XXXXXX")
# A window-open that fails after its PUT was sent can leave the endpoint on (N1): say so on every such exit.
put_open=0
finish() {
  local rc=$?
  if [ "$put_open" = 1 ] && [ "$rc" -ne 0 ]; then
    echo "shopdemo-ai-search: the endpoint can be ON: run window-close, then status" >&2
  fi
  rm -rf "$T"
}
trap finish EXIT
base="$API/accounts/$ACCOUNT/ai-search/namespaces/$NAMESPACE/instances"
url="$base/$INSTANCE_ID"
CODE=000

# call <method> <url> [body file]: the response body is $T/resp, the HTTP code is $CODE.
call() {
  local m=$1 u=$2 b=${3:-}
  local -a extra=()
  if [ -n "$b" ]; then extra=(--data-binary "@$b"); fi
  : > "$T/resp"
  CODE=$(CF_CURL_TOKEN=$SHOPDEMO_AI_SEARCH_TOKEN cf_curl -s -m 60 -X "$m" -H 'Content-Type: application/json' -o "$T/resp" -w '%{http_code}' ${extra[@]+"${extra[@]}"} "$u") || CODE=000
}

# success: does the saved answer carry success true?
success() { python3 -I -c 'import json,sys
try:
    sys.exit(0 if json.load(open(sys.argv[1])).get("success") is True else 1)
except Exception:
    sys.exit(1)' "$T/resp"; }

# need200 <step>: anything but HTTP 200 with success true stops the script (SM-13).
need200() {
  if [ "$CODE" = 200 ] && success; then return 0; fi
  echo "$1: HTTP $CODE" >&2
  python3 -I -c 'import json,sys
try:
    for e in (json.load(open(sys.argv[1])).get("errors") or [])[:5]:
        print("error", e.get("code"), str(e.get("message"))[:200], file=sys.stderr)
except Exception:
    print("error: the answer is not JSON", file=sys.stderr)' "$T/resp"
  exit 1
}

# report [want enabled]: print the states from the saved answer; exit 1 when it is not this instance, when chat or MCP is
# not disabled, or when enabled is not the wanted value.
report() {
  python3 -I - "$T/resp" "$INSTANCE_ID" "${1:-}" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])).get("result") or {}
want_id, want = sys.argv[2], sys.argv[3]
p = r.get("public_endpoint_params") or {}
def state(block):
    v = (p.get(block) or {}).get("disabled")
    return "off" if v is True else ("on" if v is False else "unknown")
rl = p.get("rate_limit") or {}
print("instance:", r.get("id"))
print("enabled:", p.get("enabled"))
print("search:", state("search_endpoint"))
print("chat:", state("chat_completions_endpoint"))
print("mcp:", state("mcp"))
print("rate_limit: %s per %s ms %s" % (rl.get("requests"), rl.get("period_ms"), rl.get("technique")))
print("cache:", r.get("cache"))
print("status:", r.get("status"))
print("modified_at:", r.get("modified_at"))
print("public_endpoint_id:", r.get("public_endpoint_id"))
bad = []
if r.get("id") != want_id:
    bad.append("the answer is for instance %r" % r.get("id"))
if state("chat_completions_endpoint") != "off":
    bad.append("chat is not off")
if state("mcp") != "off":
    bad.append("mcp is not off")
if want and str(p.get("enabled")).lower() != want:
    bad.append("enabled is %s, wanted %s" % (p.get("enabled"), want))
if bad:
    sys.exit("shopdemo-ai-search: read-back refused: " + "; ".join(bad))
PY
}

case "$cmd" in
  status)
    call GET "$url"
    need200 "status"
    report
    ;;
  apply)
    call GET "$url"
    if [ "$CODE" = 404 ]; then
      contract post > "$T/body"
      call POST "$base" "$T/body"
      need200 "create"
      echo "created $INSTANCE_ID"
    else
      need200 "get"
      # The instance we are about to overwrite must be this one: its source is the demo origin.
      python3 -I - "$T/resp" "$INSTANCE_ID" "$ORIGIN" <<'CHK' || die "the existing instance is not the demo instance; refusing to update it"
import json, sys
r = json.load(open(sys.argv[1])).get("result") or {}
sys.exit(0 if r.get("id") == sys.argv[2] and r.get("source") == sys.argv[3] else 1)
CHK
      contract put > "$T/body"
      call PUT "$url" "$T/body"
      need200 "update"
      echo "updated $INSTANCE_ID"
    fi
    report
    ;;
  window-open | window-close)
    want=true
    [ "$cmd" = window-close ] && want=false
    contract put "$want" > "$T/body"
    closeby=$(python3 -I -c 'import datetime; print((datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"))')
    [ "$want" = true ] && put_open=1
    call PUT "$url" "$T/body"
    need200 "$cmd"
    call GET "$url"
    need200 "$cmd read-back"
    echo "$cmd: read-back"
    report "$want"
    if [ "$want" = true ]; then
      echo "close by: $closeby (2 hours; run window-close at or before this time)"
    else
      put_open=0
    fi
    ;;
esac
