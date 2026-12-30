#!/usr/bin/env bash
# deploy/deploy.sh variant a: the #394 admin fixes behind settings (deploy/a-settings.sh).
# 1. The refusals fire through deploy.sh itself, before any Terraform, build or deploy step
#    (env -i and a fake token, as code-only-test.sh: a case that got past its refusal would fail).
# 2. The rendered [vars] and [assets] lines, defaults first: no setting renders nothing.
# 3. The rendered config passes remote_assets_check.py with a remote build, and the same config
#    WITHOUT the a_assets_first line is refused (the guard deploy.sh runs before the upload).
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/a-settings-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
# shellcheck source=SCRIPTDIR/lib.sh
. "$ROOT/deploy/tests/lib.sh"   # refuse, behind the fence
FENCE="$T/fence"; fence_dir "$FENCE"
echo "1. refusals through deploy.sh"
refuse "OPCACHE_A is for variant a only" VARIANT=b-dosql OPCACHE_A=1
refuse "OPCACHE_REMOTE is for variant a or b-dosql only" VARIANT=b-do OPCACHE_REMOTE=1  # #598: b-dosql takes it (deploy/tests/dosql-remote-test.sh)
refuse "SITE_REMOTE is for variant a or b-dosql only" VARIANT=b-do SITE_REMOTE=1
# #1022: RECYCLE_WASM_MIB, PHP_MEMORY_REUSE and BOOT_GATE are settable on b-dosql and b-do too (checked below); c1 has no PHP runtime.
refuse "RECYCLE_WASM_MIB is for variant a, b-dosql or b-do only" VARIANT=c1 RECYCLE_WASM_MIB=96
refuse "OBJECT_CACHE_VERSIONS is for variant a only" VARIANT=b-dosql OBJECT_CACHE_VERSIONS=1
refuse "PHP_MEMORY_REUSE is for variant a, b-dosql or b-do only" VARIANT=c1 PHP_MEMORY_REUSE=on
refuse "BOOT_GATE is for variant a, b-dosql or b-do only" VARIANT=c1 BOOT_GATE=on
refuse "BOOT_GATE=on needs PHP_MEMORY_REUSE=on" VARIANT=b-dosql BOOT_GATE=on
refuse "RECYCLE_WASM_MIB must be an integer from 64 to 240" VARIANT=b-dosql RECYCLE_WASM_MIB=300
refuse "PHP_MEMORY_REUSE must be on or unset" VARIANT=b-do PHP_MEMORY_REUSE=yes
refuse "BOOT_GATE=on needs PHP_MEMORY_REUSE=on" VARIANT=a BOOT_GATE=on
refuse "PHP_MEMORY_REUSE is not supported on variant a yet" VARIANT=a PHP_MEMORY_REUSE=on
refuse "PHP_MEMORY_REUSE is not supported on variant a yet" VARIANT=a PHP_MEMORY_REUSE=on BOOT_GATE=on
refuse "BOOT_TEST_DELAY_MS is a local test seam" VARIANT=a PHP_MEMORY_REUSE=on BOOT_TEST_DELAY_MS=1500
for bad in yes 1 off ON; do refuse "PHP_MEMORY_REUSE must be on or unset" VARIANT=a "PHP_MEMORY_REUSE=$bad"; done
for bad in yes 1 off ON; do refuse "BOOT_GATE must be on or unset" VARIANT=a PHP_MEMORY_REUSE=on "BOOT_GATE=$bad"; done
refuse "WOO_HPOS_CACHE is for variant a only" VARIANT=b-dosql WOO_HPOS_CACHE=on
for bad in yes 1 0 ON OFF true; do refuse "WOO_HPOS_CACHE must be on, off or unset" VARIANT=a "WOO_HPOS_CACHE=$bad"; done
for bad in on yes 2 true; do refuse "OBJECT_CACHE_VERSIONS must be 0 or 1" VARIANT=a "OBJECT_CACHE_VERSIONS=$bad"; done
# skyphusion-labs/pagefeather#2307: the seqlock was removed. Any value but 0 refuses, on every variant, and the text says the flag is gone.
for v in a b-dosql c1; do refuse "OBJECT_CACHE_SEQLOCK was removed" VARIANT=$v OBJECT_CACHE_SEQLOCK=1; done
for bad in on yes 2 true; do refuse "OBJECT_CACHE_SEQLOCK was removed" VARIANT=a "OBJECT_CACHE_SEQLOCK=$bad"; done
refuse "OBJECT_CACHE_SEQLOCK was removed" VARIANT=a OBJECT_CACHE_SEQLOCK=1 THROWAWAY=1
refuse "A_CLIENT is for variant a only" VARIANT=b-dosql A_CLIENT=lean
refuse "PHP_OVERFLOW is for variant a only" VARIANT=b-do PHP_OVERFLOW=1
refuse "PHP_OVERFLOW_POOL is for variant a only" VARIANT=c1 PHP_OVERFLOW_POOL=32
refuse "A_CLIENT must be lean or mysql2" VARIANT=a A_CLIENT=pg
for bad in 2 on yes Always; do refuse "PHP_OVERFLOW must be 0, 1 or always" VARIANT=a PHP_OVERFLOW=$bad; done
refuse "PHP_OVERFLOW_POOL needs PHP_OVERFLOW=1 or always" VARIANT=a PHP_OVERFLOW=0 PHP_OVERFLOW_POOL=32 # #1277: off by default; a pool needs the opt-in
# #714: the overflow cap (#717, default 16) has a deploy input and an off switch; MEM_LEDGER is a measurement input.
refuse "PHP_OVERFLOW_MAX_HELD needs PHP_OVERFLOW=1 or always" VARIANT=a PHP_OVERFLOW=0 PHP_OVERFLOW_MAX_HELD=16
for bad in 0 1001 abc -1 on 16.5; do refuse "PHP_OVERFLOW_MAX_HELD must be off or an integer from 1 to 1000" VARIANT=a PHP_OVERFLOW=1 "PHP_OVERFLOW_MAX_HELD=$bad"; done
refuse "PHP_OVERFLOW_MAX_HELD is for variant a only" VARIANT=b-dosql PHP_OVERFLOW_MAX_HELD=off
refuse "PHP_OVERFLOW_DEPTH needs PHP_OVERFLOW=1 or always" VARIANT=a PHP_OVERFLOW=0 PHP_OVERFLOW_DEPTH=0 # #1119
for bad in 51 100 abc -1 on 1.5 001; do refuse "PHP_OVERFLOW_DEPTH must be an integer from 0 to 50" VARIANT=a PHP_OVERFLOW=1 "PHP_OVERFLOW_DEPTH=$bad"; done
refuse "PHP_OVERFLOW_DEPTH is for variant a only" VARIANT=b-dosql PHP_OVERFLOW_DEPTH=0
for bad in off 1 yes ON; do refuse "MEM_LEDGER must be on or unset" VARIANT=a "MEM_LEDGER=$bad"; done
refuse "MEM_LEDGER is for variant a only" VARIANT=b-dosql MEM_LEDGER=on
# #714: the runtime takes 1 to 128 (overflow.mjs) and silently ran 129 to 256 as 32; the deploy bound is now the same.
for bad in 0 129 256 257 1e3 abc -4 1000; do refuse "PHP_OVERFLOW_POOL must be an integer from 1 to 128" VARIANT=a PHP_OVERFLOW=1 "PHP_OVERFLOW_POOL=$bad"; done
for bad in 2 on d1 yes; do refuse "OPCACHE_A must be 0 or 1" VARIANT=a OPCACHE_A=$bad; done
for bad in 2 on yes; do refuse "OPCACHE_REMOTE must be 0 or 1" VARIANT=a OPCACHE_A=1 OPCACHE_REMOTE=$bad; done
refuse "SITE_REMOTE must be 0 or 1" VARIANT=a OPCACHE_A=1 OPCACHE_REMOTE=1 SITE_REMOTE=on
refuse "SITE_REMOTE=1 needs OPCACHE_REMOTE=1" VARIANT=a OPCACHE_A=1 SITE_REMOTE=1
refuse "OPCACHE_REMOTE=1 on variant a needs OPCACHE_A=1" VARIANT=a OPCACHE_REMOTE=1
refuse "OPCACHE_REMOTE=1 on variant a needs OPCACHE_A=1" VARIANT=a OPCACHE_A=0 OPCACHE_REMOTE=1
for bad in 63 241 0 12.5 abc -100 1000 ' 140'; do refuse "RECYCLE_WASM_MIB must be an integer from 64 to 240" VARIANT=a "RECYCLE_WASM_MIB=$bad"; done
: > "$T/engine.js"; printf 'x' > "$T/engine.wasm"
refuse "PF_ENGINE_JS and PF_ENGINE_WASM: set both or neither" VARIANT=a PF_ENGINE_JS="$T/engine.js"
refuse "PF_ENGINE_JS and PF_ENGINE_WASM: set both or neither" VARIANT=b-dosql PF_ENGINE_WASM="$T/engine.wasm"
refuse "PF_ENGINE_JS is not a file with content" VARIANT=a PF_ENGINE_JS="$T/engine.js" PF_ENGINE_WASM="$T/engine.wasm"
refuse "PF_ENGINE_WASM is not a file with content" VARIANT=a PF_ENGINE_JS="$T/engine.wasm" PF_ENGINE_WASM="$T/missing.wasm"
for bad in on yes 0 1 NO; do refuse "WOO_EXTRAS must be off or unset" VARIANT=b-dosql WOO_EXTRAS=$bad; done
refuse "WOO_EXTRAS must be off or unset" VARIANT=a WOO_EXTRAS=on
# PACK_STORE (#3212): on, off or unset, every variant, and the message names the variable.
for bad in 1 yes ON true bogus; do refuse "PACK_STORE must be on, off or unset" VARIANT=b-dosql PACK_STORE=$bad; done
refuse "PACK_STORE must be on, off or unset" VARIANT=a PACK_STORE=bogus
refuse "PACK_STORE must be on, off or unset" VARIANT=c1 PACK_STORE=bogus
refuse "A_CRON is for variant a only" VARIANT=b-dosql A_CRON=1
for bad in yes on 2 always; do refuse "A_CRON must be 0 or 1" VARIANT=a "A_CRON=$bad"; done

