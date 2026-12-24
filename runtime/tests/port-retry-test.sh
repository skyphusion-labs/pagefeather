#!/bin/bash
# pagefeather#4091: a port run.sh picks is free when it is picked, and wrangler binds it later. When PORT is
# unset and the start reports "Address already in use", run.sh picks again and starts again, 3 tries in all.
# No other error is tried again, and an explicit PORT is never changed. WR is a stub, so this does not start
# wrangler. Wired from .github/workflows/ci.yml next to free-port-test.sh.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/port-retry.XXXXXX")
REAL_PY=$(command -v python3)
fails=0
SAVED=$T/saved
mkdir -p "$SAVED" "$T/bin"
for f in dev.log out.json .dev-port; do
  [ -f "$HERE/$f" ] && cp "$HERE/$f" "$SAVED/$f"
done

ok() {
  if [ "$2" = 1 ]; then
    echo "  ok   $1"
  else
    echo "  FAIL $1"
    sed -n '1,30p' "$T/out" 2>/dev/null
    fails=$((fails + 1))
  fi
}
free_port() {
  python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}
# One line per start: "<port> <inspector port>".
starts() { [ -f "$T/starts" ] && wc -l < "$T/starts" | tr -d ' '; }
port_of() { [ -f "$T/starts" ] && sed -n "$1p" "$T/starts" | cut -d' ' -f1; }
retries() { grep -c '^address already in use at the start on port ' "$T/out"; }
recorded() { [ -f "$HERE/.dev-port" ] && tr -d '[:space:]' < "$HERE/.dev-port"; }
# Stop whatever the last run left, by its own record.
stop_run() {
  local p
  if [ -f "$HERE/.dev-port" ]; then
    "$HERE/run.sh" --stop >/dev/null 2>&1
  fi
  if [ -f "$T/starts" ]; then
    for p in $(cut -d' ' -f1 "$T/starts"); do
      rm -f "$HERE/.dev-$p.pid"
    done
  fi
  rm -f "$HERE/.dev-port" "$T/starts" "$T/out"
}
cleanup() {
  stop_run
  for f in dev.log out.json .dev-port; do
    rm -f "$HERE/$f"
    [ -f "$SAVED/$f" ] && cp "$SAVED/$f" "$HERE/$f"
  done
  rm -rf "${T:?}"
}
trap cleanup EXIT

cat > "$T/stub.py" << 'PY'
import os, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

args = sys.argv[1:]
port = int(args[args.index("--port") + 1])
log = os.environ["STUB_STARTS"]
with open(log, "a") as fh:
    fh.write("%s %s\n" % (port, args[args.index("--inspector-port") + 1]))
n = len(open(log).readlines())
mode = os.environ["STUB_MODE"]
if mode == "inspector-clash":
    print("[ERROR] Address already in use (127.0.0.1:%s)." % args[args.index("--inspector-port") + 1], flush=True)
    sys.exit(1)
if mode == "clash-always" or (mode == "clash-once" and n == 1):
    print("[ERROR] Address already in use (127.0.0.1:%s)." % port, flush=True)
    sys.exit(1)
if mode == "other":
    print("[ERROR] The entry-point file was not found.", flush=True)
    sys.exit(1)

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("content-length", "2")
        self.end_headers()
        self.wfile.write(b"ok")
    def log_message(self, fmt, *a):
        pass

HTTPServer(("127.0.0.1", port), H).serve_forever()
PY

cat > "$T/wr" << 'WR'
#!/bin/bash
if [ "${1:-}" = "--version" ]; then
  echo stub
  exit 0
fi
exec python3 -I "$STUB_PY" "$@"
WR
# A python3 that hands out the queued numbers as "free ports", then behaves as python3.
cat > "$T/bin/python3" << PYSHIM
#!/bin/bash
case "\$*" in
  *getsockname*)
    if [ -s "$T/queue" ]; then
      head -1 "$T/queue"
      sed 1d "$T/queue" > "$T/queue.rest"
      mv "$T/queue.rest" "$T/queue"
      exit 0
    fi ;;
esac
exec "$REAL_PY" "\$@"
PYSHIM
chmod +x "$T/wr" "$T/bin/python3"

# $1 the stub mode. Extra NAME=value words go to env.
run() {
  local mode=$1
  shift
  stop_run
  env -u PORT -u INSPECTOR_PORT WR="$T/wr" DEV_WAIT_S=20 STUB_PY="$T/stub.py" \
    STUB_STARTS="$T/starts" STUB_MODE="$mode" "$@" "$HERE/run.sh" _ping > "$T/out" 2>&1
  rc=$?
}

run clash-once
good=0
[ "$rc" = 0 ] && [ "$(starts)" = 2 ] && [ "$(port_of 1)" != "$(port_of 2)" ] \
  && [ "$(recorded)" = "$(port_of 2)" ] && [ "$(retries)" = 1 ] && good=1
ok "one clash: a second port comes up, .dev-port holds it, one line (exit $rc, starts $(starts))" "$good"

good=0
[ "$(grep '^port ' "$T/out")" = "port $(recorded)" ] \
  && [ "$(grep '^inspector port ' "$T/out")" = "inspector port $(awk 'NR==2 {print $2}' "$T/starts")" ] && good=1
ok "only the successful pair is printed on a retry" "$good"

run inspector-clash INSPECTOR_PORT="$(free_port)"
good=0
[ "$rc" = 1 ] && [ "$(starts)" = 1 ] && [ "$(retries)" = 0 ] && grep -q 'Address already in use' "$T/out" && good=1
ok "a named inspector clash cannot be fixed by changing the web port" "$good"

run clash-always
good=0
[ "$rc" = 1 ] && [ "$(starts)" = 3 ] && [ "$(retries)" = 2 ] && grep -q 'Address already in use' "$T/out" && good=1
ok "a clash every time: 3 tries, then the error (exit $rc, starts $(starts))" "$good"

run other
good=0
[ "$rc" = 1 ] && [ "$(starts)" = 1 ] && [ "$(retries)" = 0 ] && grep -q 'entry-point' "$T/out" && good=1
ok "another start error is not tried again (exit $rc, starts $(starts))" "$good"

pinned=$(free_port)
run clash-always PORT="$pinned"
good=0
[ "$rc" = 1 ] && [ "$(starts)" = 1 ] && [ "$(port_of 1)" = "$pinned" ] && [ "$(retries)" = 0 ] && good=1
ok "an explicit PORT is not changed and not tried again (exit $rc, starts $(starts))" "$good"

named=$(free_port)
other=$(free_port)
stop_run
printf '%s\n%s\n' "$named" "$other" > "$T/queue"
run up INSPECTOR_PORT="$named" PATH="$T/bin:$PATH"
good=0
[ "$rc" = 0 ] && [ "$(port_of 1)" = "$other" ] && good=1
ok "the picked port is never the named inspector port (exit $rc, port $(port_of 1), inspector $named)" "$good"

echo "$fails failing case(s)"
[ "$fails" = 0 ]
