#!/bin/bash
# #5089: one clone has ONE selected-workspace file, so a second site command moved it under the first: the first one's apply
# then ran in the other site's workspace and deleted that site's map entry and hold. Each data command of the site root now
# names its workspace, and one changing command per site runs at a time. The real site and site.sh run against a stand-in
# terraform that keeps a selection file and follows TF_WORKSPACE as terraform does, and a stand-in API.
#   deploy/wfp/tests/site-pin-lock-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/site-pin.XXXXXX")
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin" "$T/home" "$T/root" "$T/kv" "$T/tf"
cp -R "$HERE/../.." "$T/root/deploy"
# site.sh up uploads the staged build, and refuses one with no primed OPcache (#5225).
mkdir -p "$T/root/runtime/build"; cp "$HERE/../../../runtime/opcache-check.py" "$T/root/runtime/"
printf 'export default "b1";\n' > "$T/root/runtime/build/build-id.js"
python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); [z.writestr("w/%d.bin" % i, "x") for i in range(600)]' "$T/root/runtime/build/opcache.zip"

# The API: the workers.dev subdomain and the KV values ($T/kv/<key>). Every other read is 404: that part is not there.
cat > "$T/api.py" <<'PY'
import http.server, os, sys
T = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def reply(self, code, body):
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body.encode())
    def any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        if self.path.endswith("/workers/subdomain"):
            return self.reply(200, '{"success":true,"result":{"subdomain":"sub"}}')
        if "/values/" in self.path:
            p = os.path.join(T, "kv", self.path.rsplit("/", 1)[1])
            if self.command == "GET" and os.path.exists(p):
                with open(p) as f:
                    return self.reply(200, f.read())
        if self.command == "GET" and self.path.split("?")[0].endswith(("/scripts", "/configs", "/namespaces")):
            return self.reply(200, '{"success":true,"result":[]}')
        if self.command == "GET":
            return self.reply(404, '{"success":false,"errors":[{"code":10007}]}')
        self.reply(200, '{"success":true,"result":{}}')
    do_GET = do_PUT = do_POST = do_DELETE = any
    def log_message(self, *a):
        pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
with open(os.path.join(T, "port.tmp"), "w") as f:
    f.write(str(s.server_address[1]))
os.rename(os.path.join(T, "port.tmp"), os.path.join(T, "port"))
s.serve_forever()
PY
python3 -I "$T/api.py" "$T" & api_pid=$!
bg=""
trap 'kill $api_pid $bg 2>/dev/null; wait $api_pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done