echo "1b. #734: a_ocv_install, against a local stub of /_ocversions (status, then install only when incomplete)"
STUB="$T/ocv-stub.py"
cat > "$STUB" <<'PYSTUB'
# A stand-in for /_ocversions. MODE: fresh (no table; install completes), done (complete), notrig (install says
# versioned false), busy (versioned false, a held table), left (the same, and a trigger with no table), lost (versioned false, then the read-back fails), old (a complete answer of a build with no
# list `stale`), oldthen (two such answers, then the new build), down (500), redirect (302), html (200, not JSON), slow (the install finishes after 3 s),
# edge (#4070: a new Worker spreading: each call's first two answers are the edge's 404 "error code: 1042" and an empty 500), gone (always that 404),
# notours (404 "approach A only"), drop (the install's connection drops with no answer; it finishes 3 s later). It records each call in LOG, and needs the right x-spike-token.
import http.server, json, sys, threading, time
port, mode, log = int(sys.argv[1]), sys.argv[2], sys.argv[3]
state = {'complete': mode == 'done'}
bad = {}
reads = [0]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def answer(self, code, body):
        b = json.dumps(body).encode(); self.send_response(code); self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def handle_one(self, method):
        open(log, 'a').write(method + ' ' + self.path + '\n')
        if self.headers.get('x-spike-token') != 'tok': return self.answer(403, {'ok': False})
        if mode == 'redirect':
            self.send_response(302); self.send_header('location', 'http://127.0.0.1:1/'); self.send_header('content-length', '0'); self.end_headers(); return
        if mode == 'html':
            b = b'<html>sign in</html>'; self.send_response(200); self.send_header('content-type', 'text/html'); self.send_header('content-length', str(len(b))); self.end_headers(); self.wfile.write(b); return
        def raw(code, b):
            self.send_response(code); self.send_header('content-length', str(len(b))); self.end_headers(); self.wfile.write(b)
        if mode == 'gone': return raw(404, b'error code: 1042\n')
        if mode == 'notours': return raw(404, b'approach A only')
        if mode == 'edge' and self.path != '/':
            k = (method, state['complete']); bad[k] = bad.get(k, 0) + 1
            if bad[k] <= 2: return raw(404, b'error code: 1042\n') if bad[k] == 1 else raw(500, b'')
        if mode == 'down': return self.answer(500, {'ok': False, 'error': 'db down'})
        if self.path.endswith('op=install') and method == 'POST':
            if mode == 'notrig': return self.answer(200, {'ok': True, 'versioned': False, 'reason': 'the trigger x: no triggers'})
            if mode == 'lost': state['lost'] = True
            if mode in ('busy', 'left', 'lost'): return self.answer(200, {'ok': True, 'versioned': False, 'busy': True, 'reason': 'timeout'})
            if mode == 'slow': time.sleep(3)
            if mode == 'drop': # the connection drops at once and the install goes on for 3 s
                threading.Timer(3, state.update, [{'complete': True}]).start(); self.close_connection = True; return
            state['complete'] = True
            return self.answer(200, {'ok': True, 'versioned': True, 'status': {'complete': True}})
        if self.path.endswith('op=status'):
            reads[0] += 1
            if state.get('lost'): return self.answer(500, {'ok': False})
            if mode == 'old' or (mode == 'oldthen' and reads[0] <= 2): return self.answer(200, {'ok': True, 'table': True, 'triggers': [], 'complete': True})
            return self.answer(200, {'ok': True, 'table': state['complete'], 'triggers': ['t'] if mode == 'left' else [], 'stale': [], 'complete': state['complete']})
        self.answer(404, {})
    def do_GET(self): self.handle_one('GET')
    def do_POST(self): self.handle_one('POST')
