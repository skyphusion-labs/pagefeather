#!/bin/bash
# site update uploads a same-build config change (#421).
# The old gate compared the build id only, so a PHP_INI or OBSERVABILITY change
# printed "nothing to do" and exited 0. The hash is the rendered user config
# plus the sorted secret key names. A secret value is not part of it.
#   deploy/wfp/tests/config-hash-test.sh
# Offline: a fake account, a fake S3, a stub terraform and a stub wrangler.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LIB="$HERE/../lib.sh"
SITE="$HERE/../site"
WFP=$(cd "$HERE/.." && pwd)
ROOT=$(cd "$WFP/../.." && pwd)
# shellcheck disable=SC1090
. "$LIB"
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2] want [$3]"; fails=$((fails + 1)); fi; }
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }

# The old script has no update_upload_reasons. Show what its build-id gate does
# with each case, then stop. Running `site update` here would call build_dosql
# on the real app (APP is fixed until this change), so this is the check that
# can run on the old code.
if ! declare -F update_upload_reasons >/dev/null 2>&1 || ! declare -F config_hash >/dev/null 2>&1; then
  echo "OLD GATE: deploy/wfp/site decides from the build id alone:"
  grep -n 'nothing to do' "$SITE" || true
  old() { if [ "$1" = "$2" ] && [ "${3:-0}" != 1 ]; then echo "nothing to do"; else echo "upload"; fi; }
  echo "  same build + same config: $(old bld bld 0) (this case also skips on the old gate)"
  echo "  same build + changed PHP_INI: $(old bld bld 0) (want upload, reason: config changed)"
  echo "  same build + changed secret value: $(old bld bld 0) (this case also skips on the old gate; the value is not hashed)"
  echo "  same build + new secret key: $(old bld bld 0) (want upload)"
  echo "  no recorded hash: $(old bld bld 0) (want upload, reason: no recorded config hash)"
  echo "  FORCE_UPLOAD=1: $(old bld bld 1) (want upload, reason: forced; the old line says FORCE_UPLOAD=1, not reason: forced)"
  echo "FAIL update_upload_reasons or config_hash is not in lib.sh"
  exit 1
fi
ok "the build-id-only skip is gone" "$(grep -c 'if \[ "$new" = "$rollback" \] && \[ "${FORCE_UPLOAD:-0}" != 1 \]' "$SITE" | grep -qx 0 && echo 1 || echo 0)"

# The hash: rendered bytes plus sorted key names. Values never enter it, and never the output.
T=$(mktemp -d)
export HOME="$T/home"; mkdir -p "$HOME" # the site lock is written under HOME (#5089): two test runs must not share it
ACCT_PID=""
S3_PID=""
cleanup() {
  if [ -n "${ACCT_PID:-}" ]; then kill "$ACCT_PID" 2>/dev/null || true; wait "$ACCT_PID" 2>/dev/null || true; fi
  if [ -n "${S3_PID:-}" ]; then kill "$S3_PID" 2>/dev/null || true; wait "$S3_PID" 2>/dev/null || true; fi
  rm -rf "$T"
}
trap cleanup EXIT
printf 'rendered-v1\n' > "$T/cfg"
printf '%s\n' '{"WP_SALT":"salt-value-aaa","SPIKE_TOKEN":"spike-value-bbb"}' > "$T/sec"
h1=$(config_hash "$T/cfg" "$T/sec" 2>"$T/hash.err") || { echo "FAIL config_hash rc $?"; cat "$T/hash.err"; exit 1; }
printf '%s\n' '{"SPIKE_TOKEN":"spike-value-bbb","WP_SALT":"salt-value-aaa"}' > "$T/sec-order"
h_order=$(config_hash "$T/cfg" "$T/sec-order")
check "key order does not change the hash" "$h_order" "$h1"
printf '%s\n' '{"WP_SALT":"salt-value-CHANGED","SPIKE_TOKEN":"spike-value-bbb"}' > "$T/sec-val"
h_val=$(config_hash "$T/cfg" "$T/sec-val")
check "a changed secret value does not change the hash" "$h_val" "$h1"
printf '%s\n' '{"SPIKE_TOKEN":"spike-value-bbb","TURNSTILE_SECRET":"turnstile-value-ccc","WP_SALT":"salt-value-aaa"}' > "$T/sec-key"
h_key=$(config_hash "$T/cfg" "$T/sec-key")
ok "a new secret key changes the hash" "$([ "$h_key" != "$h1" ] && echo 1 || echo 0)"
printf 'rendered-v2\n' > "$T/cfg2"
h_cfg=$(config_hash "$T/cfg2" "$T/sec")
ok "a changed rendered config changes the hash" "$([ "$h_cfg" != "$h1" ] && echo 1 || echo 0)"
ok "the hash is 64 hex characters" "$(printf '%s' "$h1" | grep -qxE '[0-9a-f]{64}' && echo 1 || echo 0)"
blob=$(printf '%s' "$h1 $h_order $h_val $h_key $h_cfg"; cat "$T/hash.err" 2>/dev/null)
ok "the hasher output has no secret value" "$(printf '%s' "$blob" | grep -cE 'salt-value-aaa|salt-value-CHANGED|spike-value-bbb|turnstile-value-ccc' | grep -qx 0 && echo 1 || echo 0)"
# A bad secrets file fails without echoing the body.
printf 'not-json salt-value-aaa\n' > "$T/bad"
config_hash "$T/cfg" "$T/bad" >"$T/bad.out" 2>"$T/bad.err" || true
ok "a bad secrets file does not print its body" "$(cat "$T/bad.out" "$T/bad.err" | grep -c 'salt-value-aaa' | grep -qx 0 && echo 1 || echo 0)"

# kv_build.py reads config_hash the same way it reads build. A missing field is empty.
# The code line has no trailing newline after it (lib.sh api's -w '\n%{http_code}').
kb() { printf '%s' "$1" | python3 "$WFP/kv_build.py" "$2"; }
check "kv_build.py config_hash" "$(kb '{"build":"bld","config_hash":"abc"}' config_hash)" "abc"
check "kv_build.py config_hash missing" "$(kb '{"build":"bld"}' config_hash)" ""
check "kv_build.py still defaults to build" "$(printf '%s' '{"build":"bld","config_hash":"abc"}' | python3 "$WFP/kv_build.py")" "bld"

# update_upload_reasons: the three upload reasons, plus a missing hash.
check "same build, same hash: no reason" "$(update_upload_reasons b b "$h1" "$h1")" ""
check "same build, different hash: config changed" "$(update_upload_reasons b b "$h_cfg" "$h1")" "config changed"
check "missing hash: no recorded config hash" "$(update_upload_reasons b b "$h1" "")" "no recorded config hash"
check "different build: build changed" "$(update_upload_reasons n o "$h1" "$h1")" "build changed"
check "FORCE_UPLOAD=1: forced" "$(FORCE_UPLOAD=1 update_upload_reasons b b "$h1" "$h1")" "forced"
check "FORCE and a new build: both reasons" "$(FORCE_UPLOAD=1 update_upload_reasons n o "$h1" "$h1")" "build changed, forced"

# The real `site update`, with the build, terraform, S3 and the upload stubbed.
# Nothing here talks to Cloudflare.
unset PHP_INI PHP_RECYCLE RECYCLE_WASM_MIB PHP_MEMORY_REUSE BOOT_GATE MEM_LEDGER CRON_INTERVAL_MS OPCACHE_SPLIT OPCACHE_REMOTE SITE_REMOTE REMOTE_FETCH_CAP REMOTE_HOLD_KIB SITE_FETCH_CAP SITE_HOLD_KIB SITE_RETRY_MS REQUEST_FRAMES WOO_EXTRAS PACK_STORE OBJECT_START_BY_S OBJECT_CALL_DEADLINE_S OBJECT_DISCONNECT_SHED DB_QUERY_TIMEOUT_MS TURNSTILE_SITEKEY TURNSTILE_SECRET \
  TURNSTILE_WOO TURNSTILE_LOGIN TURNSTILE_COMMENTS TURNSTILE_REGISTER TURNSTILE_WOO_REGISTER TURNSTILE_LOSTPASSWORD OBSERVABILITY MAIL_FROM MAIL_FROM_NAME SITE_TITLE HTTP_ALLOW_HOSTS \
  WFP_PHP_ENV PHP_LOCATION LAZY_CACHE_MB LAZY_ARENA LAZY_ARENA_MB HEADROOM_PROBE PAGE_CACHE_PRODUCT_TTL WP_VECTORIZE_SEARCH FORCE_UPLOAD PLUGINS IMPORT_CONTENT IMPORT_THEMES \
  IMPORT_PLUGINS IMPORT_MU_PLUGINS FORCE_FAIL COUNT_ROWS WFP_CUSTOM_DOMAIN REPLACE_INPUTS THROWAWAY FAULT_INJECT || true
