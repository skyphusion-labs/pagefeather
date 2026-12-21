#!/usr/bin/env bash
# #1410, #1892: every upload of a config with Workers Logs on resets their query-string redaction to false (measured
# on cf759hl 2026-11-23, and on 32ce15b8 2026-12-08), and the pinned wrangler has no config key for it. So a deploy
# through deploy/wr, the one wrangler every script calls, must never leave a state with the logs ON and the
# redaction OFF: it uploads a logs-OFF copy of the config, then ONE settings PATCH sets the logs on, the redaction
# and the exports together, read back; if they do not read back the logs go OFF and the deploy fails.
# A copy of deploy/wr runs against a stub wrangler whose upload applies the uploaded config to a stand-in
# settings API, as the real one does (logs on in the config: logs on, redaction false; logs off: no observability).
# The stand-in records every state with logs on and redaction off ("exposed"). The control: the same deploy through
# a deploy/wr that uploads the config as written (main's order) exposes, so this test goes red without the guard.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/wr-redact-test.XXXXXX")
SRV=
trap '[ -n "$SRV" ] && { kill "$SRV"; wait "$SRV"; } 2>/dev/null; rm -rf "$T"' EXIT

# tree <dir> <wr source> [obs_settings source]: a deploy/ tree with that wr, the obs_settings.py, and the stub wrangler.
tree() {
  mkdir -p "$1/deploy/tools/node_modules/.bin" "$1/deploy/wfp"
  cp "$2" "$1/deploy/wr"; chmod +x "$1/deploy/wr"
  cp "${3:-$ROOT/deploy/wfp/obs_settings.py}" "$1/deploy/wfp/obs_settings.py"
  mkdir -p "$1/deploy/lib"; cp "$ROOT/deploy/lib/cf_retry.py" "$1/deploy/lib/"  # #2078: obs_settings.py imports it from ../lib
  cat > "$1/deploy/tools/node_modules/.bin/wrangler" <<'PYSTUB'
#!/usr/bin/env python3
# Stub wrangler: log argv; a real deploy applies the UPLOADED config (the --config file, JSON or TOML) to the stand-in
# the way the real upload does: logs on in it = logs on with the redaction false; logs off = no observability.
import json, os, re, sys, tomllib, urllib.request
a = sys.argv[1:]
open(os.environ["STUB_LOG"], "a").write(" ".join(a) + "\n")
if os.environ.get("STUB_FAIL") == "1":
    print("stub: deploy failed", file=sys.stderr); sys.exit(7)
if not a or a[0] != "deploy" or "--dry-run" in a or "--help" in a:  # --version and -v are a REAL upload in 4.107.0
    sys.exit(0)
# Independent of obs_settings.py's parser (#1892 review): this resolves the config and env the way wrangler 4.107.0 does:
# --cwd, the nearest wrangler.json, wrangler.jsonc or wrangler.toml walking UP from there, --env else CLOUDFLARE_ENV.
o = {}
i = 1
vals = {"--config": "config", "-c": "config", "--env": "env", "-e": "env", "--name": "name", "--dispatch-namespace": "ns", "--cwd": "cwd", "--outdir": "x", "--secrets-file": "x", "--message": "x", "--env-file": "envfile"}
while i < len(a):
    k, _, v = a[i].partition("=")
    if k in vals and v: key, val = vals[k], v
    elif a[i] in vals and i + 1 < len(a): key, val = vals[a[i]], a[i + 1]; i += 1
    else: key = val = None
    if key == "envfile": o.setdefault("envfiles", []).append(val)
    elif key: o[key] = val
    i += 1
start = os.path.abspath(o.get("cwd") or os.getcwd())
if o.get("config"):
    path = o["config"] if os.path.isabs(o["config"]) else os.path.join(start, o["config"])
else:
    path = None; d = start
    while path is None:
        for f in ("wrangler.json", "wrangler.jsonc", "wrangler.toml"):
            if os.path.exists(os.path.join(d, f)): path = os.path.join(d, f); break
        if path is None:
            if os.path.dirname(d) == d: sys.exit("stub: no config")
            d = os.path.dirname(d)
# wrangler loads .env, .env.local (and .env.<env>*) or the --env-file files from the cwd BEFORE it picks the env
files = o.get("envfiles") or [".env", ".env.local"] + ([".env.%s" % o["env"], ".env.%s.local" % o["env"]] if o.get("env") else [])
fileenv = None
for f in files:
    fp = os.path.join(start, f)
    if os.path.exists(fp):
        for line in open(fp):
            m = re.search(r"CLOUDFLARE_ENV=(\S+)", line)  # loose on purpose: a BOM or U+2028 before the name still counts
            if m: fileenv = m.group(1).strip("\"'")
o.setdefault("env", os.environ.get("CLOUDFLARE_ENV") or fileenv or None)
raw = open(path, "rb").read()
cfg = json.loads(raw) if path.endswith(".json") else tomllib.loads(raw.decode())
name, obs = cfg.get("name", ""), cfg.get("observability")
if o.get("env"):
    e = (cfg.get("env") or {}).get(o["env"]) or {}
    name = e.get("name") or "%s-%s" % (name, o["env"]); obs = e.get("observability", obs)
obs = obs or {}
on = obs.get("enabled") is True or (obs.get("logs") or {}).get("enabled") is True or (obs.get("traces") or {}).get("enabled") is True
ns = o.get("ns", "-"); name = o.get("name") or name
sp = "/workers/scripts/%s/settings" % name if ns == "-" else "/workers/dispatch/namespaces/%s/scripts/%s/settings" % (ns, name)
body = json.dumps({"path": sp, "on": on, "obs": obs, "config": os.path.abspath(path), "main": cfg.get("main")}).encode()
urllib.request.urlopen(urllib.request.Request(os.environ["WFP_API"] + "/_upload", data=body, method="POST"))
PYSTUB
  chmod +x "$1/deploy/tools/node_modules/.bin/wrangler"
}
tree "$T/g" "$ROOT/deploy/wr"
# The controls. old: main's order (the config is uploaded as written). noguard: no after-deploy step.
sed 's|^  rc=0; "\$BIN" deploy|  NEW=(${DARGS[@]+"${DARGS[@]}"}); rc=0; "$BIN" deploy|' "$ROOT/deploy/wr" > "$T/wr.old"; tree "$T/o" "$T/wr.old"
sed '/after-deploy/d' "$ROOT/deploy/wr" > "$T/wr.noguard"; tree "$T/n" "$T/wr.noguard"

