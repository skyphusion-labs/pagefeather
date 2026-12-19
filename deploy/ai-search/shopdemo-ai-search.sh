#!/bin/bash
# Create, update and read the shopdemo AI Search instance from shopdemo.ai-search.json (CR skyphusion-labs/fleet-chezmoi#2879).
#   shopdemo-ai-search.sh apply | window-open | window-open-chat | window-close | status  [path-to-json]
# It manages ONE instance in ONE account. The instance id, the origin and the account id are constants below, and the
# script stops before any API call when the JSON or the account differs (N6): a copy of the ggc-sh contract would
# otherwise re-point the live store index through the full PUT. The JSON must also keep the demo's safe shape (public
# endpoint off in the file, chat and MCP disabled, cache off); window-open is the only way to turn the endpoint on, and
# window-open-chat (TM-SM1218 A1, N2 amended, N9) is the only way to turn chat on: ONE window, constants below, no argument,
# no flag, no state file. Only the read-back INSIDE window-open-chat accepts chat on; every other read-back refuses it.
# The file also pins the generation model and the AI Gateway id (N10), both checked as constants and read back every time.
# The token is read from SHOPDEMO_AI_SEARCH_TOKEN and goes through the shared retrying helper cf_curl (deploy/lib/cf-api.sh,
# #2078), which sends it to curl as a config on stdin, never in argv, and never prints it. The helper retries 5xx, 429 and
# drops (not a POST on 5xx); it returns the last answer as it is, so a retry never turns a non-200 into a success.
# Every answer must be HTTP 200 with success true or the script exits 1 (SM-13). The one exception is a 404 on the first
# GET of `apply`, which means "create it".
# window-close does not trust the PUT answer or one GET (skyphusion-labs/pagefeather#3113): the GET can lag the PUT for minutes
# and the live endpoint can stay open for seconds. It polls the GET read-back until it agrees, then a stranger POST (no token)
# to the public chat URL AND to the public search URL must each answer 404 (deny by default: any other code is not proof). The wait constants are below and nothing a caller passes changes them. PUT replaces public_endpoint_params and source_params whole, so every write
# sends the whole contract. Field names are from the Cloudflare AI Search API reference (see README.md).
set -euo pipefail

INSTANCE_ID=shopdemo
ORIGIN=https://shopdemo.ggc.sh
PIN_ACCOUNT=fabcb25d9c7eb087110ec474a03e50d2
NAMESPACE=default
# N10: the generation model and the AI Gateway of the instance. The file must say exactly these; every read-back checks them.
AI_MODEL=@cf/meta/llama-3.1-8b-instruct-fp8-fast
GATEWAY_ID=shopdemo-sm1218
# N9: the chat window. 60 requests per 3,600,000 ms (one hour), sliding, and a close-by 15 minutes after the open. Constants:
# no argument, environment value or JSON value changes them.
CHAT_REQUESTS=60
CHAT_PERIOD_MS=3600000
CHAT_CLOSE_MINUTES=15
API=https://api.cloudflare.com/client/v4
# window-close wait (#3113): poll every 15 s for up to 300 s. Constants: no argument, environment value or JSON value changes them.
CLOSE_POLL_S=15
CLOSE_POLL_MAX_S=300

dir=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../lib/cf-api.sh
. "$dir/../lib/cf-api.sh"
cmd=${1:-}
json=${2:-$dir/shopdemo.ai-search.json}

die() { echo "shopdemo-ai-search: $*" >&2; exit 1; }

case "$cmd" in
  apply | window-open | window-open-chat | window-close | status) ;;
  *) echo "usage: $0 apply | window-open | window-open-chat | window-close | status [path-to-json]" >&2; exit 2 ;;
esac

# The account: the constant. CLOUDFLARE_ACCOUNT_ID, when set, must equal it.
if [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] && [ "$CLOUDFLARE_ACCOUNT_ID" != "$PIN_ACCOUNT" ]; then
  die "CLOUDFLARE_ACCOUNT_ID is not the account this script is written for; refusing"
fi
ACCOUNT=$PIN_ACCOUNT
[ -f "$json" ] || die "no such file: $json"

# contract <mode> [enabled]: validate the JSON, and for post, put or putchat print the request body. putchat is the chat
# window body: the file with exactly three leaves changed (enabled, chat disabled, rate_limit).
contract() {
  python3 -I - "$json" "$INSTANCE_ID" "$ORIGIN" "$AI_MODEL" "$GATEWAY_ID" "$CHAT_REQUESTS" "$CHAT_PERIOD_MS" "$@" <<'PY'
import json, sys
path, want_id, origin, ai_model, gateway_id, chat_req, chat_period, mode = sys.argv[1:9]
enabled = sys.argv[9] if len(sys.argv) > 9 else None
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
if d.get("ai_search_model") != ai_model:
    bad("ai_search_model is %r, this script pins %r" % (d.get("ai_search_model"), ai_model))
if d.get("ai_gateway_id") != gateway_id:
    bad("ai_gateway_id is %r, this script pins %r" % (d.get("ai_gateway_id"), gateway_id))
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
if mode == "putchat":
    p["enabled"] = True
    p["chat_completions_endpoint"]["disabled"] = False
    p["rate_limit"] = {"requests": int(chat_req), "period_ms": int(chat_period), "technique": "sliding"}
elif enabled is not None:
    p["enabled"] = (enabled == "true")
if mode in ("put", "putchat"):
    d.pop("id")
print(json.dumps(d))
PY
}