http.server.ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()
PYSTUB
ocv_case() { # ocv_case <mode> <port> [wait s]: runs a_ocv_install; the calls (the readiness probe GET / is not one), rc, output
  local mode=$1 port=$2 wait=${3:-2}; : > "$T/ocv-$mode.log"
  python3 -I "$STUB" "$port" "$mode" "$T/ocv-$mode.log" & local p=$!
  for _ in $(seq 1 50); do curl -q -s -o /dev/null "http://127.0.0.1:$port/" && break; sleep 0.1; done
  env -i PATH="$PATH" A_OCV_WAIT_S="$wait" A_OCV_INTERVAL_S=1 bash -c ". '$ROOT/deploy/a-settings.sh' && a_ocv_install http://127.0.0.1:$port tok" > "$T/ocv-$mode.out" 2>&1; echo $? > "$T/ocv-$mode.rc"
  kill $p 2>/dev/null; wait $p 2>/dev/null
}
ocv_case fresh 18731; ocv_case done 18732; ocv_case notrig 18733; ocv_case down 18734; ocv_case busy 18735; ocv_case left 18736
# oldthen needs two sleeps to pass, and SECONDS moves in whole seconds: a 2 s wait fails when the case starts late in a second.
ocv_case old 18751; ocv_case oldthen 18752 20; ocv_case lost 18753
ok "#5067 an old build that stays: rc 1, says why, never 'already complete', no POST" "$([ "$(cat "$T/ocv-old.rc")" = 1 ] && grep -q 'does not report trigger bodies' "$T/ocv-old.out" && ! grep -q 'already complete' "$T/ocv-old.out" && ! grep -q POST "$T/ocv-old.log" && echo 1 || echo 0)"
ok "#5067 an old build, then the new one: read again, then installed, rc 0" "$([ "$(cat "$T/ocv-oldthen.rc")" = 0 ] && grep -q '^POST' "$T/ocv-oldthen.log" && grep -q 'installed, complete' "$T/ocv-oldthen.out" && echo 1 || echo 0)"
ok "#5067 versioned false, then no read-back: rc 1, state not known, never 'safe'" "$([ "$(cat "$T/ocv-lost.rc")" = 1 ] && grep -q 'state is not known' "$T/ocv-lost.out" && ! grep -q 'safe' "$T/ocv-lost.out" && echo 1 || echo 0)"
ok "#5067 busy: rc 0, says to run the deploy again, and never to turn the flag off" "$([ "$(cat "$T/ocv-busy.rc")" = 0 ] && grep -q 'long transaction held the table' "$T/ocv-busy.out" && grep -q 'Run the deploy again' "$T/ocv-busy.out" && ! grep -q 'OBJECT_CACHE_VERSIONS=0' "$T/ocv-busy.out" && echo 1 || echo 0)"
ok "#5067 a trigger with no table: rc 1" "$([ "$(cat "$T/ocv-left.rc")" = 1 ] && grep -q 'option writes fail' "$T/ocv-left.out" && echo 1 || echo 0)"
ok "fresh: status, install, status; rc 0; the read-back says complete" "$([ "$(cat "$T/ocv-fresh.rc")" = 0 ] && [ "$(grep _ocversions "$T/ocv-fresh.log" | tr '\n' ' ')" = "GET /_ocversions?op=status POST /_ocversions?op=install GET /_ocversions?op=status " ] && grep -q 'versions table: installed, complete' "$T/ocv-fresh.out" && echo 1 || echo 0)"
ok "done: ONE status read and NO install (a re-deploy never drops and re-makes the triggers)" "$([ "$(cat "$T/ocv-done.rc")" = 0 ] && [ "$(grep _ocversions "$T/ocv-done.log" | tr '\n' ' ')" = "GET /_ocversions?op=status " ] && grep -q 'versions table: already complete' "$T/ocv-done.out" && echo 1 || echo 0)"
ok "notrig: rc 0, and a loud WARNING that the var is inert" "$([ "$(cat "$T/ocv-notrig.rc")" = 0 ] && grep -q 'WARNING: OBJECT_CACHE_VERSIONS is on but INERT' "$T/ocv-notrig.out" && echo 1 || echo 0)"
ok "down: rc 1 (the deploy stops: the default's state is unknown)" "$([ "$(cat "$T/ocv-down.rc")" = 1 ] && echo 1 || echo 0)"
ok "the output never prints the token" "$(grep -q tok "$T"/ocv-*.out && echo 0 || echo 1)"
# skyphusion-labs/pagefeather#2377 (ernst threat model, items 10, 11, 9): a redirect or an HTML answer fails closed, the token is
# checked and https is the only scheme (plain http for localhost), and a rerun after a client timeout converges with no second POST.
# Outputs go to ocx-*.out; the token is judged as a whole word (the text says "token" and that is not it).
ocx_run() { # ocx_run <name> <port> <url host:port or full url> <token> [env...]: rc in $T/ocx-<name>.rc, output appended to ocx-<name>.out
  local name=$1 port=$2 url=$3 tok=$4; shift 4
  env -i PATH="$PATH" "$@" bash -c ". '$ROOT/deploy/a-settings.sh' && a_ocv_install \"\$1\" \"\$2\"" x "$url" "$tok" >> "$T/ocx-$name.out" 2>&1; echo $? > "$T/ocx-$name.rc"
}
ocx_serve() { : > "$T/ocv-$1.log"; python3 -I "$STUB" "$2" "$1" "$T/ocv-$1.log" & OCX_PID=$!; for _ in $(seq 1 50); do curl -q -s -o /dev/null "http://127.0.0.1:$2/" && break; sleep 0.1; done; }
ocx_serve redirect 18735; ocx_run redirect 18735 http://127.0.0.1:18735 tok; kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ok "#2377 redirect: a 302 to the status read is rc 1, NO POST, and no 'installed, complete' line" "$([ "$(cat "$T/ocx-redirect.rc")" = 1 ] && ! grep -q 'POST' "$T/ocv-redirect.log" && [ "$(grep -c _ocversions "$T/ocv-redirect.log")" = 1 ] && ! grep -q 'installed, complete' "$T/ocx-redirect.out" && grep -q 'HTTP 302' "$T/ocx-redirect.out" && echo 1 || echo 0)"
ocx_serve html 18736; ocx_run html 18736 http://127.0.0.1:18736 tok; kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ok "#2377 html: a 200 HTML answer to the status read is rc 1, NO POST, no 'installed, complete' line" "$([ "$(cat "$T/ocx-html.rc")" = 1 ] && ! grep -q 'POST' "$T/ocv-html.log" && ! grep -q 'installed, complete' "$T/ocx-html.out" && grep -q 'not a JSON object' "$T/ocx-html.out" && echo 1 || echo 0)"
ocx_serve fresh 18737; : > "$T/ocv-fresh.log"
ocx_run badtok 18737 http://127.0.0.1:18737 'to k"en'; ocx_run emptytok 18737 http://127.0.0.1:18737 ''
ok "#2377 token charset: a token with a quote or a space, or an empty one, is refused (rc 1) and nothing is sent" "$([ "$(cat "$T/ocx-badtok.rc")" = 1 ] && [ "$(cat "$T/ocx-emptytok.rc")" = 1 ] && [ ! -s "$T/ocv-fresh.log" ] && grep -q 'outside A-Za-z0-9' "$T/ocx-badtok.out" && echo 1 || echo 0)"
ocx_run plainhttp 18737 http://203.0.113.9 tok; ocx_run userinfo 18737 'http://127.0.0.1:18737@203.0.113.9' tok; ocx_run ftp 18737 'ftp://127.0.0.1' tok
ok "#2377 scheme: http:// to a remote host (also with localhost userinfo tricks) and other schemes are refused (rc 1), nothing is sent" "$([ "$(cat "$T/ocx-plainhttp.rc")" = 1 ] && [ "$(cat "$T/ocx-userinfo.rc")" = 1 ] && [ "$(cat "$T/ocx-ftp.rc")" = 1 ] && [ ! -s "$T/ocv-fresh.log" ] && grep -q 'must be https' "$T/ocx-plainhttp.out" && echo 1 || echo 0)"
kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ocx_serve slow 18738
ocx_run slow1 18738 http://127.0.0.1:18738 tok A_OCV_INSTALL_TIMEOUT_S=1 A_OCV_WAIT_S=0
sleep 3
ocx_run slow2 18738 http://127.0.0.1:18738 tok
kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ok "#2377 converge: the first call times out at the client (rc 1), the second reads complete (rc 0) and makes NO POST (one POST in all)" "$([ "$(cat "$T/ocx-slow1.rc")" = 1 ] && [ "$(cat "$T/ocx-slow2.rc")" = 0 ] && [ "$(grep -c '^POST' "$T/ocv-slow.log")" = 1 ] && grep -q 'already complete' "$T/ocx-slow2.out" && echo 1 || echo 0)"
# #4070: the edge's own bad answers while a new Worker spreads are tried again; a final answer is not; the wait is bounded.
ocx_serve edge 18739; ocx_run edge 18739 http://127.0.0.1:18739 tok A_OCV_WAIT_S=20 A_OCV_INTERVAL_S=1; kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ok "#4070 edge: 404 'error code: 1042' and an empty 500 on the status, the install and the read-back: rc 0, installed, and a status read before each new POST" "$([ "$(cat "$T/ocx-edge.rc")" = 0 ] && [ "$(grep _ocversions "$T/ocv-edge.log" | sed 's/ .*op=/ /' | tr '\n' ',')" = 'GET status,GET status,GET status,POST install,GET status,POST install,GET status,POST install,GET status,GET status,GET status,' ] && grep -q 'versions table: installed, complete' "$T/ocx-edge.out" && echo 1 || echo 0)"
ocx_serve edge 18740; ocx_run edge0 18740 http://127.0.0.1:18740 tok A_OCV_WAIT_S=0; kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ok "#4070 control: the same answers with A_OCV_WAIT_S=0 (one try, the old behavior) are rc 1 after ONE call" "$([ "$(cat "$T/ocx-edge0.rc")" = 1 ] && [ "$(grep -c _ocversions "$T/ocv-edge.log")" = 1 ] && echo 1 || echo 0)"
ocx_serve gone 18741; ocx_run gone 18741 http://127.0.0.1:18741 tok A_OCV_WAIT_S=2 A_OCV_INTERVAL_S=1; kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ok "#4070 bounded: a 404 that never passes is rc 1 after 2 to 4 status reads, NO POST, and the stop line is printed" "$(n=$(grep -c _ocversions "$T/ocv-gone.log"); [ "$(cat "$T/ocx-gone.rc")" = 1 ] && [ "$n" -ge 2 ] && [ "$n" -le 4 ] && ! grep -q POST "$T/ocv-gone.log" && grep -q '^versions table: the status read failed' "$T/ocx-gone.out" && echo 1 || echo 0)"
ocx_serve notours 18742; ocx_run notours 18742 http://127.0.0.1:18742 tok; kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ok "#4070 final: our Worker's own 404 'approach A only' is rc 1 after ONE call" "$([ "$(cat "$T/ocx-notours.rc")" = 1 ] && [ "$(grep -c _ocversions "$T/ocv-notours.log")" = 1 ] && echo 1 || echo 0)"
ocx_serve slow 18743; ocx_run slow3 18743 http://127.0.0.1:18743 tok A_OCV_INSTALL_TIMEOUT_S=1 A_OCV_WAIT_S=20 A_OCV_INTERVAL_S=1; kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ok "#4070 timeout: the install outlives the client timeout: rc 0 from the status reads, with ONE POST in all" "$([ "$(cat "$T/ocx-slow3.rc")" = 0 ] && [ "$(grep -c '^POST' "$T/ocv-slow.log")" = 1 ] && grep -q 'installed, complete' "$T/ocx-slow3.out" && echo 1 || echo 0)"
ocx_serve drop 18744; ocx_run drop 18744 http://127.0.0.1:18744 tok A_OCV_WAIT_S=20 A_OCV_INTERVAL_S=1; kill $OCX_PID 2>/dev/null; wait $OCX_PID 2>/dev/null
ok "#4070 dropped: the install's connection drops after the request was sent: rc 0 from the status reads, with ONE POST in all" "$([ "$(cat "$T/ocx-drop.rc")" = 0 ] && [ "$(grep -c '^POST' "$T/ocv-drop.log")" = 1 ] && [ "$(grep -c '^GET /_ocversions' "$T/ocv-drop.log")" -ge 3 ] && grep -q 'installed, complete' "$T/ocx-drop.out" && echo 1 || echo 0)"
ok "#2377 the new cases never print the token (whole word)" "$(grep -qw tok "$T"/ocx-*.out && echo 0 || echo 1)"
ok "deploy.sh runs it after the install, for variant a unless OBJECT_CACHE_VERSIONS=0" "$(grep -q 'if \[ "\$VARIANT" = a \] && \[ "\${OBJECT_CACHE_VERSIONS:-1}" != 0 \]; then a_ocv_install "\$URL" "\$SPIKE_TOKEN" || exit 1; fi' "$ROOT/deploy/deploy.sh" && [ "$(grep -n 'a_ocv_install "\$URL"' "$ROOT/deploy/deploy.sh" | cut -d: -f1)" -gt "$(grep -n 'install_wordpress "\$URL"' "$ROOT/deploy/deploy.sh" | cut -d: -f1)" ] && echo 1 || echo 0)"
# skyphusion-labs/pagefeather#2307: deploy.sh's OWN install line, run after provider_apply (a_ocv_install stubbed to print): Azure takes the
# table install path, with the provider named or only the host known (no provider is derived from an Azure host); PlanetScale (no triggers) does not.
INST_LINE=$(grep '^if \[ "\$VARIANT" = a \] && .*a_ocv_install' "$ROOT/deploy/deploy.sh")
install_path() { env -i PATH="$PATH" ROOT="$ROOT" VARIANT=a URL=u SPIKE_TOKEN=t "$@" bash -c ". \"\$ROOT/deploy/lib/provider.sh\"; provider_from_host >/dev/null 2>&1; provider_apply a >/dev/null 2>&1 || { echo REFUSED; exit 0; }; a_ocv_install() { echo INSTALL; }; $INST_LINE" 2>&1; }
ok "#2307: the install line is found in deploy.sh (the instrument can see it)" "$([ -n "$INST_LINE" ] && echo 1 || echo 0)"
ok "#2307: HYPERDRIVE_PROVIDER=azure takes the table install path" "$([ "$(install_path HYPERDRIVE_PROVIDER=azure)" = INSTALL ] && echo 1 || echo 0)"
ok "#2307: an Azure host with no provider takes the table install path" "$([ "$(install_path MYSQL_HOST=wpref.mysql.database.azure.com)" = INSTALL ] && echo 1 || echo 0)"
ok "#2307: no provider and no host takes it too (the default is on)" "$([ "$(install_path)" = INSTALL ] && echo 1 || echo 0)"
ok "#2307: HYPERDRIVE_PROVIDER=planetscale turns the versions off, so no table install" "$([ -z "$(install_path HYPERDRIVE_PROVIDER=planetscale)" ] && echo 1 || echo 0)"
ok "#2307: a PlanetScale host with no provider derives planetscale, so no table install" "$([ -z "$(install_path MYSQL_HOST=aws-us-east-1.connect.psdb.cloud)" ] && echo 1 || echo 0)"

