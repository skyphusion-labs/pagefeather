#!/bin/bash
# #4132: a local dev server that stops answering in the middle of a build gets one more run of that step on a fresh server.
# Runs the REAL opcache.sh, file-trace.sh and fetch-bound.sh in a temporary app dir. The dev server, the pages and the
# checks are stubs; the hang is a real socket that accepts and never answers. No network.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/hang-retry.XXXXXX")
# shellcheck disable=SC2154
trap 'for f in "$T"/*/.dev-*.pid; do [ -f "$f" ] && kill -9 "$(cat "$f")" 2>/dev/null; done; rm -rf "$T"' EXIT
fails=0
ok() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got '$2', want '$3'"; fails=$((fails + 1)); fi; }

cat > "$T/server.py" <<'PY'
import http.server, io, os, sys, zipfile
hang = sys.argv[2] == "hang"
b = io.BytesIO()
with zipfile.ZipFile(b, "w") as z:
    z.writestr("a.php.bin", "x"); z.writestr("a.php.bin.hot", "x")
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if "opcache-dump" in self.path:
            self.server.dumps = getattr(self.server, "dumps", 0) + 1
        if (hang and os.environ.get("HANG_PATH", "wp-login") in self.path
                and ("HANG_DUMP" not in os.environ or self.server.dumps == int(os.environ["HANG_DUMP"]))):
            import time; time.sleep(4 if "HANG_PATH" in os.environ else 60); return
        body = b.getvalue() if "opcache-dump" in self.path else b'{"on": true, "requests": [], "dropped": 0}' if "_trace" in self.path else b"{}"
        self.send_response(404 if "wc/store" in self.path else 200)
        self.send_header("x-isolate", "iso1"); self.send_header("x-runtime-drops", "0"); self.send_header("x-files", "2")
        self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    do_POST = do_GET
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[3])), H)   # SO_REUSEADDR is on, as in workerd
open(sys.argv[1], "w").write(str(s.server_address[1])); s.serve_forever()
PY

app() { # <name> <starts that hang>: a new app dir
  A=$T/$1; mkdir -p "$A/build" "$A/vendor" "$A/tests"
  cp "$HERE/opcache.sh" "$HERE/file-trace.sh" "$HERE/fetch-bound.sh" "$HERE/local-creds.sh" "$HERE/port.sh" "$HERE/engine.sh" "$A/"
  echo "$2" > "$A/hangs"; : > "$A/starts"; : > "$A/stops"
  python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); z.writestr("a.php.bin", "x"); z.close()' "$A/build/opcache.zip"
  cat > "$A/run.sh" <<SH
#!/bin/bash
cd "\$(dirname "\$0")"
if [ "\$1" = --stop ]; then
  echo x >> stops; p=\$(cat .dev-port); kill -9 "\$(cat .dev-\$p.pid)" 2>/dev/null; rm -f .dev-\$p.pid .dev-port; exit 0
fi
echo "\$PERSIST_TO" >> starts
mode=ok; first=\${HANG_FROM:-1}; n=\$(wc -l < starts)
[ "\$n" -ge "\$first" ] && [ "\$n" -lt \$((first + \$(cat hangs))) ] && mode=hang
rm -f port.new; python3 -I "$T/server.py" "\$PWD/port.new" \$mode "\${PORT:-0}" > /dev/null 2>&1 &
s=\$!
for _ in \$(seq 1 100); do [ -s port.new ] && break; sleep 0.1; done
cp port.new .dev-port; echo \$s > ".dev-\$(cat .dev-port).pid"
SH
  # The profile pages: the real bcurl against the server, as profile-pages.sh does its login.
  cat > "$A/profile-pages.sh" <<'SH'