# Everything above and this line run before any API call.
contract check >/dev/null
[ -n "${SHOPDEMO_AI_SEARCH_TOKEN:+SET}" ] || die "SHOPDEMO_AI_SEARCH_TOKEN is required"

T=$(mktemp -d "${TMPDIR:-/tmp}/shopdemo-ai-search.XXXXXX")
# A window-open or window-open-chat that fails after its PUT was sent can leave the endpoint on (N1): say so on every such exit.
put_open=0
# window-close (#3113, review of #3115 B2): set before the FIRST close PUT, cleared only after the live probe proved the endpoint
# closed. Every exit while it is set says the endpoint may still be open, whatever path ended the run. The line does NOT read $?:
# when bash dies of a signal (TERM, HUP) it runs this trap with the status of the last finished command, which is 0, so a test
# of the status is silent on the likeliest way a long close is cut short (review of #3115, B2). put_open and close_open are
# set only while the outcome is unproven and cleared on every proven path, so a flag still set at exit is the whole test.
close_open=0
finish() {
  if [ "$put_open" = 1 ]; then
    echo "shopdemo-ai-search: the endpoint can be ON: run window-close, then status" >&2
  fi
  if [ "$close_open" = 1 ]; then
    echo "shopdemo-ai-search: the endpoint may still be OPEN (the close was not proven): check the endpoint by hand now, then run window-close again" >&2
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

# nap <seconds>: the one place the script sleeps. The offline test puts a fake sleep first on PATH; there is no flag or variable.
# A sleep that fails (not on PATH, killed, a bad build) stops the script with exit 1 (#3117): `set -e` is off inside a function that
# runs as an `if` condition (poll_closed, probe_closed), so without this the loops would go on with no wait while the output
# counts seconds that never passed. On the close path the exit trap then warns that the endpoint may still be OPEN.
nap() { sleep "$1" || { echo "shopdemo-ai-search: sleep failed (exit $?): the wait cannot be kept, so the script stops here" >&2; exit 1; }; }

# poll_closed: GET the instance until the read-back agrees with a closed window (enabled false, chat off, 60 per 60000 ms, and
# the rest of report). 0 = agrees (the read-back is in $T/rep). 1 = it never agreed within CLOSE_POLL_MAX_S (the last reason is
# in $T/why). A GET that fails, or an answer that is not HTTP 200 with success true, counts as "does not agree yet".
poll_closed() {
  local waited=0
  while :; do
    call GET "$url"
    if [ "$CODE" != 200 ] || ! success; then
      echo "read-back GET: HTTP $CODE, not a usable answer" > "$T/why"
    elif report false "" > "$T/rep" 2> "$T/why"; then
      return 0
    fi
    if [ "$waited" -ge "$CLOSE_POLL_MAX_S" ]; then return 1; fi
    echo "window-close: the read-back does not agree yet; waiting ${CLOSE_POLL_S}s (${waited}s of ${CLOSE_POLL_MAX_S}s)" >&2
    nap "$CLOSE_POLL_S"
    waited=$((waited + CLOSE_POLL_S))
  done
}

# probe_closed <path> <label>: a stranger POST (no token) to the public URL of one endpoint, retried the same way. The caller probes
# /chat/completions and /search: after a search-only window chat was never on, so a chat probe alone cannot go red (#3116). DENY BY DEFAULT: only HTTP 404, the
# measured answer of a closed endpoint (#3113, code 60004), is proof. Every other code (200, 000, 5xx, 429, 3xx, 403 ...) is
# "not proven closed": keep waiting until the deadline, then fail. The endpoint id comes from the read-back and
# must look like an id before it goes into a URL. An open endpoint answers this probe, so the body is one short message.
probe_closed() {
  local path=$1 label=$2 epid waited=0 pc
  epid=$(python3 -I -c 'import json,re,sys
try:
    v = (json.load(open(sys.argv[1])).get("result") or {}).get("public_endpoint_id")
except Exception:
    v = None
print(v if isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9-]{1,64}", v) else "")' "$T/resp")
  if [ -z "$epid" ]; then echo "no usable public_endpoint_id in the read-back: the live endpoint cannot be probed" > "$T/why"; return 1; fi
  while :; do
    pc=$(curl -q -s -m 20 -X POST -H 'Content-Type: application/json' --data '{"messages":[{"role":"user","content":"ping"}]}' -o /dev/null -w '%{http_code}' "https://$epid.search.ai.cloudflare.com$path" </dev/null) || pc=000
    case "$pc" in
      000) echo "the live probe did not complete (the $label URL)" > "$T/why" ;;
      200) echo "a stranger POST to the public $label URL answered HTTP 200" > "$T/why" ;;
      404) echo "live probe: a stranger POST to the public $label URL answered HTTP 404 (closed)"; return 0 ;;
      *) echo "the live probe answered HTTP '$pc' (the $label URL), which is not the 404 of a closed endpoint" > "$T/why" ;;
    esac
    if [ "$waited" -ge "$CLOSE_POLL_MAX_S" ]; then return 1; fi
    echo "window-close: the live endpoint is not closed yet; waiting ${CLOSE_POLL_S}s (${waited}s of ${CLOSE_POLL_MAX_S}s)" >&2
    nap "$CLOSE_POLL_S"
    waited=$((waited + CLOSE_POLL_S))
  done
}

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

