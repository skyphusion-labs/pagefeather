#!/bin/bash
# deploy/ai-search/shopdemo-ai-search.sh against a fake curl (CR skyphusion-labs/fleet-chezmoi#2879, N6, SM-13).
# The fake keeps the instance in a file and logs every call, so a case can prove "no call was made". Red cases: a JSON
# whose id is ggc-sh, a wrong source, a wrong account id, a JSON that turns chat, MCP or the endpoint on, a missing
# token, and an answer that is not HTTP 200 with success true. Each must exit non-zero with ZERO curl calls (before any
# API call) or at the first call. Green cases prove the fake can answer, so a red case is not red for the wrong reason.
#   deploy/wfp/tests/shopdemo-ai-search-test.sh
# Needs bash and python3. No network, no credential.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
SCRIPT=${SHOPDEMO_SCRIPT:-$ROOT/deploy/ai-search/shopdemo-ai-search.sh}
JSON=${SHOPDEMO_JSON:-$ROOT/deploy/ai-search/shopdemo.ai-search.json}
T=$(mktemp -d "${TMPDIR:-/tmp}/shopdemo-ai-search-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
fails=0
# SHOPDEMO_FAILFAST=1 (the mutation run sets it for a mutant): stop at the first FAIL. A mutant is killed by one red case, so the
# rest of the suite is cost without information; a run of the original never sets it and still runs every case.
ok() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got [$2], want [$3]"; fails=$((fails+1)); if [ -n "${SHOPDEMO_FAILFAST:-}" ]; then exit 1; fi; fi; }
TOK="tokSM1218test${RANDOM}${RANDOM}"

mkdir -p "$T/bin"
cat > "$T/bin/curl" <<'SH'
#!/bin/sh
exec python3 -I "$FAKE_PY" "$@"
SH
chmod +x "$T/bin/curl"
# A fake sleep, first on PATH: the script's waits (#3113) cost nothing here, and each one is logged so a case can count them.
# This is the only way the wait is shortened; the script has no flag, argument or variable for it.
cat > "$T/bin/sleep" <<'SH'
#!/bin/sh
echo "$1" >> "${FAKE_DIR:-/dev/null}/sleep.log"
# FAKE_SLEEP_SIG=TERM|HUP: the wait is cut short by that signal sent to the script (the sleep's parent), as a tool timeout or a
# kill would (review of #3115, B2). No timing is involved.
[ -z "${FAKE_SLEEP_SIG:-}" ] || kill "-$FAKE_SLEEP_SIG" "$PPID"
[ -z "${FAKE_SLEEP_FAIL:-}" ] || exit "$FAKE_SLEEP_FAIL"
SH
chmod +x "$T/bin/sleep"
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
if ".search.ai.cloudflare.com/" in url:
    # The public endpoint, probed by a stranger (#3113): FAKE_PROBE is a comma list of codes, the last one repeats.
    # /search has its own counter, log and FAKE_PROBE_SEARCH (default 404), so the chat counts of the older cases stay as they were (#3116).
    tag = "-search" if url.endswith("/search") else ""
    n = int(open(d + "/probe%s.n" % tag).read()) if os.path.exists(d + "/probe%s.n" % tag) else 0
    open(d + "/probe%s.n" % tag, "w").write(str(n + 1))
    open(d + "/probe%s.log" % tag, "a").write("%s %s\n" % (method, url))
    seq = os.environ.get("FAKE_PROBE_SEARCH" if tag else "FAKE_PROBE", "404").split(",")
    sys.stdout.write(seq[min(n, len(seq) - 1)])
    sys.exit(0)
open(d + "/calls.log", "a").write("%s %s\n" % (method, url))
if body is not None:
    open(d + "/body.%s.log" % method, "w").write(body)
state = d + "/state.json"
code, payload = 200, {"success": True}
force = os.environ.get("FAKE_CODE_" + method)
if method == "PUT" and os.environ.get("FAKE_FAIL_PUT_N"):
    # Fail only the Nth PUT of the case (#3113 review B2: the second close PUT fails).
    pn = int(open(d + "/put.n").read()) + 1 if os.path.exists(d + "/put.n") else 1
    open(d + "/put.n", "w").write(str(pn))
    if pn == int(os.environ["FAKE_FAIL_PUT_N"]):
        force = "500"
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
        inst.setdefault("public_endpoint_id", "epfake0123")
        if method == "PUT" and os.environ.get("FAKE_STALE_GETS") and os.path.exists(state):
            # The GET lags the PUT: the next N GETs answer the instance as it was before the first PUT (#3113).
            # FAKE_STALE_FIRST_PUT: only the first PUT lags; a later PUT lands at once.
            if not os.path.exists(d + "/stale.done"):
                open(d + "/prev.json", "w").write(open(state).read())
                open(d + "/stale.done", "w").write("1")
                open(d + "/stale.n", "w").write(os.environ["FAKE_STALE_GETS"])
            else:
                open(d + "/stale.n", "w").write("0" if os.environ.get("FAKE_STALE_FIRST_PUT") else os.environ["FAKE_STALE_GETS"])
        json.dump(inst, open(state, "w"))
    inst = json.load(open(state))
    if method == "GET" and os.path.exists(d + "/stale.n") and int(open(d + "/stale.n").read()) > 0:
        left = int(open(d + "/stale.n").read())
        open(d + "/stale.n", "w").write(str(left - 1))
        inst = json.load(open(d + "/prev.json"))
    if os.environ.get("FAKE_EPID"):
        if os.environ["FAKE_EPID"] == "-":
            inst.pop("public_endpoint_id", None)
        else:
            inst["public_endpoint_id"] = os.environ["FAKE_EPID"]
    if os.environ.get("FAKE_CHAT_ON"):
        inst["public_endpoint_params"]["chat_completions_endpoint"]["disabled"] = False
    if os.environ.get("FAKE_CHAT_OFF"):
        inst["public_endpoint_params"]["chat_completions_endpoint"]["disabled"] = True
    if os.environ.get("FAKE_MCP_ON"):
        inst["public_endpoint_params"]["mcp"]["disabled"] = False
    if os.environ.get("FAKE_RL"):
        rq, pm = os.environ["FAKE_RL"].split(",")
        inst["public_endpoint_params"]["rate_limit"] = {"requests": int(rq), "period_ms": int(pm), "technique": "sliding"}
    if os.environ.get("FAKE_INST_ID"):
        inst["id"] = os.environ["FAKE_INST_ID"]
    if os.environ.get("FAKE_MODEL"):
        inst["ai_search_model"] = os.environ["FAKE_MODEL"]
    if os.environ.get("FAKE_GW"):
        inst["ai_gateway_id"] = os.environ["FAKE_GW"]
    if os.environ.get("FAKE_CACHE_ON"):
        inst["cache"] = True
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

# SHOPDEMO_ONLY=base runs only the cases above the window-close section (the suite as it was before #3113), SHOPDEMO_ONLY=close
# only the window-close cases. The mutation run uses them so a mutant costs the half that can kill it, not the whole suite (the
# 900 s limit of par_run). The full run is the default and is the gate; the mutation run also runs it before and after.
if [ "${SHOPDEMO_ONLY:-}" != close ]; then
# Green: create, update, window open and close, status. The fake keeps state across them in one directory.
export FAKE_DIR="$T/green"; mkdir -p "$FAKE_DIR"
run g1 "$TOKV" bash "$SCRIPT" apply
ok "green: apply creates the instance (exit 0)" "$RUN_RC" "0"
ok "green: apply made GET then POST" "$(tr '\n' '|' < "$FAKE_DIR/calls.log" | sed -e 's#https://api.cloudflare.com/client/v4/accounts/fabcb25d9c7eb087110ec474a03e50d2/ai-search/namespaces/default/instances#I#g')" "GET I/shopdemo|POST I|"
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
ok "green: the instance URL is the pinned account's, default namespace" "$(grep -c 'accounts/fabcb25d9c7eb087110ec474a03e50d2/ai-search/namespaces/default/instances/shopdemo$' "$FAKE_DIR/calls.log")" "$(grep -vc "instances$" "$FAKE_DIR/calls.log" | awk '{print $1}')"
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
mk model 'd["ai_search_model"]="@cf/meta/llama-3.3-70b-instruct-fp8-fast"'
mk nomodel 'del d["ai_search_model"]'
mk gw 'd["ai_gateway_id"]="default"'
mk nogw 'del d["ai_gateway_id"]'
mk chatrl 'd["public_endpoint_params"]["rate_limit"]={"requests":60,"period_ms":3600000,"technique":"sliding"}'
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
red0 r-acct "a wrong account id" "$TOKV" CLOUDFLARE_ACCOUNT_ID=32ce15b8adb82f5a85b67d6c46b28177 bash "$SCRIPT" apply
red0 r-chat "a JSON with chat on" "$TOKV" bash "$SCRIPT" apply "$T/chat.json"
red0 r-mcp "a JSON with MCP on" "$TOKV" bash "$SCRIPT" apply "$T/mcp.json"
red0 r-open "a JSON with the endpoint on" "$TOKV" bash "$SCRIPT" apply "$T/open.json"
red0 r-host "a JSON authorizing another host" "$TOKV" bash "$SCRIPT" apply "$T/host.json"
red0 r-cache "a JSON with cache on" "$TOKV" bash "$SCRIPT" apply "$T/cache.json"
red0 r-ext "a JSON following external links" "$TOKV" bash "$SCRIPT" apply "$T/ext.json"
red0 r-sub "a JSON following subdomains" "$TOKV" bash "$SCRIPT" apply "$T/sub.json"
red0 r-tok "no token" bash "$SCRIPT" apply
# N9: a JSON with chat on (or another model, gateway or limit) is refused with ZERO calls by EVERY subcommand.
for sub in apply window-open window-open-chat window-close status; do
  red0 "r-chat-$sub" "a JSON with chat on ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/chat.json"
  red0 "r-model-$sub" "a JSON with another model ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/model.json"
  red0 "r-nomodel-$sub" "a JSON without the pinned model ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/nomodel.json"
  red0 "r-gw-$sub" "a JSON with another gateway id ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/gw.json"
  red0 "r-nogw-$sub" "a JSON without the gateway id ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/nogw.json"
  red0 "r-chatrl-$sub" "a JSON that already holds the chat limit ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/chatrl.json"
done
# The production account also holds the AI Search instance ggc-sh (ggc.sh): any JSON that names it is refused with ZERO calls
# by EVERY subcommand, by id, by source and by authorized host.
mk ggcsrc 'd["id"]="ggc-sh"; d["source"]="https://ggc.sh"; d["public_endpoint_params"]["authorized_hosts"]=["https://ggc.sh"]'
for sub in apply window-open window-open-chat window-close status; do
  red0 "r-ggcid-$sub" "a JSON whose id is ggc-sh ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/ggc.json"
  red0 "r-ggcsrc-$sub" "a JSON that is the ggc-sh instance of ggc.sh ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/ggcsrc.json"
  red0 "r-ggchost-$sub" "a JSON authorizing https://ggc.sh ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/host.json"
  red0 "r-ggcsrc2-$sub" "a JSON whose source is https://ggc.sh ($sub)" "$TOKV" bash "$SCRIPT" "$sub" "$T/src.json"
done
red0 r-acct-chat "a wrong account id (window-open-chat)" "$TOKV" CLOUDFLARE_ACCOUNT_ID=32ce15b8adb82f5a85b67d6c46b28177 bash "$SCRIPT" window-open-chat
red0 r-usage "an unknown subcommand" "$TOKV" bash "$SCRIPT" destroy
# The refusal names why, so a red for the wrong reason shows.
ok "red: the ggc-sh refusal names the id" "$(run r-ggc2 "$TOKV" bash "$SCRIPT" apply "$T/ggc.json"; grep -c "id is 'ggc-sh'" <<<"$RUN_OUT")" "1"
ok "red: the account refusal names CLOUDFLARE_ACCOUNT_ID" "$(run r-acct2 "$TOKV" CLOUDFLARE_ACCOUNT_ID=32ce15b8adb82f5a85b67d6c46b28177 bash "$SCRIPT" status; grep -c CLOUDFLARE_ACCOUNT_ID <<<"$RUN_OUT")" "1"

# Red, at the first call: an answer that is not HTTP 200 with success true.
# The cases below start from an instance that exists, so the refusal is the answer and not a missing instance.
export FAKE_DIR="$T/seed"; mkdir -p "$FAKE_DIR"; run seed "$TOKV" bash "$SCRIPT" apply; unset FAKE_DIR
# The same refusal at the answer: an existing instance named ggc-sh (or with the ggc.sh source) is never updated.
mkdir -p "$T/r-ggc-live"; python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); d["id"]="ggc-sh"; d["source"]="https://ggc.sh"; json.dump(d, open(sys.argv[2],"w"))' "$T/seed/state.json" "$T/r-ggc-live/state.json"
run r-ggc-live "$TOKV" bash "$SCRIPT" apply
ok "red: apply on an instance whose answer is ggc-sh exits non-zero, GET only (no PUT)" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)|$(calls)|$(grep -c '^PUT' "$T/r-ggc-live/calls.log" | tr -d ' ')" "yes|1|0"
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

