#!/bin/bash
# The AI Gateway of the shopdemo AI Search instance and its ONE policy, as code (TM-SM1218 amendment A1, N8 path G, N10;
# change request skyphusion-labs/fleet-chezmoi#2879, amendment A1).
#   shopdemo-ai-gateway.sh gateways | apply | status | usage | teardown  [path-to-json]
#     gateways  read every AI Gateway of the test account (N10 pre-window read), and the provider keys of each.
#     apply     create the gateway and its one policy if absent, then read both back.
#     status    read the gateway and its policies back; exit 1 unless they are exactly what this script writes.
#     usage     read the policy usage (result.total_requests and result.total_cost). Three states: total_requests 0 prints
#               cap_effective: NOT MEASURED and exits 3; requests and zero cost prints cap_effective: NO (the cap is blind) and
#               exits 0; requests and cost above zero prints cap_effective: yes and exits 0.
#     teardown  delete the policy and the gateway, then read back 404 (base N7, SM-20).
# The policy, one only: allow the pinned model for everyone, capped at $2 a day. AI Gateway answers 403 to a request that
# matches no policy once one policy exists, so every other model is refused; the one policy's resource is the pinned model.
# Limits (docs "AI Gateway > Policies", Limitations): the cost is an estimate; concurrent requests can pass the cap by a
# little; a change takes up to 15 minutes to apply; if policies or spend cannot be evaluated, traffic is ALLOWED (fails open).
# Account, gateway id, model, policy and cap are constants below. The JSON must agree with the model and the gateway id,
# and nothing is called before that check. The token is read from SHOPDEMO_AI_GATEWAY_TOKEN (its own token: AI Gateway
# Read and Edit on the test account), goes through cf_curl (stdin config, never argv) and is never printed. Every answer
# must be HTTP 200 with success true or the script exits 1 (SM-13); the 404 reads that mean "absent" are named below.
# Field names: Cloudflare API reference, AI Gateway create / delete gateway and policies create (see README.md).
set -euo pipefail

TEST_ACCOUNT=32ce15b8adb82f5a85b67d6c46b28177
GATEWAY_ID=shopdemo-sm1218
AI_MODEL=@cf/meta/llama-3.1-8b-instruct-fp8-fast
POLICY_PROVIDER=workers-ai
POLICY_MODEL="$POLICY_PROVIDER/$AI_MODEL"
POLICY_NAME=shopdemo-only-pinned-model-2usd-day
POLICY_ACTOR=company:all
CAP_USD=2
CAP_PERIOD=daily
CAP_TECHNIQUE=named-interval
API=https://api.cloudflare.com/client/v4

dir=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../lib/cf-api.sh
. "$dir/../../lib/cf-api.sh"
cmd=${1:-}
json=${2:-$dir/shopdemo.ai-search.json}

die() { echo "shopdemo-ai-gateway: $*" >&2; exit 1; }

case "$cmd" in
  gateways | apply | status | usage | teardown) ;;
  *) echo "usage: $0 gateways | apply | status | usage | teardown [path-to-json]" >&2; exit 2 ;;
esac

if [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] && [ "$CLOUDFLARE_ACCOUNT_ID" != "$TEST_ACCOUNT" ]; then
  die "CLOUDFLARE_ACCOUNT_ID is not the test account this script is written for; refusing"
fi
ACCOUNT=$TEST_ACCOUNT
[ -f "$json" ] || die "no such file: $json"

# The instance file must pin the same model and gateway as this script: one contract, two writers.
python3 -I - "$json" "$GATEWAY_ID" "$AI_MODEL" <<'PY' || exit 1
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except (OSError, ValueError) as e:
    sys.exit("shopdemo-ai-gateway: cannot read the JSON: %s" % e)
if d.get("ai_gateway_id") != sys.argv[2]:
    sys.exit("shopdemo-ai-gateway: JSON refused: ai_gateway_id is %r, this script manages %r only" % (d.get("ai_gateway_id"), sys.argv[2]))
if d.get("ai_search_model") != sys.argv[3]:
    sys.exit("shopdemo-ai-gateway: JSON refused: ai_search_model is %r, this script pins %r" % (d.get("ai_search_model"), sys.argv[3]))
PY
[ -n "${SHOPDEMO_AI_GATEWAY_TOKEN:+SET}" ] || die "SHOPDEMO_AI_GATEWAY_TOKEN is required"

T=$(mktemp -d "${TMPDIR:-/tmp}/shopdemo-ai-gateway.XXXXXX")
trap 'rm -rf "$T"' EXIT
gw="$API/accounts/$ACCOUNT/ai-gateway/gateways"
gwurl="$gw/$GATEWAY_ID"
pol="$gwurl/policies"
CODE=000

# call <method> <url> [body file]: the response body is $T/resp, the HTTP code is $CODE.
call() {
  local m=$1 u=$2 b=${3:-}
  local -a extra=()
  if [ -n "$b" ]; then extra=(--data-binary "@$b"); fi
  : > "$T/resp"
  CODE=$(CF_CURL_TOKEN=$SHOPDEMO_AI_GATEWAY_TOKEN cf_curl -s -m 60 -X "$m" -H 'Content-Type: application/json' -o "$T/resp" -w '%{http_code}' ${extra[@]+"${extra[@]}"} "$u") || CODE=000
}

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

