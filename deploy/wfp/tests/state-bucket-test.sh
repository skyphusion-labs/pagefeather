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
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
mode = sys.argv[2]
def answer(path):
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
  for _ in 1 2 3 4 5 6 7 8 9 10; do curl -s -o /dev/null "http://127.0.0.1:$port/x" && break; sleep 0.3; done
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
if [ "$fails" -ne 0 ]; then echo "$fails failed"; exit 1; fi
echo "all passed"