# N9: the chat window. Every case starts from a fresh copy of the seed instance, so each run is its own window.
chatcase() { # chatcase <name> <env...> -- args: copies the seed state, runs, leaves RUN_RC, RUN_OUT, RUN_DIR
  local name=$1; shift
  mkdir -p "$T/$name"; cp "$T/seed/state.json" "$T/$name/state.json"
  run "$name" "$@"
}
chatcase c-green "$TOKV" bash "$SCRIPT" window-open-chat
ok "green: window-open-chat exits 0" "$RUN_RC" "0"
ok "green: it made a PUT then a GET (2 calls)" "$(sed -e 's#https://[^ ]*/instances#I#' "$RUN_DIR/calls.log" | tr '\n' '|')" "PUT I/shopdemo|GET I/shopdemo|"
ok "green: the read-back shows enabled True, search on, chat on, mcp off" "$(grep -cE '^(enabled: True|search: on|chat: on|mcp: off)$' <<<"$RUN_OUT")" "4"
ok "green: the read-back shows the chat limit and the pinned model and gateway" "$(grep -cE '^(rate_limit: 60 per 3600000 ms sliding|ai_search_model: @cf/meta/llama-3.1-8b-instruct-fp8-fast|ai_gateway_id: shopdemo-sm1218|cache: False)$' <<<"$RUN_OUT")" "4"
ok "green: it prints a close-by 15 minutes after the open" "$(python3 -I -c 'import re,sys,datetime
m = re.search(r"^close by: (\S+) \(15 minutes;", sys.argv[1], re.M)
t = datetime.datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc) if m else None
d = (t - datetime.datetime.now(datetime.timezone.utc)).total_seconds() if t else -1
print("ok" if 780 <= d <= 900 else "bad:%s" % d)' "$RUN_OUT")" "ok"
ok "green: a window-open-chat that worked does not warn" "$(grep -c 'can be ON' <<<"$RUN_OUT")" "0"
# The PUT body differs from the file in exactly 3 leaves (rate_limit is one leaf).
ok "green: the PUT body differs from the file in exactly the 3 chat leaves" "$(python3 -I - "$JSON" "$RUN_DIR/body.PUT.log" <<'DIFF'
import json, sys
def flat(x, pre=""):
    if isinstance(x, dict) and not pre.endswith("rate_limit"):
        out = {}
        for k, v in x.items():
            out.update(flat(v, pre + "." + k if pre else k))
        return out
    return {pre: x}
