#!/bin/bash
# #2197: deploy.sh VARIANT=a refuses a Workers Free account before Terraform and any build.
# The real deploy.sh runs against a stub Cloudflare API on loopback (PF_CF_API_BASE; cf_curl allows loopback only) and stub
# terraform, wrangler, npm and npx that log every call and exit 97. No account, no token of value.
#   deploy/tests/plan-check-test.sh
# Scenarios: Free (100328), Paid (accepted, deleted, read back 404), Paid with a failed delete, Paid whose delete is
# answered but the Worker still reads back, another error, an answer that is not JSON, and no connection.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/plan-check-test.XXXXXX"); trap '[ -z "${SRV:-}" ] || kill "$SRV" 2>/dev/null; rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin"
for c in terraform wrangler npm npx; do
  printf '#!/bin/bash\necho "%s $* api_lines=$(wc -l < "%s/api.log" 2>/dev/null | tr -d " ")" >> "%s/calls"\nexit 97\n' "$c" "$T" "$T" > "$T/bin/$c"; chmod +x "$T/bin/$c"
done
# The stub API. SCEN picks the answers; every request is logged as "METHOD path". A probe name is remembered once PUT.
cat > "$T/api.py" <<'PY'
import http.server, os, sys
scen, log = os.environ["SCEN"], os.environ["LOG"]
state = {"made": False, "gone": False}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body, ctype="application/json"):
        b = body.encode(); self.send_response(code); self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def rec(self):
        n = int(self.headers.get("Content-Length") or 0); data = self.rfile.read(n) if n else b""
        open(log, "a").write("%s %s\n" % (self.command, self.path.split("?")[0]))
        if self.command == "PUT":
            open(log + ".put", "ab").write(data)
        return data
    def do_PUT(self):
        self.rec()
        if scen == "free": self.send(400, '{"success":false,"errors":[{"code":100328,"message":"CPU limits are not supported for the Free plan"}],"result":null}')
        elif scen == "other": self.send(403, '{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}')
        elif scen == "html": self.send(200, "<html>proxy</html>", "text/html")
        else: state["made"] = True; self.send(200, '{"success":true,"errors":[],"result":{"id":"x"}}')
    def do_DELETE(self):
        self.rec()
        if scen == "delfail": self.send(400, '{"success":false,"errors":[{"code":10000,"message":"nope"}]}')
        else: state["gone"] = True; self.send(200, '{"success":true,"errors":[],"result":null}')
    def do_GET(self):
        self.rec()
        if scen == "stuck" or not state["gone"]: self.send(200, '{"success":true,"errors":[],"result":{}}')
        else: self.send(404, '{"success":false,"errors":[{"code":10007,"message":"not found"}]}')
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
# deploy.sh VARIANT=a must get past every local check to the plan check: npm engine (no fetch), an external MySQL host.
run() { # run <scenario> [port override] ; sets rc, $T/out, $T/calls, $T/api.log
  local scen=$1 port=${2:-}
  rm -f "$T/calls" "$T/api.log" "$T/api.log.put"; : > "$T/out"
  if [ -z "$port" ]; then
    port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
    SCEN=$scen LOG="$T/api.log" python3 "$T/api.py" "$port" & SRV=$!
    for _ in 1 2 3 4 5 6 7 8 9 10; do python3 -c 'import socket,sys; socket.create_connection(("127.0.0.1",int(sys.argv[1])),1)' "$port" 2>/dev/null && break; sleep 0.3; done
  fi
  ( cd "$ROOT" && env -i HOME="$T" PATH="$T/bin:$PATH" TMPDIR="$T" CLOUDFLARE_API_TOKEN=test-token ACCOUNT_ID=acct0000 NAME=plancheck \
      VARIANT=a MYSQL=external MYSQL_HOST=db.example.com MYSQL_USER=u MYSQL_PASSWORD=p MYSQL_DATABASE=d PLACEMENT=smart PHP_ENGINE=npm \
      PF_CF_API_BASE="http://127.0.0.1:$port" CF_RETRY_BASE_S=0 CF_RETRY_TRIES=2 \
      bash deploy/deploy.sh ) > "$T/out" 2>&1; rc=$?
  if [ -n "${SRV:-}" ]; then kill "$SRV" 2>/dev/null; wait "$SRV" 2>/dev/null; SRV=; fi
}
calls() { [ -s "$T/calls" ] && cat "$T/calls" || true; }
has() { grep -q -- "$1" "$T/out" && echo 1 || echo 0; }
alog() { [ -f "$T/api.log" ] && cat "$T/api.log" || true; }