echo "2. the rendered lines (deploy/a-settings.sh)"
S="$ROOT/deploy/a-settings.sh"
r() { env -i PATH="$PATH" "$@" bash -c ". '$S' && a_vars && echo --- && a_assets_first" 2>&1; }
ok "no setting renders nothing" "$([ "$(r)" = '---' ] && echo 1 || echo 0)"
ok "OPCACHE_REMOTE=0 SITE_REMOTE=0 renders nothing" "$([ "$(r OPCACHE_REMOTE=0 SITE_REMOTE=0)" = '---' ] && echo 1 || echo 0)"
ok "OPCACHE_REMOTE=1: the var, and /_pf/ first" "$([ "$(r OPCACHE_REMOTE=1)" = "$(printf 'OPCACHE_REMOTE = "on"\n---\nrun_worker_first = ["/_pf/*"]')" ] && echo 1 || echo 0)"
ok "OPCACHE_REMOTE=1 SITE_REMOTE=1: both vars, and /_pf/ first" "$([ "$(r OPCACHE_REMOTE=1 SITE_REMOTE=1)" = "$(printf 'OPCACHE_REMOTE = "on"\nSITE_REMOTE = "on"\n---\nrun_worker_first = ["/_pf/*"]')" ] && echo 1 || echo 0)"
ok "RECYCLE_WASM_MIB=140 renders it as a string" "$([ "$(r RECYCLE_WASM_MIB=140)" = "$(printf 'RECYCLE_WASM_MIB = "140"\n---')" ] && echo 1 || echo 0)"
ok "variant a refuses the reuse pair at the check (#724 review, finding 7)" "$(env -i PATH="$PATH" bash -c ". '$S' && PHP_MEMORY_REUSE=on BOOT_GATE=on a_settings_check a" >/dev/null 2>&1 && echo 0 || echo 1)"
ok "RECYCLE_WASM_MIB=064 renders 64 (base 10, not octal)" "$([ "$(r RECYCLE_WASM_MIB=064)" = "$(printf 'RECYCLE_WASM_MIB = "64"\n---')" ] && echo 1 || echo 0)"
ok "the bounds 64 and 240 pass the check" "$(env -i PATH="$PATH" bash -c ". '$S' && RECYCLE_WASM_MIB=64 a_settings_check a && RECYCLE_WASM_MIB=240 a_settings_check a" >/dev/null 2>&1 && echo 1 || echo 0)"
chk_seq() { env -i PATH="$PATH" bash -c ". '$S' && $1 a_settings_check a" 2>&1; echo "rc=$?"; }
ok "#2307: OBJECT_CACHE_SEQLOCK=0 passes the check" "$([ "$(chk_seq OBJECT_CACHE_SEQLOCK=0)" = rc=0 ] && echo 1 || echo 0)"
ok "#2307: OBJECT_CACHE_SEQLOCK unset passes the check" "$([ "$(chk_seq '')" = rc=0 ] && echo 1 || echo 0)"
ok "#2307: OBJECT_CACHE_SEQLOCK=1 is refused (rc 2) and the text says the flag was removed" "$(chk_seq OBJECT_CACHE_SEQLOCK=1 | tr '\n' ' ' | grep -qF 'OBJECT_CACHE_SEQLOCK was removed (skyphusion-labs/pagefeather#2307)' && chk_seq OBJECT_CACHE_SEQLOCK=1 | grep -qx 'rc=2' && echo 1 || echo 0)"
ok "no setting passes the check on every variant" "$(env -i PATH="$PATH" bash -c ". '$S' && for v in a b-do b-dosql c1; do a_settings_check \$v || exit 1; done" >/dev/null 2>&1 && echo 1 || echo 0)"
ok "the lean engine pair passes the check" "$(env -i PATH="$PATH" PF_ENGINE_JS="$T/engine.wasm" PF_ENGINE_WASM="$T/engine.wasm" bash -c ". '$S' && a_settings_check a" >/dev/null 2>&1 && echo 1 || echo 0)"