f = json.load(open(sys.argv[1])); f.pop("id")
b = flat(json.load(open(sys.argv[2]))); f = flat(f)
keys = sorted(k for k in set(f) | set(b) if f.get(k, "<absent>") != b.get(k, "<absent>"))
print(",".join(keys))
DIFF
)" "public_endpoint_params.chat_completions_endpoint.disabled,public_endpoint_params.enabled,public_endpoint_params.rate_limit"
ok "green: the other leaves are as the file says (mcp off, cache false, search on, hosts)" "$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); p=d["public_endpoint_params"]; print(p["mcp"]["disabled"], d["cache"], p["search_endpoint"]["disabled"], p["authorized_hosts"]==[d["source"]])' "$RUN_DIR/body.PUT.log")" "True False False True"
# During the chat window (the fake keeps the state) every other command refuses chat on.
FAKE_DIR="$T/c-green"
run c-status "$TOKV" bash "$SCRIPT" status
ok "red: status during the chat window exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: status says chat is not off" "$(grep -c 'chat is not off' <<<"$RUN_OUT")" "1"
run c-apply "$TOKV" bash "$SCRIPT" apply
ok "control: apply during the window rewrites the file contract, chat off again (the window can be shut by apply)" "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["public_endpoint_params"]["chat_completions_endpoint"]["disabled"])' "$RUN_DIR/state.json")" "True"
unset FAKE_DIR
# A chat-on answer: status, window-open, apply and window-close all refuse it.
chatcase c-st "$TOKV" FAKE_CHAT_ON=1 bash "$SCRIPT" status
ok "red: status on a chat-on answer exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: ... and says chat is not off" "$(grep -c 'chat is not off' <<<"$RUN_OUT")" "1"
chatcase c-wo "$TOKV" FAKE_CHAT_ON=1 bash "$SCRIPT" window-open
ok "red: window-open on a chat-on answer exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: ... and says chat is not off" "$(grep -c 'chat is not off' <<<"$RUN_OUT")" "1"
ok "red: ... and the endpoint can be ON warning is printed" "$(grep -c 'can be ON' <<<"$RUN_OUT")" "1"
chatcase c-ap "$TOKV" FAKE_CHAT_ON=1 bash "$SCRIPT" apply
ok "red: apply on a chat-on answer exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
chatcase c-wc1 "$TOKV" FAKE_CHAT_ON=1 bash "$SCRIPT" window-close
ok "red: window-close whose read-back keeps chat on exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: ... and says chat is not off" "$(grep -c 'chat is not off' <<<"$RUN_OUT")" "1"
chatcase c-wc2 "$TOKV" FAKE_RL=60,3600000 bash "$SCRIPT" window-close
ok "red: window-close whose read-back keeps the 3600000 limit exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: ... and says the limit is not 60 per 60000" "$(grep -c 'rate_limit is not 60 per 60000 ms sliding' <<<"$RUN_OUT")" "1"
chatcase c-wc3 "$TOKV" FAKE_MODEL=other bash "$SCRIPT" window-close
ok "red: window-close whose read-back shows another model exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
chatcase c-wc4 "$TOKV" bash "$SCRIPT" window-close
ok "control: window-close on the seed instance exits 0 (the red close cases are red for their knob)" "$RUN_RC" "0"
# window-open-chat read-back refusals: each exits non-zero, made 2 calls (the PUT went), and says the endpoint can be ON.
chatred() { # chatred <name> <why> <message-fragment> <env...> -- args
  local name=$1 why=$2 frag=$3; shift 3
  chatcase "$name" "$@"
  ok "red: window-open-chat with $why exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
  ok "red: ... it made the PUT and the read-back (2 calls)" "$(calls)" "2"
  ok "red: ... it says: $frag" "$(grep -c -- "$frag" <<<"$RUN_OUT")" "1"
  ok "red: ... it says the endpoint can be ON" "$(grep -c 'the endpoint can be ON: run window-close, then status' <<<"$RUN_OUT")" "1"
}
chatred c-r1 "a read-back with chat off" "chat is not on" "$TOKV" FAKE_CHAT_OFF=1 bash "$SCRIPT" window-open-chat
chatred c-r2 "a read-back with the 60 per 60000 limit" "rate_limit is not the chat window limit" "$TOKV" FAKE_RL=60,60000 bash "$SCRIPT" window-open-chat
chatred c-r2b "a read-back with another count" "rate_limit is not the chat window limit" "$TOKV" FAKE_RL=61,3600000 bash "$SCRIPT" window-open-chat
chatred c-r3 "a read-back with MCP on" "mcp is not off" "$TOKV" FAKE_MCP_ON=1 bash "$SCRIPT" window-open-chat
chatred c-r4 "a read-back with another model" "ai_search_model is 'other'" "$TOKV" FAKE_MODEL=other bash "$SCRIPT" window-open-chat
chatred c-r5 "a read-back with another gateway id" "ai_gateway_id is 'other'" "$TOKV" FAKE_GW=other bash "$SCRIPT" window-open-chat
chatred c-r6 "a read-back with the cache on" "cache is not off" "$TOKV" FAKE_CACHE_ON=1 bash "$SCRIPT" window-open-chat
chatred c-r7 "a read-back whose enabled stayed off" "enabled is False" "$TOKV" FAKE_STICKY=1 bash "$SCRIPT" window-open-chat
chatcase c-r8 "$TOKV" FAKE_CODE_PUT=500 bash "$SCRIPT" window-open-chat
ok "red: window-open-chat on a PUT 500 exits non-zero, 1 call, warns" "$([ "$RUN_RC" -ne 0 ] && [ "$(calls)" = 1 ] && [ "$(grep -c 'can be ON' <<<"$RUN_OUT")" = 1 ] && echo yes || echo no)" "yes"
chatcase c-r9 "$TOKV" FAKE_CODE_GET=500 bash "$SCRIPT" window-open-chat
ok "red: window-open-chat with a failed read-back GET exits non-zero and warns" "$([ "$RUN_RC" -ne 0 ] && [ "$(grep -c 'can be ON' <<<"$RUN_OUT")" = 1 ] && echo yes || echo no)" "yes"
# The other commands never accept the window's read-back: status, window-open and window-close refuse other models and gateways too.
chatcase c-m1 "$TOKV" FAKE_MODEL=other bash "$SCRIPT" status
ok "red: status with another model exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
chatcase c-m2 "$TOKV" FAKE_GW=other bash "$SCRIPT" status
ok "red: status with another gateway id exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
chatcase c-id "$TOKV" FAKE_INST_ID=ggc-sh bash "$SCRIPT" status
ok "red: status whose answer is for another instance exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"
ok "red: ... and says which instance the answer is for" "$(grep -c "the answer is for instance 'ggc-sh'" <<<"$RUN_OUT")" "1"
chatcase c-m3 "$TOKV" bash "$SCRIPT" status
ok "green: status prints both the model and the gateway id" "$(grep -cE '^(ai_search_model: @cf/meta/llama-3.1-8b-instruct-fp8-fast|ai_gateway_id: shopdemo-sm1218)$' <<<"$RUN_OUT")" "2"
chatcase c-m4 "$TOKV" FAKE_RL=60,3600000 bash "$SCRIPT" status
ok "red: status with the chat limit exits non-zero" "$([ "$RUN_RC" -ne 0 ] && echo yes || echo no)" "yes"