cat > "$T/api.py" <<'PY'
import http.server, json, sys
mode = sys.argv[2]
# state["paths"]: settings path -> the observability as GET answers it (None = no observability, logs off)
state = {"paths": {}, "patched": [], "uploads": [], "exposed": []}
DEF = {"enabled": True, "head_sampling_rate": 1, "redact_query_string": True}
def check_exposed(why):
    # the thing #1892 is about: a state with the logs ON and the redaction OFF, at any moment
    for p, o in state["paths"].items():
        if o and o.get("enabled") and o.get("redact_query_string") is not True: state["exposed"].append("%s after %s" % (p, why))
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, obj):
        b = json.dumps(obj).encode(); self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        n = int(self.headers.get("content-length", 0)); body = json.loads(self.rfile.read(n) or b"{}")
        if self.path == "/_upload":
            state["uploads"].append(body)
            if body["on"]:
                state["paths"][body["path"]] = {"enabled": True, "head_sampling_rate": 1, "redact_query_string": False, "logs": dict(body["obs"].get("logs") or {}, enabled=True), "traces": body["obs"].get("traces") or {}}
            elif mode == "leaky":
                # a platform whose logs-off upload still leaves the logs on, unredacted: the hook must read the LIVE state
                state["paths"][body["path"]] = {"enabled": True, "head_sampling_rate": 1, "redact_query_string": False}
            else:
                state["paths"][body["path"]] = None
            check_exposed("an upload of %s (logs %s in the config)" % (body["path"], "on" if body["on"] else "off"))
        self._send({"success": True})
    def do_GET(self):
        if self.path == "/_state": return self._send(state)
        # #1859: obs_settings.py reads the live exports (script GET, deployments, version) around a PATCH; none here.
        if not self.path.endswith("/settings"): return self._send({"success": True, "result": {"script": {"exports": None}, "deployments": [{"versions": [{"version_id": "v1"}]}], "resources": {"script_runtime": {"exports": None}}}})
        self._send({"success": True, "result": {"observability": state["paths"].setdefault(self.path, dict(DEF)) if mode == "seeded" else state["paths"].get(self.path)}})
    def do_PATCH(self):
        b = self.rfile.read(int(self.headers.get("content-length", 0))).decode()
        obs = json.loads(b[b.index("{"):b.rindex("}") + 1])["observability"]
        if mode == "broken": obs = dict(obs, redact_query_string=False)
        state["paths"][self.path] = obs; state["patched"].append(self.path)
        if mode != "broken": check_exposed("the settings PATCH of %s" % self.path)
        self._send({"success": True, "result": {}})
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
api() {
  [ -n "$SRV" ] && { kill "$SRV"; wait "$SRV" 2>/dev/null; SRV=; }
  PORTN=$(python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  python3 -I "$T/api.py" "$PORTN" "$1" & SRV=$!
  for _ in $(seq 1 50); do curl -q -s -o /dev/null "http://127.0.0.1:$PORTN/_state" && return 0; sleep 0.1; done
  return 1
}
st() { curl -q -s "http://127.0.0.1:$PORTN/_state"; }
# field <python expr over s (the state)>
field() { st | python3 -I -c 'import json,sys; s=json.load(sys.stdin); print(eval(sys.argv[1]))' "$1"; }
# obs <settings path>: the stand-in's observability for that path as a short word: redacted | UNREDACTED | off
obs() { field "(lambda o: 'off' if not o or not o.get('enabled') else ('redacted' if o.get('redact_query_string') is True else 'UNREDACTED'))(s['paths'].get('$1'))"; }
npatch() { field "len(s['patched'])"; }
# wr <tree> <dir> <args...>: run that tree's deploy/wr from <dir>, offline env
wr() { local t=$1 d=$2; shift 2; (cd "$d" && env -i PATH="$PATH" HOME="$T" STUB_LOG="$T/stub.log" STUB_FAIL="${STUB_FAIL:-0}" ${CFENV:+CLOUDFLARE_ENV=$CFENV} WFP_API="http://127.0.0.1:$PORTN" CLOUDFLARE_API_TOKEN="${TOK-test}" CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef OBS_READBACK_DELAYS=0 "$t/deploy/wr" "$@") > "$T/out" 2>&1; }

C="$T/conf"; mkdir -p "$C"
printf 'name = "site-on"\nmain = "w.js"\n\n[observability]\nenabled = true\nhead_sampling_rate = 1\n[observability.logs]\nenabled = true\ninvocation_logs = false\n' > "$C/on.toml"
printf 'name = "site-off"\nmain = "w.js"\n\n[observability]\nenabled = false\n' > "$C/off.toml"
printf 'name = "site-none"\nmain = "w.js"\n' > "$C/none.toml"
printf 'name = "base"\nmain = "w.js"\n\n[env.lean]\nname = "wp-lean"\n[env.lean.observability]\nenabled = true\n[env.plain]\n' > "$C/env.toml"
printf 'name = "site-default"\nmain = "w.js"\n[observability]\nenabled = true\n' > "$C/wrangler.toml"
P=/workers/scripts

echo "1. a deploy of a logs-on config: the upload is logs-OFF, then one PATCH, and no state is ever logs-on-unredacted"
api seeded; wr "$T/g" "$C" deploy --config on.toml; rc=$?
ok "it passes (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
ok "the upload carried a logs-OFF copy of the config (the stub saw logs off, and main = w.js kept)" "$([ "$(field "[(u['on'], u['main']) for u in s['uploads']]")" = "[(False, 'w.js')]" ] && echo 1 || echo 0)"
# The wrapper can resolve a symlink in TMPDIR. Compare the parent directories by inode.
uploaded=$(field "s['uploads'][0]['config'] if len(s['uploads']) == 1 else ''")
ok "the upload uses a distinct config in the same directory so relative paths resolve" "$([ "${uploaded%/*}" -ef "$C" ] && [ "${uploaded##*/}" != on.toml ] && echo 1 || echo 0)"
ok "NO state with the logs on and the redaction off, at any step (exposed: $(field "s['exposed']"))" "$([ "$(field "s['exposed']")" = "[]" ] && echo 1 || echo 0)"
ok "the script reads back logs on and redacted" "$([ "$(obs $P/site-on/settings)" = redacted ]  && echo 1 || echo 0)"
ok "exactly ONE settings PATCH" "$([ "$(npatch)" = 1 ] && echo 1 || echo 0)"
ok "it said so" "$(grep -q 'site-on query strings redacted in its logs (read back)' "$T/out" && echo 1 || echo 0)"
ok "the temp config is gone" "$([ -z "$(ls -A "$C" | grep wr-obs-off)" ] && echo 1 || echo 0)"

echo "2. the controls: main's order (upload as written) opens the window; no after-deploy step leaves the logs off"
ok "  (the old copy really uploads the config as written; the no-guard copy really lost its step)" "$([ "$(grep -c 'NEW=(\${DARGS' "$T/wr.old")" = 1 ] && [ "$(grep -c after-deploy "$ROOT/deploy/wr")" -ge 1 ] && [ "$(grep -c after-deploy "$T/n/deploy/wr")" = 0 ] && echo 1 || echo 0)"
api seeded; wr "$T/o" "$C" deploy --config on.toml
ok "main's order EXPOSES the window (a state with the logs on and the redaction off): so case 1 can go red" "$([ "$(field "len(s['exposed'])")" -ge 1 ] && echo 1 || echo 0)"
api seeded; wr "$T/n" "$C" deploy --config on.toml
ok "without the after-deploy step the logs end OFF, never on and unredacted" "$([ "$(obs $P/site-on/settings)" = off ] && [ "$(field "len(s['exposed'])")" = 0 ] && echo 1 || echo 0)"

echo "3. it fails LOUDLY, with the logs off, when the redaction does not stick"
api broken; wr "$T/g" "$C" deploy --config on.toml; rc=$?
ok "the deploy fails (rc $rc)" "$([ $rc != 0 ] && echo 1 || echo 0)"
ok "  and the script's logs are now OFF (fail closed)" "$([ "$(obs $P/site-on/settings)" = off ] && echo 1 || echo 0)"
ok "  and says it was DEPLOYED with its logs off" "$(grep -q 'site-on is DEPLOYED, but its logs, query-string redaction and exports did not all read back, so its logs are OFF' "$T/out" && echo 1 || echo 0)"

echo "4. the right script and settings path"
api seeded; wr "$T/g" "$C" deploy --config on.toml --dispatch-namespace ns1
ok "--dispatch-namespace: the namespace's settings path, redacted, no exposure" "$([ "$(obs /workers/dispatch/namespaces/ns1/scripts/site-on/settings)" = redacted ] && [ "$(field "s['exposed']")" = "[]" ] && echo 1 || echo 0)"
api seeded; wr "$T/g" "$C" deploy --config=on.toml --name other
ok "--config=X and --name: the named script" "$([ "$(obs $P/other/settings)" = redacted ] && echo 1 || echo 0)"
api seeded; wr "$T/g" "$C" deploy -c env.toml --env lean
ok "--env: the env's name and its own observability block, uploaded OFF, redacted after" "$([ "$(obs $P/wp-lean/settings)" = redacted ] && [ "$(field "[u['on'] for u in s['uploads']]")" = "[False]" ] && [ "$(field "s['exposed']")" = "[]" ] && echo 1 || echo 0)"
api seeded; wr "$T/g" "$C" deploy -c env.toml -e plain; rc=$?
ok "--env with no observability of its own and none at top level: no settings PATCH (rc $rc)" "$([ $rc = 0 ] && [ "$(npatch)" = 0 ] && echo 1 || echo 0)"
api seeded; wr "$T/g" "$C" deploy
ok "no --config: the wrangler.toml in the working directory" "$([ "$(obs $P/site-default/settings)" = redacted ] && [ "$(field "s['exposed']")" = "[]" ] && echo 1 || echo 0)"

echo "5. no settings PATCH when there is nothing to turn on, or nothing was deployed"
for c in off.toml none.toml; do
  api seeded; wr "$T/g" "$C" deploy --config "$c"; rc=$?
  ok "$c (logs not on): passes with no PATCH (rc $rc)" "$([ $rc = 0 ] && [ "$(npatch)" = 0 ] && echo 1 || echo 0)"
done
api seeded; wr "$T/g" "$C" deploy --dry-run --outdir "$T/dry" --config on.toml; rc=$?
ok "--dry-run: no upload, no PATCH, the config as given (rc $rc)" "$([ $rc = 0 ] && [ "$(npatch)" = 0 ] && [ "$(field "len(s['uploads'])")" = 0 ] && grep -q -- '--config on.toml' "$T/stub.log" && echo 1 || echo 0)"
api seeded; STUB_FAIL=1 wr "$T/g" "$C" deploy --config on.toml; rc=$?
ok "a failed upload keeps wrangler's exit code (7), makes no PATCH, and leaves no temp config" "$([ $rc = 7 ] && [ "$(npatch)" = 0 ] && [ -z "$(ls -A "$C" | grep wr-obs-off)" ] && echo 1 || echo 0)"
api seeded; wr "$T/g" "$C" whoami; rc=$?
ok "another command passes straight through (rc $rc, no PATCH)" "$([ $rc = 0 ] && grep -qx whoami "$T/stub.log" && [ "$(npatch)" = 0 ] && echo 1 || echo 0)"
api seeded; : > "$T/stub.log"; TOK='' wr "$T/g" "$C" deploy --config on.toml; rc=$?
ok "logs on and no CLOUDFLARE_API_TOKEN: fails loudly BEFORE the upload (rc $rc, nothing uploaded)" "$([ $rc != 0 ] && grep -q 'cannot re-apply' "$T/out" && grep -q 'nothing was uploaded' "$T/out" && [ ! -s "$T/stub.log" ] && echo 1 || echo 0)"

echo "6. the LIVE settings are read after every upload, not the TOML"
api leaky; wr "$T/g" "$C" deploy --config off.toml; rc=$?
ok "a logs-off deploy whose upload left the logs ON and unredacted: redacted at once, exit 0 (rc $rc)" "$([ $rc = 0 ] && [ "$(obs $P/site-off/settings)" = redacted ] && grep -q 'NOT redacted' "$T/out" && echo 1 || echo 0)"

echo "6b. every invocation whose config or env selection cannot be proven is REFUSED before any upload (#1892 review)"
# The stub resolves the config the way wrangler does, so each of these would have uploaded a logs-on config as written.
mkdir -p "$C/sub" "$C/jd"
cp "$C/off.toml" "$C/jd/wrangler.toml"; printf '{"name":"site-json","main":"w.js","observability":{"enabled":true}}' > "$C/jd/wrangler.json"
refused() { # refused <label> <tree> <dir> <args...>: rc != 0, nothing uploaded, nothing exposed
  local label=$1 t=$2 d=$3; shift 3
  api seeded; : > "$T/stub.log"; wr "$t" "$d" "$@"; local rc=$?
  ok "$label: refused (rc $rc), nothing uploaded" "$([ $rc != 0 ] && [ ! -s "$T/stub.log" ] && [ "$(field "len(s['uploads'])")" = 0 ] && echo 1 || echo 0)"
}
CFENV=lean refused "CLOUDFLARE_ENV=lean with no --env (env.toml: only [env.lean] has logs on)" "$T/g" "$C" deploy --config env.toml
CFENV=plain refused "CLOUDFLARE_ENV=plain with --env lean (they disagree)" "$T/g" "$C" deploy --config env.toml --env lean
refused "a config in a PARENT directory (cwd has none, no --config)" "$T/g" "$C/sub" deploy
refused "a positional script path" "$T/g" "$C" deploy --config off.toml ./w.js
refused "--cwd" "$T/g" /tmp deploy --cwd "$C"
refused "a wrangler.json beside a wrangler.toml (wrangler takes the json)" "$T/g" "$C/jd" deploy
refused "an unknown flag" "$T/g" "$C" deploy --config on.toml --some-new-flag
refused "a JSON config named by --config" "$T/g" "$C/jd" deploy --config wrangler.json
api seeded; wr "$T/g" "$C" deploy --config env.toml --env lean; rc=$?
ok "  and the honest forms still pass: --config env.toml --env lean (rc $rc), uploaded off, redacted" "$([ $rc = 0 ] && [ "$(obs $P/wp-lean/settings)" = redacted ] && [ "$(field "s['exposed']")" = "[]" ] && echo 1 || echo 0)"
CFENV=lean wr "$T/g" "$C" deploy --config env.toml --env lean; rc=$?
ok "  CLOUDFLARE_ENV equal to --env passes (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"

echo "6d. dry-run is decided on argv WORDS in prepare-deploy; env files wrangler loads are read before the env is picked (#1892 review 2)"
refused "--dry-run false (a real deploy, not a dry run)" "$T/g" "$C" deploy --config on.toml --dry-run false
refused "--dry-run=false" "$T/g" "$C" deploy --config on.toml --dry-run=false
refused "--message followed by the word --dry-run" "$T/g" "$C" deploy --config on.toml --message --dry-run
api seeded; wr "$T/g" "$C" deploy --config on.toml --message "ship --dry-run now" --var A:1; rc=$?
ok "a --message that merely CONTAINS --dry-run is a real deploy: uploaded OFF, redacted, no exposure (rc $rc)" "$([ $rc = 0 ] && [ "$(field "[u['on'] for u in s['uploads']]")" = "[False]" ] && [ "$(obs $P/site-on/settings)" = redacted ] && [ "$(field "s['exposed']")" = "[]" ] && echo 1 || echo 0)"
api seeded; : > "$T/stub.log"; wr "$T/g" "$C" deploy --config on.toml --dry-run --outdir "$T/dry3"; rc=$?
ok "the exact word --dry-run is a dry run: passes through as given, no upload, no PATCH (rc $rc)" "$([ $rc = 0 ] && [ "$(field "len(s['uploads'])")" = 0 ] && [ "$(npatch)" = 0 ] && grep -q -- '--dry-run' "$T/stub.log" && echo 1 || echo 0)"
refused "--version (wrangler 4.107.0 still uploads with it)" "$T/g" "$C" deploy --config env.toml --env lean --version
refused "-v (the same)" "$T/g" "$C" deploy --config env.toml --env lean -v
api seeded; : > "$T/stub.log"; wr "$T/g" "$C" deploy --help; rc=$?
ok "deploy --help passes through (rc $rc, no upload)" "$([ $rc = 0 ] && grep -q -- '--help' "$T/stub.log" && [ "$(field "len(s['uploads'])")" = 0 ] && echo 1 || echo 0)"
EF=$C/ef; mkdir -p "$EF"; cp "$C/env.toml" "$EF/env.toml"
for f in .env .env.local; do
  printf 'CLOUDFLARE_ENV=lean\n' > "$EF/$f"
  refused "$f names CLOUDFLARE_ENV=lean and no --env is given" "$T/g" "$EF" deploy --config env.toml
  rm -f "$EF/$f"
done
printf 'export CLOUDFLARE_ENV="lean" # x\n' > "$EF/.env"
printf '\xef\xbb\xbfCLOUDFLARE_ENV=lean\n' > "$EF/.env"
refused "a .env with a UTF-8 BOM before CLOUDFLARE_ENV=lean (the stub, like wrangler, still picks lean)" "$T/g" "$EF" deploy --config env.toml
printf 'A=1\xe2\x80\xa8CLOUDFLARE_ENV=lean\n' > "$EF/.env"
refused "a .env with U+2028 before the name" "$T/g" "$EF" deploy --config env.toml
printf 'export CLOUDFLARE_ENV="lean" # x\n' > "$EF/.env"
api seeded; wr "$T/g" "$EF" deploy --config env.toml --env plain; rc=$?
ok "an explicit --env wins over a CLOUDFLARE_ENV in .env (wrangler: --env first), so --env plain passes (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
api seeded; wr "$T/g" "$EF" deploy --config env.toml --env lean; rc=$?
ok "the same .env with --env lean (they agree) passes, uploaded OFF (rc $rc)" "$([ $rc = 0 ] && [ "$(field "[u['on'] for u in s['uploads']]")" = "[False]" ] && echo 1 || echo 0)"
rm -f "$EF/.env"
printf 'CLOUDFLARE_ENV=lean\n' > "$EF/custom.env"
refused "an --env-file names CLOUDFLARE_ENV=lean and no --env is given" "$T/g" "$EF" deploy --config env.toml --env-file custom.env
printf 'CLOUDFLARE_ENV=lean\n' > "$EF/.env"
api seeded; wr "$T/g" "$EF" deploy --config env.toml --env plain --env-file nothere.env; rc=$?
ok "--env-file REPLACES the default files (the stub and wrangler skip .env): a clean list passes (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
rm -rf "$EF"

echo "6c. traces are treated like logs: uploaded OFF, turned on in the one PATCH, read back"
printf 'name = "site-tr"\nmain = "w.js"\n\n[observability.traces]\nenabled = true\n' > "$C/tr.toml"
api seeded; wr "$T/g" "$C" deploy --config tr.toml; rc=$?
ok "a traces-only config: passes (rc $rc), uploaded with everything off, no exposure" "$([ $rc = 0 ] && [ "$(field "[u['on'] for u in s['uploads']]")" = "[False]" ] && [ "$(field "s['exposed']")" = "[]" ] && echo 1 || echo 0)"
ok "  one PATCH, redacted, traces on read back" "$([ "$(npatch)" = 1 ] && [ "$(obs $P/site-tr/settings)" = redacted ] && [ "$(field "s['paths']['$P/site-tr/settings']['traces']['enabled']")" = True ] && echo 1 || echo 0)"
api seeded; wr "$T/o" "$C" deploy --config tr.toml
ok "  (control: main's order uploads the traces on as written and exposes)" "$([ "$(field "len(s['exposed'])")" -ge 1 ] && echo 1 || echo 0)"

echo "7. a deploy/wr copied WITHOUT deploy/wfp/obs_settings.py (as a mirror or a test root can be)"
mkdir -p "$T/bare/deploy/tools/node_modules/.bin"; cp "$ROOT/deploy/wr" "$T/bare/deploy/wr"; cp "$T/g/deploy/tools/node_modules/.bin/wrangler" "$T/bare/deploy/tools/node_modules/.bin/"
api seeded; wr "$T/bare" "$C" deploy --dry-run --outdir "$T/dry2" --config on.toml; rc=$?
ok "a --dry-run fails too (exit 3): it cannot tell a dry run from a real deploy without the script (rc $rc)" "$([ $rc = 3 ] && grep -q 'cannot tell a dry run' "$T/out" && echo 1 || echo 0)"
api seeded; : > "$T/stub.log"; wr "$T/bare" "$C" deploy --config on.toml; rc=$?
ok "a real deploy fails LOUDLY (exit 3) BEFORE the upload, naming the missing re-apply (rc $rc)" "$([ $rc = 3 ] && grep -q 're-apply the Workers Logs' "$T/out" && [ ! -s "$T/stub.log" ] && echo 1 || echo 0)"

echo "8. the rollback mirror (deploy/wfp/lib.sh rollback_deploy_dir) carries obs_settings.py next to its deploy/wr"
ok "rollback_deploy_dir copies deploy/wfp/obs_settings.py into the mirror" "$(awk '/^rollback_deploy_dir\(\)/{f=1} f&&/^}/{exit} f' "$ROOT/deploy/wfp/lib.sh" | grep -q 'deploy/wfp/obs_settings.py' && echo 1 || echo 0)"

echo "$fails failing case(s)"
[ "$fails" = 0 ]
