#!/bin/bash
# #5157: every site of a clone builds into runtime/build, so two commands at once could upload each other's build. The real up.sh
# and site run against stand-in build scripts, terraform and API: the first command stops inside its build, then each other
# command that builds or uploads from the clone is refused before it changes anything.
#   deploy/wfp/tests/build-lock-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/build-lock.XXXXXX")
T=$(cd "$T" && pwd -P) # the scripts print the physical path of the lock (the macOS TMPDIR is behind a link)
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin" "$T/home" "$T/root/runtime/build"
cp -R "$HERE/../.." "$T/root/deploy"
cp "$HERE/../../../runtime/run.sh" "$HERE/../../../runtime/port.sh" "$T/root/runtime/"
cp "$HERE/../../../VERSION" "$T/root/"
cp "$HERE/../../../runtime/wrangler.toml" "$T/root/runtime/" # deploy.sh VARIANT=b-dosql reads it before its plan probe

cat > "$T/api.py" <<'PY'
import http.server, os, sys
T = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        if self.command != "GET":
            with open(os.path.join(T, "writes"), "a") as f:
                f.write(self.command + " " + self.path + "\n")
        body = '{"success":true,"result":{"subdomain":"sub"}}' if self.path.endswith("/workers/subdomain") else '{"success":true,"result":[]}'
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body.encode())
    do_GET = do_PUT = do_POST = do_PATCH = do_DELETE = any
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
trap 'touch "$T/release" "$T/go"; kill $api_pid $bg 2>/dev/null; wait $api_pid $bg 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done

# terraform: logs every call, has the site map id, changes nothing.
cat > "$T/bin/terraform" <<SH
#!/bin/sh
echo "\$*" >> "$T/tf.log"
[ "\$1 \${3:-}" != "output kv_namespace_id" ] || printf kv1
[ "\$1 \${2:-}" != "output -json" ] || echo '{"kv_namespace_id":{"value":"kv1"}}'
exit 0
SH
printf '#!/bin/sh\necho "$*" >> "%s/writes"\nexit 0\n' "$T" > "$T/root/deploy/wr"
printf '#!/bin/sh\nexit 0\n' > "$T/bin/npm"
# The build: build.sh writes the plugin of its command into the one build folder, then waits for $T/release. It then stops
# with a failure, so the first command ends there.
printf 'engine_resolve() { PHP_ENGINE_RESOLVED=stub; export PHP_ENGINE_RESOLVED; }\nengine_build_check() { :; }\n' > "$T/root/runtime/engine.sh"
printf '#!/bin/sh\nexit 0\n' > "$T/root/runtime/prepare.sh"
cat > "$T/root/runtime/build.sh" <<SH
#!/bin/sh
echo "\$PLUGIN" > build/plugin.txt
: > "$T/building"
for _ in \$(seq 1 600); do [ -e "$T/release" ] && break; sleep 0.1; done
exit 1
SH
chmod +x "$T/bin/terraform" "$T/bin/npm" "$T/root/deploy/wr" "$T/root/runtime/prepare.sh" "$T/root/runtime/build.sh"

ENVV=(PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN=tok
  CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa NAMESPACE=wp-wfp
  CF_RETRY_BASE_S=0 PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1)
# run <plugin> <script under deploy/> [args]: OUT and RC.
run() { local p=$1 f=$2; shift 2; OUT=$(env -i "${ENVV[@]}" PLUGIN="$p" ${RUN_ENV:+$RUN_ENV} "$T/root/deploy/$f" "$@" 2>&1); RC=$?; }
# The lock message is the LAST line: a command that goes on past the refusal can end with 2 for another reason.
refused() { [ "$RC" = 2 ] && tail -n 1 <<<"$OUT" | grep -qF "another command is building or uploading from this clone (lock $T/root/runtime/.build.lock" && echo 1 || echo 0; }

env -i "${ENVV[@]}" PLUGIN=first SITES=one "$T/root/deploy/wfp/up.sh" > "$T/first.out" 2>&1 & bg=$!
for _ in $(seq 1 200); do [ -e "$T/building" ] && break; sleep 0.1; done
[ -e "$T/building" ] || { echo "FAIL the first command never reached its build"; cat "$T/first.out"; exit 1; }
# Control: the record of writes does record a write of each kind, a request to the stand-in API and a call of deploy/wr.
curl -q -s -X POST "http://127.0.0.1:$(cat "$T/port")/control" >/dev/null; "$T/root/deploy/wr" control
ok "control: the write record holds a request to the stand-in API and a deploy/wr call" "$([ "$(grep -c control "$T/writes")" = 2 ] && echo 1 || echo 0)"
: > "$T/writes"

for c in "wfp/site add two" "wfp/site update two"; do
  run second $c
  ok "$c while another command builds: refused (rc $RC)" "$(refused)"
  [ "$(refused)" = 1 ] || printf '%s\n' "$OUT" | tail -5
