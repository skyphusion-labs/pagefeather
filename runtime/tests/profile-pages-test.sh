#!/bin/bash
# bash runtime/tests/profile-pages-test.sh   (#582 E3)
# profile-pages.sh against a stub server: it walks the admin screens and the front twice, opens the product editor of the
# product the REST list names, and STOPS (exit 1, naming the page) when a page answers 5xx, so a hot set is never profiled on
# an error page. Also: opcache.sh runs it in the profile pass only.
set -u
cd "$(dirname "$0")/.."
fail=0
ok() { if [ "$2" = 1 ]; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
work=$(mktemp -d "${TMPDIR:-/tmp}/profile-pages-test.XXXXXX"); trap 'kill $srv 2>/dev/null; rm -rf "$work"' EXIT
# #4151: the caller checks the status with ||, so errexit is off in the function.
(
  . ./profile-ajax.sh
  B=http://localhost J=$work/j PF_PID=1 PF_HB=x PF_SPN=x PF_LV=x
  bcurl() { return 28; }
  for call in heartbeat permalink variations; do
    status=0
    pf_ajax_call "$call" >/dev/null || status=$?
    [ "$status" = 28 ] || exit 1
  done
)
ok "admin-ajax preserves transport timeouts for all three calls" "$([ "$?" = 0 ] && echo 1 || echo 0)"
cat > "$work/stub.py" <<'PY'
import http.server, os, sys
BAD = os.environ.get("BAD", "")
WOO = os.environ.get("WOO", "on")  # on: a product exists; off: no WooCommerce (404 no route); noproduct: active, empty list
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body=b"ok"):
        self.send_response(code); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0); body = self.rfile.read(n).decode()
        open(os.environ["SEEN"], "a").write("POST " + self.path + " " + body + "\n")
        if BAD and BAD in body: return self._send(500, b"boom")
        self._send(200)
    def do_GET(self):
        p = self.path
        open(os.environ["SEEN"], "a").write(p + "\n")
        if "action=rest-nonce" in p: return self._send(200, b"nonce123")
        if "rest_route=/wc" in p and WOO == "off": return self._send(404, b'{"code":"rest_no_route"}')
        if "rest_route=/wc/v3/products" in p and WOO in ("401", "500"): return self._send(int(WOO), b'{"code":"x"}')
        if "rest_route=/wc/v3/products" in p: return self._send(200, b'[]' if WOO == "noproduct" else b'[{"id":42}]')
        if BAD and BAD in p: return self._send(500, b"boom")
        if "post.php?post=42" in p: return self._send(200, b'<script>var heartbeatSettings = {"nonce":"abc123"};</script><input type="hidden" id="samplepermalinknonce" name="samplepermalinknonce" value="def456" /><script>{"load_variations_nonce":"789abc"}</script>')
        self._send(200)