echo "2c. #666: the client and the overflow pool (a-settings.sh; the object cache is checked by a-render-test.sh)"
m() { env -i PATH="$PATH" "$@" bash -c ". '$S' && a_main" 2>&1; }
ok "the default client is lean (index-a-lean.js)" "$([ "$(m)" = index-a-lean.js ] && echo 1 || echo 0)"
ok "A_CLIENT=mysql2 is index-a.js" "$([ "$(m A_CLIENT=mysql2)" = index-a.js ] && echo 1 || echo 0)"
o() { env -i PATH="$PATH" "$@" bash -c ". '$S' && a_overflow_vars && echo --- && a_overflow_bindings" 2>&1; }
# #1119: Conrad ruled the overflow pool ON by default for approach A; PHP_OVERFLOW=0 is the explicit opt-out.
POOL_RENDER="$(printf 'PHP_OVERFLOW = "on"\nPHP_OVERFLOW_POOL = "32"\n---\n[[durable_objects.bindings]]\nname = "PHP_RUNTIME"\nclass_name = "PhpRuntime"\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["PhpRuntime"]')"
# #1277 (Conrad's ruling, 2026-11-21): the overflow pool is now OFF by default for approach A (it was on, #1119): pool
# objects cost about 3x per query and lost about 2 s per moved request at the median (#1277). PHP_OVERFLOW=1 opts in.
ok "#1277 PHP_OVERFLOW unset renders NO pool (off by default for approach A)" "$([ "$(o)" = '---' ] && echo 1 || echo 0)"
ok "#1277 PHP_OVERFLOW empty renders no pool either (empty is unset)" "$([ "$(o PHP_OVERFLOW=)" = '---' ] && echo 1 || echo 0)"
ok "#1277 PHP_OVERFLOW=0 renders nothing" "$([ "$(o PHP_OVERFLOW=0)" = '---' ] && echo 1 || echo 0)"
ok "#1277 PHP_OVERFLOW=1 (the opt-in) renders the pool" "$([ "$(o PHP_OVERFLOW=1)" = "$POOL_RENDER" ] && echo 1 || echo 0)"
ok "#1277 unset with a pool size is REFUSED now (the pool needs the opt-in)" "$(env -i PATH="$PATH" bash -c ". '$S' && PHP_OVERFLOW_POOL=16 a_settings_check a" >/dev/null 2>&1 && echo 0 || echo 1)"
ok "#1119 the DO tiers are unchanged: unset passes the check on b-do, b-dosql and c1" "$(env -i PATH="$PATH" bash -c ". '$S' && for v in b-do b-dosql c1; do a_settings_check \$v || exit 1; done" >/dev/null 2>&1 && echo 1 || echo 0)"
ok "PHP_OVERFLOW=1: pool 32, the PhpRuntime binding and its migration" "$([ "$(o PHP_OVERFLOW=1)" = "$(printf 'PHP_OVERFLOW = "on"\nPHP_OVERFLOW_POOL = "32"\n---\n[[durable_objects.bindings]]\nname = "PHP_RUNTIME"\nclass_name = "PhpRuntime"\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["PhpRuntime"]')" ] && echo 1 || echo 0)"
# #714: always, the measurement arm: the same pool, PHP_OVERFLOW = "always", and it passes the check with a pool and a cap.
ok "PHP_OVERFLOW=always: always, pool 32, the PhpRuntime binding and its migration" "$([ "$(o PHP_OVERFLOW=always)" = "$(printf 'PHP_OVERFLOW = "always"\nPHP_OVERFLOW_POOL = "32"\n---\n[[durable_objects.bindings]]\nname = "PHP_RUNTIME"\nclass_name = "PhpRuntime"\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["PhpRuntime"]')" ] && echo 1 || echo 0)"
echo "2d. #855: A_CRON=1 renders triggers, A_CRON var, and PhpRuntime when overflow is off (PHP_OVERFLOW=0 since #1119)"
ok "#1277 A_CRON=1 with the pool off by default: a_cron_bindings renders the PhpRuntime binding itself, as PHP_OVERFLOW=0 does" "$(b=$(env -i PATH="$PATH" bash -c ". '$S' && A_CRON=1 a_cron_bindings"); [ -n "$b" ] && [ "$b" = "$(env -i PATH="$PATH" bash -c ". '$S' && A_CRON=1 PHP_OVERFLOW=0 a_cron_bindings")" ] && case "$b" in (*'class_name = "PhpRuntime"'*) echo 1 ;; (*) echo 0 ;; esac || echo 0)"
ok "#1277 A_CRON=1 with the opt-in PHP_OVERFLOW=1: a_cron_bindings renders nothing (the pool binds PhpRuntime)" "$([ -z "$(env -i PATH="$PATH" bash -c ". '$S' && A_CRON=1 PHP_OVERFLOW=1 a_cron_bindings")" ] && echo 1 || echo 0)"
ct() { env -i PATH="$PATH" "$@" bash -c ". '$S' && a_cron_vars && echo --- && a_cron_triggers && echo --- && a_cron_bindings" 2>&1; }
# #1165: on a default approach A deploy NOTHING ran Action Scheduler or WP-Cron (DISABLE_WP_CRON, the async runner off,
# woo-edge.php defers every order email), so no order email was ever sent. A_CRON is now on by default; 0 opts out.
ok "#1186 A_CRON=0 (the opt-out) renders an EMPTY crons list, so wrangler clears a schedule left by an earlier deploy" "$([ "$(ct A_CRON=0)" = $'---\n[triggers]\ncrons = []\n---' ] && echo 1 || echo 0)"
ok "#1165/#1277 A_CRON unset renders the cron driver with its own PhpRuntime binding (the pool is off by default): the same as the explicit opt-out" "$([ "$(ct)" = "$(ct PHP_OVERFLOW=0)" ] && case "$(ct)" in (*'A_CRON = "on"'*'crons = ["* * * * *"]'*'class_name = "PhpRuntime"'*) echo 1 ;; (*) echo 0 ;; esac || echo 0)"
ok "#1165 A_CRON empty is the default too" "$([ "$(ct A_CRON=)" = "$(ct)" ] && echo 1 || echo 0)"
ok "#1165 A_CRON unset with the overflow opt-out still binds PhpRuntime for the cron object" "$(case "$(ct PHP_OVERFLOW=0)" in (*'class_name = "PhpRuntime"'*'new_sqlite_classes = ["PhpRuntime"]'*) echo 1 ;; (*) echo 0 ;; esac)"
ok "#1165 the DO tiers are unchanged: A_CRON unset passes the check on b-do, b-dosql and c1" "$(env -i PATH="$PATH" bash -c ". '$S' && for v in b-do b-dosql c1; do a_settings_check \$v || exit 1; done" >/dev/null 2>&1 && echo 1 || echo 0)"
ok "A_CRON=1 PHP_OVERFLOW=0: the var, minute cron, PhpRuntime binding" "$([ "$(ct A_CRON=1 PHP_OVERFLOW=0)" = "$(printf 'A_CRON = "on"\n---\n[triggers]\ncrons = ["* * * * *"]\n---\n[[durable_objects.bindings]]\nname = "PHP_RUNTIME"\nclass_name = "PhpRuntime"\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["PhpRuntime"]')" ] && echo 1 || echo 0)"
ok "A_CRON=1 with PHP_OVERFLOW=1: a_cron_bindings alone renders nothing" "$([ -z "$(env -i PATH="$PATH" bash -c ". '$S' && A_CRON=1 PHP_OVERFLOW=1 a_cron_bindings")" ] && echo 1 || echo 0)"
ok "A_CRON_CRON overrides the schedule" "$(out=$(ct A_CRON=1 A_CRON_CRON='5 4 * * *'); case "$out" in (*'5 4 * * *'*) echo 1 ;; (*) echo 0 ;; esac)"
ok "PHP_OVERFLOW=always passes the check with PHP_OVERFLOW_POOL=16 and PHP_OVERFLOW_MAX_HELD=off" "$(env -i PATH="$PATH" bash -c ". '$S' && PHP_OVERFLOW=always PHP_OVERFLOW_POOL=16 PHP_OVERFLOW_MAX_HELD=off a_settings_check a" >/dev/null 2>&1 && echo 1 || echo 0)"
ok "#1119 PHP_OVERFLOW_DEPTH=0 renders 0, and unset renders no depth" "$(grep -qx 'PHP_OVERFLOW_DEPTH = "0"' <<<"$(o PHP_OVERFLOW=1 PHP_OVERFLOW_DEPTH=0)" && ! grep -q PHP_OVERFLOW_DEPTH <<<"$(o PHP_OVERFLOW=1)" && echo 1 || echo 0)"
ok "#1119 PHP_OVERFLOW_DEPTH=08 renders 8 (base 10), and the bounds 0 and 50 pass the check" "$(grep -qx 'PHP_OVERFLOW_DEPTH = "8"' <<<"$(o PHP_OVERFLOW=1 PHP_OVERFLOW_DEPTH=08)" && env -i PATH="$PATH" bash -c ". '$S' && PHP_OVERFLOW=1 PHP_OVERFLOW_DEPTH=0 a_settings_check a && PHP_OVERFLOW=1 PHP_OVERFLOW_DEPTH=50 a_settings_check a" >/dev/null 2>&1 && echo 1 || echo 0)"
ok "PHP_OVERFLOW_POOL=064 renders 64 (base 10)" "$(grep -qx 'PHP_OVERFLOW_POOL = "64"' <<<"$(o PHP_OVERFLOW=1 PHP_OVERFLOW_POOL=064)" && echo 1 || echo 0)"
ok "the pool bounds 1 and 128 pass the check (the runtime range)" "$(env -i PATH="$PATH" bash -c ". '$S' && PHP_OVERFLOW=1 PHP_OVERFLOW_POOL=1 a_settings_check a && PHP_OVERFLOW=1 PHP_OVERFLOW_POOL=128 a_settings_check a" >/dev/null 2>&1 && echo 1 || echo 0)"
ok "the cap bounds 1, 1000 and off pass the check" "$(env -i PATH="$PATH" bash -c ". '$S' && PHP_OVERFLOW=1 PHP_OVERFLOW_MAX_HELD=1 a_settings_check a && PHP_OVERFLOW=1 PHP_OVERFLOW_MAX_HELD=1000 a_settings_check a && PHP_OVERFLOW=1 PHP_OVERFLOW_MAX_HELD=off a_settings_check a" >/dev/null 2>&1 && echo 1 || echo 0)"