done
RUN_ENV=BUILD=0; run second wfp/site update two; RUN_ENV=""
ok "site update with BUILD=0 is refused too, it uploads the build folder (rc $RC)" "$(refused)"
RUN_ENV=SITES=two; run second wfp/up.sh; RUN_ENV=""
ok "a second up.sh is refused (rc $RC)" "$(refused)"
run second wfp/measure-activation.sh
ok "measure-activation.sh is refused (rc $RC)" "$(refused)"
# b-dosql probes the account plan before it builds. The stand-in API answers the probe, so a lock behind the probe is seen.
for v in b-do b-dosql c1; do
  RUN_ENV="VARIANT=$v NAME=lockt PF_CF_API_BASE=http://127.0.0.1:$(cat "$T/port") GONE_WAIT_S=1"; run second deploy.sh; RUN_ENV=""
  ok "deploy.sh VARIANT=$v is refused (rc $RC)" "$(refused)"
  [ "$(refused)" = 1 ] || printf '%s\n' "$OUT" | tail -5
done
run second release/build-bundle.sh "$T/bundle"
ok "build-bundle.sh is refused and makes no output folder, so the same command can run again (rc $RC)" "$([ "$(refused)" = 1 ] && [ ! -e "$T/bundle" ] && echo 1 || echo 0)"
ok "the build folder still holds the build of the first command" "$([ "$(cat "$T/root/runtime/build/plugin.txt")" = first ] && echo 1 || echo 0)"
ok "no refused command sent a write to the stand-in API or deploy/wr, or ran a terraform apply, destroy or import" "$([ ! -s "$T/writes" ] && ! grep -qE '^(apply|destroy|import)' "$T/tf.log" && echo 1 || echo 0)"
RUN_ENV=SITES=none; run second wfp/up.sh; RUN_ENV=""
ok "up.sh with SITES=none builds nothing and takes no lock" "$(grep -qF "building or uploading from this clone" <<<"$OUT" && echo 0 || echo 1)"

: > "$T/release"; wait "$bg" 2>/dev/null; bg=""
ok "the lock ends with the command that held it" "$(env -i "${ENVV[@]}" bash -c '. "$1"; build_lock' _ "$T/root/deploy/wfp/lib.sh" >/dev/null 2>&1 && echo 1 || echo 0)"

# update --all calls update_one once for each site in one process: each call takes the site lock and the build lock again.
# The REAL update_one, site_lock and build_lock run; only the work between them is a stand-in that waits for a file.
uone=$(sed -n '/^update_one() {/,/^}/p' "$T/root/deploy/wfp/site")
env -i "${ENVV[@]}" bash -c '. "$1"; T=$2; eval "$3"
  update_one_inner() { [ "$1" = one ] && return 0; : > "$T/second"; for _ in $(seq 1 600); do [ -e "$T/go" ] && break; sleep 0.1; done; }
  update_one one; echo "one rc=$?"; update_one two; echo "two rc=$?"' _ "$T/root/deploy/wfp/lib.sh" "$T" "$uone" > "$T/all.out" 2>&1 & bg=$!
for _ in $(seq 1 200); do [ -e "$T/second" ] && break; sleep 0.1; done
other=0; OUT=$(env -i "${ENVV[@]}" bash -c '. "$1"; build_lock' _ "$T/root/deploy/wfp/lib.sh" 2>&1) || other=$?; RC=$other
ok "between the sites of one process a second process is refused (rc $RC)" "$(refused)"
: > "$T/go"; wait "$bg" 2>/dev/null; bg=""
ok "two update_one calls in one process both take the build lock" "$([ "$(cat "$T/all.out")" = "$(printf 'one rc=0\ntwo rc=0')" ] && echo 1 || echo 0)"

# update_one releases the site lock when the build lock refuses it. Its own process stays alive, and the second process does not
# inherit the fd (9>&-), so it can only take the site lock when update_one let it go.
env -i "${ENVV[@]}" bash -c '. "$1"; build_lock || exit 1; : > "$2/held"; for _ in $(seq 1 600); do [ -e "$2/go2" ] && break; sleep 0.1; done' _ "$T/root/deploy/wfp/lib.sh" "$T" > "$T/hold.out" 2>&1 & bg=$!
for _ in $(seq 1 200); do [ -e "$T/held" ] && break; sleep 0.1; done
OUT=$(env -i "${ENVV[@]}" bash -c '. "$1"; eval "$2"; update_one two; echo "rc=$?"; "$BASH" -c ". \"\$1\"; site_lock two && echo free" _ "$1" 9>&-' _ "$T/root/deploy/wfp/lib.sh" "$uone" 2>&1)
ok "update_one releases the site lock after a build lock refusal" "$(grep -qx 'rc=2' <<<"$OUT" && grep -qx free <<<"$OUT" && echo 1 || echo 0)"
[ "$(grep -cx free <<<"$OUT")" = 1 ] || printf '%s\n' "$OUT" | tail -5
: > "$T/go2"; wait "$bg" 2>/dev/null; bg=""