# #394: the remote packs are the default (lib.sh remote_pack_defaults). This test's fake app tree has no
# file-trace.sh or pack scripts, so its site runs the opt-out: the config-hash cases do not depend on it.
export OPCACHE_REMOTE=0
export POST_CHECK=0  # psi1205 (#1723): this test is about the config hash; the fake site does not answer the post-install check
# #771: the npm engine keeps this offline (the default, lean, is fetched; tests/engine-resolve-test.sh).
export PHP_ENGINE=npm
export WOO_ACTIVE=0 ALLOW_DIRTY=1 NO_SNAPSHOT=1 BUILD_WAIT=4 BUILD_POLL_S=0.2 BUILD_EVICT_AFTER=3
export ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CLOUDFLARE_API_TOKEN=test NAMESPACE=wp-wfp
export SALT=salt-value-aaa SPIKE=spike-value-bbb
APP="$T/app"
mkdir -p "$APP/build" "$APP/node_modules" "$APP/vendor" "$T/bin"
printf 'compatibility_date = "2026-07-01"\n' > "$APP/wrangler.toml"
ln -s "$ROOT/runtime/mail-from.mjs" "$APP/mail-from.mjs"
ln -s "$ROOT/runtime/http-allow.mjs" "$APP/http-allow.mjs"
ln -s "$ROOT/runtime/install-title.mjs" "$APP/install-title.mjs"
: > "$APP/vendor/php_8_3.js"; : > "$APP/vendor/php_8_3.wasm"
: > "$APP/build/site.zip"; : > "$APP/build/opcache.zip"
printf 'export default "bld-same";\n' > "$APP/build/build-id.js"
cat > "$APP/build.sh" <<'SH'
#!/bin/bash
mkdir -p build vendor
printf 'export default "bld-same";\n' > build/build-id.js
: > build/site.zip; : > build/opcache.zip
: > vendor/php_8_3.js; : > vendor/php_8_3.wasm
echo built
SH
# prepare.sh runs on every build (#446). Without it every build here failed, and before #464 the
# update went on after the failed build, so this test passed on a build that never ran.
printf '#!/bin/bash\necho prepared\n' > "$APP/prepare.sh"; chmod +x "$APP/prepare.sh"
echo '#!/bin/bash' > "$APP/opcache.sh"
echo 'echo primed' >> "$APP/opcache.sh"
printf 'print("c00000001")\n' > "$APP/content-id.py"
chmod +x "$APP/build.sh" "$APP/opcache.sh"

STATE="$T/state.json"
cat > "$STATE" <<'JSON'
{"sites": {"shop": {"entry": "{\"script\":\"site-shop\",\"outbound\":true,\"build\":\"bld-same\"}"}}, "ns_list_shape": "top"}
JSON
python3 -I "$HERE/fake-account.py" "$T/port" "$STATE" >/dev/null 2>&1 & ACCT_PID=$!
cat > "$T/s3.py" <<'PY'
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
port_file = sys.argv[1]
store = {}
class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def _send(self, code, body=b""):
        self.send_response(code)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        p = self.path.split("?", 1)[0]
        if p in store:
            self._send(200, store[p])
        else:
            self._send(404, b"missing")
    def do_DELETE(self):
        store.pop(self.path.split("?", 1)[0], None)
        self._send(204, b"")
    def do_PUT(self):
        n = int(self.headers.get("content-length", "0") or "0")
        body = self.rfile.read(n) if n else b""
        store[self.path.split("?", 1)[0]] = body
        self._send(200, b"")
s = ThreadingHTTPServer(("127.0.0.1", 0), H)
open(port_file, "w").write(str(s.server_port))
s.serve_forever()
PY
python3 -I "$T/s3.py" "$T/s3port" >/dev/null 2>&1 & S3_PID=$!
for _ in $(seq 1 50); do [ -s "$T/port" ] && [ -s "$T/s3port" ] && break; sleep 0.1; done
[ -s "$T/port" ] && [ -s "$T/s3port" ] || { echo "FAIL the fake account or S3 did not start"; exit 1; }
export WFP_API="http://127.0.0.1:$(cat "$T/port")"
export WFP_S3_ENDPOINT="http://127.0.0.1:$(cat "$T/s3port")"
export WFP_S3_KEY_ID=test-s3-key WFP_S3_SECRET=test-s3-secret
export APP
REAL_CURL=$(PATH=/usr/bin:/bin command -v curl)
UPLOAD_LOG="$T/uploads"; APPLY_LOG="$T/applies"
: > "$UPLOAD_LOG"; : > "$APPLY_LOG"
SNAP_FILE="$T/snapshot-token-applied"; : > "$SNAP_FILE"
export UPLOAD_LOG APPLY_LOG SALT SPIKE SNAP_FILE
cat > "$T/bin/curl" <<EOF
#!/bin/bash
args="\$*"
# Only the site origin. The KV path also contains the workers.dev hostname.
if [[ "\$args" != *https://*.workers.dev* && "\$args" != *https://*.example.com* ]]; then
  exec $REAL_CURL "\$@"
fi
if [[ "\$args" == *rest_route* ]]; then
  printf '404'
elif [[ "\$args" == */_build* ]]; then
  printf '%s\n' '{"build":"bld-same"}'
else
  printf '200'
fi
EOF
cat > "$T/bin/terraform" <<'SH'
#!/bin/bash
case "$1" in
  init|workspace|state) 
    [ -z "${TF_WS_LOG:-}" ] || [ "$1" != workspace ] || echo "$*" >> "$TF_WS_LOG"
    if [ "$1" = workspace ] && [ "$2" = list ]; then printf '* default\n  shop\n'; fi
    # TF_CD: the state of this site holds a Custom Domain.
    if [ "$1" = state ] && [ -n "${TF_CD:-}" ]; then
      case "$2" in
        list) echo 'cloudflare_workers_custom_domain.site[0]' ;;
        show) echo '    zone_id = "8a3456a9f80165678f7fca9f7c913e0b"' ;;
      esac
    fi
    exit 0 ;;
  output)
    if [ "$2" = "-json" ] && [ "${PWD##*/}" = shared ]; then
      [ -z "${TF_SHARED_LOG:-}" ] || echo read >> "$TF_SHARED_LOG"
      [ -z "${TF_SHARED_FAIL:-}" ] || { echo 'Error: Failed to load state' >&2; exit 1; }
      [ -z "${TF_SHARED_WARN:-}" ] || echo 'Warning: a deprecated setting' >&2
      if [ -n "${TF_SHARED_OUT:-}" ]; then printf '%s' "$TF_SHARED_OUT"; else echo '{"kv_namespace_id":{"value":"kv1"}}'; fi
    elif [ "$2" = "-json" ]; then
      SALT="$SALT" SPIKE="$SPIKE" python3 -I -c 'import json,os; o={"wp_salt":{"value":os.environ["SALT"]},"spike_token":{"value":os.environ["SPIKE"]},"hostname":{"value":"wp-shop.sub.workers.dev"},"r2_endpoint":{"value":os.environ["WFP_S3_ENDPOINT"]}}
# #533: the snapshot token exists once the workspace has been applied with it (SNAP_FILE).
if os.path.exists(os.environ["SNAP_FILE"]): o["snapshot_token"]={"value":"snap-value-ddd"}
print(json.dumps(o))'
    else
      case "$3" in
        kv_namespace_id) printf kv1 ;;
        data_hold) echo 'Error: Output "data_hold" not found' >&2; exit 1 ;;
        hostname) printf '%s' "${TF_REC_HOST:-wp-shop.sub.workers.dev}" ;;
        hyperdrive_id) echo 'Error: Output "hyperdrive_id" not found' >&2; exit 1 ;;
        spike_token) printf '%s' "$SPIKE" ;;
        snapshot_token) [ -e "$SNAP_FILE" ] || exit 1; printf '%s' snap-value-ddd ;;
        r2_endpoint) printf '%s' "$WFP_S3_ENDPOINT" ;;
        *) echo "stub terraform: unexpected output $*" >&2; exit 9 ;;
      esac
    fi ;;
  destroy)
    printf '%s\n' "$*" >> "$APPLY_LOG"
    echo 'Error: the stand-in ends the run at the destroy' >&2; exit 1 ;;
  apply)
    printf '%s\n' "$*" >> "$APPLY_LOG"
    [ -n "${NO_SNAP_APPLY:-}" ] || : > "$SNAP_FILE"
    exit 0 ;;
  *) echo "stub terraform: unexpected $*" >&2; exit 9 ;;