fi
if [ "${SHOPDEMO_ONLY:-}" != base ]; then
# window-close waits for the GET read-back and then probes the live endpoint (#3113). The fake sleep logs each wait; the fake
# GET can lag the PUT (FAKE_STALE_GETS); the fake endpoint answers FAKE_PROBE codes. Constants of the script: 15 s steps, 300 s
# max, so one round is 1 GET + 20 waits + 20 more GETs = 21 GETs. Each case starts from an OPEN window, then clears the logs.
closecase() { # closecase <name> <env...> -- args
  local name=$1; shift
  export FAKE_DIR="$T/$name"; mkdir -p "$FAKE_DIR"
  # Every case starts from the same OPEN instance. It is made once (apply, then window-open, through the script under test)
  # and its state file is copied, so a case does not pay for two more script runs.
  if [ ! -f "$T/open-seed/state.json" ]; then
    mkdir -p "$T/open-seed"
    FAKE_DIR="$T/open-seed" run seed-a "$TOKV" bash "$SCRIPT" apply
    FAKE_DIR="$T/open-seed" run seed-o "$TOKV" bash "$SCRIPT" window-open
    ok "control: the seed instance for the close cases is OPEN" "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["public_endpoint_params"]["enabled"])' "$T/open-seed/state.json")" "True"
  fi
  cp "$T/open-seed/state.json" "$FAKE_DIR/state.json"
  rm -f "$FAKE_DIR/calls.log" "$FAKE_DIR/stdin.log" "$FAKE_DIR/sleep.log" "$FAKE_DIR/probe.n" "$FAKE_DIR/probe.log" "$FAKE_DIR/probe-search.n" "$FAKE_DIR/probe-search.log" "$FAKE_DIR/put.n"
  run "$name" "$@"
  unset FAKE_DIR
}
nsleep() { if [ -f "$RUN_DIR/sleep.log" ]; then grep -c '^15$' "$RUN_DIR/sleep.log" | tr -d ' '; else echo 0; fi; }
nprobe() { if [ -f "$RUN_DIR/probe.n" ]; then cat "$RUN_DIR/probe.n"; else echo 0; fi; }
nprobe_s() { if [ -f "$RUN_DIR/probe-search.n" ]; then cat "$RUN_DIR/probe-search.n"; else echo 0; fi; }
nverb() { if [ -f "$RUN_DIR/calls.log" ]; then grep -c "^$1 " "$RUN_DIR/calls.log" | tr -d ' '; else echo 0; fi; }
yes_no() { [ "$1" -ne 0 ] && echo yes || echo no; }