#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"; . ./fetch-bound.sh
bcurl -s -o /dev/null "http://localhost:$1/wp-login.php" || { [ "${SWALLOW:-0}" = 0 ] && exit 28; exit 1; }
[ "${PAGES_RC:-0}" = 0 ] || { echo "profile-pages: STOP: /x answered 500"; exit "$PAGES_RC"; }
echo "profile-pages: 1 requests"
SH
  printf 'install_dev() { return 0; }\nwoo_activate() { return 0; }\n' > "$A/opcache-activate.sh"
  printf '#!/bin/bash\nexit "${E2E_RC:-0}"\n' > "$A/e2e.sh"
  echo 'pass' > "$A/opcache-check.py"
  echo "export const PHP_ENGINE = 'stub';" > "$A/vendor/engine.mjs"
  : > "$A/dev.log"; : > "$A/profile-rest-routes.txt"
  printf 'pf_ajax_init() { :; }\npf_ajax_call() { :; }\n' > "$A/profile-ajax.sh"
  chmod +x "$A"/*.sh
}
run() { # <script> [env...]: rc in RC, output in $A/out
  local s=$1; shift
  ( cd "$A" && env -u PORT FILE_TRACE_CURL_MAX_S=2 WOO_ACTIVE=0 PROFILE_HOT=1 "$@" "./$s" ) > "$A/out" 2>&1; RC=$?
}
lines() { wc -l < "$1" | tr -d ' '; }
notes() { grep -c 'stopped answering; running this step once more' "$A/out"; }

echo "opcache.sh, the profile pass (start 1 is the priming pass, start 2 the first profile pass)"
app op-ok 0; run opcache.sh
ok "no hang: passes" "$RC" 0; ok "no hang: two servers" "$(lines "$A/starts")" 2; ok "no hang: no retry line" "$(notes)" 0
[ "$RC" = 0 ] || cat "$A/out"
# The first dump identifies the isolate. Only the second downloads the zip (#4220).
app op-second-dump 1
run opcache.sh HANG_FROM=2 HANG_PATH=_opcache-dump HANG_DUMP=2
ok "second dump timeout retries once on a fresh server" "$RC/$(notes)/$(lines "$A/starts")" 0/1/3

for endpoint in _opcache-dump _mem; do
  app "op-$endpoint" 1
  if [ "$endpoint" = _mem ]; then
    # Only the lazy engine reads shared memory after the dump.
    echo "export const PHP_ENGINE = 'lean';" > "$A/vendor/engine.mjs"
    echo 'import json; print(json.dumps(dict(mc=1, cached=2, shm_used_mib=1, shm_free_mib=1, fallbacks=0)))' > "$A/tests/opcache-shm.py"
  fi
  run opcache.sh HANG_FROM=2 HANG_PATH="$endpoint"
  ok "$endpoint timeout retries once" "$(notes)" 1
  ok "$endpoint retry succeeds" "$RC" 0
done
app op-once 1; run opcache.sh HANG_FROM=2
ok "one hang: passes" "$RC" 0; ok "one hang: three servers" "$(lines "$A/starts")" 3; ok "one hang: one retry line" "$(notes)" 1
ok "one hang: every server had its own state" "$(sort -u "$A/starts" | wc -l | tr -d ' ')" 3
ok "one hang: the primed pass did not run again" "$(grep -c 'profile pass: 1 hot profiles' "$A/out")" 1
ok "one hang: the final zip is saved" "$(python3 -I -c 'import sys, zipfile; print(len(zipfile.ZipFile(sys.argv[1]).namelist()))' "$A/build/opcache.zip")" 2
ok "one hang: no server left" "$(ls "$A"/.dev-*.pid 2>/dev/null | wc -l | tr -d ' ')" 0
app op-swallow 1; run opcache.sh HANG_FROM=2 SWALLOW=1
ok "a hang that profile-pages.sh reports as exit 1 is still retried" "$RC/$(lines "$A/starts")" 0/3
app op-twice 2; run opcache.sh HANG_FROM=2
ok "two hangs: fails, exit 28" "$RC" 28; ok "two hangs: no third profile pass" "$(lines "$A/starts")" 3
app op-500 0; run opcache.sh PAGES_RC=1
ok "an error page: fails at once" "$RC/$(lines "$A/starts")/$(notes)" 1/2/0

echo "file-trace.sh"
app ft-once 1; run file-trace.sh
ok "one hang: passes on a second server" "$RC/$(lines "$A/starts")/$(notes)" 0/2/1
ok "one hang: the trace is written" "$(grep -c '"on": true' "$A/build/file-trace.json")" 1
ok "one hang: each server had its own state" "$(sort -u "$A/starts" | wc -l | tr -d ' ')" 2
app ft-twice 2; run file-trace.sh
ok "two hangs: fails, exit 28, two servers" "$RC/$(lines "$A/starts")" 28/2
app ft-e2e 0; run file-trace.sh E2E_RC=1
ok "another failure: fails at once" "$RC/$(lines "$A/starts")/$(notes)" 1/1/0

[ "$fails" = 0 ] && echo "build-hang-retry: all checks passed" || { echo "build-hang-retry: $fails FAILED"; exit 1; }