esac
SH
cat > "$T/wr" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$UPLOAD_LOG"
# Do not read the secrets file. An upload log must not gain a secret value.
# CONF_COPY: keep the uploaded config, and end the run at this upload.
if [ -n "${CONF_COPY:-}" ]; then
  while [ $# -gt 1 ]; do
    [ "$1" != --config ] || { cp "$2" "$CONF_COPY"; exit 1; }
    shift
  done
fi
exit 0
SH
chmod +x "$T/bin/curl" "$T/bin/terraform" "$T/wr"
export PATH="$T/bin:$PATH" WR="$T/wr"

lines() { wc -l < "$1" | tr -d ' '; }
set_entry() { # set_entry <build> <hash or empty>
  python3 -I -c '
import json, sys
p, build, h = sys.argv[1], sys.argv[2], sys.argv[3]
s = json.load(open(p))
e = {"script": "site-shop", "outbound": True, "build": build}
if h:
    e["config_hash"] = h
s["sites"]["shop"]["entry"] = json.dumps(e, separators=(",", ":"))
with open(p, "w") as f:
    json.dump(s, f)
' "$STATE" "$1" "${2:-}"
}
last_hash() { sed -n 's/.*config_hash=\([0-9a-f]\{64\}\).*/\1/p' "$APPLY_LOG" | tail -1; }
no_secret() {
  local blob
  blob=$(printf '%s' "$OUT"; cat "$UPLOAD_LOG" "$APPLY_LOG")
  if printf '%s' "$blob" | grep -qE 'salt-value-aaa|salt-value-CHANGED|spike-value-bbb|turnstile-value-ccc'; then
    echo 0
  else
    echo 1
  fi
}
run_update() {
  OUT=$("$SITE" update shop 2>&1)
  RC=$?
}

# Direct read of a missing hash, the same call site update makes.
read_entry() { WFP_API="$WFP_API" CLOUDFLARE_API_TOKEN=test KV_ID=kv1 SUB=sub bash -c '. "'"$LIB"'"; entry_build shop; entry_config_hash shop'; }
got_entry=$(read_entry)
check "entry_build reads the recorded build" "$(printf '%s\n' "$got_entry" | sed -n 1p)" "bld-same"
check "entry_config_hash: a site with no hash reads empty" "$(printf '%s\n' "$got_entry" | sed -n 2p)" ""

# #2482: real HTTP failures from the fake KV API must stop the update before writes.
set_entry_status() {
  python3 -I -c '
import json, sys
path, status = sys.argv[1:]
with open(path) as f:
    state = json.load(f)
entry = state["sites"]["shop"]
if status:
    entry["entry_status"] = int(status)
else:
    entry.pop("entry_status", None)
with open(path, "w") as f:
    json.dump(state, f)
' "$STATE" "$1"
}
u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
for status in 403 502; do
  set_entry_status "$status"
  CF_RETRY_TRIES=1 run_update
  check "KV HTTP $status: update refuses before upload or apply" "$RC:$(lines "$UPLOAD_LOG"):$(lines "$APPLY_LOG")" "2:$u0:$a0"
  ok "KV HTTP $status: the operator sees the failed read" "$(printf '%s\n' "$OUT" | grep -q "HTTP $status" && echo 1 || echo 0)"
done
set_entry_status ""

# #5244: with no recorded hash this update would upload (case 1 shows it). A failed read of the shared outputs, or Access
# values that are only partly there, stop it first: exit 2, no upload, no apply.
refused_read() { # refused_read <label> <text the message holds>
  u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
  run_update
  check "$1: exit 2, nothing uploaded, nothing applied" "$RC:$(lines "$UPLOAD_LOG"):$(lines "$APPLY_LOG")" "2:$u0:$a0"
  ok "$1: the message says what failed" "$(printf '%s\n' "$OUT" | grep -q "$2" && echo 1 || echo 0)"
}
export TF_SHARED_FAIL=1
refused_read "a failed read of the shared outputs" 'the shared Terraform outputs did not read'
unset TF_SHARED_FAIL
export TF_SHARED_OUT='{"kv_namespace_id":{"value":"kv1"},"wp_admin_access_app_aud":{"value":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"wp_admin_access_team":{"value":"myteam"}}'
refused_read "an audience with no hostname" 'hostname is missing or malformed'
unset TF_SHARED_OUT
ok "a failed read shows Terraform's own last lines (#5244)" "$(TF_SHARED_FAIL=1 "$SITE" update shop 2>&1 | grep -qF 'Error: Failed to load state' && echo 1 || echo 0)"

# #5244: site.sh up and site update decide the Access settings by the RECORDED hostname. site.sh is run from a copy of the
# tree whose deploy/wr is the upload stand-in (site.sh calls that file by its path).
# deploy and deploy/wfp are real directories with links in them: lib.sh finds its root by physical path.
UPROOT="$T/uproot"; mkdir -p "$UPROOT/deploy/wfp"
for f in "$ROOT"/*; do [ "${f##*/}" = deploy ] || ln -s "$f" "$UPROOT/${f##*/}"; done
for f in "$ROOT"/deploy/*; do case "${f##*/}" in wr|wfp|provision) ;; *) ln -s "$f" "$UPROOT/deploy/${f##*/}" ;; esac; done
cp -R "$ROOT/deploy/provision" "$UPROOT/deploy/provision" # a copy: node gives the renderer its real path, and through a link it prints nothing
for f in "$ROOT"/deploy/wfp/*; do ln -s "$f" "$UPROOT/deploy/wfp/${f##*/}"; done
cp "$T/wr" "$UPROOT/deploy/wr"
cp "$APP/build/opcache.zip" "$T/opcache.keep"; rm -f "$APP/build/opcache.zip"
cp "$ROOT/runtime/opcache-check.py" "$APP/" # site.sh up checks the staged OPcache with it
staged_zips() { # a primed staged build: site.sh up refuses an empty OPcache, and the stand-in build.sh leaves one
  rm -f "$APP/build/opcache.zip"
  python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); [z.writestr("w/%d.bin" % i, "x") for i in range(600)]' "$APP/build/opcache.zip"
}
AUD=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
gate_outputs() { # gate_outputs <covered hostname>
  printf '{"kv_namespace_id":{"value":"kv1"},"wp_admin_access_app_aud":{"value":"%s"},"wp_admin_access_team":{"value":"myteam"},"wp_admin_access_hostname":{"value":"%s"}}' "$AUD" "$1"
}
CONF_SEEN="$T/seen.toml"
has_gate() { [ -s "$CONF_SEEN" ] && grep -qxF "ACCESS_AUD = \"$AUD\"" "$CONF_SEEN" && grep -qxF 'ACCESS_TEAM = "myteam"' "$CONF_SEEN" && echo yes || { [ -s "$CONF_SEEN" ] && ! grep -q '^ACCESS_' "$CONF_SEEN" && echo no || echo unread; }; }
seen() { # seen <up|update> <covered hostname>: yes, no or unread (nothing was uploaded), with this recorded host
  rm -f "$CONF_SEEN"
  if [ "$1" = up ]; then
    staged_zips
    OUT=$(TF_SHARED_OUT="$(gate_outputs "$2")" CONF_COPY="$CONF_SEEN" bash "$UPROOT/deploy/wfp/site.sh" up shop 2>&1)
  else
    OUT=$(TF_SHARED_OUT="$(gate_outputs "$2")" CONF_COPY="$CONF_SEEN" "$SITE" update shop 2>&1)
  fi
  printf '%s\n' "$OUT" > "$T/seen.out"
  has_gate
}
OWN=wp-shop.example.com
kv_probe() { python3 -I -c 'import json, sys; p = sys.argv[1]; s = json.load(open(p)); s["kv_probe"] = sys.argv[2] == "1"; json.dump(s, open(p, "w"))' "$STATE" "$1"; }
kv_probe 1 # site.sh up waits for a test write to the site map
for c in up update; do
  got=$(TF_CD=1 TF_REC_HOST=$OWN seen "$c" "$OWN")
  check "$c: the application covers the recorded host (not the computed one): the upload has the Access settings" "$got" yes
  [ "$got" = yes ] || tail -15 "$T/seen.out" | sed 's/^/   /'
  got=$(TF_CD=1 TF_REC_HOST=$OWN seen "$c" wp-shop.sub.workers.dev)
  check "$c: the application covers the computed host (not the recorded one): the upload has none" "$got" no
done

# #5280: a live site with the Access vars, and a run that has none (the shared stack has no Access outputs).
bindings_status() { python3 -I -c 'import json, sys; p = sys.argv[1]; d = json.load(open(p)); d.pop("bindings_status", None); sys.argv[2] and d.update(bindings_status=int(sys.argv[2])); json.dump(d, open(p, "w"))' "$STATE" "$1"; }
shop_bindings() { STATE="$STATE" B="$1" python3 -I -c 'import json, os; p = os.environ["STATE"]; d = json.load(open(p)); d["sites"]["shop"]["bindings"] = json.loads(os.environ["B"]); json.dump(d, open(p, "w"))'; }
SHOP_BINDINGS=$(python3 -I -c 'import json, sys; print(json.dumps(json.load(open(sys.argv[1]))["sites"]["shop"].get("bindings", [])))' "$STATE")
shop_bindings '[{"type":"plain_text","name":"ACCESS_AUD","text":"value-marker-aud"},{"type":"plain_text","name":"ACCESS_TEAM","text":"value-marker-team"}]'
gate_run() { # gate_run <command...>: on the recorded host, with a staged build
  staged_zips
  u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
  OUT=$(TF_CD=1 TF_REC_HOST=$OWN "$@" 2>&1); RC=$?
  u1=$(lines "$UPLOAD_LOG"); a1=$(lines "$APPLY_LOG")
}
unsaid() { ok "$1: no value of a live setting is printed" "$(printf '%s\n' "$OUT" | grep -q value-marker && echo 0 || echo 1)"; }
UP=(bash "$UPROOT/deploy/wfp/site.sh" up shop)
for c in up update; do
  if [ "$c" = up ]; then cmd=("${UP[@]}"); else cmd=("$SITE" update shop); fi
  gate_run "${cmd[@]}"
  check "$c: the live site has the Access vars and the run has none: exit 2, nothing uploaded, nothing applied" "$RC:$u1:$a1" "2:$u0:$a0"
  ok "$c: it says how to remove them on purpose" "$(printf '%s\n' "$OUT" | grep -qF 'DROP_SETTINGS="ACCESS_AUD ACCESS_TEAM"' && echo 1 || echo 0)"
  unsaid "$c"