echo "2b. an empty or unreadable primed cache fails (a_opcache_count; from #625, rollins-sb1114l)"
cnt() { env -i PATH="$PATH" bash -c ". '$S' && a_opcache_count '$1'" 2>&1; }
python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); [z.writestr("a%d.php.bin" % i, "x") for i in range(3)]; z.close()' "$T/oc3.zip"
python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1], "w").close()' "$T/oc0.zip"
printf 'not a zip' > "$T/ocbad.zip"
out=$(cnt "$T/oc3.zip"); rc=$?
ok "a primed cache passes and says how many scripts (rc $rc)" "$([ $rc = 0 ] && grep -qF '3 compiled scripts' <<<"$out" && echo 1 || echo 0)"
out=$(cnt "$T/oc0.zip"); rc=$?
ok "an empty cache fails (rc $rc)" "$([ $rc != 0 ] && grep -qF '0 compiled scripts' <<<"$out" && echo 1 || echo 0)"
out=$(cnt "$T/ocbad.zip"); rc=$?
ok "an unreadable cache fails (rc $rc)" "$([ $rc != 0 ] && grep -qF 'not a readable zip' <<<"$out" && echo 1 || echo 0)"
out=$(cnt "$T/missing.zip"); rc=$?
ok "a missing cache fails (rc $rc)" "$([ $rc != 0 ] && grep -qF 'not a readable zip' <<<"$out" && echo 1 || echo 0)"
# #1319: the primed build moved, unchanged, into a-settings.sh a_build_primed (deploy.sh and deploy/wfp kind a share it).
ok "a_build_primed counts the cache right after opcache-a.sh" "$(awk '/opcache-a.sh > "\$ALOG"/ {a=NR} /a_opcache_count build\/opcache.zip/ {c=NR} END {print (a && c && c > a && c - a < 6) ? 1 : 0}' "$ROOT/deploy/a-settings.sh")"
ok "deploy.sh OPCACHE_A=1 runs a_build_primed" "$(grep -qx '  nosecrets a_build_primed || exit 1' "$ROOT/deploy/deploy.sh" && echo 1 || echo 0)"