closecase w-ok "$TOKV" bash "$SCRIPT" window-close
ok "green: a close that reads back at once exits 0" "$RUN_RC" "0"
ok "green: ... with 1 PUT, 1 GET, no wait, 1 probe" "$(nverb PUT)/$(nverb GET)/$(nsleep)/$(nprobe)" "1/1/0/1"
ok "green: ... and prints the closed read-back" "$(grep -c '^enabled: False$' <<<"$RUN_OUT")" "1"
ok "green: ... and a proven close does not say the endpoint may still be OPEN" "$(grep -c 'may still be OPEN' <<<"$RUN_OUT")" "0"
ok "green: the probe is a POST to the chat URL of the endpoint id from the read-back" "$(cat "$RUN_DIR/probe.log")" "POST https://epfake0123.search.ai.cloudflare.com/chat/completions"
ok "green: the close also probes /search of the same endpoint id, once (#3116)" "$(cat "$RUN_DIR/probe-search.log")/$(nprobe_s)" "POST https://epfake0123.search.ai.cloudflare.com/search/1"
ok "green: ... and the success output says both URLs answered 404" "$(grep -c 'public chat URL answered HTTP 404 (closed)' <<<"$RUN_OUT")/$(grep -c 'public search URL answered HTTP 404 (closed)' <<<"$RUN_OUT")" "1/1"
ok "the probe carries no token (every token on stdin belongs to an API call)" "$(grep -c "$TOK" "$RUN_DIR/stdin.log")" "$(grep -c . "$RUN_DIR/calls.log")"
ok "the probe puts no token in argv" "$(grep -c "$TOK" "$RUN_DIR/argv.log")" "0"