done
bindings_status 500
gate_run "${UP[@]}"
check "up: a failed read of the live bindings: exit 2, nothing uploaded, nothing applied" "$RC:$u1:$a1" "2:$u0:$a0"
ok "up: it says that the read failed" "$(printf '%s\n' "$OUT" | grep -qF 'cannot be read (HTTP 500)' && echo 1 || echo 0)"
unsaid "up, failed read"
bindings_status 404
gate_run "${UP[@]}"
# The stand-in site stops after the upload, so these two ask only for the upload.
ok "up: no live Worker (404): it uploads" "$([ "$u1" -gt "$u0" ] && echo 1 || echo 0)"
bindings_status ""
gate_run env DROP_SETTINGS="ACCESS_AUD ACCESS_TEAM" "${UP[@]}"
ok "up: removed on purpose: it uploads" "$([ "$u1" -gt "$u0" ] && echo 1 || echo 0)"
ok "up: ...and says so" "$(printf '%s\n' "$OUT" | grep -qF 'REMOVED on purpose' && echo 1 || echo 0)"
for c in up update; do
  if [ "$c" = up ]; then cmd=("${UP[@]}"); else cmd=("$SITE" update shop); fi
  gate_run env TF_SHARED_OUT="$(gate_outputs "$OWN")" DROP_SETTINGS="ACCESS_AUD,ACCESS_TEAM" "${cmd[@]}"
  ok "$c: DROP_SETTINGS names vars that this run still sets: one line says so" "$([ "$(printf '%s\n' "$OUT" | grep -c 'DROP_SETTINGS names ACCESS_AUD ACCESS_TEAM, but this run still sets them')" = 1 ] && echo 1 || echo 0)"
done
# #5291. fake_set <key> <json>: one answer of the stand-in API; no value takes the key away.
fake_set() { python3 -I -c 'import json, sys; p, k, v = sys.argv[1:4]; d = json.load(open(p)); d.pop(k, None); v and d.update({k: json.loads(v)}); json.dump(d, open(p, "w"))' "$STATE" "$1" "${2:-}"; }
refused() { check "$1: exit 2, nothing uploaded, nothing applied" "$RC:$u1:$a1" "2:$u0:$a0"; }
# A live Worker with no workspace in the list.
fake_set sites "$(python3 -I -c 'import json, sys; s = json.load(open(sys.argv[1]))["sites"]; s["newshop"] = {"bindings": [{"type": "plain_text", "name": "ACCESS_TEAM", "text": "value-marker-team"}]}; print(json.dumps(s))' "$STATE")"
gate_run env SITE_HD_ID=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb bash "$UPROOT/deploy/wfp/site.sh" up newshop
refused "up: a live Worker with no workspace, one Access var"
ok "up: ...and it names that var" "$(printf '%s\n' "$OUT" | grep -qF 'DROP_SETTINGS="ACCESS_TEAM"' && echo 1 || echo 0)"
unsaid "up, no workspace"
fake_set sites "$(python3 -I -c 'import json, sys; s = json.load(open(sys.argv[1]))["sites"]; s.pop("newshop"); print(json.dumps(s))' "$STATE")"
shop_bindings '[]'
fake_set bindings_success false
gate_run "${UP[@]}"
refused "up: a 200 that does not say success"
fake_set bindings_success
fake_set bindings_raw '"not json value-marker"'
gate_run "${UP[@]}"
refused "up: a 200 that is not JSON"
unsaid "up, not JSON"
fake_set bindings_raw
fake_set bindings_status 404
fake_set bindings_error 100119
gate_run "${UP[@]}"
refused "up: a 404 that is not 'script not found'"
fake_set bindings_error
fake_set bindings_status
# The code is printed as three digits or 000.
OUT=$(NAMESPACE=wp-wfp bash -c '. "$0"; api() { printf "no status line"; }; access_live_check site-shop' "$UPROOT/deploy/wfp/lib.sh" 2>&1); RC=$?
ok "a reply with no HTTP code: refused, and printed as HTTP 000" "$([ "$RC" = 2 ] && printf '%s\n' "$OUT" | grep -qF 'cannot be read (HTTP 000)' && echo 1 || echo 0)"
shop_bindings "$SHOP_BINDINGS"

# An audience with no team: the commands that render a user Worker stop with no write; down and remove go on.
only='{"kv_namespace_id":{"value":"kv1"},"wp_admin_access_app_aud":{"value":"'$AUD'"}}'
stops() { # stops <label> <command...>
  local label=$1; shift
  u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
  OUT=$(TF_SHARED_OUT="$only" "$@" 2>&1); RC=$?
  check "$label: exit 2, nothing uploaded, nothing applied" "$RC:$(lines "$UPLOAD_LOG"):$(lines "$APPLY_LOG")" "2:$u0:$a0"
  ok "$label: the message says how to repair it" "$(printf '%s\n' "$OUT" | grep -qF 'run deploy/wfp/up.sh again' && echo 1 || echo 0)"
}
stops "audience only, site.sh up" bash "$UPROOT/deploy/wfp/site.sh" up shop
stops "audience only, site add" "$SITE" add newshop
# #5257: one exported value alone, or a malformed pair, stops before any write, for both kinds.
exported() { # exported <label> <assignments...> -- <command...>
  local label=$1; shift
  local vars=()
  while [ "$1" != -- ]; do vars+=("$1"); shift; done; shift
  staged_zips # without a staged build both commands stop for that reason, and the check would prove nothing
  u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
  rm -f "$T/ws.log"
  OUT=$(env "${vars[@]}" TF_WS_LOG="$T/ws.log" SITE_HD_ID=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb "$@" 2>&1); RC=$?
  check "$label: exit 2, nothing uploaded, nothing applied" "$RC:$(lines "$UPLOAD_LOG"):$(lines "$APPLY_LOG")" "2:$u0:$a0"
  ok "$label: the message names the value" "$(printf '%s\n' "$OUT" | grep -q '^ACCESS_\(AUD\|TEAM\) must be' && echo 1 || echo 0)"
  # #5280: the check at the start of THIS command, not a later one with the same code and words.
  local own='site add: nothing was changed'
  case "$label" in *site.sh*) own='site.sh up newshop: nothing was changed' ;; esac
  ok "$label: it stopped before it read a workspace" "$([ ! -s "$T/ws.log" ] && echo 1 || echo 0)"
  ok "$label: the command under test stopped at its start" "$(printf '%s\n' "$OUT" | grep -qxF "$own" && { [ "${own%% *}" = site.sh ] || ! printf '%s\n' "$OUT" | grep -q '^site\.sh up'; } && echo 1 || echo 0)"
}
for k in b-dosql a; do
  exported "kind $k, only ACCESS_AUD, site.sh up" "SITE_KIND=$k" "ACCESS_AUD=$AUD" -- bash "$UPROOT/deploy/wfp/site.sh" up newshop
  exported "kind $k, only ACCESS_TEAM, site add" "SITE_KIND=$k" ACCESS_TEAM=myteam -- "$SITE" add newshop
  exported "kind $k, a malformed pair, site add" "SITE_KIND=$k" ACCESS_AUD=short ACCESS_TEAM=myteam -- "$SITE" add newshop
  exported "kind $k, a malformed pair, site.sh up" "SITE_KIND=$k" "ACCESS_AUD=$AUD" ACCESS_TEAM=Not.One -- bash "$UPROOT/deploy/wfp/site.sh" up newshop
done
goes_on() { # goes_on <label> <command...>: it reaches the destroy
  local label=$1; shift
  a0=$(lines "$APPLY_LOG")
  OUT=$(TF_SHARED_OUT="$only" "$@" 2>&1)
  ok "$label: the Access values do not stop it, it reaches the destroy" "$(tail -n +$((a0 + 1)) "$APPLY_LOG" | grep -q '^destroy' && ! printf '%s\n' "$OUT" | grep -q 'access_gate_env' && echo 1 || { printf '%s\n' "$OUT" | tail -15 >&2; echo 0; })"
}
goes_on "audience only, site.sh down" bash "$UPROOT/deploy/wfp/site.sh" down shop
goes_on "audience only, site remove" "$SITE" remove shop

# A warning on Terraform's stderr does not break the read.
rm -f "$CONF_SEEN"
OUT=$(TF_SHARED_WARN=1 TF_SHARED_OUT="$(gate_outputs wp-shop.sub.workers.dev)" CONF_COPY="$CONF_SEEN" "$SITE" update shop 2>&1)
check "a warning on stderr: the outputs are read, and the upload has the Access settings" "$(has_gate)" yes
kv_probe 0
cp "$T/opcache.keep" "$APP/build/opcache.zip"

# 1. No recorded hash: upload once, and say so.
u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
run_update
u1=$(lines "$UPLOAD_LOG"); a1=$(lines "$APPLY_LOG")
ok "no recorded hash: exit 0" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
ok "no recorded hash: reason stated" "$(printf '%s' "$OUT" | grep -Fqx 'site shop: upload build bld-same (was bld-same); reason: no recorded config hash' && echo 1 || echo 0)"
ok "no recorded hash: uploaded once" "$([ "$u1" = $((u0 + 1)) ] && echo 1 || echo 0)"
ok "no recorded hash: the apply records a config hash" "$([ "$a1" = $((a0 + 1)) ] && last_hash | grep -qxE '[0-9a-f]{64}' && echo 1 || echo 0)"
ok "no recorded hash: no secret in the output" "$(no_secret)"
H0=$(last_hash)
[ "$RC" = 0 ] || { echo "$OUT" | sed 's/^/   /'; }