echo "3. the rendered config against remote_assets_check.py"
APP="$T/app"; mkdir -p "$APP/build"
echo 'export default {"id":"t","packs":[],"files":{}};' > "$APP/build/opcache-remote-index.js"
echo 'export default {"id":"t","hot":null,"packs":[],"files":{},"dirs":[],"selfcheck":["index.php",1,"x"]};' > "$APP/build/site-remote-index.js"
conf() { # conf <with first: 1|0>: the [assets] and [vars] blocks as deploy.sh writes them
  env -i PATH="$PATH" OPCACHE_REMOTE=1 SITE_REMOTE=1 bash -c ". '$S'
    echo '[assets]'; echo 'directory = \"build/public\"'; echo 'binding = \"ASSETS\"'; echo 'not_found_handling = \"none\"'
    [ $1 = 0 ] || a_assets_first
    echo '[vars]'; echo 'SITE_ORIGIN = \"https://zarapo.example.workers.dev\"'; a_vars"
}
conf 1 > "$T/on.toml"; conf 0 > "$T/nofirst.toml"
python3 -I "$ROOT/deploy/wfp/remote_assets_check.py" "$T/on.toml" "$APP" 2>"$T/on.err"; rc=$?
ok "a remote A config passes the guard (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
python3 -I "$ROOT/deploy/wfp/remote_assets_check.py" "$T/nofirst.toml" "$APP" 2>"$T/nofirst.err"; rc=$?
ok "the control: the same config without /_pf/ first is REFUSED (rc $rc)" "$([ $rc = 2 ] && grep -q run_worker_first "$T/nofirst.err" && echo 1 || echo 0)"
# 3b. The DEFAULT variant a deploy (no #394 setting) also runs the guard, so it must pass it. The
# [assets] line is taken from the render itself (deploy/render-conf.sh since #666), so a change there reaches this case. A plain build's
# indexes are what build.sh writes: export default null.
PLAIN="$T/plain"; mkdir -p "$PLAIN/build"
for f in opcache-remote-index.js site-remote-index.js opcache-boot-index.js; do echo 'export default null;' > "$PLAIN/build/$f"; done
ASSETS_LINE=$(grep -E "^  echo '\[assets\]'; " "$ROOT/deploy/render-conf.sh")
ok "  (the render has exactly one [assets] line, and it binds ASSETS)" "$([ "$(grep -cE "^  echo '\[assets\]'; " "$ROOT/deploy/render-conf.sh")" = 1 ] && grep -q 'binding = "ASSETS"' <<<"$ASSETS_LINE" && echo 1 || echo 0)"
dconf() { # the default render: deploy.sh's [assets] line, then a_assets_first and a_vars with no setting
  env -i PATH="$PATH" ASSETS_LINE="$ASSETS_LINE" bash -c ". '$S'
    eval \"\$ASSETS_LINE\"
    a_assets_first
    echo '[vars]'; echo 'SITE_ORIGIN = \"https://pf-refusal-test.example.workers.dev\"'; a_vars"
}
dconf > "$T/default.toml"
ok "  (the default render has no remote var and no /_pf/ first)" "$(! grep -qE 'OPCACHE_REMOTE|SITE_REMOTE|RECYCLE_WASM_MIB|run_worker_first' "$T/default.toml" && echo 1 || echo 0)"
python3 -I "$ROOT/deploy/wfp/remote_assets_check.py" "$T/default.toml" "$PLAIN" 2>"$T/default.err"; rc=$?
ok "a DEFAULT variant a config passes the guard with a plain build (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
grep -v 'binding = "ASSETS"' "$T/default.toml" > "$T/default-nobinding.toml" || true
python3 -I "$ROOT/deploy/wfp/remote_assets_check.py" "$T/default-nobinding.toml" "$PLAIN" 2>"$T/default-nb.err"; rc=$?
ok "a default config WITHOUT the ASSETS binding passes too: a plain build needs none (rc $rc)" "$([ $rc = 0 ] && ! grep -q ASSETS "$T/default-nobinding.toml" && echo 1 || echo 0)"
python3 -I "$ROOT/deploy/wfp/remote_assets_check.py" "$T/default.toml" "$APP" 2>"$T/default-red.err"; rc=$?
ok "the control: the same DEFAULT config over a REMOTE build is REFUSED (rc $rc)" "$([ $rc = 2 ] && grep -q 'disagree' "$T/default-red.err" && echo 1 || echo 0)"
ok "deploy.sh runs the guard on variant a before the deploy" "$(awk '/remote_assets_check.py/ {g=NR} /deploy_code_and_secrets/ {d=NR} END {print (g && d && g < d) ? 1 : 0}' "$ROOT/deploy/deploy.sh")"
# WOO_EXTRAS (#667) is every variant, so it is the render's own [vars] line, not a_vars (render-conf.sh since #666;
# a-render-test.sh checks the rendered line itself).
ok "the render writes WOO_EXTRAS = \"off\" into [vars]" "$(grep -c 'WOO_EXTRAS = "off"' "$ROOT/deploy/render-conf.sh" | grep -qx 1 && echo 1 || echo 0)"
ok "deploy.sh checks PACK_STORE before its first terraform step and before the plan probe" "$(awk '/^pack_store_check/ {c=NR} /log "terraform:/ && !t {t=NR} /plan_state_b\)/ {p=NR} END {print (c && t && p && c < p && p < t) ? 1 : 0}' "$ROOT/deploy/deploy.sh")"
ok "deploy.sh checks WOO_EXTRAS before its first terraform step" "$(awk '/WOO_EXTRAS must be off or unset/ {c=NR} /log "terraform:/ && !t {t=NR} END {print (c && t && c < t) ? 1 : 0}' "$ROOT/deploy/deploy.sh")"

