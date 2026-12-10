#!/usr/bin/env bash
# #771: engine.sh resolves the PHP engine the same way for every caller. Offline: engine.sh is copied beside a test
# engine.lock that pins two small fake files, which a local stub server serves (it counts requests and can serve
# wrong bytes). The real engine.lock is only checked for form (no network).
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/engine-resolve-test.XXXXXX")
trap 'kill "$SRV" 2>/dev/null; rm -rf "$T"' EXIT
mkdir -p "$T/eng" "$T/srv" "$T/cache"
cp "$HERE/engine.sh" "$T/eng/engine.sh"
printf 'fake wasm bytes\n' > "$T/srv/pagefeather-engine-lean.wasm"; printf 'fake loader\n' > "$T/srv/pagefeather-engine-lean.js"
sha() { { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1"; } | cut -d' ' -f1; }
W=$(sha "$T/srv/pagefeather-engine-lean.wasm"); J=$(sha "$T/srv/pagefeather-engine-lean.js")
cat > "$T/eng/engine.lock" <<LOCK
PHP_ENGINE_DEFAULT=lean
LEAN_TAG=engine-test
LEAN_BASE_URL=http://127.0.0.1:9/never-used
LEAN_WASM_ASSET=pagefeather-engine-lean.wasm
LEAN_JS_ASSET=pagefeather-engine-lean.js
LEAN_WASM_SHA256=$W
LEAN_JS_SHA256=$J
LOCK
# The stub: serves $T/srv, counts GETs in $T/hits, and serves wrong bytes while $T/corrupt exists.
cat > "$T/srv.py" <<'PY'
import http.server, os, sys
root, hits = sys.argv[1], sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        open(hits, "a").write(self.path + "\n")
        p = os.path.join(root, os.path.basename(self.path))
        if not os.path.isfile(p):
            self.send_response(404); self.end_headers(); return
        b = b"tampered" if os.path.exists(os.path.join(os.path.dirname(hits), "corrupt")) else open(p, "rb").read()
        self.send_response(200); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(os.path.join(os.path.dirname(hits), "port"), "w").write(str(s.server_address[1]))
s.serve_forever()
PY
python3 -I "$T/srv.py" "$T/srv" "$T/hits" & SRV=$!; disown "$SRV" 2>/dev/null
for _ in $(seq 50); do [ -s "$T/port" ] && break; sleep 0.1; done
URL="http://127.0.0.1:$(cat "$T/port")"
: > "$T/hits"
run() { # run <env...>: prints "rc|resolved|js|wasm|line" after engine_resolve in a clean shell
  env -i PATH="$PATH" HOME="$T" PF_ENGINE_CACHE="$T/cache" PF_ENGINE_BASE_URL="$URL" "$@" bash -c ". '$T/eng/engine.sh'; engine_resolve 2>'$T/err'; rc=\$?; echo \"\$rc|\${PHP_ENGINE_RESOLVED:-}|\${PF_ENGINE_JS:-}|\${PF_ENGINE_WASM:-}|\$(engine_recycle_mib)\""
}
echo "1. the default is lean, fetched by hash"
IFS='|' read -r rc res js wasm mib < <(run)
ok "unset: rc 0, lean" "$([ "$rc" = 0 ] && [ "$res" = lean ] && echo 1 || echo 0)"
ok "  fetched by their published names, cached under the loader's names" "$(grep -qx '/pagefeather-engine-lean.wasm' "$T/hits" && grep -qx '/pagefeather-engine-lean.js' "$T/hits" && [ "$(basename "$wasm")" = php_8_3.wasm ] && [ "$(basename "$js")" = php_8_3.js ] && echo 1 || echo 0)"
ok "  the two files are the pinned ones" "$([ -n "$js" ] && [ "$(sha "$wasm")" = "$W" ] && [ "$(sha "$js")" = "$J" ] && echo 1 || echo 0)"
ok "  fetched once each (2 requests)" "$([ "$(wc -l < "$T/hits" | tr -d ' ')" = 2 ] && echo 1 || echo 0)"
ok "  its recycle line is 140" "$([ "$mib" = 140 ] && echo 1 || echo 0)"
IFS='|' read -r rc res _ _ _ < <(run PHP_ENGINE=lean)
ok "PHP_ENGINE=lean: the same, from the cache (no new request)" "$([ "$rc" = 0 ] && [ "$res" = lean ] && [ "$(wc -l < "$T/hits" | tr -d ' ')" = 2 ] && echo 1 || echo 0)"
echo "2. a file that is not the pin is never used"
printf 'bitrot' > "$wasm"
IFS='|' read -r rc res _ wasm2 _ < <(run)
ok "a cached file that changed is fetched again and is the pin" "$([ "$rc" = 0 ] && [ "$(sha "$wasm2")" = "$W" ] && [ "$(wc -l < "$T/hits" | tr -d ' ')" = 3 ] && echo 1 || echo 0)"
rm -f "$wasm2"; touch "$T/corrupt"
IFS='|' read -r rc res _ _ _ < <(run)
ok "served bytes that are not the pin: refused (rc 2), named, nothing left in the cache" "$([ "$rc" = 2 ] && grep -q 'not the pin' "$T/err" && [ ! -e "$wasm2" ] && ! ls "$T"/cache/*/*.part >/dev/null 2>&1 && echo 1 || echo 0)"
rm -f "$T/corrupt"
echo "3. the other choices"
IFS='|' read -r rc res js wasm mib < <(run PHP_ENGINE=npm)
ok "PHP_ENGINE=npm: rc 0, npm, no engine files, line 100" "$([ "$rc" = 0 ] && [ "$res" = npm ] && [ -z "$js$wasm" ] && [ "$mib" = 100 ] && echo 1 || echo 0)"
IFS='|' read -r rc res _ _ _ < <(run PHP_ENGINE=npm PF_ENGINE_JS=/dev/null PF_ENGINE_WASM=/dev/null)
printf 'another build\n' > "$T/other.wasm"; printf 'another loader\n' > "$T/other.js"
IFS='|' read -r rc2 res2 js2 _ mib2 < <(run PF_ENGINE_JS="$T/other.js" PF_ENGINE_WASM="$T/other.wasm")
ok "explicit files (another build): custom, used as given, line 140" "$([ "$rc2" = 0 ] && [ "$res2" = custom ] && [ "$js2" = "$T/other.js" ] && [ "$mib2" = 140 ] && echo 1 || echo 0)"
IFS='|' read -r rc3 res3 js3 _ _ < <(run PF_ENGINE_JS="$T/srv/pagefeather-engine-lean.js" PF_ENGINE_WASM="$T/srv/pagefeather-engine-lean.wasm")
ok "explicit files that ARE the pinned pair: lean (a deploy script resolved and exported them)" "$([ "$rc3" = 0 ] && [ "$res3" = lean ] && [ "$js3" = "$T/srv/pagefeather-engine-lean.js" ] && echo 1 || echo 0)"
IFS='|' read -r rc _ _ _ _ < <(run PF_ENGINE_JS="$T/srv/pagefeather-engine-lean.js")
ok "one explicit file only: refused (rc 2)" "$([ "$rc" = 2 ] && grep -q 'set both or neither' "$T/err" && echo 1 || echo 0)"
IFS='|' read -r rc _ _ _ _ < <(run PHP_ENGINE=npm PF_ENGINE_JS="$T/srv/pagefeather-engine-lean.js" PF_ENGINE_WASM="$T/srv/pagefeather-engine-lean.wasm")
ok "npm and explicit files together: refused" "$([ "$rc" = 2 ] && grep -q 'choose one' "$T/err" && echo 1 || echo 0)"
IFS='|' read -r rc _ _ _ _ < <(run PHP_ENGINE=fast)
ok "PHP_ENGINE=fast: refused, named" "$([ "$rc" = 2 ] && grep -q 'PHP_ENGINE must be lean or npm' "$T/err" && echo 1 || echo 0)"
echo "4. the real engine.lock"
(
  # shellcheck disable=SC1091
  . "$HERE/engine.lock"
  [ "$PHP_ENGINE_DEFAULT" = lean ] && [[ "$LEAN_WASM_SHA256" =~ ^[0-9a-f]{64}$ ]] && [[ "$LEAN_JS_SHA256" =~ ^[0-9a-f]{64}$ ]] && [[ "$LEAN_BASE_URL" == https://* ]] && [[ "$LEAN_BASE_URL" == *"$LEAN_TAG" ]] && [[ "$LEAN_WASM_ASSET$LEAN_JS_ASSET$LEAN_TAG" != *[Pp][Hh][Pp]* ]]
); ok "it pins lean by two sha256 values, at an https URL named by its tag, and no published name says PHP" "$([ $? = 0 ] && echo 1 || echo 0)"
# #1556, #2089: the hot-set profile pass is the default for the pinned lean engine on approach A (variant a) only; b-dosql
# (d1) is off, and an unknown or empty variant is off. An explicit PROFILE_HOT is opcache.sh's to honour.
E="$T/eng/engine.sh"
printf "export const PHP_ENGINE = 'lean';\nexport const ENGINE_TAG = 'e12345678';\n" > "$T/lean.mjs"
ok "engine_profile_default: lean on approach A profiles (1)" "$( . "$E"; [ "$(engine_profile_default lean a)" = 1 ] && echo 1 || echo 0)"
ok "engine_profile_default: lean on b-dosql (d1) does not (0)" "$( . "$E"; [ "$(engine_profile_default lean d1)" = 0 ] && echo 1 || echo 0)"
ok "engine_profile_default: lean with an empty variant: 0" "$( . "$E"; [ "$(engine_profile_default lean "")" = 0 ] && echo 1 || echo 0)"
ok "engine_profile_default: lean with no variant argument: 0" "$( . "$E"; [ "$(engine_profile_default lean)" = 0 ] && echo 1 || echo 0)"
ok "engine_profile_default: lean with an unknown variant: 0" "$( . "$E"; [ "$(engine_profile_default lean zz)" = 0 ] && echo 1 || echo 0)"
ok "engine_profile_default: npm does not, on either variant (0)" "$( . "$E"; [ "$(engine_profile_default npm a)$(engine_profile_default npm d1)" = 00 ] && echo 1 || echo 0)"
ok "engine_profile_default: a custom engine does not (0)" "$( . "$E"; [ "$(engine_profile_default custom a)" = 0 ] && echo 1 || echo 0)"
ok "engine_profile_default: no engine name: 0, never a guess" "$( . "$E"; [ "$(engine_profile_default "" a)" = 0 ] && echo 1 || echo 0)"
ok "engine_variant: unset ENGINE is d1; ENGINE=a is a; PF_PROFILE_VARIANT wins" "$( . "$E"; [ "$(unset ENGINE PF_PROFILE_VARIANT; engine_variant)" = d1 ] && [ "$(ENGINE=a engine_variant)" = a ] && [ "$(ENGINE=d1 PF_PROFILE_VARIANT=a engine_variant)" = a ] && echo 1 || echo 0)"
# R21 (ig1210): the build id and the pass decide from the same (engine, variant), for both kinds, with PROFILE_HOT unset, 0 and 1.
# The build id is the REAL build-id.sh run beside a stub engine.sh (lean, no fetch) that carries the REAL decision functions;
# the pass is the REAL decision lines of opcache.sh, run against a vendor/engine.mjs that names lean.
mkdir -p "$T/bid" "$T/pass/vendor" "$T/bid/wc"
cp "$HERE/build-id.sh" "$HERE/content-id.py" "$T/bid/"
{ printf 'engine_resolve() { PHP_ENGINE_RESOLVED=lean; }\nengine_tag() { echo e12345678; }\n'; sed -n '/^engine_variant()/p;/^engine_profile_default()/p' "$HERE/engine.sh"; } > "$T/bid/engine.sh"
cp "$T/lean.mjs" "$T/pass/vendor/engine.mjs"
grep -E '^(PF_ENGINE_NAME|PROFILE_HOT)=' "$HERE/opcache.sh" > "$T/pass/decide.sh"
ok "the opcache.sh decision lines were found (the agreement test ran them, not nothing)" "$([ "$(wc -l < "$T/pass/decide.sh")" -ge 2 ] && echo 1 || echo 0)"
bid_hot() { ( cd "$T/bid"; env -u PROFILE_HOT -u ENGINE -u PF_PROFILE_VARIANT -u BUILD_ID_OVERRIDE -u PLUGINS -u IMPORT_CONTENT -u WOO_ACTIVE -u WP_CLI_ENDPOINT "$@" ./build-id.sh "$T/bid/wc" 2>/dev/null | grep -q -- '-hot' && echo 1 || echo 0 ); }
pass_hot() { ( cd "$T/pass"; . "$HERE/engine.sh"; env -u PROFILE_HOT -u ENGINE -u PF_PROFILE_VARIANT "$@" bash -c '. "'"$HERE"'/engine.sh"; . ./decide.sh; echo "$PROFILE_HOT"' ); }
for v in a d1; do
  for h in unset 0 1; do
    args=(); [ "$v" = a ] && args+=(ENGINE=a); [ "$h" = unset ] || args+=(PROFILE_HOT=$h)
    b=$(bid_hot ${args[@]+"${args[@]}"}); p=$(pass_hot ${args[@]+"${args[@]}"})
    ok "build id and pass agree: variant $v, PROFILE_HOT $h (id -hot=$b, pass=$p)" "$([ "$b" = "$p" ] && echo 1 || echo 0)"
  done
done
ok "b-dosql default: the build id carries no -hot" "$([ "$(bid_hot)" = 0 ] && echo 1 || echo 0)"
ok "kind a default: the build id carries -hot" "$([ "$(bid_hot ENGINE=a)" = 1 ] && echo 1 || echo 0)"
ok "b-dosql with an explicit PROFILE_HOT=1: the id carries -hot (opt-in reachable)" "$([ "$(bid_hot PROFILE_HOT=1)" = 1 ] && echo 1 || echo 0)"
ok "kind a with an explicit PROFILE_HOT=0: no -hot" "$([ "$(bid_hot ENGINE=a PROFILE_HOT=0)" = 0 ] && echo 1 || echo 0)"
ok "the pass for opcache-a.sh (PF_PROFILE_VARIANT=a, ENGINE unset) is on, like the approach-A id" "$([ "$(pass_hot PF_PROFILE_VARIANT=a)" = 1 ] && echo 1 || echo 0)"
ok "opcache-a.sh sets PF_PROFILE_VARIANT=a on its priming run" "$(grep -q '^PF_PROFILE_VARIANT=a WOO_ACTIVE=\$W ./opcache.sh$' "$HERE/opcache-a.sh" && echo 1 || echo 0)"
# R22: PROFILE_HOT=1 on b-dosql prints the known-failing line; nothing else does.
ok "R22: PROFILE_HOT=1 on b-dosql prints the known-failing line" "$( . "$E"; n=$(PROFILE_HOT=1 engine_profile_note lean d1); [ "${n#*known-failing config}" != "$n" ] && echo 1 || echo 0)"
ok "R22: no line for the default, PROFILE_HOT=0, or approach A" "$( . "$E"; [ -z "$(engine_profile_note lean d1; PROFILE_HOT=0 engine_profile_note lean d1; PROFILE_HOT=1 engine_profile_note lean a)" ] && echo 1 || echo 0)"
ok "opcache.sh calls the R22 note before it settles PROFILE_HOT" "$([ "$(grep -n 'engine_profile_note' "$HERE/opcache.sh" | head -1 | cut -d: -f1)" -lt "$(grep -n '^PROFILE_HOT=' "$HERE/opcache.sh" | head -1 | cut -d: -f1)" ] && echo 1 || echo 0)"
echo "$fails failing case(s)"
exit $((fails > 0))