# 2. Same build, same config: nothing to do, no upload.
set_entry bld-same "$H0"
unset PHP_INI TURNSTILE_SECRET FORCE_UPLOAD
export SALT=salt-value-aaa
u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
run_update
u1=$(lines "$UPLOAD_LOG"); a1=$(lines "$APPLY_LOG")
ok "same config: exit 0" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
ok "same config: nothing to do" "$(printf '%s' "$OUT" | grep -Fqx 'site shop: already at build bld-same; nothing to do' && echo 1 || echo 0)"
ok "same config: no upload and no apply" "$([ "$u1" = "$u0" ] && [ "$a1" = "$a0" ] && echo 1 || echo 0)"
ok "same config: no secret in the output" "$(no_secret)"
[ "$RC" = 0 ] || { echo "$OUT" | sed 's/^/   /'; }
OUT=$(TF_SHARED_LOG="$T/shared.reads" "$SITE" update --all 2>&1); RC=$?
check "update --all reads the shared outputs once (#5244)" "$RC:$(lines "$T/shared.reads")" "0:1"

# 3. Same build, changed PHP_INI: upload, reason config changed.
set_entry bld-same "$H0"
export PHP_INI='{"opcache.memory_consumption":"48"}'
u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
run_update
u1=$(lines "$UPLOAD_LOG"); a1=$(lines "$APPLY_LOG")
ok "PHP_INI change: exit 0" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
ok "PHP_INI change: reason config changed" "$(printf '%s' "$OUT" | grep -Fqx 'site shop: upload build bld-same (was bld-same); reason: config changed' && echo 1 || echo 0)"
ok "PHP_INI change: uploaded" "$([ "$u1" = $((u0 + 1)) ] && [ "$a1" = $((a0 + 2)) ] && echo 1 || echo 0)"
ok "PHP_INI change: the apply before the upload keeps the build and empties the hash (#5089)" "$(sed -n "$((a0 + 1))p" "$APPLY_LOG" | grep -Eq 'build=bld-same .*config_hash=( |$)' && echo 1 || echo 0)"
ok "PHP_INI change: no secret in the output" "$(no_secret)"
H1=$(last_hash)
ok "PHP_INI change: the recorded hash differs from the previous one" "$([ -n "$H1" ] && [ "$H1" != "$H0" ] && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | sed 's/^/   /'; }

# 4. Same build, same PHP_INI, secret VALUE only: no upload.
set_entry bld-same "$H1"
export SALT=salt-value-CHANGED
u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
run_update
u1=$(lines "$UPLOAD_LOG"); a1=$(lines "$APPLY_LOG")
ok "secret value only: nothing to do" "$(printf '%s' "$OUT" | grep -Fqx 'site shop: already at build bld-same; nothing to do' && echo 1 || echo 0)"
ok "secret value only: no upload" "$([ "$RC" = 0 ] && [ "$u1" = "$u0" ] && [ "$a1" = "$a0" ] && echo 1 || echo 0)"
ok "secret value only: no secret in the output" "$(no_secret)"
[ "$RC" = 0 ] || { echo "$OUT" | sed 's/^/   /'; }

# 5. Same build, a new secret key: upload.
set_entry bld-same "$H1"
export TURNSTILE_SECRET=turnstile-value-ccc
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "new secret key: reason config changed" "$(printf '%s' "$OUT" | grep -Fqx 'site shop: upload build bld-same (was bld-same); reason: config changed' && echo 1 || echo 0)"
ok "new secret key: uploaded" "$([ "$RC" = 0 ] && [ "$u1" = $((u0 + 1)) ] && echo 1 || echo 0)"
ok "new secret key: no secret in the output" "$(no_secret)"
H2=$(last_hash)
ok "new secret key: the hash differs from the value-only hash" "$([ -n "$H2" ] && [ "$H2" != "$H1" ] && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | sed 's/^/   /'; }

# 6. FORCE_UPLOAD=1 with the same build and the same config: upload, reason forced.
set_entry bld-same "$H2"
export FORCE_UPLOAD=1
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "FORCE_UPLOAD=1: reason forced" "$(printf '%s' "$OUT" | grep -Fqx 'site shop: upload build bld-same (was bld-same); reason: forced' && echo 1 || echo 0)"
ok "FORCE_UPLOAD=1: uploaded" "$([ "$RC" = 0 ] && [ "$u1" = $((u0 + 1)) ] && echo 1 || echo 0)"
ok "FORCE_UPLOAD=1: no secret in the output" "$(no_secret)"
[ "$RC" = 0 ] || { echo "$OUT" | sed 's/^/   /'; }

# 7. #533: a site recorded before the scheduled snapshot (no snapshot_token in its workspace): the
# update applies the workspace ONCE first, with the recorded build and hash, then uploads with
# SNAPSHOT_TOKEN (a new secret key name, so the hash changes: reason config changed).
unset FORCE_UPLOAD
# The hash such a site recorded: this config with the secret key names it had (no SNAPSHOT_TOKEN).
printf '{"WP_SALT":"x","SPIKE_TOKEN":"x","TURNSTILE_SECRET":"x"}' > "$T/old-sec.json"
HOLD=$(bash -c '. "'"$LIB"'"; config_hash "'"$APP"'/wrangler.deploy.wfp-shop.toml" "'"$T"'/old-sec.json"')
ok "  (the pre-#533 hash is a hash, and differs from the one with the token)" "$(printf '%s' "$HOLD" | grep -qxE '[0-9a-f]{64}' && [ "$HOLD" != "$H2" ] && echo 1 || echo 0)"
# 7a. The apply does not make the token (NO_SNAP_APPLY): the update stops before any upload.
set_entry bld-same "$HOLD"
rm -f "$SNAP_FILE"
u0=$(lines "$UPLOAD_LOG")
NO_SNAP_APPLY=1 run_update
u1=$(lines "$UPLOAD_LOG")
ok "no snapshot token after the apply: exit 1, nothing uploaded" "$([ "$RC" = 1 ] && [ "$u1" = "$u0" ] && printf '%s' "$OUT" | grep -Fq 'the snapshot token could not be made; nothing was uploaded' && echo 1 || echo 0)"
# 7b. The apply makes it.
set_entry bld-same "$HOLD"
rm -f "$SNAP_FILE"
u0=$(lines "$UPLOAD_LOG"); a0=$(lines "$APPLY_LOG")
run_update
u1=$(lines "$UPLOAD_LOG"); a1=$(lines "$APPLY_LOG")
ok "no snapshot token yet: it says so, and applies the workspace first" "$(printf '%s' "$OUT" | grep -Fq 'site shop: the workspace has no snapshot token yet (#533)' && echo 1 || echo 0)"
ok "  that first apply carries the recorded build and hash, unchanged" "$(sed -n "$((a0 + 1))p" "$APPLY_LOG" | grep -Fq "build=bld-same" && sed -n "$((a0 + 1))p" "$APPLY_LOG" | grep -Fq "config_hash=$HOLD" && echo 1 || echo 0)"
ok "  then it uploads once (a new secret key: config changed), and records the new hash" "$([ "$RC" = 0 ] && [ "$u1" = $((u0 + 1)) ] && [ "$a1" = $((a0 + 3)) ] && printf '%s' "$OUT" | grep -Fqx 'site shop: upload build bld-same (was bld-same); reason: config changed' && [ "$(last_hash)" != "$HOLD" ] && echo 1 || echo 0)"
ok "  no secret in the output (the snapshot token value included)" "$([ "$(no_secret)" = 1 ] && printf '%s' "$OUT" | grep -c snap-value-ddd | grep -qx 0 && echo 1 || echo 0)"
H3=$(last_hash)
[ "$RC" = 0 ] || { echo "$OUT" | sed 's/^/   /'; }
# 8. The token now exists: no extra apply.
set_entry bld-same "$H3"
a0=$(lines "$APPLY_LOG")
run_update
a1=$(lines "$APPLY_LOG")
ok "with the token: no extra apply, nothing to do" "$([ "$RC" = 0 ] && [ "$a1" = "$a0" ] && printf '%s' "$OUT" | grep -Fqx 'site shop: already at build bld-same; nothing to do' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | sed 's/^/   /'; }