run free
ok "FREE: exit 2 (rc $rc)" "$([ $rc = 2 ] && echo 1 || echo 0)"
ok "FREE: names Workers Free, code 100328 and VARIANT=b-dosql" "$([ "$(has 'Workers Free')$(has 100328)$(has 'VARIANT=b-dosql')" = 111 ] && echo 1 || echo 0)"
ok "FREE: terraform, wrangler, npm and npx were never called" "$([ -z "$(calls)" ] && echo 1 || echo 0)"
ok "FREE: one PUT, no DELETE (nothing was made, nothing to delete)" "$([ "$(alog | grep -c '^PUT')" = 1 ] && ! alog | grep -q '^DELETE' && echo 1 || echo 0)"
ok "FREE: the probe carried limits.cpu_ms from render-conf.sh and a pf-plancheck- name" "$(grep -aq '"cpu_ms":30000' "$T/api.log.put" && alog | grep -q 'scripts/pf-plancheck-[0-9a-f]\{12\}$' && echo 1 || echo 0)"
ok "FREE: no data-plane stop message (left_behind stays silent)" "$(! grep -q 'AFTER Terraform' "$T/out" && echo 1 || echo 0)"

run paid
ok "PAID: the probe is deleted and read back 404, then the deploy goes on to Terraform (stub exit 97)" "$([ "$(alog | sed -n 1p | cut -d' ' -f1)$(alog | sed -n 2p | cut -d' ' -f1)$(alog | sed -n 3p | cut -d' ' -f1)" = PUTDELETEGET ] && calls | grep -q '^terraform' && echo 1 || echo 0)"
ok "PAID: Terraform's first call saw all 3 probe requests (PUT, DELETE, GET) already made" "$(calls | head -1 | grep -q 'api_lines=3' && echo 1 || echo 0)"

run delfail
ok "PAID, delete fails: exit 1, names the probe script, nothing else ran (rc $rc)" "$([ $rc = 1 ] && grep -q 'pf-plancheck-[0-9a-f]\{12\}' "$T/out" && grep -q 'by hand' "$T/out" && [ -z "$(calls)" ] && echo 1 || echo 0)"
run stuck
ok "PAID, delete answered but the Worker still reads back: exit 1, names the probe, nothing else ran (rc $rc)" "$([ $rc = 1 ] && grep -q 'did not read back 404' "$T/out" && grep -q 'pf-plancheck-[0-9a-f]\{12\}' "$T/out" && [ -z "$(calls)" ] && echo 1 || echo 0)"
run other
ok "OTHER error (403, code 10000): fail closed, rc 1, HTTP and Cloudflare code named, nothing ran, cleanup attempted (rc $rc)" "$([ $rc = 1 ] && [ "$(has 'HTTP 403')$(has 10000)" = 11 ] && [ -z "$(calls)" ] && alog | grep -q '^DELETE' && echo 1 || echo 0)"
run html
ok "UNREADABLE answer (200, not JSON): fail closed, rc 1, never read as Paid, nothing ran (rc $rc)" "$([ $rc = 1 ] && has unreadable | grep -q 1 && [ -z "$(calls)" ] && echo 1 || echo 0)"
dead=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
run none "$dead"
ok "NO CONNECTION: fail closed, rc 1, nothing ran (rc $rc)" "$([ $rc = 1 ] && has 'could not tell' | grep -q 1 && [ -z "$(calls)" ] && echo 1 || echo 0)"
ok "the check runs only for variant a: b-dosql never calls it" "$(grep -q 'if \[ "\$VARIANT" = a \]; then' "$ROOT/deploy/deploy.sh" && grep -B1 -A3 'plan-check.sh' "$ROOT/deploy/deploy.sh" | grep -q 'plan_check_a' && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "plan-check-test: all passed" || echo "plan-check-test: $fails FAILED"
exit $((fails > 0))