# verify_gateway: the saved answer is the gateway this script manages, with the settings it writes.
verify_gateway() {
  python3 -I - "$T/resp" "$GATEWAY_ID" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])).get("result") or {}
print("gateway:", r.get("id"))
print("collect_logs:", r.get("collect_logs"))
print("cache_ttl:", r.get("cache_ttl"))
print("authentication:", r.get("authentication"))
print("modified_at:", r.get("modified_at"))
bad = []
if r.get("id") != sys.argv[2]:
    bad.append("the answer is for gateway %r" % r.get("id"))
if r.get("authentication") is not True:
    bad.append("authentication is %r (the gateway must have authentication on)" % r.get("authentication"))
if r.get("cache_ttl") not in (None, 0):
    bad.append("cache_ttl is %r (a cached answer skips the spend cap)" % r.get("cache_ttl"))
if bad:
    sys.exit("shopdemo-ai-gateway: read-back refused: " + "; ".join(bad))
PY
}

# verify_policies: the saved answer lists exactly ONE policy and it is exactly the one this script writes.
verify_policies() {
  python3 -I - "$T/resp" "$POLICY_NAME" "$POLICY_ACTOR" "$POLICY_PROVIDER" "$POLICY_MODEL" "$CAP_USD" "$CAP_PERIOD" "$CAP_TECHNIQUE" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
name, actor, provider, model, usd, period, tech = sys.argv[2:9]
rows = d.get("result")
if not isinstance(rows, list):
    sys.exit("shopdemo-ai-gateway: read-back refused: the policy list is not a list")
info = d.get("result_info") or {}
if isinstance(info.get("total_count"), int) and info["total_count"] != len(rows):
    sys.exit("shopdemo-ai-gateway: read-back refused: the policy list is truncated (%d of %d)" % (len(rows), info["total_count"]))
print("policies:", len(rows))
bad = []
if len(rows) != 1:
    bad.append("the gateway has %d policies, exactly 1 is required" % len(rows))
else:
    p = rows[0]
    a = p.get("action") or {}
    res = p.get("resource") or {}
    print("policy:", p.get("id"), p.get("name"))
    print("policy_enabled:", p.get("enabled"))
    print("policy_resource: providers=%s models=%s" % (res.get("providers"), res.get("models")))
    print("policy_action: %s %s USD %s %s" % (a.get("type"), a.get("amount"), a.get("period"), a.get("technique")))
    if p.get("name") != name: bad.append("policy name is %r" % p.get("name"))
    if p.get("actor") != actor: bad.append("policy actor is %r" % p.get("actor"))
    if p.get("condition") != "true": bad.append("policy condition is %r" % p.get("condition"))
    if p.get("enabled") is not True: bad.append("policy is not enabled")
    if res.get("models") != [model] or res.get("providers") != [provider]:
        bad.append("policy resource is not exactly the pinned model")
    if a.get("type") != "limit": bad.append("policy action is %r, not limit" % a.get("type"))
    if a.get("amount") != float(usd) and a.get("amount") != int(usd): bad.append("policy cap is %r USD, not %s" % (a.get("amount"), usd))
    if a.get("period") != period: bad.append("policy period is %r" % a.get("period"))
    if a.get("technique") != tech: bad.append("policy technique is %r" % a.get("technique"))
    extra = [k for k in a if k not in ("type", "amount", "period", "technique", "alerts", "window") and a.get(k)]
    if extra or a.get("window"): bad.append("policy action has other settings: %s" % ",".join(sorted(extra + (["window"] if a.get("window") else []))))
if bad:
    sys.exit("shopdemo-ai-gateway: read-back refused: " + "; ".join(bad))
PY
}

read_back() {
  call GET "$gwurl"
  need200 "gateway read-back"
  verify_gateway
  call GET "$pol"
  need200 "policy read-back"
  verify_policies
}

case "$cmd" in
  gateways)
    call GET "$gw"
    need200 "gateways"
    python3 -I - "$T/resp" > "$T/ids" <<'PY'
import json, re, sys
d = json.load(open(sys.argv[1]))
rows = d.get("result")
if not isinstance(rows, list):
    sys.exit("shopdemo-ai-gateway: the gateway list is not a list")
info = d.get("result_info") or {}
if isinstance(info.get("total_count"), int) and info["total_count"] != len(rows):
    sys.exit("shopdemo-ai-gateway: the gateway list is truncated (%d of %d); not a complete read" % (len(rows), info["total_count"]))
for g in rows:
    gid = str(g.get("id"))
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", gid):
        sys.exit("shopdemo-ai-gateway: a gateway id is not a plain id: %r" % gid)
    print(gid, g.get("is_default"), g.get("created_at"))