# 9. #558: a site's env-only settings are recorded and kept. SREC is the record, LB the live bindings.
SREC="$WFP_S3_ENDPOINT/wp-wfp-shop-media/_build/settings.json"
srec_put() { printf '%s' "$1" | "$REAL_CURL" -s -o /dev/null -X PUT --data-binary @- "$SREC"; }
srec_del() { "$REAL_CURL" -s -o /dev/null -X DELETE "$SREC"; }
srec_get() { "$REAL_CURL" -s "$SREC"; }
live() { STATE="$STATE" B="$1" python3 -I -c 'import json, os; p = os.environ["STATE"]; d = json.load(open(p)); d["sites"]["shop"]["bindings"] = json.loads(os.environ["B"]); json.dump(d, open(p, "w"))'; }
conf_has() { grep -c "^$1 = " "$APP/wrangler.deploy.wfp-shop.toml" 2>/dev/null || true; }
unset PHP_INI TURNSTILE_SECRET FORCE_UPLOAD DROP_SETTINGS
PIN='{"opcache.memory_consumption":"32"}'
# 9a. The ggc-test case (2026-11-14): no record, the LIVE site has PHP_INI, this run does not set it.
srec_del; live '[{"type":"plain_text","name":"PHP_INI","text":"x"},{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "#558 no record, the live site has PHP_INI, the run drops it: REFUSED (exit 2), nothing uploaded" "$([ "$RC" = 2 ] && [ "$u1" = "$u0" ] && printf '%s' "$OUT" | grep -Fq 'the live site has PHP_INI, and this update would DROP it' && echo 1 || echo 0)"
[ "$RC" = 2 ] || { echo "$OUT" | tail -5 | sed 's/^/   /'; }
# 9b. The same with DROP_SETTINGS=PHP_INI: it uploads, and records the settings (no PHP_INI).
u0=$(lines "$UPLOAD_LOG")
DROP_SETTINGS=PHP_INI run_update
u1=$(lines "$UPLOAD_LOG")
ok "#558 DROP_SETTINGS=PHP_INI: the drop is on purpose: uploaded, and the record holds no PHP_INI" "$([ "$RC" = 0 ] && [ "$u1" = $((u0 + 1)) ] && [ "$(conf_has PHP_INI)" = 0 ] && srec_get | python3 -I -c 'import json, sys; d = json.load(sys.stdin); sys.exit(0 if d["v"] == 1 and "PHP_INI" not in d["settings"] else 1)' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -5 | sed 's/^/   /'; }
# 9c. A run WITH PHP_INI: uploaded, and the record now holds it.
live '[{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
PHP_INI=$PIN run_update
ok "#558 a run that sets PHP_INI: uploaded with it, and the record holds it" "$([ "$RC" = 0 ] && [ "$(conf_has PHP_INI)" = 1 ] && srec_get | PIN=$PIN python3 -I -c 'import json, os, sys; d = json.load(sys.stdin); sys.exit(0 if d["settings"].get("PHP_INI") == os.environ["PIN"] else 1)' && echo 1 || echo 0)"
H5=$(last_hash)
# 9d. THE FIX: the next update does NOT set PHP_INI. It is kept from the record: same config, nothing to do.
live '[{"type":"plain_text","name":"PHP_INI","text":"x"},{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-same "$H5"
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "#558 THE FIX: an update without PHP_INI keeps the recorded pin: the same config, nothing to do, no upload" "$([ "$RC" = 0 ] && [ "$u1" = "$u0" ] && printf '%s' "$OUT" | grep -Fq 'settings: PHP_INI kept from the record' && printf '%s' "$OUT" | grep -Fqx 'site shop: already at build bld-same; nothing to do' && [ "$(conf_has PHP_INI)" = 1 ] && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -6 | sed 's/^/   /'; }
# 9e. A new build without PHP_INI: kept, uploaded with it.
set_entry bld-other "$H5"
run_update
ok "#558 a new build without PHP_INI in the run: uploaded WITH the recorded pin" "$([ "$RC" = 0 ] && [ "$(conf_has PHP_INI)" = 1 ] && grep -F 'PHP_INI = ' "$APP/wrangler.deploy.wfp-shop.toml" | grep -Fq '"32"' && echo 1 || echo 0)"
# 9f. A run that sets ANOTHER value replaces it, and says so.
set_entry bld-other "$(last_hash)"
PHP_INI='{"opcache.memory_consumption":"48"}' run_update
ok "#558 a run with another PHP_INI replaces the recorded one, and says so" "$([ "$RC" = 0 ] && printf '%s' "$OUT" | grep -Fq 'PHP_INI is set by this run (it replaces the recorded value)' && srec_get | grep -Fq '48' && echo 1 || echo 0)"
# 9g. A recorded secret the run does not have: refused before anything changes.
srec_put '{"v": 1, "settings": {}, "secrets": ["TURNSTILE_SECRET"]}'
set_entry bld-other "$(last_hash)"
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "#558 the site has TURNSTILE_SECRET and the run does not: REFUSED (exit 2), nothing uploaded" "$([ "$RC" = 2 ] && [ "$u1" = "$u0" ] && printf '%s' "$OUT" | grep -Fq 'a required secret is missing from this run' && echo 1 || echo 0)"
# 9h. Live bindings that cannot be read, on an upload: refused, never read as "nothing to drop".
srec_del
python3 -I -c 'import json, sys; p = sys.argv[1]; d = json.load(open(p)); d["bindings_status"] = 500; json.dump(d, open(p, "w"))' "$STATE"
set_entry bld-other "$(last_hash)"
run_update
ok "#558 the live bindings cannot be read: REFUSED (exit 2)" "$([ "$RC" = 2 ] && printf '%s' "$OUT" | grep -Fq 'cannot be read' && echo 1 || echo 0)"
python3 -I -c 'import json, sys; p = sys.argv[1]; d = json.load(open(p)); d.pop("bindings_status", None); json.dump(d, open(p, "w"))' "$STATE"
# 9i. A DROP_SETTINGS that names an unknown setting is refused.
DROP_SETTINGS=NOT_A_SETTING run_update
ok "#558 DROP_SETTINGS with an unknown name: REFUSED" "$([ "$RC" = 2 ] && echo 1 || echo 0)"
# 9j. The local -x list in site update is exactly lib.sh SITE_SETTINGS (a new setting cannot be missed).
want=$(bash -c '. "'"$LIB"'"; printf "%s\n" $SITE_SETTINGS' | sort | tr '\n' ' ')
got=$(sed -n '/^  local -x PHP_INI=/p' "$SITE" | grep -oE '[A-Z_]+="\$\{' | sed 's/="\${//' | sort | tr '\n' ' ')
pyl=$(python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import site_settings; print(" ".join(sorted(site_settings.SETTINGS)) + " ")' "$(dirname "$LIB")")
ok "#558 the settings list is the same in lib.sh, site update (local -x) and site_settings.py" "$([ -n "$want" ] && [ "$want" = "$got" ] && [ "$want" = "$pyl" ] && echo 1 || echo 0)"
# 9k. Measurement flags are never kept (the lead's ruling on #561): HEADROOM_PROBE KILLS the isolate,
# so after one measurement run it must go OFF by itself, said, and never refused.
srec_del; live '[{"type":"plain_text","name":"HEADROOM_PROBE","text":"on"},{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "#558 the live site has HEADROOM_PROBE and the run does not: NOT refused, uploaded WITHOUT it, and the log says it is now off" "$([ "$RC" = 0 ] && [ "$u1" = $((u0 + 1)) ] && [ "$(conf_has HEADROOM_PROBE)" = 0 ] && printf '%s' "$OUT" | grep -Fq 'HEADROOM_PROBE was on and is now OFF: measurement flags are never kept' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -5 | sed 's/^/   /'; }
set_entry bld-other "$(last_hash)"
HEADROOM_PROBE=on MEM_LEDGER=on run_update
ok "#558 a run with HEADROOM_PROBE=on MEM_LEDGER=on renders them, and the record holds NEITHER" "$([ "$RC" = 0 ] && [ "$(conf_has HEADROOM_PROBE)" = 1 ] && [ "$(conf_has MEM_LEDGER)" = 1 ] && srec_get | python3 -I -c 'import json, sys; d = json.load(sys.stdin); sys.exit(0 if not {"HEADROOM_PROBE", "MEM_LEDGER", "WFP_PHP_ENV"} & set(d["settings"]) else 1)' && echo 1 || echo 0)"
# #1008 step 2: the four per-route headroom gates, "off" for a measurement arm: rendered, never recorded.
APP_PASSWORD_HEADROOM=off PRODUCT_HEADROOM=off COMMENT_HEADROOM=off NAV_HEADROOM=off run_update
ok "#1008 a run with the four headroom gates off renders all four, and the record holds none" "$([ "$RC" = 0 ] && [ "$(conf_has APP_PASSWORD_HEADROOM)" = 1 ] && [ "$(conf_has PRODUCT_HEADROOM)" = 1 ] && [ "$(conf_has COMMENT_HEADROOM)" = 1 ] && [ "$(conf_has NAV_HEADROOM)" = 1 ] && srec_get | python3 -I -c 'import json, sys; d = json.load(sys.stdin); sys.exit(0 if not {"APP_PASSWORD_HEADROOM", "PRODUCT_HEADROOM", "COMMENT_HEADROOM", "NAV_HEADROOM"} & set(d["settings"]) else 1)' && echo 1 || echo 0)"
PRODUCT_HEADROOM=on run_update
ok "#1008 a headroom gate set to anything but off is refused" "$([ "$RC" != 0 ] && printf '%s' "$OUT" | grep -Fq 'PRODUCT_HEADROOM must be off or unset' && echo 1 || echo 0)"
# #628 (the lead's ruling): PAGE_CACHE_PRODUCT_TTL is a RECORDED setting. An override is kept by the next
# update that does not pass it, DROP_SETTINGS drops it, and a bad value is refused before any upload.
PAGE_CACHE_PRODUCT_TTL=60 run_update
ok "#628 a run with PAGE_CACHE_PRODUCT_TTL=60 renders it and RECORDS it" "$([ "$RC" = 0 ] && [ "$(conf_has PAGE_CACHE_PRODUCT_TTL)" = 1 ] && srec_get | python3 -I -c 'import json, sys; d = json.load(sys.stdin); sys.exit(0 if d["settings"].get("PAGE_CACHE_PRODUCT_TTL") == "60" else 1)' && echo 1 || echo 0)"
live '[{"type":"plain_text","name":"PAGE_CACHE_PRODUCT_TTL","text":"60"},{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
run_update
ok "#628 the next update without it KEEPS the recorded 60" "$([ "$RC" = 0 ] && grep -q '^PAGE_CACHE_PRODUCT_TTL = "60"' "$APP/wrangler.deploy.wfp-shop.toml" && echo 1 || echo 0)"
DROP_SETTINGS=PAGE_CACHE_PRODUCT_TTL run_update
ok "#628 DROP_SETTINGS=PAGE_CACHE_PRODUCT_TTL drops the override (this test site is not a store, so nothing renders)" "$([ "$RC" = 0 ] && [ "$(conf_has PAGE_CACHE_PRODUCT_TTL)" = 0 ] && echo 1 || echo 0)"
live '[{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
u0=$(lines "$UPLOAD_LOG")
PAGE_CACHE_PRODUCT_TTL=601 run_update
ok "#628 a run with PAGE_CACHE_PRODUCT_TTL=601 is refused before any upload" "$([ "$RC" != 0 ] && [ "$(lines "$UPLOAD_LOG")" = "$u0" ] && echo 1 || echo 0)"
live '[{"type":"plain_text","name":"HEADROOM_PROBE","text":"on"},{"type":"plain_text","name":"MEM_LEDGER","text":"on"},{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
run_update
ok "#558 the next run without them turns BOTH off, and says so for each" "$([ "$RC" = 0 ] && [ "$(conf_has HEADROOM_PROBE)" = 0 ] && [ "$(conf_has MEM_LEDGER)" = 0 ] && printf '%s' "$OUT" | grep -Fq 'HEADROOM_PROBE was on and is now OFF' && printf '%s' "$OUT" | grep -Fq 'MEM_LEDGER was on and is now OFF' && echo 1 || echo 0)"
DROP_SETTINGS=HEADROOM_PROBE run_update
ok "#558 DROP_SETTINGS naming a measurement flag is a no-op, not a refusal" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
srec_del; live '[{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
# 9l. THE GUARD for the next new setting: every env name render_user and its helpers read must be a
# recorded setting, or named here with why it is not. A new one fails this until it is listed.
derived=$(python3 -I - "$LIB" <<'PY2'
import re, sys
s = open(sys.argv[1]).read()
funcs = {m.group(1): m.group(2) for m in re.finditer(r'^([a-z_][a-z0-9_]*)\(\) \{(.*?)^\}', s, re.S | re.M)}
seen, todo, names = {"render_user"}, ["render_user"], set()
while todo:
    b = funcs[todo.pop()]
    names |= set(re.findall(r'\$\{?!?([A-Z][A-Z0-9_]+)', b))
    for m in re.findall(r'\bfor \w+ in ([A-Z0-9_ ]+);', b):
        names |= set(m.split())
    for g in funcs:
        if g not in seen and re.search(r'(?<![A-Za-z0-9_])' + g + r'(?![A-Za-z0-9_])', b):
            seen.add(g); todo.append(g)
names.add("HTTP_ALLOW_HOSTS")  # read by node http-allow.mjs, which render_user runs
print(" ".join(sorted(names)))
PY2
)
# Not settings: the deploy's own names (API, APP, the credential, the namespace, the phase B names, a
# constant). OBSERVABILITY is a recorded setting since #1050 (0 and 1; full is never recorded). THROWAWAY (#639): the run's own
# statement that this site is a throwaway, the gate for OBSERVABILITY=full; it must never stick to a
# site across updates, so it is not recorded either (and it renders nothing).
# measurement flags: never recorded, by design (site_settings.py MEASUREMENT): ON only for the run.
# HTTP_ALLOW_HOSTS is a recorded setting (#564). The record stores presence, so empty stays empty.
# TMPDIR: curl_cfg writes the mode-600 curl config there (#581). Not a site setting.
measurement=" APP_PASSWORD_HEADROOM COMMENT_HEADROOM DISPATCH_PERF_LOG EMAIL_FAULT FAULT_INJECT HEADROOM_PROBE HEAP_PROBE MEM_LEDGER NAV_HEADROOM PRODUCT_HEADROOM WFP_PHP_ENV "
# #628: page_cache_product_var reads the build inputs WOO_ACTIVE, IMPORT_PLUGINS and PLUGINS (woo_active_for_build:
# a store renders PAGE_CACHE_PRODUCT_TTL 30). They are recorded BUILD INPUTS (_build/inputs.json, #379), restored
# by use_recorded_inputs before the render, so an update keeps them without SITE_SETTINGS.
buildinputs=" WOO_ACTIVE IMPORT_PLUGINS PLUGINS "
# GONE_LAST, GONE_WAITED (#789): the outputs of the bounded gone check (deploy/lib/gone-wait.sh), set per call, never a setting.
# HEADROOM_GATES (#1008): lib.sh's constant list of the four gate names headroom_off_vars reads, not a setting.
# SITE_KIND (#1319): the site's kind. site add sets it from the run's KIND; every command on an existing site reads it
# from the workspace state (lib.sh site_vars, REC_KIND: the object cache namespace), so no run's environment sets it.
# ROOT: lib.sh's repo-root constant (line 28, derived from $WFP), not an env input; the thin render_user
# names it on the wrangler-toml.mjs spawn line.
# PURGE_BUDGET_BIND (#699): the per-run purge-budget decision. purge_budget_decide sets it in this shell
# without export, and the thin render_user passes it to the Node child on the spawn line so the child
# matches this shell. A run decision, never a recorded site setting.
# ACCESS_AUD, ACCESS_TEAM (#1700): derived per site by lib.sh access_gate_env from the shared Terraform outputs, set only
# on the Access-covered site. Not operator settings: recording them would carry a stale gate into a later update.
accessderived=" ACCESS_AUD ACCESS_TEAM "
# OUTBOUND (cf1209, pagefeather#2069): lib.sh's name of the outbound Worker (WFP_OUTBOUND, default wp-wfp-outbound). The thin render_user passes it to the Node child so the dispatcher
# config names the right service. A deploy name like NAMESPACE, never a recorded site setting.
notset=" SITE_KIND HEADROOM_GATES API APP CLOUDFLARE_API_TOKEN NAMESPACE OUTBOUND SEARCH_EMBED_PRESET SHARED_DISPATCHER WFP WFP_CUSTOM_DOMAIN WFP_SUBDOMAIN WFP_ZONE_ID TMPDIR THROWAWAY GONE_LAST GONE_WAITED ROOT PURGE_BUDGET_BIND$measurement$buildinputs$accessderived"
settings=" $(bash -c '. "'"$LIB"'"; echo $SITE_SETTINGS') "
miss=""; for n in $derived; do case "$settings$notset" in *" $n "*) ;; *) miss="$miss $n" ;; esac; done
ok "#558 every env name render_user reads is a recorded setting or named with a reason (missing:${miss:- none})" "$([ -z "$miss" ] && [ -n "$derived" ] && printf '%s\n' $derived | grep -qx HEADROOM_PROBE && echo 1 || echo 0)"
inacc=1; case "$settings" in *" ACCESS_AUD "*|*" ACCESS_TEAM "*) inacc=0 ;; esac
ok "#1700 ACCESS_AUD and ACCESS_TEAM are not recorded settings (derived per site)" "$inacc"
pym=" $(python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import site_settings; print(" ".join(sorted(site_settings.MEASUREMENT)))' "$(dirname "$LIB")") "
inset=0; for m in $measurement; do case "$settings" in *" $m "*) inset=1 ;; esac; done
ok "#558 the measurement flags named here are site_settings.py MEASUREMENT, and none is a recorded setting" "$([ "$pym" = "$measurement" ] && [ "$inset" = 0 ] && echo 1 || echo 0)"
unset PHP_INI DROP_SETTINGS HEADROOM_PROBE MEM_LEDGER

