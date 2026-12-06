#!/bin/bash
# The sample-store build gate (#1824): the loader refuses a site whose build is not primed with WooCommerce, before the
# import. Offline: a stand-in site on localhost answers /_cron-build (kind a) and /_build (b-dosql) behind the token.
# Then the loader wiring (the gate runs before the import on every source), and mutations that must turn it red.
#   tests/fixtures/tests/sample-store-build-test.sh
# shellcheck disable=SC2016,SC1091  # literal patterns of the loader text; the mutant is made at run time
set -u
HERE=$(cd "$(dirname "$0")" && pwd); FX=$(cd "$HERE/.." && pwd)
LOADER=$FX/load-sample-store.sh
GATE=$FX/sample-store-build.sh
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }

[ -f "$GATE" ] || { echo "FAIL the gate file $GATE does not exist"; echo "sample-store-build-test: 1 failing"; exit 1; }
# shellcheck disable=SC1090
. "$GATE"
T=$(mktemp -d); trap 'kill "$SRV" 2>/dev/null; rm -rf "$T"' EXIT

# 1. The decision.
rc() { "$@" 2>"$T/err" >/dev/null; echo $?; }
check "a -wooprimed build passes" "$(rc sample_store_build_check s e1595009883a-a-e187d5fa1-wooprimed)" 0
check "a content build that is -wooprimed passes" "$(rc sample_store_build_check s e1595009883a-a-c0123abcd-wooprimed)" 0
check "the #1822 build (no -wooprimed) is refused" "$(rc sample_store_build_check s e1595009883a-a-e187d5fa1)" 2
check "the refusal names the fix" "$(grep -c 'WOO_ACTIVE=1 ./deploy/wfp/site update s' "$T/err")" 1
check "the refusal says nothing was loaded" "$(grep -c 'nothing loaded' "$T/err")" 1
check "-wooprimed not at the end is refused" "$(rc sample_store_build_check s e1595009883a-wooprimed-dirty)" 2
check "an unreadable build id is refused (fail closed)" "$(rc sample_store_build_check s '')" 2

# 2. The read, against a stand-in site.
echo tok-1824 > "$T/tok"; echo wrong > "$T/bad"
cat > "$T/site.py" <<'PY'
import http.server, json, sys
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.headers.get("x-spike-token") != "tok-1824":
            self.send_response(403); self.end_headers(); self.wfile.write(b"no"); return
        body = {"/_cron-build": {"worker": "w-a-1-wooprimed", "cron": "c-other", "state": "ok"},
                "/_build": {"build": "b-dosql-2", "engine": "lean"}}.get(self.path)
        if body is None:
            self.send_response(404); self.end_headers(); return
        b = json.dumps(body).encode(); self.send_response(200); self.send_header("content-type", "application/json")
        self.end_headers(); self.wfile.write(b)
s = http.server.HTTPServer(("127.0.0.1", 0), H); print(s.server_port, flush=True); s.serve_forever()
PY
python3 -I "$T/site.py" > "$T/port" & SRV=$!
for _ in $(seq 50); do [ -s "$T/port" ] && break; sleep 0.1; done
O="http://127.0.0.1:$(cat "$T/port")"
check "kind a reads the Worker's build from /_cron-build" "$(sample_store_build_id a "$O" "$T/tok")" w-a-1-wooprimed
check "b-dosql reads the object's build from /_build" "$(sample_store_build_id b-dosql "$O" "$T/tok")" b-dosql-2
check "a refused token reads nothing" "$(sample_store_build_id a "$O" "$T/bad")" ""
check "the gate passes a primed kind a site" "$(rc sample_store_build_gate s a "$O" "$T/tok")" 0
check "the gate refuses an unprimed b-dosql site" "$(rc sample_store_build_gate s b-dosql "$O" "$T/tok")" 2
check "the gate refuses when the token is refused" "$(rc sample_store_build_gate s a "$O" "$T/bad")" 2

# 3. The wiring: in each source branch, the gate runs before the import, and the loader sources the gate.
# order <loader> <branch>: 1 when the branch's gate call comes before its import line, else 0.
order() {
  awk -v b="$2)" '
    $0 == b { inb = 1; next }
    inb && /^  ;;/ { inb = 0 }
    inb && /sample_store_build_gate / && !g { g = NR }
    inb && (/site" import/ || /^  src_import_direct/) && !i { i = NR }
    END { print (g && i && g < i) ? 1 : 0 }' "$1"
}
wiring() { # wiring <loader>: the number of failed wiring checks
  local n=0 b
  grep -q '^\. "\$HERE/sample-store-build.sh"$' "$1" || n=$((n + 1))
  for b in wfp deploy registry; do [ "$(order "$1" "$b")" = 1 ] || n=$((n + 1)); done
  grep -q 'sample_store_build_gate .*|| exit 2' "$1" || n=$((n + 1))
  echo "$n"
}
check "the loader runs the gate before the import on wfp, deploy and registry" "$(wiring "$LOADER")" 0

# 4. Mutations: each must make a check above go red.
mut() { # mut <name> <sed expression>
  sed -e "$2" "$LOADER" > "$T/m.sh"
  if cmp -s "$LOADER" "$T/m.sh"; then echo "FAIL mutation $1 did not change the loader"; fails=$((fails + 1)); return; fi
  check "mutation $1 turns the wiring check red" "$( [ "$(wiring "$T/m.sh")" -gt 0 ] && echo red || echo green)" red
}
mut no-source '/^\. "\$HERE\/sample-store-build.sh"$/d'
mut no-gate-wfp '/sample_store_build_gate "\$s" "\$KIND" "\$O" "\$WORK\/tok" || exit 2$/d'
mut no-gate-deploy '/src_deploy_resolve wrote the token$/d'
mut no-gate-registry '/after the token step (the gate needs it)$/d'
sed -e 's/\*-wooprimed) return 0 ;;/*) return 0 ;;/' "$GATE" > "$T/g.sh"
# The decision check above wants exit 2 for the #1822 build; on the mutant it gets 0, so that check would be red.
check "mutation gate-always-passes turns the decision red" "$( ( . "$T/g.sh"; sample_store_build_check s e1595009883a-a-e187d5fa1 2>/dev/null; [ $? = 2 ] ) && echo green || echo red)" red

echo "sample-store-build-test: $fails failing"
[ "$fails" = 0 ]