PY
    echo "gateways on the account: $(grep -c . "$T/ids")"
    while read -r gid isdef created; do
      echo "gateway: $gid is_default=$isdef created_at=$created"
      call GET "$gw/$gid/provider_configs"
      need200 "provider keys of $gid"
      echo "provider keys of $gid: $(python3 -I -c 'import json,sys
r=json.load(open(sys.argv[1])).get("result")
print(len(r) if isinstance(r, list) else "unreadable")' "$T/resp")"
    done < "$T/ids"
    ;;
  status)
    read_back
    ;;
  usage)
    call GET "$pol"
    need200 "get policies"
    pid=$(python3 -I -c 'import json,re,sys
r=json.load(open(sys.argv[1])).get("result")
if not isinstance(r, list) or len(r) != 1 or not re.fullmatch(r"[0-9a-zA-Z-]{8,64}", str(r[0].get("id"))):
    sys.exit("shopdemo-ai-gateway: usage needs exactly one policy with a plain id")
print(r[0]["id"])' "$T/resp") || exit 1
    call GET "$pol/$pid/usage"
    need200 "policy usage"
    python3 -I - "$T/resp" <<'PYU'
import json, sys
r = json.load(open(sys.argv[1])).get("result")
if not isinstance(r, dict) or not isinstance(r.get("total_requests"), (int, float)) or not isinstance(r.get("total_cost"), (int, float)):
    sys.exit("shopdemo-ai-gateway: the usage answer has no numeric result.total_requests and result.total_cost")
print("total_requests:", r["total_requests"])
print("total_cost:", r["total_cost"])
if r["total_requests"] == 0:
    print("cap_effective: NOT MEASURED (no request counted yet; run it after probe 1)")
    sys.exit(3)
if r["total_cost"] == 0:
    print("cap_effective: NO (requests counted, cost zero: the model has no known price, the cap is blind; the N9 limits are the only bound)")
else:
    print("cap_effective: yes")
PYU
    ;;
  apply)
    call GET "$gwurl"
    if [ "$CODE" = 404 ]; then
      printf '{"id":"%s","cache_invalidate_on_update":false,"cache_ttl":null,"collect_logs":true,"rate_limiting_interval":null,"rate_limiting_limit":null,"authentication":true}\n' "$GATEWAY_ID" > "$T/gwbody"
      call POST "$gw" "$T/gwbody"
      need200 "create gateway"
      echo "created gateway $GATEWAY_ID"
    else
      need200 "get gateway"
      echo "gateway $GATEWAY_ID exists"
    fi
    call GET "$pol"
    need200 "get policies"
    n=$(python3 -I -c 'import json,sys
r=json.load(open(sys.argv[1])).get("result")
print(len(r) if isinstance(r, list) else -1)' "$T/resp")
    if [ "$n" = 0 ]; then
      printf '{"name":"%s","actor":"%s","condition":"true","enabled":true,"resource":{"providers":["%s"],"models":["%s"]},"action":{"type":"limit","amount":%s,"technique":"%s","period":"%s"}}\n' \
        "$POLICY_NAME" "$POLICY_ACTOR" "$POLICY_PROVIDER" "$POLICY_MODEL" "$CAP_USD" "$CAP_TECHNIQUE" "$CAP_PERIOD" > "$T/polbody"
      call POST "$pol" "$T/polbody"
      need200 "create policy"
      echo "created policy $POLICY_NAME"
    else
      echo "the gateway already has $n policy(ies); not writing another" >&2
    fi
    read_back
    echo "the policy can take up to 15 minutes to apply: do not open the chat window before that"
    ;;
  teardown)
    call GET "$gwurl"
    if [ "$CODE" = 404 ]; then
      echo "gateway $GATEWAY_ID is already absent (404)"
      exit 0
    fi
    need200 "get gateway"
    call GET "$pol"
    need200 "get policies"
    python3 -I - "$T/resp" > "$T/pids" <<'PY'
import json, re, sys
rows = json.load(open(sys.argv[1])).get("result")
if not isinstance(rows, list):
    sys.exit("shopdemo-ai-gateway: the policy list is not a list")
for p in rows:
    pid = str(p.get("id"))
    if not re.fullmatch(r"[0-9a-zA-Z-]{8,64}", pid):
        sys.exit("shopdemo-ai-gateway: a policy id is not a plain id: %r" % pid)
    print(pid)
PY
    while read -r pid; do
      [ -n "$pid" ] || continue
      call DELETE "$pol/$pid"
      need200 "delete policy $pid"
      echo "deleted policy $pid"
    done < "$T/pids"
    call GET "$pol"
    need200 "policy read-back"
    left=$(python3 -I -c 'import json,sys
r=json.load(open(sys.argv[1])).get("result")
print(len(r) if isinstance(r, list) else -1)' "$T/resp")
    [ "$left" = 0 ] || die "teardown: $left policy(ies) remain after the delete"
    call DELETE "$gwurl"
    need200 "delete gateway"
    call GET "$gwurl"
    [ "$CODE" = 404 ] || die "teardown: the gateway read-back is HTTP $CODE, wanted 404"
    echo "gateway $GATEWAY_ID deleted: read-back 404"
    ;;
esac