# 9m. #564: HTTP_ALLOW_HOSTS has three states. Unset is the default list. Set, including
# empty, is that exact list (empty denies every host). An update run that does not
# export it must keep the recorded state. These run through site update, offline.
allow_is() { grep -qxF "HTTP_ALLOW_HOSTS = \"$1\"" "$APP/wrangler.deploy.wfp-shop.toml"; }
rec_allow() {
  srec_get | python3 -I -c 'import json, sys
raw = sys.stdin.read()
try:
    d = json.loads(raw)
except Exception:
    print("NOJSON")
    raise SystemExit
h = d.get("settings", {}).get("HTTP_ALLOW_HOSTS", None)
print("ABSENT" if h is None else json.dumps(h, sort_keys=True))'
}
CUSTOM='.wordpress.org,paypal.com'
CUSTOM_REC='{"set": true, "value": ".wordpress.org,paypal.com"}'
EMPTY_REC='{"set": true, "value": ""}'
DEFAULT_ALLOW='.wordpress.org,.woocommerce.com,.gravatar.com'
srec_del
live '[{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
unset HTTP_ALLOW_HOSTS
set_entry bld-other "$(last_hash)"
HTTP_ALLOW_HOSTS="$CUSTOM" run_update
ok "#564 a run that sets a custom list renders it and records it with presence" "$([ "$RC" = 0 ] && allow_is "$CUSTOM" && [ "$(rec_allow)" = "$CUSTOM_REC" ] && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
Hallow=$(last_hash)
unset HTTP_ALLOW_HOSTS
set_entry bld-same "$Hallow"
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "#564 an update without the variable keeps the custom list" "$([ "$RC" = 0 ] && [ "$u1" = "$u0" ] && allow_is "$CUSTOM" && [ "$(rec_allow)" = "$CUSTOM_REC" ] && printf '%s' "$OUT" | grep -Fq 'settings: HTTP_ALLOW_HOSTS kept from the record' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
set_entry bld-other "$(last_hash)"
HTTP_ALLOW_HOSTS= run_update
ok "#564 a run that sets an empty list renders empty and records it set" "$([ "$RC" = 0 ] && allow_is "" && [ "$(rec_allow)" = "$EMPTY_REC" ] && printf '%s' "$OUT" | grep -Fq 'HTTP_ALLOW_HOSTS is set by this run (it replaces the recorded value)' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
Hempty=$(last_hash)
unset HTTP_ALLOW_HOSTS
set_entry bld-same "$Hempty"
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "#564 an update without the variable keeps the empty list" "$([ "$RC" = 0 ] && [ "$u1" = "$u0" ] && allow_is "" && [ "$(rec_allow)" = "$EMPTY_REC" ] && printf '%s' "$OUT" | grep -Fq 'settings: HTTP_ALLOW_HOSTS kept from the record' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
set_entry bld-other "$(last_hash)"
HTTP_ALLOW_HOSTS="$CUSTOM" run_update
ok "#564 a run that sets the list replaces the recorded one" "$([ "$RC" = 0 ] && allow_is "$CUSTOM" && [ "$(rec_allow)" = "$CUSTOM_REC" ] && printf '%s' "$OUT" | grep -Fq 'HTTP_ALLOW_HOSTS is set by this run (it replaces the recorded value)' && echo 1 || echo 0)"
# A site never given the variable: no presence in the record, the run does not set it, both updates render the default.
srec_put '{"v": 1, "settings": {}, "secrets": []}'
unset HTTP_ALLOW_HOSTS
set_entry bld-other "$(last_hash)"
run_update
ok "#564 a site never given HTTP_ALLOW_HOSTS renders the default list" "$([ "$RC" = 0 ] && allow_is "$DEFAULT_ALLOW" && [ "$(rec_allow)" = "ABSENT" ] && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
Hdef=$(last_hash)
set_entry bld-same "$Hdef"
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "#564 the next update, still without the variable, keeps the default" "$([ "$RC" = 0 ] && [ "$u1" = "$u0" ] && allow_is "$DEFAULT_ALLOW" && [ "$(rec_allow)" = "ABSENT" ] && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
# DROP returns to the default. Empty would deny every host, so a drop must not export an empty list.
set_entry bld-other "$(last_hash)"
HTTP_ALLOW_HOSTS="$CUSTOM" run_update
set_entry bld-other "$(last_hash)"
unset HTTP_ALLOW_HOSTS
DROP_SETTINGS=HTTP_ALLOW_HOSTS run_update
ok "#564 DROP_SETTINGS=HTTP_ALLOW_HOSTS returns the site to the default list" "$([ "$RC" = 0 ] && allow_is "$DEFAULT_ALLOW" && [ "$(rec_allow)" = "ABSENT" ] && printf '%s' "$OUT" | grep -Fq 'HTTP_ALLOW_HOSTS DROPPED on purpose' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
unset HTTP_ALLOW_HOSTS DROP_SETTINGS