closecase w-stale "$TOKV" FAKE_STALE_GETS=3 bash "$SCRIPT" window-close
ok "red-first: a GET that stays open for 3 reads, then agrees: exit 0" "$RUN_RC" "0"
ok "... 1 PUT, 4 GETs, 3 waits of 15 s, 1 probe" "$(nverb PUT)/$(nverb GET)/$(nsleep)/$(nprobe)" "1/4/3/1"
ok "... the printed read-back is the closed one" "$(grep -c '^enabled: False$' <<<"$RUN_OUT")" "1"
ok "... and no second PUT is announced" "$(grep -c 'second PUT' <<<"$RUN_OUT")" "0"

closecase w-never "$TOKV" FAKE_STALE_GETS=999 bash "$SCRIPT" window-close
ok "red: a GET that never agrees exits non-zero" "$(yes_no "$RUN_RC")" "yes"
ok "... 2 PUTs, 2 x 21 GETs, 2 x 20 waits, no probe" "$(nverb PUT)/$(nverb GET)/$(nsleep)/$(nprobe)" "2/42/40/0"
ok "... the loud warning says the window may still be OPEN" "$(grep -c 'WARNING the window may still be OPEN' <<<"$RUN_OUT")" "1"
ok "... and says the close PUT was sent once more" "$(grep -c 'sending the close PUT once more' <<<"$RUN_OUT")" "1"
ok "... and names the disagreement" "$(grep -c 'enabled is True, wanted false' <<<"$RUN_OUT")" "1"
ok "... and the exit trap says the endpoint may still be OPEN (once)" "$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1"

closecase w-second "$TOKV" FAKE_STALE_GETS=999 FAKE_STALE_FIRST_PUT=1 bash "$SCRIPT" window-close
ok "a GET that stays stale after the first PUT, fixed by the second PUT: exit 0" "$RUN_RC" "0"
ok "... 2 PUTs, 22 GETs, 20 waits, 1 probe" "$(nverb PUT)/$(nverb GET)/$(nsleep)/$(nprobe)" "2/22/20/1"
ok "... and it says the close needed a second PUT" "$(grep -c 'the close needed a second PUT' <<<"$RUN_OUT")" "1"

closecase w-get500 "$TOKV" FAKE_CODE_GET=500 bash "$SCRIPT" window-close
ok "red: a GET read-back that keeps failing is not agreement (exit non-zero)" "$(yes_no "$RUN_RC")" "yes"
ok "... 2 PUTs, 42 GETs, no probe" "$(nverb PUT)/$(nverb GET)/$(nprobe)" "2/42/0"
ok "... and names the HTTP code" "$(grep -c 'read-back GET: HTTP 500' <<<"$RUN_OUT")" "1"

closecase w-put500 "$TOKV" FAKE_CODE_PUT=500 bash "$SCRIPT" window-close
ok "red: a close PUT that fails stops at once" "$(yes_no "$RUN_RC")/$(calls)/$(nsleep)/$(nprobe)" "yes/1/0/0"
ok "... and says the endpoint may still be OPEN (a failed first PUT can have landed)" "$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1"