# The terraform stand-in. The working directory is the root. The workspace of a call is TF_WORKSPACE, else the root's selection
# file, else default. As terraform does: init creates the workspace TF_WORKSPACE names, and the shared root has outputs in
# default only. The log line is "<root> <workspace> <args>". An apply whose hostname differs from the workspace's recorded one
# replaces the map entry: the old key is deleted.
cat > "$T/bin/terraform" <<'SH'
#!/bin/bash
root=${PWD##*/}; S=$TFS/tf
sel=$(cat .terraform-sel 2>/dev/null || echo default); ws=${TF_WORKSPACE:-$sel}
echo "$root $ws $*" >> "$TFS/tf.log"
have() { [ "$1" = default ] || grep -qx "$1" "$S/$root.ws" 2>/dev/null; }
make_ws() { have "$1" || echo "$1" >> "$S/$root.ws"; }
var() { local a; for a in "${VARGS[@]}"; do case "$a" in "$1="*) printf '%s' "${a#*=}"; return ;; esac; done; }
VARGS=("$@")
case "$1" in
  init)
    # As terraform does when the selected workspace is gone: local state makes it again; with a backend block ($TFS/backend
    # here) init fails, or selects default when no other workspace is left.
    if [ -n "${TF_WORKSPACE:-}" ]; then make_ws "$TF_WORKSPACE"
    elif ! have "$sel"; then
      if [ ! -e "$TFS/backend" ]; then make_ws "$sel"
      elif [ -s "$S/$root.ws" ]; then printf 'Error: Currently selected workspace "%s" does not exist\n' "$sel" >&2; exit 1
      else echo default > .terraform-sel; fi
    fi ;;
  workspace)
    case "$2" in
      list) echo '* default'; sed 's/^/  /' "$S/$root.ws" 2>/dev/null ;;
      select)
        [ -z "${TF_WORKSPACE:-}" ] || { echo 'The selected workspace is currently overridden using the TF_WORKSPACE environment variable.' >&2; exit 1; }
        n=${!#}; [ "$3" != -or-create ] || make_ws "$n"; have "$n" || exit 1; echo "$n" > .terraform-sel ;;
      delete)
        # STUB_TAKE: another command of this clone selects this workspace just before the delete. The file fail-delete: it fails.
        # STUB_INIT: another command of this clone runs init just after the delete; its exit status goes to init-rc.
        [ -z "${STUB_TAKE:-}" ] || { echo "$3" > .terraform-sel; ws=${TF_WORKSPACE:-$3}; }
        [ ! -e "$TFS/fail-delete" ] || { echo 'Error: delete failed' >&2; exit 1; }
        [ "$3" != "$ws" ] || { printf 'Workspace "%s" is your active workspace.\n' "$3" >&2; exit 1; }
        grep -vx "$3" "$S/$root.ws" > "$S/$root.ws.new"; mv "$S/$root.ws.new" "$S/$root.ws"
        [ -z "${STUB_INIT:-}" ] || { env -u TF_WORKSPACE "$0" init >/dev/null 2>&1; echo $? > "$TFS/init-rc"; } ;;
    esac ;;
  output)
    # As terraform does: an output of a workspace that is not there makes it, prints nothing and exits 0.
    if [ "$root" = site ] && ! have "$ws"; then make_ws "$ws"; [ "$2" != -json ] || echo '{}'; exit 0; fi
    if [ "$root" = shared ]; then
      if [ "$ws" != default ]; then [ "$2" = -json ] && { echo '{}'; exit 0; }; echo 'Error: Output not found' >&2; exit 1; fi
      case "$2" in
        -raw) [ "$3" != kv_namespace_id ] || printf kv1 ;;
        -json) echo '{"kv_namespace_id":{"value":"kv1"},"wp_admin_access_app_aud":{"value":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"wp_admin_access_team":{"value":"myteam"},"wp_admin_access_hostname":{"value":"shop.example.com"}}' ;;
      esac
    else
      case "$2 ${3:-}" in
        "-raw name") printf '%s' "$ws" ;;
        "-raw hostname") printf 'wp-%s.sub.workers.dev' "$ws" ;;
        "-raw data_hold") cat "$S/$ws.hold" 2>/dev/null || true ;;  # never held: an empty output
        "-raw spike_token") printf 'tok-%s' "$ws" ;;
        "-raw r2_endpoint"|"-raw snapshot_token") printf x ;;
        -json*) echo '{"admin_password":{"value":"p"},"spike_token":{"value":"s"}}' ;;
        *) echo 'Error: Output not found' >&2; exit 1 ;;
      esac
    fi ;;
  state) echo cloudflare_workers_kv.entry ;;
  apply)
    host=""; hold=""; name=""
    for a in "$@"; do case "$a" in hostname=*) host=${a#*=} ;; data_hold=*) hold=${a#*=} ;; name=*) name=${a#*=} ;; esac; done
    old=$(cat "$S/$ws.host" 2>/dev/null || true)
    [ -z "$old" ] || [ "$old" = "$host" ] || rm -f "$TFS/kv/$old"
    echo "$host" > "$S/$ws.host"; printf '%s' "$hold" > "$S/$ws.hold"
    printf '{"script":"site-%s","build":"b1","config_hash":"h1","data_hold":"%s"}' "$name" "$hold" > "$TFS/kv/$host" ;;
  destroy) rm -f "$TFS/kv/$(cat "$S/$ws.host" 2>/dev/null || echo none)" ;;
