#!/bin/bash
# deploy/wfp/ai-search/shopdemo-ai-search.sh against a fake curl (CR skyphusion-labs/fleet-chezmoi#2879, N6, SM-13).
# The fake keeps the instance in a file and logs every call, so a case can prove "no call was made". Red cases: a JSON
# whose id is ggc-sh, a wrong source, a wrong account id, a JSON that turns chat, MCP or the endpoint on, a missing
# token, and an answer that is not HTTP 200 with success true. Each must exit non-zero with ZERO curl calls (before any
# API call) or at the first call. Green cases prove the fake can answer, so a red case is not red for the wrong reason.
#   deploy/wfp/tests/shopdemo-ai-search-test.sh
# Needs bash and python3. No network, no credential.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
SCRIPT=${SHOPDEMO_SCRIPT:-$ROOT/deploy/wfp/ai-search/shopdemo-ai-search.sh}
JSON=${SHOPDEMO_JSON:-$ROOT/deploy/wfp/ai-search/shopdemo.ai-search.json}
T=$(mktemp -d "${TMPDIR:-/tmp}/shopdemo-ai-search-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
fails=0
ok() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got [$2], want [$3]"; fails=$((fails+1)); fi; }
TOK="tokSM1218test${RANDOM}${RANDOM}"

mkdir -p "$T/bin"
cat > "$T/bin/curl" <<'SH'
#!/bin/sh
exec python3 -I "$FAKE_PY" "$@"
SH
chmod +x "$T/bin/curl"
cat > "$T/fake.py" <<'PY'
import json, os, sys
d = os.environ["FAKE_DIR"]
a = sys.argv[1:]
method, out, body, url, hdr = "GET", None, None, a[-1], None
i = 0
while i < len(a):
    if a[i] == "-X": method = a[i + 1]; i += 1
    elif a[i] == "-o": out = a[i + 1]; i += 1
    elif a[i] == "-D": hdr = a[i + 1]; i += 1
    elif a[i] == "--data-binary": body = open(a[i + 1][1:]).read(); i += 1
    i += 1
open(d + "/argv.log", "a").write(" ".join(a) + "\n")
open(d + "/stdin.log", "a").write(sys.stdin.read())
open(d + "/calls.log", "a").write("%s %s\n" % (method, url))
if body is not None:
    open(d + "/body.%s.log" % method, "w").write(body)
state = d + "/state.json"
code, payload = 200, {"success": True}
force = os.environ.get("FAKE_CODE_" + method)
if force and not (os.environ.get("FAKE_OKBODY") and (os.path.exists(state) or method == "POST")):
    code = int(force)
    payload = {"success": False, "errors": [{"code": 9999, "message": "fake refusal"}]}
elif method == "GET" and not os.path.exists(state):
    code, payload = 404, {"success": False, "errors": [{"code": 7003, "message": "not found"}]}
else:
    if method in ("POST", "PUT"):
        inst = json.loads(body)
        if method == "PUT":
            inst["id"] = url.rsplit("/", 1)[1]
        if os.environ.get("FAKE_STICKY") and os.path.exists(state):
            inst["public_endpoint_params"]["enabled"] = json.load(open(state))["public_endpoint_params"]["enabled"]
        inst["modified_at"] = "2026-12-18T00:00:00Z"
        json.dump(inst, open(state, "w"))
    inst = json.load(open(state))
    if os.environ.get("FAKE_CHAT_ON"):
        inst["public_endpoint_params"]["chat_completions_endpoint"]["disabled"] = False
    if os.environ.get("FAKE_MCP_ON"):
        inst["public_endpoint_params"]["mcp"]["disabled"] = False
    payload = {"success": os.environ.get("FAKE_SUCCESS") != "false", "result": inst}
    if force:
        code = int(force)
open(out, "w").write(json.dumps(payload))
if hdr:
    open(hdr, "w").write("HTTP/1.1 %d X\r\n\r\n" % code)
sys.stdout.write(str(code))
PY

# run <name> [VAR=value...] -- <args>: a fresh fake dir per case unless FAKE_DIR is given; PATH starts with the fake curl.
run() {
  local name=$1; shift
  local d="$T/$name"
  mkdir -p "$d"
  RUN_OUT=$(env -i PATH="$T/bin:$PATH" HOME="$HOME" TMPDIR="$T" CF_RETRY_BASE_S=0 CF_RETRY_TRIES=1 FAKE_PY="$T/fake.py" FAKE_DIR="${FAKE_DIR:-$d}" "$@" 2>&1); RUN_RC=$?
  RUN_DIR="${FAKE_DIR:-$d}"
  printf '%s\n' "$RUN_OUT" >> "$T/all-output.log"
}
calls() { if [ -f "$RUN_DIR/calls.log" ]; then wc -l < "$RUN_DIR/calls.log" | tr -d ' '; else echo 0; fi; }
TOKV="SHOPDEMO_AI_SEARCH_TOKEN=$TOK"

# Green: create, update, window open and close, status. The fake keeps state across them in one directory.
export FAKE_DIR="$T/green"; mkdir -p "$FAKE_DIR"
run g1 "$TOKV" bash "$SCRIPT" apply
ok "green: apply creates the instance (exit 0)" "$RUN_RC" "0"
ok "green: apply made GET then POST" "$(tr '\n' '|' < "$FAKE_DIR/calls.log" | sed -e 's#https://api.cloudflare.com/client/v4/accounts/32ce15b8adb82f5a85b67d6c46b28177/ai-search/namespaces/default/instances#I#g')" "GET I/shopdemo|POST I|"
ok "green: the create body keeps id shopdemo and the endpoint off" "$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["id"], d["public_endpoint_params"]["enabled"])' "$FAKE_DIR/body.POST.log")" "shopdemo False"
run g2 "$TOKV" bash "$SCRIPT" apply
ok "green: a second apply updates (exit 0)" "$RUN_RC" "0"
ok "green: the update is a PUT carrying the whole contract (source_params and no id)" "$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print("id" in d, len(d["source_params"]["exclude_items"]), d["cache"])' "$FAKE_DIR/body.PUT.log")" "False 10 False"
run g3 "$TOKV" bash "$SCRIPT" window-open
ok "green: window-open (exit 0)" "$RUN_RC" "0"
ok "green: window-open prints enabled: True from the read-back" "$(grep -c '^enabled: True$' <<<"$RUN_OUT")" "1"
ok "green: window-open prints search on, chat off, mcp off" "$(grep -cE '^(search: on|chat: off|mcp: off)$' <<<"$RUN_OUT")" "3"
ok "green: window-open sent a PUT that opens the endpoint" "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["public_endpoint_params"]["enabled"])' "$FAKE_DIR/body.PUT.log")" "True"
run g4 "$TOKV" bash "$SCRIPT" window-close
ok "green: window-close (exit 0)" "$RUN_RC" "0"
ok "green: window-close prints enabled: False" "$(grep -c '^enabled: False$' <<<"$RUN_OUT")" "1"
run g5 "$TOKV" bash "$SCRIPT" status
ok "green: status (exit 0) prints modified_at" "$(grep -c '^modified_at: 2026-12-18' <<<"$RUN_OUT")" "1"
ok "green: the instance URL is the test account's, default namespace" "$(grep -c 'accounts/32ce15b8adb82f5a85b67d6c46b28177/ai-search/namespaces/default/instances/shopdemo$' "$FAKE_DIR/calls.log")" "$(grep -vc "instances$" "$FAKE_DIR/calls.log" | awk '{print $1}')"
ok "control: the fake saw the token on stdin" "$(grep -c "$TOK" "$FAKE_DIR/stdin.log")" "$(grep -c . "$FAKE_DIR/calls.log")"
ok "the token is never in curl's argv" "$(grep -c "$TOK" "$FAKE_DIR/argv.log")" "0"
ok "every curl call starts with -q" "$(grep -vc '^-q ' "$FAKE_DIR/argv.log")" "0"
ok "the token is never in the output" "$(grep -c "$TOK" <<<"$RUN_OUT")" "0"
unset FAKE_DIR

# Red, before any call: ZERO curl calls and a non-zero exit.
mk() { python3 -I -c 'import json,sys
d=json.load(open(sys.argv[1])); exec(sys.argv[3]); json.dump(d, open(sys.argv[2],"w"))' "$JSON" "$T/$1.json" "$2"; }
mk ggc 'd["id"]="ggc-sh"'
mk src 'd["source"]="https://ggc.sh"'
mk chat 'd["public_endpoint_params"]["chat_completions_endpoint"]["disabled"]=False'
mk mcp 'd["public_endpoint_params"]["mcp"]["disabled"]=False'
mk open 'd["public_endpoint_params"]["enabled"]=True'
mk host 'd["public_endpoint_params"]["authorized_hosts"]=["https://ggc.sh"]'
mk cache 'd["cache"]=True'
mk ext 'd["source_params"]["web_crawler"]["discover_options"]["include_external_links"]=True'
mk sub 'd["source_params"]["web_crawler"]["discover_options"]["include_subdomains"]=True'
red0() { # red0 <name> <why> <env...> -- args
  local name=$1 why=$2; shift 2
  run "$name" "$@"
  ok "red: $why exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
  ok "red: $why makes no API call" "$(calls)" "0"
}
red0 r-ggc "a JSON whose id is ggc-sh" "$TOKV" bash "$SCRIPT" apply "$T/ggc.json"
red0 r-ggc-w "a JSON whose id is ggc-sh (window-open)" "$TOKV" bash "$SCRIPT" window-open "$T/ggc.json"
red0 r-src "a wrong source" "$TOKV" bash "$SCRIPT" apply "$T/src.json"
red0 r-acct "a wrong account id" "$TOKV" CLOUDFLARE_ACCOUNT_ID=fabcb25d9c7eb087110ec474a03e50d2 bash "$SCRIPT" apply
red0 r-chat "a JSON with chat on" "$TOKV" bash "$SCRIPT" apply "$T/chat.json"
red0 r-mcp "a JSON with MCP on" "$TOKV" bash "$SCRIPT" apply "$T/mcp.json"
red0 r-open "a JSON with the endpoint on" "$TOKV" bash "$SCRIPT" apply "$T/open.json"
red0 r-host "a JSON authorizing another host" "$TOKV" bash "$SCRIPT" apply "$T/host.json"
red0 r-cache "a JSON with cache on" "$TOKV" bash "$SCRIPT" apply "$T/cache.json"
red0 r-ext "a JSON following external links" "$TOKV" bash "$SCRIPT" apply "$T/ext.json"
red0 r-sub "a JSON following subdomains" "$TOKV" bash "$SCRIPT" apply "$T/sub.json"
red0 r-tok "no token" bash "$SCRIPT" apply
red0 r-usage "an unknown subcommand" "$TOKV" bash "$SCRIPT" destroy
# The refusal names why, so a red for the wrong reason shows.
ok "red: the ggc-sh refusal names the id" "$(run r-ggc2 "$TOKV" bash "$SCRIPT" apply "$T/ggc.json"; grep -c "id is 'ggc-sh'" <<<"$RUN_OUT")" "1"
ok "red: the account refusal names CLOUDFLARE_ACCOUNT_ID" "$(run r-acct2 "$TOKV" CLOUDFLARE_ACCOUNT_ID=fabcb25d9c7eb087110ec474a03e50d2 bash "$SCRIPT" status; grep -c CLOUDFLARE_ACCOUNT_ID <<<"$RUN_OUT")" "1"

# Red, at the first call: an answer that is not HTTP 200 with success true.
# The cases below start from an instance that exists, so the refusal is the answer and not a missing instance.
export FAKE_DIR="$T/seed"; mkdir -p "$FAKE_DIR"; run seed "$TOKV" bash "$SCRIPT" apply; unset FAKE_DIR
ok "control: the seed instance exists" "$([ -f "$T/seed/state.json" ] && echo yes || echo no)" "yes"
red1() { # red1 <name> <why> <env...> -- args : exits non-zero and stops (no call after the first)
  local name=$1 why=$2 want=$3; shift 3
  mkdir -p "$T/$name"; cp "$T/seed/state.json" "$T/$name/state.json"
  run "$name" "$@"
  ok "red: $why exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
  ok "red: $why stops after $want call(s)" "$(calls)" "$want"
}
red1 r-get500 "status on HTTP 500" 1 "$TOKV" FAKE_CODE_GET=500 bash "$SCRIPT" status
red1 r-get403 "apply on a GET 403 (not the 404 create path)" 1 "$TOKV" FAKE_CODE_GET=403 bash "$SCRIPT" apply
red1 r-500ok "status on HTTP 500 with a success true body" 1 "$TOKV" FAKE_CODE_GET=500 FAKE_OKBODY=1 bash "$SCRIPT" status
red1 r-notrue "status on HTTP 200 with success false" 1 "$TOKV" FAKE_SUCCESS=false bash "$SCRIPT" status
red1 r-put500 "window-open on a PUT 500" 1 "$TOKV" FAKE_CODE_PUT=500 bash "$SCRIPT" window-open
# A create answered 201 with success true and the instance, as a real create would: the script must still stop (200 only, SM-13).
run r-post201 "$TOKV" FAKE_CODE_POST=201 FAKE_OKBODY=1 bash "$SCRIPT" apply
ok "control: the fake really created the instance on the 201 (the answer carried a result)" "$([ -f "$T/r-post201/state.json" ] && echo yes || echo no)" "yes"
ok "red: a create answered 201 with success true exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: a create answered 201 stops after 2 calls" "$(calls)" "2"
ok "red: the 201 refusal names the step and the code" "$(grep -c 'create: HTTP 201' <<<"$RUN_OUT")" "1"
# The shared helper retries a 5xx, and the last answer is still the refusal (a retry never turns a non-200 into a success).
mkdir -p "$T/r-retry"; cp "$T/seed/state.json" "$T/r-retry/state.json"
run r-retry "$TOKV" CF_RETRY_TRIES=3 FAKE_CODE_GET=500 bash "$SCRIPT" status
ok "red: a GET 500 is retried by the helper and still exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "control: the helper made 3 tries" "$(calls)" "3"
# The update path refuses an existing instance that is not the demo one, before the PUT.
mkdir -p "$T/r-other"; python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); d["source"]="https://ggc.sh"; json.dump(d, open(sys.argv[2],"w"))' "$T/seed/state.json" "$T/r-other/state.json"
run r-other "$TOKV" bash "$SCRIPT" apply
ok "red: apply on an existing instance with another source exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: apply on another source made only the GET (no PUT)" "$(calls)" "1"
ok "red: the refusal says the instance is not the demo instance" "$(grep -c 'not the demo instance' <<<"$RUN_OUT")" "1"
ok "red: the failing step and code are printed" "$(run r-get500b "$TOKV" FAKE_CODE_GET=500 bash "$SCRIPT" status; grep -c 'status: HTTP 500' <<<"$RUN_OUT")" "1"
# The read-back refuses: chat on in the answer, or enabled not as asked.
export FAKE_DIR="$T/rb"; mkdir -p "$FAKE_DIR"
run rb1 "$TOKV" bash "$SCRIPT" apply
run rb2 "$TOKV" FAKE_CHAT_ON=1 bash "$SCRIPT" status
ok "red: a read-back with chat on exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: the read-back refusal says chat is not off" "$(grep -c 'chat is not off' <<<"$RUN_OUT")" "1"
run rb2m "$TOKV" FAKE_MCP_ON=1 bash "$SCRIPT" status
ok "red: a read-back with MCP on exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: the read-back refusal says mcp is not off" "$(grep -c 'mcp is not off' <<<"$RUN_OUT")" "1"
run rb3 "$TOKV" FAKE_STICKY=1 bash "$SCRIPT" window-open
ok "red: window-open whose read-back stays off exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: the refusal says enabled is False, wanted true" "$(grep -c 'enabled is False, wanted true' <<<"$RUN_OUT")" "1"
ok "red: a failed window-open says the endpoint can be ON" "$(grep -c 'the endpoint can be ON: run window-close, then status' <<<"$RUN_OUT")" "1"
# window-open that succeeds: a deadline, and no warning
run rb4 "$TOKV" bash "$SCRIPT" window-open
ok "green: window-open prints a close-by time in UTC" "$(grep -cE '^close by: 20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z ' <<<"$RUN_OUT")" "1"
ok "green: a window-open that worked does not warn" "$(grep -c 'can be ON' <<<"$RUN_OUT")" "0"
# window-close whose read-back stays ON: the direction that costs money
run rb5 "$TOKV" FAKE_STICKY=1 bash "$SCRIPT" window-close
ok "red: window-close whose read-back stays on exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: the refusal says enabled is True, wanted false" "$(grep -c 'enabled is True, wanted false' <<<"$RUN_OUT")" "1"
# window-open that fails AFTER the PUT: the read-back GET fails, or says MCP is on
run rb6 "$TOKV" FAKE_CODE_GET=500 bash "$SCRIPT" window-open
ok "red: window-open with a failed read-back exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: ... and says the endpoint can be ON" "$(grep -c 'the endpoint can be ON: run window-close, then status' <<<"$RUN_OUT")" "1"
run rb7 "$TOKV" FAKE_MCP_ON=1 bash "$SCRIPT" window-open
ok "red: window-open whose answer shows MCP on says the endpoint can be ON" "$(grep -c 'the endpoint can be ON' <<<"$RUN_OUT")" "1"
unset FAKE_DIR

# The token is in no output and no argv of ANY run, red paths included (need200 prints API error text).
ok "control: the collected output holds the red paths (an HTTP 500 refusal is in it)" "$([ "$(grep -c 'HTTP 500' "$T/all-output.log")" -gt 0 ] && echo yes || echo no)" "yes"
ok "the token is in no run output, red paths included" "$(grep -c "$TOK" "$T/all-output.log")" "0"
ok "the token is in no curl argv of any run" "$(find "$T" -name argv.log -exec cat {} + | grep -c "$TOK")" "0"
if [ "$fails" -ne 0 ]; then echo "shopdemo-ai-search-test: $fails failure(s)"; exit 1; fi
echo "shopdemo-ai-search-test: all cases passed"