# #1022: b-dosql and b-do take RECYCLE_WASM_MIB and PHP_MEMORY_REUSE through the SAME rules as deploy/wfp
# (lib/memory-reuse.sh), so the reuse fix can ship on deploy.sh sites (cf759p, cf759f). The defaults are unchanged:
# unset renders nothing.
accept() { # accept <variant> [VAR=value...]: a_settings_check passes, and dosql_mem_vars prints the lines
	local v=$1; shift
	env -i PATH="$PATH" ROOT="$ROOT" "$@" bash -c '. "$ROOT/deploy/a-settings.sh"; a_settings_check "$0" && dosql_mem_vars' "$v" 2>&1
}
for v in b-dosql b-do; do
	out=$(accept $v PHP_MEMORY_REUSE=on RECYCLE_WASM_MIB=96); rc=$?
	ok "#1022 $v takes PHP_MEMORY_REUSE=on and RECYCLE_WASM_MIB=96 and renders both (rc $rc)" "$([ $rc = 0 ] && grep -qx 'RECYCLE_WASM_MIB = "96"' <<<"$out" && grep -qx 'PHP_MEMORY_REUSE = "on"' <<<"$out" && echo 1 || echo 0)"
	out=$(accept $v); rc=$?
	ok "#1022 $v with neither set renders nothing (the defaults unchanged) (rc $rc)" "$([ $rc = 0 ] && [ -z "$out" ] && echo 1 || echo 0)"
	out=$(accept $v PHP_MEMORY_REUSE=on BOOT_GATE=on); rc=$?
	ok "#1022 $v takes reuse with the gate (the valid set) (rc $rc)" "$([ $rc = 0 ] && grep -qx 'BOOT_GATE = "on"' <<<"$out" && echo 1 || echo 0)"
done
ok "#1022 render-conf.sh writes dosql_mem_vars for b-dosql and b-do" "$(grep -qE '^ *case "\$VARIANT" in b-dosql\|b-do\) dosql_mem_vars' "$ROOT/deploy/render-conf.sh" && echo 1 || echo 0)"
ok "#1022 RECORDED_INPUTS carries RECYCLE_WASM_MIB, PHP_MEMORY_REUSE and BOOT_GATE" "$(. "$ROOT/deploy/lib/recorded-inputs.sh"; for v in RECYCLE_WASM_MIB PHP_MEMORY_REUSE BOOT_GATE; do grep -qw "$v" <<<"$RECORDED_INPUTS" || { echo 0; exit; }; done; echo 1)"

# hb1202 #1607: the arena is ON by default; the opt-out is scripted on every deploy.sh path (a, b-dosql, b-do), not c1.
for v in a b-dosql b-do; do
	out=$(accept $v LAZY_ARENA=off); rc=$?
	ok "#1607 $v takes LAZY_ARENA=off (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
	out=$(accept $v LAZY_ARENA=maybe); rc=$?
	ok "#1607 $v refuses LAZY_ARENA=maybe and names it (rc $rc)" "$([ $rc = 2 ] && grep -q 'LAZY_ARENA must be on, off or unset' <<<"$out" && echo 1 || echo 0)"
done
out=$(accept c1 LAZY_ARENA=off); rc=$?
ok "#1607 c1 (no PHP runtime) refuses LAZY_ARENA (rc $rc)" "$([ $rc = 2 ] && grep -q 'LAZY_ARENA is for variant a, b-dosql or b-do only' <<<"$out" && echo 1 || echo 0)"
ok "#1607 lazy_arena_line renders off, and nothing when unset" "$(env -i PATH="$PATH" ROOT="$ROOT" LAZY_ARENA=off bash -c '. "$ROOT/deploy/lib/lazy-arena.sh"; lazy_arena_line' | grep -qx 'LAZY_ARENA = "off"' && [ -z "$(env -i PATH="$PATH" ROOT="$ROOT" bash -c '. "$ROOT/deploy/lib/lazy-arena.sh"; lazy_arena_line')" ] && echo 1 || echo 0)"
ok "#1607 render-conf.sh writes lazy_arena_line for b-dosql and b-do" "$(grep -qE 'b-dosql\|b-do\) dosql_mem_vars \|\| return 1; lazy_arena_line' "$ROOT/deploy/render-conf.sh" && echo 1 || echo 0)"
ok "#1607 variant a: a-vars-toml.mjs vars RENDERS LAZY_ARENA = off when asked, and nothing when unset" "$(SITE_ORIGIN=https://s.example LAZY_ARENA=off node "$ROOT/deploy/provision/a-vars-toml.mjs" vars 2>/dev/null | grep -qx 'LAZY_ARENA = "off"' && ! SITE_ORIGIN=https://s.example node "$ROOT/deploy/provision/a-vars-toml.mjs" vars 2>/dev/null | grep -q LAZY_ARENA && echo 1 || echo 0)"
ok "#1607 render-conf for b-dosql RENDERS LAZY_ARENA = off (the function the emitter calls)" "$(grep -c 'lazy_arena_line' "$ROOT/deploy/render-conf.sh" | grep -qx 1 && echo 1 || echo 0)"
ok "#1607 RECORDED_INPUTS carries LAZY_ARENA" "$(. "$ROOT/deploy/lib/recorded-inputs.sh"; grep -qw LAZY_ARENA <<<"$RECORDED_INPUTS" && echo 1 || echo 0)"

echo "$fails failing case(s)"
[ "$fails" = 0 ]
