#!/bin/bash
# #1522: state-bucket.sh check against a stand-in API (a local server with canned answers). No Cloudflare call.
#   deploy/wfp/tests/state-bucket-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SB="$HERE/../state-bucket.sh"
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/state-bucket-test.XXXXXX")
trap 'rm -rf "${T:?}"' EXIT
cat > "$T/server.py" <<'PY'
import json, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
mode = sys.argv[2]
def answer(path):
    if mode == "deny": return (403, json.dumps({"success": False, "errors": [{"message": "denied"}]}))
    if mode == "err500" and path.endswith("/lifecycle"): return (500, "{}")
    if mode == "slow": time.sleep(3)
    j = lambda ok, r, code=200: (code, json.dumps({"success": ok, "errors": [] if ok else [{"message": "x"}], "result": r}))
    if path.endswith("/domains/managed"): return j(True, {"enabled": mode == "public"})
    if path.endswith("/domains/custom"): return j(True, {"domains": [{"domain": "s.example.com"}] if mode == "custom" else []})
    if path.endswith("/cors"): return j(True, {"rules": []}) if mode == "cors" else (404, json.dumps({"success": False, "errors": [{"message": "The CORS configuration does not exist."}]}))
    if path.endswith("/lifecycle"):
        rules = [] if mode == "nolife" else [{"id": "a", "enabled": True, "abortMultipartUploadsTransition": {"condition": {"type": "Age", "maxAge": 604800}}}]
        if mode == "expire": rules.append({"id": "e", "enabled": True, "deleteObjectsTransition": {"condition": {"type": "Age", "maxAge": 86400}}})
        return j(True, {"rules": rules})
    if "/r2/buckets/" in path: return j(True, {"name": "wp-on-cf-tfstate"})
    return (404, "{}")
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/s3/"):
            self.send_response(200 if mode == "s3open" else 403); self.end_headers(); return
        c, b = answer(self.path); self.send_response(c); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b.encode())
    def log_message(self, *a): pass
HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
run() { # run <mode> -> exit code of check against the stand-in
  local port=$((20000 + RANDOM % 20000))
  python3 -I "$T/server.py" "$port" "$1" & local pid=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do curl -q -s -o /dev/null "http://127.0.0.1:$port/x" && break; sleep 0.3; done
  CLOUDFLARE_ACCOUNT_ID=acct CLOUDFLARE_API_TOKEN=tok CF_API="http://127.0.0.1:$port" S3_ENDPOINT="http://127.0.0.1:$port/s3" bash "$SB" check > "$T/out.$1" 2>&1
  local rc=$?
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  return "$rc"
}
run good;   rc=$?; ok "a bucket that holds the rule: exit 0" "$([ $rc = 0 ] && echo 1 || echo 0)"
run public; rc=$?; ok "the r2.dev address ON: exit 1 and the line says the bucket is public" "$([ $rc = 1 ] && grep -q 'RED   r2.dev address.*public' "$T/out.public" && echo 1 || echo 0)"
run custom; rc=$?; ok "a custom domain on the bucket: exit 1" "$([ $rc = 1 ] && grep -q 'RED   custom domains' "$T/out.custom" && echo 1 || echo 0)"
run cors;   rc=$?; ok "a CORS rule: exit 1" "$([ $rc = 1 ] && grep -q 'RED   CORS' "$T/out.cors" && echo 1 || echo 0)"
run nolife; rc=$?; ok "no multipart abort rule: exit 1" "$([ $rc = 1 ] && grep -q 'RED   lifecycle' "$T/out.nolife" && echo 1 || echo 0)"
run expire; rc=$?; ok "a rule that expires state objects: exit 1" "$([ $rc = 1 ] && grep -q 'RED   lifecycle' "$T/out.expire" && echo 1 || echo 0)"
run s3open; rc=$?; ok "an anonymous S3 read that answers 200: exit 1" "$([ $rc = 1 ] && grep -q 'RED   anonymous S3 read' "$T/out.s3open" && echo 1 || echo 0)"
# ernst B3: the could-not-read path. An expired token (every call 403) and one call that fails (500) are exit 2, never 0.
run deny;   rc=$?; ok "every call 403 (an expired token): exit 2, five UNREAD lines, no ok on the API lines" "$([ $rc = 2 ] && [ "$(grep -c '^UNREAD' "$T/out.deny")" -ge 5 ] && ! grep -Eq '^ok +(bucket exists|r2.dev|custom|CORS|lifecycle)' "$T/out.deny" && echo 1 || echo 0)"
run err500; rc=$?; ok "one call that answers 500: exit 2 and that line says UNREAD" "$([ $rc = 2 ] && grep -q '^UNREAD lifecycle' "$T/out.err500" && echo 1 || echo 0)"
# ernst B1: the token is never on a command line while check runs (ps shows every argument).
{
  port=$((20000 + RANDOM % 20000)); canary="psleak-$RANDOM$RANDOM-canary"
  python3 -I "$T/server.py" "$port" slow & spid=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do curl -q -s -o /dev/null --max-time 1 "http://127.0.0.1:$port/x" && break; sleep 0.3; done
  CLOUDFLARE_ACCOUNT_ID=acct CLOUDFLARE_API_TOKEN="$canary" CF_API="http://127.0.0.1:$port" S3_ENDPOINT="http://127.0.0.1:$port/s3" bash "$SB" check > "$T/out.slow" 2>&1 & cpid=$!
  sleep 1.5; seen=$(ps -axo args | grep -c "[p]sleak-${canary#psleak-}")
  wait "$cpid" 2>/dev/null; kill "$spid" 2>/dev/null; wait "$spid" 2>/dev/null
  ok "the API token is not in any process argument while check waits on a slow call (seen $seen times)" "$([ "$seen" = 0 ] && grep -q '^ok    bucket exists' "$T/out.slow" && echo 1 || echo 0)"
}
# ernst B2: state-audit.py with a stand-in curl first on PATH. Never "0 objects" on a read it could not do.
mkdir -p "$T/bin"
cat > "$T/bin/curl" <<'SH'
#!/bin/bash
case "$*" in
  *list-type*) case "$AUDIT_MODE" in denied) printf '<Error><Code>AccessDenied</Code></Error>\n403' ;; empty|badobj) if [ "$AUDIT_MODE" = badobj ]; then printf '<ListBucketResult><Key>a/b.tfstate</Key></ListBucketResult>\n200'; else printf '<ListBucketResult></ListBucketResult>\n200'; fi ;; esac ;;
  *) printf 'this is not json\n200' ;;
esac
SH
chmod +x "$T/bin/curl"
printf 'AWS_ACCESS_KEY_ID=k\nAWS_SECRET_ACCESS_KEY=s\n' > "$T/tfstate.env"
audit() { PATH="$T/bin:$PATH" AUDIT_MODE=$1 TFSTATE_ENV="$T/tfstate.env" CLOUDFLARE_ACCOUNT_ID=acct python3 -I "$HERE/../state-audit.py" > "$T/aout.$1" 2> "$T/aerr.$1"; }
audit empty;  rc=$?; ok "state-audit: a real empty listing (200) prints 0 objects and exits 0 (the instrument can say zero)" "$([ $rc = 0 ] && grep -q '^objects: 0' "$T/aout.empty" && echo 1 || echo 0)"
audit denied; rc=$?; ok "state-audit: an AccessDenied (403) answer exits non-zero, says could not read, and prints no count" "$([ $rc != 0 ] && grep -q 'could not read' "$T/aerr.denied" && ! grep -q '^objects:' "$T/aout.denied" && echo 1 || echo 0)"
audit badobj; rc=$?; ok "state-audit: an object that does not parse is UNREADABLE and the exit is non-zero" "$([ $rc != 0 ] && grep -q 'UNREADABLE' "$T/aout.badobj" && echo 1 || echo 0)"
if [ "$fails" -ne 0 ]; then echo "$fails failed"; exit 1; fi
echo "all passed"