closecase w-put2 "$TOKV" FAKE_STALE_GETS=999 FAKE_FAIL_PUT_N=2 bash "$SCRIPT" window-close
ok "red: a SECOND close PUT that fails exits non-zero: 2 PUTs, 21 GETs, 20 waits, no probe" "$(yes_no "$RUN_RC")/$(nverb PUT)/$(nverb GET)/$(nsleep)/$(nprobe)" "yes/2/21/20/0"
ok "... and says the endpoint may still be OPEN (the path where the window is most likely open)" "$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1"

closecase w-live "$TOKV" FAKE_PROBE=200 bash "$SCRIPT" window-close
ok "red: a live probe that answers 200 exits non-zero" "$(yes_no "$RUN_RC")" "yes"
ok "... 1 probe, then 20 more after 20 waits (21 probes)" "$(nprobe)/$(nsleep)" "21/20"
ok "... the warning says the LIVE endpoint is not proven closed" "$(grep -c 'the stored config says closed but the LIVE endpoint is not proven closed' <<<"$RUN_OUT")" "1"
ok "... and says the probe got 200" "$(grep -c 'answered HTTP 200' <<<"$RUN_OUT")" "1"
ok "... and /search is never probed while the chat probe is not proof" "$(nprobe_s)" "0"
ok "... and the exit trap says the endpoint may still be OPEN (once)" "$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1"
ok "... and no PUT beyond the first (the stored config already says closed)" "$(nverb PUT)" "1"

closecase w-live2 "$TOKV" FAKE_PROBE=200,200,404 bash "$SCRIPT" window-close
ok "a live probe that answers 200 twice, then 404: exit 0 after 3 probes and 2 waits" "$RUN_RC/$(nprobe)/$(nsleep)" "0/3/2"
ok "... and a close that was proven in the end does not say the endpoint may still be OPEN" "$(grep -c 'may still be OPEN' <<<"$RUN_OUT")" "0"

closecase w-live3 "$TOKV" FAKE_PROBE=000 bash "$SCRIPT" window-close
ok "red: a probe that never completes (000) is not proof of closed" "$(yes_no "$RUN_RC")/$(nprobe)" "yes/21"
ok "... and says it did not complete" "$(grep -c 'the live probe did not complete' <<<"$RUN_OUT")" "1"
ok "... and says the endpoint may still be OPEN" "$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1"

# Deny by default (review of #3115, B1): only a 404 is proof. 5xx, 429, 3xx and the rest keep waiting, then fail naming the code.
for code in 503 429 302 403 520 201; do
  closecase "w-live-$code" "$TOKV" FAKE_PROBE=$code bash "$SCRIPT" window-close
  ok "red: a probe that answers $code forever is not proof of closed: exit non-zero after 21 probes and 20 waits" "$(yes_no "$RUN_RC")/$(nprobe)/$(nsleep)" "yes/21/20"
  ok "... it names the code $code" "$(grep -c "the live probe answered HTTP '$code'" <<<"$RUN_OUT")" "1"
  ok "... and the warning says the LIVE endpoint is not proven closed, and the endpoint may still be OPEN" "$(grep -c 'the LIVE endpoint is not proven closed' <<<"$RUN_OUT")/$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1/1"
  ok "... and it never says closed" "$(grep -c 'answered HTTP 404 (closed)' <<<"$RUN_OUT")" "0"
done
closecase w-live5 "$TOKV" FAKE_PROBE=503,503,404 bash "$SCRIPT" window-close
ok "a probe that answers 503, 503, then 404: exit 0 after 3 probes and 2 waits" "$RUN_RC/$(nprobe)/$(nsleep)" "0/3/2"
ok "... and says both URLs answered 404 (chat and search)" "$(grep -c 'answered HTTP 404 (closed)' <<<"$RUN_OUT")" "2"

# The /search probe (#3116): after a search-only window chat was never on, so the chat probe alone cannot go red. Same rule:
# only a 404 is proof, anything else is retried to the deadline and fails; the chat probe passes first (1 probe).
for code in 200 503 429 302 000; do
  closecase "w-s-$code" "$TOKV" FAKE_PROBE_SEARCH=$code bash "$SCRIPT" window-close
  ok "red: /search that answers $code forever (chat answers 404) exits non-zero: 1 chat probe, 21 search probes, 20 waits" "$(yes_no "$RUN_RC")/$(nprobe)/$(nprobe_s)/$(nsleep)" "yes/1/21/20"
  ok "... the failure names the search URL" "$(grep -c "(the search URL)\|public search URL answered HTTP 200" <<<"$RUN_OUT")" "1"
  ok "... the warning says the LIVE endpoint is not proven closed and the endpoint may still be OPEN" "$(grep -c 'the LIVE endpoint is not proven closed' <<<"$RUN_OUT")/$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1/1"
done
closecase w-s-late "$TOKV" FAKE_PROBE_SEARCH=200,503,404 bash "$SCRIPT" window-close
ok "/search that answers 200, 503, then 404: exit 0 after 1 chat probe, 3 search probes, 2 waits" "$RUN_RC/$(nprobe)/$(nprobe_s)/$(nsleep)" "0/1/3/2"
closecase w-live6 "$TOKV" FAKE_PROBE=404 bash "$SCRIPT" window-close
ok "a probe that answers 404 at once: exit 0 after 1 probe and no wait" "$RUN_RC/$(nprobe)/$(nsleep)" "0/1/0"