# The two rc 1 paths of build_lock: the lock file cannot be opened, and the lock call itself fails.
mkdir -p "$T/noopen/.build.lock"
OUT=$(env -i "${ENVV[@]}" bash -c '. "$1"; APP=$2; build_lock; echo "rc=$?"' _ "$T/root/deploy/wfp/lib.sh" "$T/noopen" 2>&1)
ok "a lock file that cannot be opened: rc 1" "$(grep -qF "$T/noopen/.build.lock could not be opened; nothing was changed" <<<"$OUT" && grep -qx 'rc=1' <<<"$OUT" && echo 1 || echo 0)"
OUT=$(env -i "${ENVV[@]}" bash -c '. "$1"; lock_now() { return 1; }; build_lock; echo "rc=$?"; { : >&8; } 2>/dev/null || echo closed' _ "$T/root/deploy/wfp/lib.sh" 2>&1)
ok "a lock call that fails: rc 1, and fd 8 is closed" "$(grep -qF "could not be taken; nothing was changed" <<<"$OUT" && grep -qx 'rc=1' <<<"$OUT" && grep -qx closed <<<"$OUT" && echo 1 || echo 0)"

# A git child of a command that holds a lock must not start `git fsmonitor--daemon`: the daemon keeps the lock fd. The
# repository settings here say core.fsmonitor=true. gitview <count: UNSET or a value> <lock command> prints what a git child of
# the command reads, then what a child of that child reads after it locks again.
printf '[core]\n\tfsmonitor = true\n' > "$T/gitconfig"
gitview() {
  local count=(); [ "$1" = UNSET ] || count=(GIT_CONFIG_COUNT="$1" GIT_CONFIG_KEY_0=pf.kept GIT_CONFIG_VALUE_0=yes)
  env -i "${ENVV[@]}" GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1 ${count[@]+"${count[@]}"} bash -c 'set -u; . "$1"; cd "$2" || exit 1
    echo "before=$(git config --get core.fsmonitor 2>/dev/null)" # empty when git rejects the count
    eval "$3" || exit 1
    export LIB=$1 LOCK=$3
    bash -c '\''echo "child=$(git config --get core.fsmonitor) kept=$(git config --get pf.kept) count=${GIT_CONFIG_COUNT-}"
      . "$LIB"; eval "$LOCK" && echo "again count=${GIT_CONFIG_COUNT-}"'\''' _ "$T/root/deploy/wfp/lib.sh" "$T" "$2" 2>&1
}
want() { printf 'before=%s\nchild=false kept=%s count=%s\nagain count=%s' "${3-true}" "$1" "$2" "$2"; }
for lock in build_lock 'site_lock one'; do
  ok "$lock: a git child reads core.fsmonitor=false, no GIT_CONFIG_COUNT before" "$([ "$(gitview UNSET "$lock")" = "$(want '' 1)" ] && echo 1 || echo 0)"
  ok "$lock: the pair is added after the pair of the caller, which stays" "$([ "$(gitview 1 "$lock")" = "$(want yes 2)" ] && echo 1 || echo 0)"
  ok "$lock: an empty GIT_CONFIG_COUNT counts as no pairs under set -u" "$([ "$(gitview '' "$lock")" = "$(want '' 1)" ] && echo 1 || echo 0)"
  ok "$lock: a GIT_CONFIG_COUNT that is not a number counts as no pairs under set -u" "$([ "$(gitview x "$lock")" = "$(want '' 1 '')" ] && echo 1 || echo 0)"
done

# A build starts a local server in its own session (runtime/run.sh). It must not keep the build lock.
printf '#!/bin/sh\n[ "$1" = dev ] || exit 0\necho $$ > "%s/server.pid"\nexec sleep 120\n' "$T" > "$T/fake-wr"; chmod +x "$T/fake-wr"
env -i "${ENVV[@]}" WR="$T/fake-wr" bash -c '. "$1"; build_lock || exit 1; bash "$2"; :' _ "$T/root/deploy/wfp/lib.sh" "$T/root/runtime/run.sh" > "$T/bg.out" 2>&1 & bg=$!
for _ in $(seq 1 200); do [ -s "$T/server.pid" ] && break; sleep 0.1; done
server=$(cat "$T/server.pid" 2>/dev/null || true)
[ -n "$server" ] || { echo "FAIL run.sh never started the server"; cat "$T/bg.out"; exit 1; }
for p in $(pgrep -P "$bg"); do kill -9 "$p" 2>/dev/null; done
kill -9 "$bg" 2>/dev/null; wait "$bg" 2>/dev/null; bg=""
sleep 3 # the short children of run.sh (a curl of 2 s at most, a sleep) end
alive=0; kill -0 "$server" 2>/dev/null && alive=1
free=0; env -i "${ENVV[@]}" bash -c '. "$1"; build_lock' _ "$T/root/deploy/wfp/lib.sh" >/dev/null 2>&1 && free=1
ok "after a kill during the server start, the server still runs ($alive) and the lock is free ($free)" "$([ "$alive" = 1 ] && [ "$free" = 1 ] && echo 1 || echo 0)"
kill "$server" 2>/dev/null

echo "$fails failing check(s)"
exit "$fails"