esac
exit 0
SH
# curl: a site's own origin (the row count after a restore) answers nothing; the rest is the real curl to the stand-in API.
REAL_CURL=$(command -v curl)
cat > "$T/bin/curl" <<SH
#!/bin/sh
for a in "\$@"; do case "\$a" in https://wp-*) exit 0 ;; esac; done
exec "$REAL_CURL" "\$@"
SH
# wrangler: never the real one (site.sh calls the wrapper of its own tree). A delete of a script that is not there.
printf '#!/bin/sh\nexit 0\n' > "$T/root/deploy/wr"
chmod +x "$T/bin/terraform" "$T/bin/curl" "$T/root/deploy/wr"
# The snapshot tool: the FIRST data restore of site one waits for $T/release, so another command can run meanwhile.
cat > "$T/snapshot.py" <<'PY'
import os, sys, time
T = os.environ["TFS"]
if "//wp-one." in sys.argv[2]:
    try:
        fd = os.open(os.path.join(T, "blocked"), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        sys.exit(0)
    os.write(fd, str(os.getpid()).encode())
    os.close(fd)
    for _ in range(600):
        if os.path.exists(os.path.join(T, "release")):
            break
        time.sleep(0.1)
PY

ENVV=(PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN=tok
  ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa NAMESPACE=wp-wfp CF_RETRY_BASE_S=0 PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1
  TFS="$T" WFP_SNAPSHOT="$T/snapshot.py" GONE_WAIT_S=1 GONE_POLL_S=1)
# run <script> <args>: OUT is stdout+stderr, RC the exit status. EXTRA adds one variable.
run() {
  local script=$1; shift
  OUT=$(env -i "${ENVV[@]}" ${EXTRA:+"$EXTRA"} bash "$T/root/deploy/wfp/$script" "$@" 2>&1); RC=$?
  [ -z "${DBG-}" ] || { echo "--- $script $* rc $RC"; printf '%s\n' "$OUT" | sed 's/^/    /' | tail "-${DBG_LINES:-15}"; }
}
reset() { # sites one and two, both held
  local s
  rm -rf "${T:?}/tf" "${T:?}/kv" "${T:?}/blocked" "${T:?}/release" "${T:?}/tf.log"; mkdir -p "$T/tf" "$T/kv"
  rm -f "$T/root/deploy/wfp/terraform/site/.terraform-sel" "$T/root/deploy/wfp/terraform/shared/.terraform-sel"
  printf 'one\ntwo\n' > "$T/tf/site.ws"
  for s in one two; do
    echo "wp-$s.sub.workers.dev" > "$T/tf/$s.host"; printf '%s/snap.ndjson' "$s" > "$T/tf/$s.hold"
    printf '{"script":"site-%s","build":"b1","config_hash":"h1","data_hold":"%s/snap.ndjson"}' "$s" "$s" > "$T/kv/wp-$s.sub.workers.dev"
  done
  : > "$T/tf.log"
}
start_blocked() { # a restore of site one that waits in its data restore; bg is its pid
  env -i "${ENVV[@]}" bash "$T/root/deploy/wfp/site" restore one > "$T/bg.out" 2>&1 & bg=$!
  for _ in $(seq 1 200); do [ -s "$T/blocked" ] && break; sleep 0.1; done
  [ -s "$T/blocked" ] || { echo "FAIL the first restore never reached its data restore"; cat "$T/bg.out"; exit 1; }
}
entry_hold() { python3 -I -c 'import json, sys; print(repr(json.load(open(sys.argv[1])).get("data_hold")))' "$T/kv/wp-$1.sub.workers.dev" 2>/dev/null || echo gone; }
applies() { grep -E '^site [a-z]+ apply' "$T/tf.log" | sed -E 's/^site ([a-z]+) apply.*-var name=([a-z]+) .*/\1:\2/' | paste -sd' ' -; }
says() { printf '%s' "$OUT" | grep -qF -- "$1" && echo 1 || echo 0; }
refused() { [ "$RC" = 2 ] && [ "$(says 'another command is changing this site')" = 1 ] && echo 1 || echo 0; }

reset; start_blocked
run site restore two
ok "a second SITE runs while the first one waits (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
: > "$T/release"; wait "$bg"; rc=$?; bg=""
ok "the first restore ends well (rc $rc)" "$([ "$rc" = 0 ] && echo 1 || echo 0)"
ok "each apply ran in its own site's workspace: $(applies)" "$([ "$(applies)" = 'two:two one:one' ] && echo 1 || echo 0)"
ok "both map entries are there and clear: one $(entry_hold one), two $(entry_hold two)" "$([ "$(entry_hold one)" = "''" ] && [ "$(entry_hold two)" = "''" ] && echo 1 || echo 0)"
ok "every call of the shared root ran in its default workspace" "$(! grep -E '^shared ' "$T/tf.log" | grep -qv '^shared default ' && echo 1 || echo 0)"

reset; start_blocked
run site restore one
ok "a second command of the SAME site is refused at once (rc $RC)" "$(refused)"
ok "...the message says how to find the holder" "$(says 'lsof ')"
run site schedule one
ok "...schedule of that site too (rc $RC)" "$(refused)"
run site.sh up one
ok "...and a direct site.sh up of that site (rc $RC)" "$(refused)"
# Refused before the site root is read or changed: a site.sh child takes the same lock, so its refusal alone proves nothing.
site_calls() { grep -cE '^site [^ ]+ (output|state|workspace|apply|destroy)' "$T/tf.log"; }
for c in update import export add remove; do
  n=$(site_calls); run site "$c" one
  ok "...site $c of that site too, before it reads the site (rc $RC)" "$([ "$(refused)" = 1 ] && [ "$(site_calls)" = "$n" ] && echo 1 || echo 0)"
done
: > "$T/release"; wait "$bg"; bg=""
run site restore one two/x
ok "the lock ends with the command: the same site runs again (rc $RC)" "$([ "$(says 'another command')" = 0 ] && [ "$RC" = 0 ] && echo 1 || echo 0)"

# kill -9: the lock ends when the command AND the process it started are gone.
reset; start_blocked
child=$(cat "$T/blocked")
kill -9 "$bg"; wait "$bg" 2>/dev/null; bg=""
run site restore one
ok "after kill -9 of site, its running data restore still holds the site (rc $RC)" "$(refused)"
kill -9 "$child"
for _ in $(seq 1 100); do kill -0 "$child" 2>/dev/null || break; sleep 0.1; done
run site restore one
ok "when that process is gone too, the next command runs: no stale lock (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"

reset; : > "$T/release"
EXTRA=TF_WORKSPACE=two run site restore one
ok "a TF_WORKSPACE in the operator's environment does not move the command (rc $RC, $(applies))" "$([ "$RC" = 0 ] && [ "$(applies)" = 'one:one' ] && echo 1 || echo 0)"

# The shared outputs still read after a workspace is selected (the Access gate of a covered site comes from them).
got=$(env -i "${ENVV[@]}" TF_WORKSPACE=two bash -c '. "$1"; SITE_TF_WORKSPACE=one; [ "$(tfr site output -raw name)" = one ] || exit 1
  access_gate_env shop.example.com || exit 1; printf "%s:%s" "${ACCESS_AUD:-}" "${ACCESS_TEAM:-}"' _ "$T/root/deploy/wfp/lib.sh" 2>&1)
ok "with a site workspace named, a covered site still gets ACCESS_AUD and ACCESS_TEAM ($got)" "$([ "$got" = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:myteam' ] && echo 1 || echo 0)"

# A data command of the site root with no workspace named would use the selected one: refused, terraform does not run.
reset
got=$(env -i "${ENVV[@]}" bash -c '. "$1"; tfr site output -raw name; echo "rc=$?"; tfr site apply -auto-approve; echo "rc=$?"
  tfr site workspace list >/dev/null; echo "ws=$?"' _ "$T/root/deploy/wfp/lib.sh" 2>&1)
ok "an unnamed output and apply are refused (rc 2 each); workspace list still runs" "$([ "$(grep -c '^rc=2$' <<<"$got")" = 2 ] && [ "$(grep -c 'no workspace named' <<<"$got")" = 2 ] && grep -qx 'ws=0' <<<"$got" && echo 1 || echo 0)"
ok "...and neither reached terraform" "$(! grep -qE '^site [a-z]+ (output|apply)' "$T/tf.log" && echo 1 || echo 0)"

# site remove runs site.sh down as a child, which must not wait for its parent; the workspace is gone after it and stays gone.
reset
run site remove one
ok "site remove: its site.sh child takes the same lock and is not refused (rc $RC)" "$([ "$(says 'another command')" = 0 ] && [ "$RC" = 0 ] && echo 1 || echo 0)"
ok "site remove: the workspace is gone and no later call made it again" "$([ "$(cat "$T/tf/site.ws")" = two ] && ! sed -n '/^site [a-z]* workspace delete one/,$p' "$T/tf.log" | grep -qE '^site one (output|state|apply|destroy|init)' && echo 1 || echo 0)"
# #5159: another command of this clone selects the site's own workspace between the destroy and the delete. The delete does
# not depend on the shared selection, and the selection does not stay on the deleted workspace.
reset
EXTRA=STUB_TAKE=1 run site remove one
ok "site remove: a selection of the same site just before the delete does not stop it (rc $RC)" "$([ "$RC" = 0 ] && [ "$(cat "$T/tf/site.ws")" = two ] && echo 1 || echo 0)"
ok "...and the selection is default after it" "$([ "$(cat "$T/root/deploy/wfp/terraform/site/.terraform-sel")" = default ] && echo 1 || echo 0)"
# #5159: an init of the same clone right after the delete. The selection must not name the deleted workspace then.
for mode in local backend; do
  reset; rm -f "$T/init-rc" "$T/backend"; [ "$mode" = local ] || : > "$T/backend"
  EXTRA=STUB_INIT=1 run site remove one
  ok "site remove, $mode state: an init right after the delete works and does not make the workspace again (rc $RC, init $(cat "$T/init-rc" 2>/dev/null))" "$([ "$RC" = 0 ] && [ "$(cat "$T/init-rc" 2>/dev/null)" = 0 ] && [ "$(cat "$T/tf/site.ws")" = two ] && echo 1 || echo 0)"
done
rm -f "$T/backend"
reset; : > "$T/fail-delete"
run site remove one
ok "a delete that fails after the destroy says so and says what to run (rc $RC)" "$([ "$RC" = 1 ] && [ "$(says 'its empty workspace was NOT deleted')" = 1 ] && [ "$(says 'deploy/wfp/site remove one again')" = 1 ] && echo 1 || echo 0)"
rm -f "$T/fail-delete"; run site remove one
ok "...and the second remove finishes (rc $RC)" "$([ "$RC" = 0 ] && [ "$(cat "$T/tf/site.ws")" = two ] && echo 1 || echo 0)"

# #5159: cross.sh reads each site's outputs by name. The selection does not move, and a TF_WORKSPACE in the environment does
# not stop the read.
reset; echo two > "$T/root/deploy/wfp/terraform/site/.terraform-sel"
fn=$(grep '^site_out()' "$T/root/deploy/wfp/cross.sh")
got=$(env -i "${ENVV[@]}" TF_WORKSPACE=two bash -c 'set -euo pipefail; . "$1"; '"$fn"'
  t=$(site_out one spike_token); printf "%s" "$t"' _ "$T/root/deploy/wfp/lib.sh" 2>&1); rc=$?
ok "cross.sh reads the named site's token with TF_WORKSPACE exported (rc $rc: $got)" "$([ "$rc" = 0 ] && [ "$got" = tok-one ] && echo 1 || echo 0)"
ok "...and the clone's selection did not move" "$([ "$(cat "$T/root/deploy/wfp/terraform/site/.terraform-sel")" = two ] && echo 1 || echo 0)"
body=$(sed -n '/^deploy_probe() {/,/rm -f "$W\/sec.json"$/p' "$T/root/deploy/wfp/cross.sh")
ok "cross.sh reads each probe secret in its own assignment, so a failed read stops it" "$(grep -qF 'salt=$(site_out "$site" wp_salt)' <<<"$body" && grep -qF 'tok=$(site_out "$site" spike_token)' <<<"$body" && echo 1 || echo 0)"

# #5159: the restore command that lib.sh prints names the workspace, and works with another TF_WORKSPACE exported.
reset
help=$(env -i "${ENVV[@]}" bash -c '. "$1"; print_restore_help one https://wp-one.sub.workers.dev wp-wfp-one-media one/s.ndjson' _ "$T/root/deploy/wfp/lib.sh" 2>&1)
cmd=$(sed -n 's/^  or by hand:  SPIKE_TOKEN="$(\(.*\))" python3 .*/\1/p' <<<"$help")
got=$(cd "$T/root" && env -i "${ENVV[@]}" TF_WORKSPACE=two bash -c "$cmd" 2>&1); rc=$?
ok "the printed restore command reads the site's token with TF_WORKSPACE exported (rc $rc: $got)" "$([ -n "$cmd" ] && [ "$rc" = 0 ] && [ "$got" = tok-one ] && echo 1 || echo 0)"
typo=${cmd//select one /select typo }; typo=${typo//TF_WORKSPACE=one/TF_WORKSPACE=typo}
got=$(cd "$T/root" && env -i "${ENVV[@]}" bash -c "$typo" 2>/dev/null); rc=$?
ok "the printed restore command fails for a name with no workspace and makes none (rc $rc)" "$([ "$rc" != 0 ] && [ -z "$got" ] && ! grep -qx typo "$T/tf/site.ws" && echo 1 || echo 0)"
probe=$(sed -n '/^  local salt tok$/,/^  printf .{"WP_SALT"/p' "$T/root/deploy/wfp/cross.sh")
got=$(env -i "${ENVV[@]}" bash -c 'set -euo pipefail; site_out() { :; }; site=one name=crossa W=$1; f() {
'"$probe"'
}; f' _ "$T" 2>&1); rc=$?
ok "cross.sh stops on an empty secret and writes no secrets file (rc $rc)" "$([ "$rc" = 1 ] && [ ! -e "$T/sec.json" ] && grep -q 'is empty' <<<"$got" && echo 1 || echo 0)"

# A name that is no site name is refused before the lock: no shell path error and no lock file.
reset
run site restore a/b
ok "a name with a slash is refused as a name (rc $RC)" "$([ "$RC" = 2 ] && [ "$(says 'bad site name')" = 1 ] && [ "$(says 'No such file')" = 0 ] && echo 1 || echo 0)"
run site restore Foo
ok "a bad name leaves no lock file (rc $RC)" "$([ "$RC" = 2 ] && [ -z "$(find "$T/home" -name '*Foo*' -o -name '*-a')" ] && echo 1 || echo 0)"

# down and up name the workspace for their own data commands (the pins of ws_state and ws in site.sh).
reset
run site.sh down one
ok "site.sh down reads and destroys in the site's workspace (rc $RC)" "$([ "$(says 'no workspace named')" = 0 ] && grep -qE '^site one destroy' "$T/tf.log" && ! grep -qE '^site (two|default) (output|state|apply|destroy)' "$T/tf.log" && echo 1 || echo 0)"
reset
run site.sh up three
ok "site.sh up applies in the new site's workspace (covers up only as far as its first apply) (rc $RC)" "$([ "$(says 'no workspace named')" = 0 ] && grep -qE '^site three apply' "$T/tf.log" && echo 1 || echo 0)"

# tfr_init unsets TF_WORKSPACE: init would make the workspace that it names.
reset
got=$(env -i "${ENVV[@]}" TF_WORKSPACE=typo bash -c '. "$1"; tfr_init site -input=false >/dev/null' _ "$T/root/deploy/wfp/lib.sh" 2>&1); rc=$?
ok "tfr_init does not make the workspace of an inherited TF_WORKSPACE (rc $rc)" "$([ "$rc" = 0 ] && grep -qE '^site [a-z]+ init' "$T/tf.log" && ! grep -qx typo "$T/tf/site.ws" && echo 1 || echo 0)"

# site_lock: each way that the lock cannot be made is rc 1 with its reason, and nothing runs.
lock_err() { # lock_err <home> <words> [PATH entry]
  got=$(env -i "${ENVV[@]}" HOME="$1" PATH="${3:+$3:}$T/bin:$PATH" bash -c '. "$1"; site_lock one; echo "rc=$?"' _ "$T/root/deploy/wfp/lib.sh" 2>&1)
  [ "$(printf '%s\n' "$got" | grep -c '^rc=1$')" = 1 ] && printf '%s' "$got" | grep -qF -- "$2"
}
: > "$T/home-file"; mkdir -p "$T/home2/.pagefeather/wfp-site-locks/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-one.lock" "$T/nopy"
printf '#!/bin/sh\nexit 1\n' > "$T/nopy/python3"; chmod +x "$T/nopy/python3"
ok "site_lock with no HOME says so (rc 1)" "$(lock_err / 'HOME is needed' && echo 1 || echo 0)"
ok "site_lock that cannot make its folder says so (rc 1)" "$(lock_err "$T/home-file" 'could not be made' && echo 1 || echo 0)"
ok "site_lock that cannot open its file says so (rc 1)" "$(lock_err "$T/home2" 'could not be opened' && echo 1 || echo 0)"
ok "site_lock that cannot take the lock says so (rc 1)" "$(lock_err "$T/home" 'could not be taken' "$T/nopy" && echo 1 || echo 0)"

# The check.py step of up.sh reads each site's outputs in that site's workspace.
reset; mkdir -p "$T/w"
loop=$(awk '/^  # The site secrets go to check.py/,/done > "\$W\/sites.jsonl"/' "$T/root/deploy/wfp/up.sh")
got=$(env -i "${ENVV[@]}" bash -c '. "$1"; W=$2; SITES="one two"; eval "$3"' _ "$T/root/deploy/wfp/lib.sh" "$T/w" "$loop" 2>&1)
ok "up.sh reads the outputs for check.py in each site's workspace" "$([ -n "$loop" ] && [ "$(grep -cE '^site (one one|two two) output -json|^site one output -json|^site two output -json' "$T/tf.log")" = 2 ] && [ "$(grep -c '"admin_password": "p"' "$T/w/sites.jsonl")" = 2 ] && echo 1 || echo 0)"

# A build starts a local server in its own session (runtime/run.sh). It must not keep the site lock: after a kill of the
# command while the server starts, the server can still run, and the site must not stay locked.
mkdir -p "$T/root/runtime"; cp "$HERE/../../../runtime/run.sh" "$HERE/../../../runtime/port.sh" "$T/root/runtime/"
printf '#!/bin/sh\n[ "$1" = dev ] || exit 0\necho $$ > "%s/server.pid"\nexec sleep 120\n' "$T" > "$T/fake-wr"; chmod +x "$T/fake-wr"
reset; rm -f "$T/server.pid"
: > "$T/release" # the restore below is not one to hold in its data restore
env -i "${ENVV[@]}" WR="$T/fake-wr" bash -c '. "$1"; site_lock one || exit 1; bash "$2"; :' _ "$T/root/deploy/wfp/lib.sh" "$T/root/runtime/run.sh" > "$T/bg.out" 2>&1 & bg=$!
for _ in $(seq 1 200); do [ -s "$T/server.pid" ] && break; sleep 0.1; done
server=$(cat "$T/server.pid" 2>/dev/null || true)
[ -n "$server" ] || { echo "FAIL run.sh never started the server"; cat "$T/bg.out"; exit 1; }
for p in $(pgrep -P "$bg"); do kill -9 "$p" 2>/dev/null; done
kill -9 "$bg" 2>/dev/null; wait "$bg" 2>/dev/null; bg=""
sleep 3 # the short children of run.sh (a curl of 2 s at most, a sleep) end
alive=0; kill -0 "$server" 2>/dev/null && alive=1
run site restore one
ok "after a kill during the server start, the server still runs ($alive) and the site is free (rc $RC)" "$([ "$alive" = 1 ] && [ "$(says 'another command')" = 0 ] && [ "$RC" = 0 ] && echo 1 || echo 0)"
kill "$server" 2>/dev/null

echo "$fails failing check(s)"
exit "$fails"