# 9n. WOO_EXTRAS (#667): off is a recorded setting. Unset keeps a recorded off.
# A live var with no record and no value in this run is a drop, and is refused.
srec_del
live '[{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
WOO_EXTRAS=off run_update
ok "#667 WOO_EXTRAS=off renders the var and records off" "$([ "$RC" = 0 ] && [ "$(conf_has WOO_EXTRAS)" = 1 ] && grep -Fqx 'WOO_EXTRAS = "off"' "$APP/wrangler.deploy.wfp-shop.toml" && srec_get | python3 -I -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("settings",{}).get("WOO_EXTRAS")=="off" else 1)' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
Hoff=$(last_hash)
unset WOO_EXTRAS
set_entry bld-same "$Hoff"
u0=$(lines "$UPLOAD_LOG")
run_update
u1=$(lines "$UPLOAD_LOG")
ok "#667 an update without WOO_EXTRAS keeps the recorded off" "$([ "$RC" = 0 ] && [ "$u1" = "$u0" ] && [ "$(conf_has WOO_EXTRAS)" = 1 ] && printf '%s' "$OUT" | grep -Fq 'settings: WOO_EXTRAS kept from the record' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
srec_del
live '[{"type":"plain_text","name":"WOO_EXTRAS","text":"off"},{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
u0=$(lines "$UPLOAD_LOG")
unset WOO_EXTRAS
run_update
u1=$(lines "$UPLOAD_LOG")
ok "#667 the live site has WOO_EXTRAS and this run does not: REFUSED, nothing uploaded" "$([ "$RC" = 2 ] && [ "$u1" = "$u0" ] && printf '%s' "$OUT" | grep -Fq 'would DROP it' && printf '%s' "$OUT" | grep -Fq 'WOO_EXTRAS' && echo 1 || echo 0)"
srec_put '{"v": 1, "settings": {"WOO_EXTRAS": "off"}, "secrets": []}'
live '[{"type":"plain_text","name":"WOO_EXTRAS","text":"off"},{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
unset WOO_EXTRAS
DROP_SETTINGS=WOO_EXTRAS run_update
ok "#667 DROP_SETTINGS=WOO_EXTRAS drops it: no var, and the record does not keep it" "$([ "$RC" = 0 ] && [ "$(conf_has WOO_EXTRAS)" = 0 ] && srec_get | python3 -I -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if "WOO_EXTRAS" not in d.get("settings",{}) else 1)' && printf '%s' "$OUT" | grep -Fq 'WOO_EXTRAS DROPPED on purpose' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
unset WOO_EXTRAS DROP_SETTINGS

# 9o. PACK_STORE (#3212): on is a recorded setting; an update that does not export it keeps the record.
srec_del
live '[{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
PACK_STORE=on run_update
ok "#3212 PACK_STORE=on renders the var and records on" "$([ "$RC" = 0 ] && grep -Fqx 'PACK_STORE = "on"' "$APP/wrangler.deploy.wfp-shop.toml" && srec_get | python3 -I -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("settings",{}).get("PACK_STORE")=="on" else 1)' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
Hps=$(last_hash)
unset PACK_STORE
set_entry bld-same "$Hps"
run_update
ok "#3212 an update without PACK_STORE keeps the recorded on" "$([ "$RC" = 0 ] && [ "$(conf_has PACK_STORE)" = 1 ] && printf '%s' "$OUT" | grep -Fq 'settings: PACK_STORE kept from the record' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
unset PACK_STORE

# 9o. #715 review2 2: OBJECT_START_BY_S (the #708 escape hatch) is a recorded setting: set once, an update
# without it keeps it, so the next deploy never silently re-enables the start-by.
srec_del
live '[{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
OBJECT_START_BY_S=off run_update
ok "#715 OBJECT_START_BY_S=off renders the var and records it" "$([ "$RC" = 0 ] && grep -Fqx 'OBJECT_START_BY_S = "off"' "$APP/wrangler.deploy.wfp-shop.toml" && srec_get | python3 -I -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("settings",{}).get("OBJECT_START_BY_S")=="off" else 1)' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
Hsb=$(last_hash)
unset OBJECT_START_BY_S
set_entry bld-same "$Hsb"
run_update
ok "#715 an update without OBJECT_START_BY_S keeps the recorded off" "$([ "$RC" = 0 ] && grep -Fqx 'OBJECT_START_BY_S = "off"' "$APP/wrangler.deploy.wfp-shop.toml" && printf '%s' "$OUT" | grep -Fq 'OBJECT_START_BY_S kept from the record' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
OBJECT_CALL_DEADLINE_S=120 run_update
ok "#715 OBJECT_CALL_DEADLINE_S=120 is recorded too" "$([ "$RC" = 0 ] && grep -Fqx 'OBJECT_CALL_DEADLINE_S = "120"' "$APP/wrangler.deploy.wfp-shop.toml" && srec_get | python3 -I -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("settings",{}).get("OBJECT_CALL_DEADLINE_S")=="120" else 1)' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
unset OBJECT_CALL_DEADLINE_S
DROP_SETTINGS="OBJECT_START_BY_S OBJECT_CALL_DEADLINE_S" run_update
ok "#715 DROP_SETTINGS returns both to the code default" "$([ "$RC" = 0 ] && ! grep -q '^OBJECT_START_BY_S\|^OBJECT_CALL_DEADLINE_S' "$APP/wrangler.deploy.wfp-shop.toml" && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
unset DROP_SETTINGS
srec_del

# 9p. #721: OBJECT_DISCONNECT_SHED=off is recorded, and an update without it keeps it.
srec_del
live '[{"type":"plain_text","name":"SITE_ORIGIN","text":"y"}]'
set_entry bld-other "$(last_hash)"
OBJECT_DISCONNECT_SHED=off run_update
ok "#721 OBJECT_DISCONNECT_SHED=off renders and records it" "$([ "$RC" = 0 ] && grep -Fqx 'OBJECT_DISCONNECT_SHED = "off"' "$APP/wrangler.deploy.wfp-shop.toml" && srec_get | python3 -I -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("settings",{}).get("OBJECT_DISCONNECT_SHED")=="off" else 1)' && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
Hds=$(last_hash)
unset OBJECT_DISCONNECT_SHED
set_entry bld-same "$Hds"
run_update
ok "#721 an update without it keeps the recorded off" "$([ "$RC" = 0 ] && grep -Fqx 'OBJECT_DISCONNECT_SHED = "off"' "$APP/wrangler.deploy.wfp-shop.toml" && echo 1 || echo 0)"
[ "$RC" = 0 ] || { echo "$OUT" | tail -8 | sed 's/^/   /'; }
srec_del

echo "$fails failing check(s)"
exit "$fails"
