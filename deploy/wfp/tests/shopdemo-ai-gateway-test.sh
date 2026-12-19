#!/bin/bash
# deploy/ai-search/shopdemo-ai-gateway.sh against a fake curl (TM-SM1218 A1, N8 path G, N10; CR fleet-chezmoi#2879 A1).
# The fake keeps one gateway list and the policies in files and logs every call, so a case can prove "no call was made".
# Red cases: a wrong account, a JSON that pins another model or gateway, a missing token, an answer that is not HTTP 200 with
# success true, and a read-back that differs from what the script writes (another model, another cap, another period, a
# second policy, no policy, a disabled policy, a cached gateway, another gateway id, a truncated list), a teardown whose
# delete did not take. Green cases prove the fake can answer, so a red case is not red for the wrong reason.
#   deploy/wfp/tests/shopdemo-ai-gateway-test.sh
# Needs bash and python3. No network, no credential.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
SCRIPT=${SHOPDEMO_GW_SCRIPT:-$ROOT/deploy/ai-search/shopdemo-ai-gateway.sh}
JSON=${SHOPDEMO_JSON:-$ROOT/deploy/ai-search/shopdemo.ai-search.json}
T=$(mktemp -d "${TMPDIR:-/tmp}/shopdemo-ai-gateway-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
fails=0
# SHOPDEMO_FAILFAST=1 (the mutation run sets it for a mutant): stop at the first FAIL. A mutant is killed by one red case, so the
# rest of the suite is cost without information; a run of the original never sets it and still runs every case.
ok() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got [$2], want [$3]"; fails=$((fails+1)); if [ -n "${SHOPDEMO_FAILFAST:-}" ]; then exit 1; fi; fi; }
TOK="tokGW1218test${RANDOM}${RANDOM}"
ACCT=fabcb25d9c7eb087110ec474a03e50d2

mkdir -p "$T/bin"
cat > "$T/bin/curl" <<'SH'
#!/bin/sh
exec python3 -I "$FAKE_PY" "$@"
SH
chmod +x "$T/bin/curl"
cat > "$T/fake.py" <<'PY'
import json, os, re, sys
d = os.environ["FAKE_DIR"]
a = sys.argv[1:]
method, out, body, url = "GET", None, None, a[-1]
i = 0
while i < len(a):
    if a[i] == "-X": method = a[i + 1]; i += 1
    elif a[i] == "-o": out = a[i + 1]; i += 1
    elif a[i] == "--data-binary": body = open(a[i + 1][1:]).read(); i += 1
    i += 1
open(d + "/argv.log", "a").write(" ".join(a) + "\n")
open(d + "/stdin.log", "a").write(sys.stdin.read())
open(d + "/calls.log", "a").write("%s %s\n" % (method, url))
if body is not None:
    open(d + "/body.%s.%s.log" % (method, "policy" if "/policies" in url else "gateway"), "w").write(body)
sp = d + "/state.json"
st = json.load(open(sp)) if os.path.exists(sp) else {"gateways": {}, "policies": {}}
path = url.split("/client/v4", 1)[1]
code, payload = 200, {"success": True, "result": None}
def err(c, m): return c, {"success": False, "errors": [{"code": 7002, "message": m}]}
env = os.environ
force = env.get("FAKE_CODE_" + method)
m = re.fullmatch(r"/accounts/[0-9a-f]{32}/ai-gateway/gateways(?:/([^/]+)(?:/(policies|provider_configs)(?:/([^/]+)(?:/(usage))?)?)?)?", path)
if not m:
    code, payload = err(404, "no route")
else:
    gid, sub, pid, usage = m.group(1), m.group(2), m.group(3), m.group(4)
    if gid is None:
        if method == "GET":
            rows = list(st["gateways"].values())
            payload["result"] = rows
            if env.get("FAKE_TRUNC"): payload["result_info"] = {"total_count": len(rows) + 5}
        elif method == "POST":
            g = json.loads(body); g.setdefault("created_at", "2026-12-18T00:00:00Z"); g["is_default"] = False
            st["gateways"][g["id"]] = g; st["policies"].setdefault(g["id"], []); payload["result"] = g
    elif gid not in st["gateways"]:
        code, payload = err(404, "gateway not found")
    elif sub is None:
        if method == "GET":
            g = dict(st["gateways"][gid])
            if env.get("FAKE_GW_ID"): g["id"] = env["FAKE_GW_ID"]
            if env.get("FAKE_CACHE_TTL"): g["cache_ttl"] = int(env["FAKE_CACHE_TTL"])
            if env.get("FAKE_AUTH_OFF"): g["authentication"] = False
            payload["result"] = g
        elif method == "DELETE":
            payload["result"] = st["gateways"][gid]
            if not env.get("FAKE_DEL_KEEP"):
                del st["gateways"][gid]; st["policies"].pop(gid, None)
    elif sub == "provider_configs":
        payload["result"] = []
    elif sub == "policies":
        pols = st["policies"].setdefault(gid, [])
        if usage:
            rq, cost = (env.get("FAKE_USAGE", "3,0.0004") + ",0").split(",")[:2]
            payload["result"] = {"usage_by_dimension": {"cf.user.email": [{"value": "a@b.c", "cost": float(cost), "requests": int(rq)}]} if rq != "0" else {}, "total_cost": float(cost), "total_requests": int(rq), "start": "2026-12-11T00:00:00Z", "end": "2026-12-18T00:00:00Z"} if rq != "none" else {"usage_by_dimension": {"x": [{"value": "v", "cost": 1.0, "requests": 5}]}, "total_cost": 1.0}
        elif method == "GET":
            rows = json.loads(json.dumps(pols))
            if env.get("FAKE_POL_DROP"): rows = []
            if env.get("FAKE_POL_DUP") and rows: rows = rows + rows
            for p in rows:
                t = env.get("FAKE_POL_TAMPER")
                if t == "model": p["resource"]["models"] = ["workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast"]
                elif t == "provider": p["resource"]["providers"] = ["openai"]
                elif t == "nomodel": p["resource"] = {}
                elif t == "cap": p["action"]["amount"] = 20
                elif t == "period": p["action"]["period"] = "hourly"
                elif t == "type": p["action"] = {"type": "no-limit"}
                elif t == "typeonly": p["action"]["type"] = "no-limit"
                elif t == "technique": p["action"]["technique"] = "fixed"
                elif t == "disabled": p["enabled"] = False
                elif t == "actor": p["actor"] = "{cf.user.email}"
                elif t == "condition": p["condition"] = "cf.country == 'US'"
                elif t == "name": p["name"] = "other"
                elif t == "extra": p["action"]["window"] = 60
            payload["result"] = rows
            if env.get("FAKE_TRUNC"): payload["result_info"] = {"total_count": len(rows) + 3}
        elif method == "POST":
            p = json.loads(body); p["id"] = "11111111-2222-3333-4444-%012d" % (len(pols) + 1)
            pols.append(p); payload["result"] = p
        elif method == "DELETE":
            if not env.get("FAKE_POL_KEEP"):
                st["policies"][gid] = [p for p in pols if p["id"] != pid]
            payload["result"] = {}
if force and code == 200:
    code = int(force)
    if not env.get("FAKE_OKBODY"):
        payload = {"success": False, "errors": [{"code": 9999, "message": "fake refusal"}]}
if env.get("FAKE_SUCCESS") == "false" and code == 200:
    payload["success"] = False
json.dump(st, open(sp, "w"))
open(out, "w").write(json.dumps(payload))
sys.stdout.write(str(code))
PY

run() {
  local name=$1; shift
  local d="$T/$name"
  mkdir -p "$d"
  RUN_OUT=$(env -i PATH="$T/bin:$PATH" HOME="$HOME" TMPDIR="$T" CF_RETRY_BASE_S=0 CF_RETRY_TRIES=1 FAKE_PY="$T/fake.py" FAKE_DIR="${FAKE_DIR:-$d}" "$@" 2>&1); RUN_RC=$?
  RUN_DIR="${FAKE_DIR:-$d}"
  printf '%s\n' "$RUN_OUT" >> "$T/all-output.log"
}
calls() { if [ -f "$RUN_DIR/calls.log" ]; then wc -l < "$RUN_DIR/calls.log" | tr -d ' '; else echo 0; fi; }
shortcalls() { sed -e "s#https://api.cloudflare.com/client/v4/accounts/$ACCT/ai-gateway/gateways#G#" "$RUN_DIR/calls.log" | tr '\n' '|'; }
nz() { [ "$RUN_RC" -ne 0 ] && echo yes || echo no; }
TOKV="SHOPDEMO_AI_GATEWAY_TOKEN=$TOK"

# Green: apply, apply again, status, gateways, teardown, teardown again. One fake directory keeps the state.
export FAKE_DIR="$T/green"; mkdir -p "$FAKE_DIR"
run g1 "$TOKV" bash "$SCRIPT" apply
ok "green: apply exits 0" "$RUN_RC" "0"
ok "green: apply made GET, POST gateway, GET, POST policy, then the read-back" "$(shortcalls)" "GET G/shopdemo-sm1218|POST G|GET G/shopdemo-sm1218/policies|POST G/shopdemo-sm1218/policies|GET G/shopdemo-sm1218|GET G/shopdemo-sm1218/policies|"
ok "green: the gateway body names the gateway and logs, no cache" "$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["id"], d["cache_ttl"], d["collect_logs"], d["cache_invalidate_on_update"], d["authentication"])' "$FAKE_DIR/body.POST.gateway.log")" "shopdemo-sm1218 None True False True"
ok "green: the policy body is the one policy: pinned model, \$2, daily" "$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["resource"]["providers"], d["resource"]["models"], d["action"]["type"], d["action"]["amount"], d["action"]["period"], d["action"]["technique"], d["condition"], d["enabled"])' "$FAKE_DIR/body.POST.policy.log")" "['workers-ai'] ['workers-ai/@cf/meta/llama-3.1-8b-instruct-fp8-fast'] limit 2 daily named-interval true True"
ok "green: apply prints policies: 1 and the 15 minute notice" "$(grep -cE '^policies: 1$|up to 15 minutes' <<<"$RUN_OUT")" "2"
run g2 "$TOKV" bash "$SCRIPT" apply
ok "green: a second apply exits 0 and writes nothing (no POST)" "$([ "$RUN_RC" = 0 ] && grep -c '^POST' "$FAKE_DIR/calls.log" | tr -d ' ')" "2"
run g3 "$TOKV" bash "$SCRIPT" status
ok "green: status exits 0" "$RUN_RC" "0"
ok "green: status prints the policy resource and the cap" "$(grep -cE '^policy_(resource: providers=\[.workers-ai.\] models=\[.workers-ai/@cf/meta/llama-3.1-8b-instruct-fp8-fast.\]|action: limit 2 USD daily named-interval)$' <<<"$RUN_OUT")" "2"
run g4 "$TOKV" bash "$SCRIPT" gateways
ok "green: gateways exits 0 and prints the denominator" "$([ "$RUN_RC" = 0 ] && grep -c '^gateways on the account: 1$' <<<"$RUN_OUT")" "1"
ok "green: gateways reads the provider keys of each gateway" "$(grep -c '^provider keys of shopdemo-sm1218: 0$' <<<"$RUN_OUT")" "1"
ok "the account in every URL is the test account" "$(grep -vc "accounts/$ACCT/" "$FAKE_DIR/calls.log" | awk '{print $1}')" "0"
ok "control: the fake saw the token on stdin of every call" "$(grep -c "$TOK" "$FAKE_DIR/stdin.log")" "$(grep -c . "$FAKE_DIR/calls.log")"
ok "the token is never in curl's argv" "$(grep -c "$TOK" "$FAKE_DIR/argv.log")" "0"
run g4u "$TOKV" bash "$SCRIPT" usage
ok "green: usage with requests and cost exits 0 and says cap_effective: yes" "$([ "$RUN_RC" = 0 ] && grep -cE '^(total_requests: 3|total_cost: 0.0004|cap_effective: yes)$' <<<"$RUN_OUT")" "3"
run g4v "$TOKV" FAKE_USAGE=1,0 bash "$SCRIPT" usage
ok "green: usage with requests and zero cost exits 0 and says cap_effective: NO" "$([ "$RUN_RC" = 0 ] && grep -c '^cap_effective: NO' <<<"$RUN_OUT")" "1"
run g4w "$TOKV" FAKE_USAGE=0,0 bash "$SCRIPT" usage
ok "red: usage with zero requests exits 3 and says cap_effective: NOT MEASURED" "$RUN_RC|$(grep -c '^cap_effective: NOT MEASURED' <<<"$RUN_OUT")|$(grep -c 'cap_effective: NO ' <<<"$RUN_OUT")" "3|1|0"
run g5 "$TOKV" bash "$SCRIPT" teardown
ok "green: teardown exits 0" "$RUN_RC" "0"
ok "green: teardown deletes the policy, then the gateway, then reads back 404" "$(grep -c "^DELETE" "$FAKE_DIR/calls.log")|$(tail -1 "$FAKE_DIR/calls.log" | sed -e 's#.*/gateways/##')|$(grep -c 'read-back 404' <<<"$RUN_OUT")" "2|shopdemo-sm1218|1"
ok "green: every DELETE of the teardown names only the gateway shopdemo-sm1218" "$(grep '^DELETE' "$FAKE_DIR/calls.log" | grep -vc '/gateways/shopdemo-sm1218\(/policies/[0-9a-f-]*\)\{0,1\}$' | awk '{print $1}')|$(grep -c '^DELETE' "$FAKE_DIR/calls.log")" "0|2"
run g6 "$TOKV" bash "$SCRIPT" teardown
ok "green: a second teardown says absent and exits 0" "$([ "$RUN_RC" = 0 ] && grep -c 'already absent' <<<"$RUN_OUT")" "1"
unset FAKE_DIR

# Red, before any call: ZERO curl calls.
mk() { python3 -I -c 'import json,sys
d=json.load(open(sys.argv[1])); exec(sys.argv[3]); json.dump(d, open(sys.argv[2],"w"))' "$JSON" "$T/$1.json" "$2"; }
mk model 'd["ai_search_model"]="@cf/meta/llama-3.3-70b-instruct-fp8-fast"'
mk gw 'd["ai_gateway_id"]="default"'
mk nogw 'del d["ai_gateway_id"]'
red0() {
  local name=$1 why=$2; shift 2
  run "$name" "$@"
  ok "red: $why exits non-zero" "$(nz)" "yes"
  ok "red: $why makes no API call" "$(calls)" "0"
}
for sub in gateways apply status teardown; do
  red0 "r-acct-$sub" "a wrong account id ($sub)" "$TOKV" CLOUDFLARE_ACCOUNT_ID=32ce15b8adb82f5a85b67d6c46b28177 bash "$SCRIPT" "$sub"
  red0 "r-model-$sub" "a JSON pinning another model ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/model.json"
  red0 "r-gw-$sub" "a JSON with another gateway id ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/gw.json"
  red0 "r-nogw-$sub" "a JSON without a gateway id ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/nogw.json"
  red0 "r-tok-$sub" "no token ($sub)" bash "$SCRIPT" "$sub"
done
# The production account holds eight other AI Gateways: a JSON naming any of them is refused with ZERO calls, by every
# subcommand (teardown included), so no other gateway can be read, written or deleted through this script.
for other in skyphusion-llm default vivijure-hosted vivijure-dev prism-proxy mt5-risk-bot ggc-sh poly-styrene; do
  mk "gw-$other" "d[\"ai_gateway_id\"]=\"$other\""
  for sub in gateways apply status usage teardown; do
    red0 "r-other-$other-$sub" "a JSON naming the gateway $other ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/gw-$other.json"
  done
done
red0 r-usage "an unknown subcommand" "$TOKV" bash "$SCRIPT" destroy
ok "red: the account refusal names CLOUDFLARE_ACCOUNT_ID" "$(run r-acct2 "$TOKV" CLOUDFLARE_ACCOUNT_ID=32ce15b8adb82f5a85b67d6c46b28177 bash "$SCRIPT" status; grep -c CLOUDFLARE_ACCOUNT_ID <<<"$RUN_OUT")" "1"

# A seed: the gateway and its policy exist. Each red case starts from a fresh copy.
export FAKE_DIR="$T/seed"; mkdir -p "$FAKE_DIR"; run seed "$TOKV" bash "$SCRIPT" apply; unset FAKE_DIR
ok "control: the seed gateway and policy exist" "$(python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1])); print(list(s["gateways"]), len(s["policies"]["shopdemo-sm1218"]))' "$T/seed/state.json")" "['shopdemo-sm1218'] 1"
seedcase() { local name=$1; shift; mkdir -p "$T/$name"; cp "$T/seed/state.json" "$T/$name/state.json"; run "$name" "$@"; }

# Red: the read-back differs from what the script writes (status), one knob each.
for knob in model provider nomodel cap period type disabled actor condition name extra; do
  seedcase "r-pol-$knob" "$TOKV" FAKE_POL_TAMPER=$knob bash "$SCRIPT" status
  ok "red: a policy read-back with the $knob changed exits non-zero" "$(nz)" "yes"
  ok "red: ... and says the read-back is refused" "$(grep -c 'read-back refused' <<<"$RUN_OUT")" "1"
done
# Each of these changes ONE field of the action, so only the guard for that field can refuse it.
seedcase r-pol-typeonly "$TOKV" FAKE_POL_TAMPER=typeonly bash "$SCRIPT" status
ok "red: a policy whose action type alone differs exits non-zero" "$(nz)" "yes"
ok "red: ... and says the action is not limit" "$(grep -c "policy action is 'no-limit', not limit" <<<"$RUN_OUT")" "1"
seedcase r-pol-technique "$TOKV" FAKE_POL_TAMPER=technique bash "$SCRIPT" status
ok "red: a policy whose technique alone differs exits non-zero" "$(nz)" "yes"
ok "red: ... and says the technique is fixed" "$(grep -c "policy technique is 'fixed'" <<<"$RUN_OUT")" "1"
seedcase r-dup "$TOKV" FAKE_POL_DUP=1 bash "$SCRIPT" status
ok "red: a read-back with two policies exits non-zero" "$(nz)" "yes"
ok "red: ... and says exactly 1 is required" "$(grep -c 'exactly 1 is required' <<<"$RUN_OUT")" "1"
seedcase r-none "$TOKV" FAKE_POL_DROP=1 bash "$SCRIPT" status
ok "red: a read-back with no policy exits non-zero" "$(nz)" "yes"
seedcase r-cache "$TOKV" FAKE_CACHE_TTL=3600 bash "$SCRIPT" status
ok "red: a gateway read-back with a cache TTL exits non-zero" "$(nz)" "yes"
seedcase r-gwid "$TOKV" FAKE_GW_ID=other bash "$SCRIPT" status
ok "red: a gateway read-back for another gateway id exits non-zero" "$(nz)" "yes"
seedcase r-trunc "$TOKV" FAKE_TRUNC=1 bash "$SCRIPT" status
ok "red: a truncated policy list exits non-zero" "$(nz)" "yes"
seedcase r-auth "$TOKV" FAKE_AUTH_OFF=1 bash "$SCRIPT" status
ok "red: a gateway read-back with authentication false exits non-zero" "$(nz)" "yes"
ok "red: ... and says authentication" "$(grep -c 'authentication is False' <<<"$RUN_OUT")" "1"
seedcase r-usage-shape "$TOKV" FAKE_USAGE=none bash "$SCRIPT" usage
ok "red: a usage answer with requests only inside usage_by_dimension (no total_requests) exits non-zero" "$(nz)" "yes"
ok "red: ... and says there is no numeric result.total_requests" "$(grep -c 'no numeric result.total_requests' <<<"$RUN_OUT")" "1"
ok "red: ... and prints no cap_effective verdict" "$(grep -c '^cap_effective' <<<"$RUN_OUT")" "0"
seedcase r-usage-500 "$TOKV" FAKE_CODE_GET=500 bash "$SCRIPT" usage
ok "red: usage on HTTP 500 exits non-zero after 1 call" "$(nz)|$(calls)" "yes|1"
seedcase r-usage-dup "$TOKV" FAKE_POL_DROP=1 bash "$SCRIPT" usage
ok "red: usage with no policy exits non-zero after 1 call" "$(nz)|$(calls)" "yes|1"
seedcase r-trunc-gw "$TOKV" FAKE_TRUNC=1 bash "$SCRIPT" gateways
ok "red: a truncated gateway list exits non-zero" "$(nz)" "yes"
seedcase r-apply-pol "$TOKV" FAKE_POL_TAMPER=cap bash "$SCRIPT" apply
ok "red: apply whose policy read-back differs exits non-zero" "$(nz)" "yes"
ok "red: apply on a gateway that already has a policy writes no second one" "$(grep -c '^POST' "$RUN_DIR/calls.log" | tr -d ' ')" "0"
seedcase r-apply-drop "$TOKV" FAKE_POL_DROP=1 FAKE_OKBODY=1 bash "$SCRIPT" apply
ok "red: apply whose policy create is not visible on read-back exits non-zero" "$(nz)" "yes"
# Red: an answer that is not HTTP 200 with success true.
seedcase r-g500 "$TOKV" FAKE_CODE_GET=500 bash "$SCRIPT" status
ok "red: status on HTTP 500 exits non-zero after 1 call" "$(nz)|$(calls)" "yes|1"
seedcase r-gsucc "$TOKV" FAKE_SUCCESS=false bash "$SCRIPT" status
ok "red: status on HTTP 200 with success false exits non-zero after 1 call" "$(nz)|$(calls)" "yes|1"
seedcase r-gws500 "$TOKV" FAKE_CODE_GET=500 bash "$SCRIPT" gateways
ok "red: gateways on HTTP 500 exits non-zero after 1 call" "$(nz)|$(calls)" "yes|1"
mkdir -p "$T/r-new"; run r-new "$TOKV" FAKE_CODE_POST=500 bash "$SCRIPT" apply
ok "red: apply whose gateway create answers 500 exits non-zero and stops (2 calls)" "$(nz)|$(calls)" "yes|2"
mkdir -p "$T/r-new2"; run r-new2 "$TOKV" FAKE_CODE_POST=201 FAKE_OKBODY=1 bash "$SCRIPT" apply
ok "red: a gateway create answered 201 exits non-zero (200 only)" "$(nz)" "yes"
ok "red: ... and names the step" "$(grep -c 'create gateway: HTTP 201' <<<"$RUN_OUT")" "1"
seedcase r-get403 "$TOKV" FAKE_CODE_GET=403 bash "$SCRIPT" apply
ok "red: apply on a GET 403 (not the 404 create path) exits non-zero after 1 call" "$(nz)|$(calls)" "yes|1"
# Red: teardown.
seedcase r-td-403 "$TOKV" FAKE_CODE_GET=403 bash "$SCRIPT" teardown
ok "red: teardown whose first GET is 403 exits non-zero, 1 call, 0 DELETE" "$(nz)|$(calls)|$(grep -c '^DELETE' "$RUN_DIR/calls.log" | tr -d ' ')" "yes|1|0"
seedcase r-td-pol "$TOKV" FAKE_CODE_DELETE=500 bash "$SCRIPT" teardown
ok "red: teardown whose policy delete answers 500 exits non-zero" "$(nz)" "yes"
ok "red: ... and never deletes the gateway (1 DELETE)" "$(grep -c '^DELETE' "$RUN_DIR/calls.log" | tr -d ' ')" "1"
seedcase r-td-keep "$TOKV" FAKE_POL_KEEP=1 bash "$SCRIPT" teardown
ok "red: teardown whose policy is still listed after the delete exits non-zero" "$(nz)" "yes"
ok "red: ... and does not delete the gateway" "$(grep -c '^DELETE' "$RUN_DIR/calls.log" | tr -d ' ')" "1"
seedcase r-td-gw "$TOKV" FAKE_DEL_KEEP=1 bash "$SCRIPT" teardown
ok "red: teardown whose gateway is still there after the delete exits non-zero" "$(nz)" "yes"
ok "red: ... and says the read-back is not 404" "$(grep -c 'wanted 404' <<<"$RUN_OUT")" "1"

ok "control: the collected output holds the red paths (an HTTP 500 refusal is in it)" "$([ "$(grep -c 'HTTP 500' "$T/all-output.log")" -gt 0 ] && echo yes || echo no)" "yes"
ok "the token is in no run output, red paths included" "$(grep -c "$TOK" "$T/all-output.log")" "0"
ok "the token is in no curl argv of any run" "$(find "$T" -name argv.log -exec cat {} + | grep -c "$TOK")" "0"
if [ "$fails" -ne 0 ]; then echo "shopdemo-ai-gateway-test: $fails failure(s)"; exit 1; fi
echo "shopdemo-ai-gateway-test: all cases passed"