srv = http.server.HTTPServer(("127.0.0.1", 0), H)  # port 0: the kernel picks a free port, no collision (#2025)
open(sys.argv[1] + ".tmp", "w").write(str(srv.server_address[1])); os.rename(sys.argv[1] + ".tmp", sys.argv[1])
srv.serve_forever()
PY
run() { # BAD [WOO mode] [WOO_ACTIVE] -> exit code ; output in $work/out
  : > "$work/seen"; rm -f "$work/port"; BAD="$1" WOO="${2:-on}" SEEN="$work/seen" python3 "$work/stub.py" "$work/port" & srv=$!
  for _ in $(seq 1 100); do [ -s "$work/port" ] && break; sleep 0.1; done  # the stub writes the port it bound (#2025)
  port=$(cat "$work/port" 2>/dev/null); [ -n "$port" ] || { echo "FAIL the stub did not report a port"; kill $srv 2>/dev/null; wait $srv 2>/dev/null; return 2; }
  WOO_ACTIVE="${3:-}" PROFILE_PAGES_LOG="$work/log" ./profile-pages.sh "$port" > "$work/out" 2>&1; rc=$?
  kill $srv 2>/dev/null; wait $srv 2>/dev/null; return $rc
}
run ""; rc=$?
ok "all pages 200: exit 0" $([ "$rc" = 0 ] && echo 1 || echo 0)
ok "the product editor opens the product the REST list named (42)" $(grep -q 'post=42&action=edit' "$work/seen" && echo 1 || echo 0)
ok "the product list, the editor, the front and the shop are all walked" $([ "$(grep -c 'edit.php?post_type=product\|post-new.php?post_type=product\|/shop/\|?post_type=product' "$work/seen")" -ge 6 ] && echo 1 || echo 0)
ok "the REST calls of the admin screens are walked too (users/me, the WooCommerce admin routes)" $(grep -q "rest_route=/wp/v2/users/me" "$work/seen" && grep -q "rest_route=/wc-admin/onboarding/tasks" "$work/seen" && echo 1 || echo 0)
ok "the admin-ajax calls of the product editor are made with the nonces read from its page (heartbeat, sample-permalink, load_variations)" $(grep -q "action=heartbeat.*_nonce=abc123" "$work/seen" && grep -q "action=sample-permalink.*samplepermalinknonce=def456" "$work/seen" && grep -q "action=woocommerce_load_variations.*security=789abc" "$work/seen" && echo 1 || echo 0)
ok "two passes: the dashboard is requested twice" $([ "$(grep -c '^/wp-admin/$' "$work/seen")" -ge 2 ] && echo 1 || echo 0)
run "wc-admin/onboarding"; rc=$?
ok "a REST call that answers 500 stops the build" $([ "$rc" = 1 ] && grep -q "STOP: REST" "$work/out" && echo 1 || echo 0)
run "action=sample-permalink"; rc=$?
ok "an admin-ajax call that answers 500 stops the build" $([ "$rc" = 1 ] && grep -q "STOP: admin-ajax permalink" "$work/out" && echo 1 || echo 0)
run "post.php?post=42"; rc=$?
ok "a page that answers 500 stops the build (exit 1)" $([ "$rc" = 1 ] && echo 1 || echo 0)
ok "and the STOP line names the page" $(grep -q 'STOP: /wp-admin/post.php?post=42&action=edit answered 500' "$work/out" && echo 1 || echo 0)
# pagefeather#1883: WooCommerce off is the default build. It profiles the pages that exist and does not STOP.
run "" off 0; rc=$?
ok "WooCommerce off (WOO_ACTIVE=0): exit 0, not a STOP" $([ "$rc" = 0 ] && ! grep -q STOP "$work/out" && echo 1 || echo 0)
ok "WooCommerce off: no product editor, product list, shop or product REST route is requested" $(! grep -q 'post_type=product\|/shop/\|rest_route=/wc/v3/products/\|post=42' "$work/seen" && echo 1 || echo 0)
ok "WooCommerce off: the rest is still profiled (dashboard, post list, editor of a post, profile, a post, the REST routes, heartbeat)" $(grep -q '^/wp-admin/edit.php$' "$work/seen" && grep -q 'post.php?post=1&action=edit' "$work/seen" && grep -q '^/wp-admin/profile.php$' "$work/seen" && grep -q 'rest_route=/wp/v2/users/me' "$work/seen" && grep -q 'action=heartbeat' "$work/seen" && echo 1 || echo 0)
run "" off ""; rc=$?
ok "WooCommerce off with WOO_ACTIVE unset (the default deploy): exit 0" $([ "$rc" = 0 ] && echo 1 || echo 0)
run "" off 1; rc=$?
ok "WOO_ACTIVE=1 but the product route is not there: STOP (a real setup failure)" $([ "$rc" = 1 ] && grep -q 'STOP: WOO_ACTIVE=1' "$work/out" && echo 1 || echo 0)
run "" noproduct 1; rc=$?
ok "WOO_ACTIVE=1, WooCommerce answers, no product and none can be made: STOP (no product to open)" $([ "$rc" = 1 ] && grep -q 'STOP: no product to open' "$work/out" && echo 1 || echo 0)
run "" noproduct ""; rc=$?
ok "WooCommerce active on the site, no product, none can be made: STOP, whatever WOO_ACTIVE says" $([ "$rc" = 1 ] && grep -q 'STOP: no product to open' "$work/out" && echo 1 || echo 0)
for c in 401 500; do
  run "" $c ""; rc=$?
  ok "the product route answers $c: STOP naming the code, not a silent WooCommerce-off" $([ "$rc" = 1 ] && grep -q "STOP: the WooCommerce product route answered $c" "$work/out" && ! grep -q 'shop' "$work/seen" && echo 1 || echo 0)
done
ok "opcache.sh runs profile-pages.sh only in the profile pass" $(grep -B1 -A2 'profile-pages.sh "\$P"' opcache.sh | grep -q 'PF_PROFILE_PASS' && echo 1 || echo 0)
exit $fail
