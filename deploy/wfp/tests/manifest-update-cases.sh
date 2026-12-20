# Sourced by update-build0-test.sh. Run the real BUILD=1 record and carry
# functions with a stub build and deployment, and a local S3 service.
auto_manifest_case() {
  local server port b=bkt d="$T/auto"
  mkdir -p "$d"
  python3 -I "$HERE/fake-s3.py" "$d/port" > "$d/s3.log" 2>&1 & server=$!
  for _ in $(seq 1 50); do [ -s "$d/port" ] && break; sleep 0.1; done
  if [ ! -s "$d/port" ]; then
    echo "  FAIL fake storage did not start"; fails=$((fails + 1))
    kill "$server" 2>/dev/null; return
  fi
  port=$(cat "$d/port")
  export WFP_S3_ENDPOINT="http://127.0.0.1:$port" WFP_S3_KEY_ID=test WFP_S3_SECRET=test
  export WFP_MANIFEST_DATABASE_REF=db
  export AUTO_MANIFEST_TEST=1 AUTO_FUNCTIONS="$d/functions.sh" CONTENT_ID_TEST=c12345678 FIXTURE="$d"
  export PLUGINS="" THEMES="" IMPORT_PLUGINS="" IMPORT_THEMES="" IMPORT_MU_PLUGINS="" IMPORT_CONTENT="" WOO_ACTIVE="" SUITE="" THEME_SUITE=""
  export PF_ENGINE_JS="" PF_ENGINE_WASM=""
  {
    awk '/^record_build_inputs\(\)/,/^}/' "$LIB"
    awk '/^record_settings\(\)/,/^}/' "$LIB"
  } > "$AUTO_FUNCTIONS"
  python3 -I "$WFP/build_inputs.py" env-json "$CONTENT_ID_TEST" "" r1 > "$d/build.json"
  python3 -I "$WFP/site_settings.py" env-json > "$d/settings.json"
  python3 -I - "$WFP" "$d" <<'PYFIX'
import json, pathlib, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from package_manifest import enroll, attach
d = pathlib.Path(sys.argv[2])
build = json.loads((d / "build.json").read_text())
settings = json.loads((d / "settings.json").read_text())
packages = [dict(kind="plugin", slug="alpha", version="1", source="local:alpha", sha256="a"*64)]
manifest = enroll("shop", build, settings, "db", "r1", "wp", packages)
(d / "previous.json").write_text(json.dumps(attach(build, manifest)))
PYFIX
  run_case b good 1
  if [ "${rc:-}" = 0 ] && [ "$DEPLOYED" = 1 ] &&
     has '^build_dosql' &&
     python3 -I "$WFP/build_inputs.py" get "$b" "$d/read.json" &&
     python3 -I "$WFP/build_inputs.py" manifest-read "$d/read.json" "$d/settings.json" shop db > "$d/manifest.json" &&
     python3 -I -c 'import json,sys; sys.exit(json.load(open(sys.argv[1]))["base_release"] != "rebuilt-a-1")' "$d/manifest.json"; then
    echo "  ok   BUILD=1 writes and carries the unchanged inventory"
  else
    echo "  FAIL BUILD=1 unchanged inventory (rc ${rc:-none})"; echo "$OUT"; fails=$((fails + 1))
  fi
  export CONTENT_ID_TEST=c87654321
  run_case b good 1
  if [ "${rc:-}" = 1 ] && [ "$DEPLOYED" = 1 ] &&
     python3 -I "$WFP/build_inputs.py" get "$b" "$d/stale.json" &&
     python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(d["package_manifest"]["manifest"]["base_release"] != "r1")' "$d/stale.json" &&
     ! python3 -I "$WFP/build_inputs.py" manifest-read "$d/stale.json" "$d/settings.json" shop db > /dev/null 2>&1; then
    echo "  ok   changed inputs retain the prior inventory and report incomplete recording"
  else
    echo "  FAIL changed input record handling (rc ${rc:-none})"; echo "$OUT"; fails=$((fails + 1))
  fi
  unset WFP_S3_SECRET
  run_case b good 1
  if [ "${rc:-}" = 1 ] && [ "$DEPLOYED" = 1 ] &&
     printf '%s\n' "$OUT" | grep -q 'build inputs were NOT recorded'; then
    echo "  ok   failed record write reports incomplete update"
  else
    echo "  FAIL failed record write (rc ${rc:-none})"; echo "$OUT"; fails=$((fails + 1))
  fi
  kill "$server"; wait "$server" 2>/dev/null
  unset AUTO_MANIFEST_TEST AUTO_FUNCTIONS CONTENT_ID_TEST FIXTURE WFP_S3_ENDPOINT WFP_S3_KEY_ID
}