# A signal in a wait (review of #3115, B2): bash runs the exit trap with $? of the last finished command (0), so the warning
# must not depend on the status. The exit is the signal's: 143 for TERM, 129 for HUP.
for sig in TERM HUP; do
  want=$([ "$sig" = TERM ] && echo 143 || echo 129)
  closecase "w-sig-$sig-get" "$TOKV" FAKE_STALE_GETS=999 FAKE_SLEEP_SIG=$sig bash "$SCRIPT" window-close
  ok "red: $sig in the GET wait ends the close non-zero (the signal's status), 1 GET, no probe" "$RUN_RC/$(nverb GET)/$(nprobe)" "$want/1/0"
  ok "... and says the endpoint may still be OPEN (once)" "$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1"
  closecase "w-sig-$sig-probe" "$TOKV" FAKE_PROBE=503 FAKE_SLEEP_SIG=$sig bash "$SCRIPT" window-close
  ok "red: $sig in the probe wait ends the close non-zero (the signal's status), 1 probe" "$RUN_RC/$(nprobe)" "$want/1"
  ok "... and says the endpoint may still be OPEN (once)" "$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1"
done
closecase w-sig-none "$TOKV" FAKE_PROBE=503,404 bash "$SCRIPT" window-close
ok "control: the same close without a signal exits 0 and says nothing about OPEN" "$RUN_RC/$(grep -c 'may still be OPEN' <<<"$RUN_OUT")" "0/0"
# A sleep that fails is an error, not a wait of zero (#3117): the loops must stop at the first failed nap.
closecase w-nap1 "$TOKV" FAKE_STALE_GETS=999 FAKE_SLEEP_FAIL=1 bash "$SCRIPT" window-close
ok "red: a failing sleep in the GET wait stops the close: exit non-zero, 1 PUT, 1 GET, 1 sleep call, no probe" "$(yes_no "$RUN_RC")/$(nverb PUT)/$(nverb GET)/$(nsleep)/$(nprobe)" "yes/1/1/1/0"
ok "... it says the sleep failed and the wait cannot be kept" "$(grep -c 'sleep failed (exit 1): the wait cannot be kept' <<<"$RUN_OUT")" "1"
ok "... it does not print a wait of 300 s that never happened" "$(grep -c 'WARNING the GET read-back did not agree' <<<"$RUN_OUT")" "0"
ok "... and says the endpoint may still be OPEN" "$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1"
closecase w-nap2 "$TOKV" FAKE_PROBE=503 FAKE_SLEEP_FAIL=1 bash "$SCRIPT" window-close
ok "red: a failing sleep in the live probe wait stops the close: exit non-zero, 1 probe, 1 sleep call" "$(yes_no "$RUN_RC")/$(nprobe)/$(nsleep)" "yes/1/1"
ok "... and says the endpoint may still be OPEN" "$(grep -c 'the endpoint may still be OPEN' <<<"$RUN_OUT")" "1"
closecase w-nap3 "$TOKV" FAKE_SLEEP_FAIL=1 bash "$SCRIPT" window-close
ok "control: a failing sleep that is never called changes nothing (a close that agrees and probes 404 at once: exit 0, no sleep call)" "$RUN_RC/$(nsleep)" "0/0"
closecase w-noid "$TOKV" FAKE_EPID=- bash "$SCRIPT" window-close
ok "red: a read-back with no public_endpoint_id cannot be probed: exit non-zero, no probe" "$(yes_no "$RUN_RC")/$(nprobe)" "yes/0"
closecase w-badid "$TOKV" FAKE_EPID=evil.example/x bash "$SCRIPT" window-close
ok "red: a public_endpoint_id that is not an id never reaches a URL: exit non-zero, no probe" "$(yes_no "$RUN_RC")/$(nprobe)" "yes/0"

# The existing red close cases still stop, now after the waits.
closecase w-chat "$TOKV" FAKE_CHAT_ON=1 bash "$SCRIPT" window-close
ok "red: a close whose read-back keeps chat on exits non-zero and never probes" "$(yes_no "$RUN_RC")/$(nprobe)" "yes/0"

fi
# The token is in no output and no argv of ANY run, red paths included (need200 prints API error text).
ok "control: the collected output holds the red paths (an HTTP 500 refusal is in it)" "$([ "$(grep -c 'HTTP 500' "$T/all-output.log")" -gt 0 ] && echo yes || echo no)" "yes"
ok "the token is in no run output, red paths included" "$(grep -c "$TOK" "$T/all-output.log")" "0"
ok "the token is in no curl argv of any run" "$(find "$T" -name argv.log -exec cat {} + | grep -c "$TOK")" "0"
if [ "$fails" -ne 0 ]; then echo "shopdemo-ai-search-test: $fails failure(s)"; exit 1; fi
echo "shopdemo-ai-search-test: all cases passed"