# report [want enabled] [chat]: print the states from the saved answer. Exit 1 when it is not this instance, when MCP is not
# off, when the cache is on, when the model or the gateway is not the pinned one, when enabled is not the wanted value, or
# when the rate limit is not the expected one. The normal profile also needs chat off and the search limit (60 per 60000 ms
# sliding). The "chat" profile, used ONLY by window-open-chat, instead needs chat on, enabled true and the chat limit (N9).
report() {
  python3 -I - "$T/resp" "$INSTANCE_ID" "${1:-}" "${2:-}" "$AI_MODEL" "$GATEWAY_ID" "$CHAT_REQUESTS" "$CHAT_PERIOD_MS" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])).get("result") or {}
want_id, want, profile, ai_model, gateway_id, chat_req, chat_period = sys.argv[2:9]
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
print("ai_search_model:", r.get("ai_search_model"))
print("ai_gateway_id:", r.get("ai_gateway_id"))
print("status:", r.get("status"))
print("modified_at:", r.get("modified_at"))
print("public_endpoint_id:", r.get("public_endpoint_id"))
bad = []
if r.get("id") != want_id:
    bad.append("the answer is for instance %r" % r.get("id"))
if profile == "chat":
    if state("chat_completions_endpoint") != "on":
        bad.append("chat is not on")
    if p.get("enabled") is not True:
        bad.append("enabled is %s, chat window wants true" % p.get("enabled"))
    if rl != {"requests": int(chat_req), "period_ms": int(chat_period), "technique": "sliding"}:
        bad.append("rate_limit is not the chat window limit")
else:
    if state("chat_completions_endpoint") != "off":
        bad.append("chat is not off")
    if rl != {"requests": 60, "period_ms": 60000, "technique": "sliding"}:
        bad.append("rate_limit is not 60 per 60000 ms sliding")
if state("mcp") != "off":
    bad.append("mcp is not off")
if r.get("cache") is not False:
    bad.append("cache is not off")
if r.get("ai_search_model") != ai_model:
    bad.append("ai_search_model is %r, wanted %r" % (r.get("ai_search_model"), ai_model))
if r.get("ai_gateway_id") != gateway_id:
    bad.append("ai_gateway_id is %r, wanted %r" % (r.get("ai_gateway_id"), gateway_id))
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
  window-open | window-open-chat | window-close)
    want=true
    [ "$cmd" = window-close ] && want=false
    profile=""
    mins=120
    if [ "$cmd" = window-open-chat ]; then
      contract putchat > "$T/body"
      profile=chat
      mins=$CHAT_CLOSE_MINUTES
    else
      contract put "$want" > "$T/body"
    fi
    closeby=$(python3 -I -c 'import datetime, sys; print((datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=int(sys.argv[1]))).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$mins")
    [ "$want" = true ] && put_open=1
    if [ "$cmd" = window-close ]; then close_open=1; fi
    call PUT "$url" "$T/body"
    need200 "$cmd"
    if [ "$cmd" = window-close ]; then
      # #3113: the PUT answer is not proof, and one GET is not proof. Wait for the GET to agree; if it never does, PUT once more.
      if ! poll_closed; then
        echo "shopdemo-ai-search: WARNING the GET read-back did not agree with the close within ${CLOSE_POLL_MAX_S}s; sending the close PUT once more" >&2
        call PUT "$url" "$T/body"
        need200 "window-close (second PUT)"
        if ! poll_closed; then
          cat "$T/why" >&2
          echo "shopdemo-ai-search: WARNING the window may still be OPEN: the GET read-back never agreed after two close PUTs and ${CLOSE_POLL_MAX_S}s of waiting each. Check the endpoint by hand now." >&2
          exit 1
        fi
        echo "shopdemo-ai-search: WARNING the close needed a second PUT" >&2
      fi
      echo "$cmd: read-back"
      cat "$T/rep"
      if ! probe_closed /chat/completions chat || ! probe_closed /search search; then
        cat "$T/why" >&2
        echo "shopdemo-ai-search: WARNING the stored config says closed but the LIVE endpoint is not proven closed. Do not trust the close: check the endpoint by hand now." >&2
        exit 1
      fi
      put_open=0
      close_open=0
    else
      call GET "$url"
      need200 "$cmd read-back"
      echo "$cmd: read-back"
      report "$want" "$profile"
    fi
    if [ "$want" = true ]; then
      echo "close by: $closeby ($mins minutes; run window-close at or before this time)"
      put_open=0
    else
      put_open=0
    fi
    ;;
esac
