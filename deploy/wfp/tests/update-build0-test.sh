#!/usr/bin/env bash
# #1669: site update honors BUILD=0 like site add. It deploys the build staged in $APP/build, builds nothing,
# refuses (exit 2, before any change) when no usable build is staged, and records no build inputs for a build
# it did not make. BUILD unset or 1 still rebuilds and records.
# Offline. The test runs the REAL update_one_inner text of deploy/wfp/site (extracted by awk) with every helper
# stubbed (each call is logged), and the REAL staged_build_check and
# a_build_check of lib.sh over a made $APP with the real runtime/engine.sh and runtime/opcache-check.py (the real
# staged_cache_check, #5225). build_a and build_dosql
# only record their call. The deploy (wrangler) is a stub that records its call. Nothing is uploaded.
#   update-build0-test.sh            run the cases, then the mutants (each must go RED)
#   SITE=<file> LIB=<file> update-build0-test.sh --cases    cases only, on another site and lib.sh text
set -u
MU=0; [ "${1:-}" != --mutants ] || MU=1; nm=0   # #5050: the mutants run only with --mutants, which CI passes
HERE=$(cd "$(dirname "$0")" && pwd)
WFP=$(cd "$HERE/.." && pwd)
ROOT=$(cd "$WFP/../.." && pwd)
SITE=${SITE:-$WFP/site}
LIB=${LIB:-$WFP/lib.sh}
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
T=$(mktemp -d)
trap 'rm -rf "$T" "$WFP/.b0-site-$$"' EXIT

body=$(awk '/^update_one_inner\(\)/,/^}/' "$SITE")
sbc=$(awk '/^staged_build_check\(\)/,/^}/' "$LIB")
abc=$(awk '/^a_build_check\(\)/,/^}/' "$LIB")
[ "$(printf '%s\n' "$body" | wc -l)" -gt 100 ] || { echo "FAIL: update_one_inner was not extracted from $SITE"; exit 1; }
printf '%s\n' "$body" | grep -q 'ROLLING BACK' || { echo "FAIL: the extracted update_one_inner has no rollback: wrong extract"; exit 1; }
scc=$(awk '/^staged_build_id\(\)/; /^staged_cache_counts\(\)/; /^staged_cache_check\(\)/,/^}/' "$LIB")
printf '%s\n' "$scc" | grep -q 'under the floor' || { echo "FAIL: staged_cache_check was not extracted from $LIB"; exit 1; }
[ -n "$abc" ] || { echo "FAIL: a_build_check was not extracted from $LIB"; exit 1; }

# the harness: the real function text, then a stub for everything else
{
cat <<'H'
set +e +u
__stub() {
  echo "$*" >> "$CALLS"
  case "$1" in
    site_vars) REC_HOST=h.example.test; REC_CD=""; REC_KIND=$KIND_TEST; return 0 ;;
    tfr) case "$*" in "tfr site output -raw spike_token") echo tok ;; "tfr site output -raw r2_endpoint") echo ep ;; esac; return 0 ;;
    entry_build) echo old-build ;;
    entry_config_hash) echo h0 ;;
    config_hash) echo h1 ;;
    update_upload_reasons) echo "build id differs" ;;
    woo_active_for_build) echo 0 ;;
    store_api_code) echo 200 ;;
    media_bucket) echo bkt ;;
    save_rollback_tree) echo "no artifact (stub)"; return 1 ;;
    search_on) return 1 ;;
    use_recorded_inputs)
      if [ "${ENROLLED_TEST:-0}" = 1 ] || [ "${AUTO_MANIFEST_TEST:-0}" = 1 ]; then
        cp "$FIXTURE/previous.json" "$3/inputs.json"
      fi
      return 0 ;;
    record_build_inputs)
      [ "${ENROLLED_TEST:-0}" != 1 ] || {
        python3 -I "$WFP/build_inputs.py" manifest-retain "$4/inputs.json" "$FIXTURE/current.json" > "$4/record.json" &&
        python3 -I "$WFP/build_inputs.py" put "$2" "$4/record.json"
      }; return $? ;;
    record_settings)
      [ "${ENROLLED_TEST:-0}" != 1 ] || cp "$FIXTURE/settings.json" "$3/settings-rec.json"
      return $? ;;
    build_a|build_dosql)
      mkdir -p "$APP/build"; echo 'export default "rebuilt-a-1";' > "$APP/build/build-id.js"
      if [ "${AUTO_MANIFEST_TEST:-0}" = 1 ]; then
        printf '%s\n' 'import os; print(os.environ["CONTENT_ID_TEST"])' > "$APP/content-id.py"
        echo 0 > "$APP/build/build-woo"
      fi
      return 0 ;;
    *) return 0 ;;
  esac
}
curl() { echo 200; }
H
# every function the real files define is a stub (bash 3.2 on the laptop has no command_not_found_handle)
for n in $(grep -hoE '^[a-z_0-9]+\(\)' "$LIB" "$WFP/kind-a.sh" "$WFP/../lib/remote-packs.sh" "$WFP/../lib/provider.sh" "$SITE" | tr -d '()' | sort -u); do
  case "$n" in update_one_inner|update_one|staged_build_check|staged_build_id|staged_cache_counts|staged_cache_check|a_build_check|carry_package_manifest) continue ;; esac
  printf '%s() { __stub %s "$@"; }\n' "$n" "$n"
done
printf '%s\n' "$abc" "$scc" "$sbc" "$body"
awk '/^carry_package_manifest\(\)/,/^}/' "$LIB"
} > "$T/h-common.sh"

# mk_app <dir> <kind a|b> <variant>: a staged build. variants: good none notA noopc engine emptyoc
mk_app() {
  local d=$1 kind=$2 v=$3
  mkdir -p "$d/build" "$d/vendor"
  cp "$ROOT/runtime/engine.sh" "$d/engine.sh"
  echo "export const ENGINE_TAG = 'e0000000a';" > "$d/vendor/engine.mjs"
  printf 'e0000000a\n' > "$d/build/engine-tag"
  cp "$ROOT/runtime/opcache-check.py" "$d/opcache-check.py"
  local files=600; [ "$v" != emptyoc ] || files=0
  python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); [z.writestr("w/%d.bin" % i, "x") for i in range(int(sys.argv[2]))]; z.close()' "$d/build/opcache.zip" "$files"
  case "$kind" in a) echo 'export default "pf-a-staged1";' > "$d/build/build-id.js" ;; *) echo 'export default "pf-b-staged1";' > "$d/build/build-id.js"; : > "$d/build/opcache.log" ;; esac
  case "$v" in
    none) rm -f "$d/build/build-id.js" ;;
    notA) echo 'export default "pf-b-staged1";' > "$d/build/build-id.js" ;;
    noopc) rm -f "$d/build/opcache.log" ;;
    engine) printf 'e0000000b\n' > "$d/build/engine-tag" ;;
  esac
}
# run_case <kind> <variant> [BUILD value or UNSET] [BUILD_ID: AUTO = the staged id, NONE = unset, or a value]: sets rc, OUT, CALLS_TXT, DEPLOYED
run_case() {
  local kind=$1 v=$2 bld=${3:-UNSET} bid=${4-AUTO} d; d=$(mktemp -d -p "$T")
  mk_app "$d/app" "$kind" "$v"
  [ "$bid" != AUTO ] || bid=$(sed -n 's/export default "\(.*\)";/\1/p' "$d/app/build/build-id.js" 2>/dev/null)
  local ienv=(); [ "$bid" = NONE ] || ienv=("BUILD_ID=$bid")
  : > "$d/calls"
  printf '#!/bin/sh\necho deployed >> "%s/deployed"\nexit 0\n' "$d" > "$d/wr"; chmod +x "$d/wr"
  printf 'import sys\nopen("%s/calls", "a").write("dbsnapshot " + " ".join(sys.argv[1:]) + "\\n")\n' "$d" > "$d/snap"
  local benv=(); [ "$bld" = UNSET ] || benv=("BUILD=$bld")
  env -u BUILD -u BUILD_ID ${benv[@]+"${benv[@]}"} ${ienv[@]+"${ienv[@]}"} APP="$d/app" WR="$d/wr" WFP_SNAPSHOT="$d/snap" CALLS="$d/calls" KIND_TEST="$kind" NAMESPACE=ns WFP="$WFP" WDIR="$d/w" \
    bash -c 'mkdir -p "$WDIR"; . "'"$T"'/h-common.sh"; if [ "${AUTO_MANIFEST_TEST:-0}" = 1 ]; then . "$AUTO_FUNCTIONS"; fi; update_one_inner shop; echo "RC=$?"' > "$d/out" 2>&1
  [ -z "${DBG:-}" ] || { echo "--- $kind $v $bld"; cat "$d/out" "$d/calls"; }
  OUT=$(cat "$d/out"); rc=$(sed -n 's/^RC=//p' "$d/out" | tail -1); CALLS_TXT=$(cat "$d/calls")
  [ -f "$d/deployed" ] && DEPLOYED=1 || DEPLOYED=0
}
has() { printf '%s\n' "$CALLS_TXT" | grep -qE "$1"; }

run_cases() {
  local kind bn
  for kind in a b; do
    if [ "$kind" = a ]; then bn=build_a; else bn=build_dosql; fi
    echo "kind $kind, BUILD=0, a good staged build"
    run_case $kind good 0
    ok "kind $kind BUILD=0: exit 0 (rc ${rc:-none})" "$([ "${rc:-}" = 0 ] && echo 1 || echo 0)"
    ok "kind $kind BUILD=0: $bn is NOT called" "$(has "^$bn\$" && echo 0 || echo 1)"
    ok "kind $kind BUILD=0: the staged build is deployed (wrangler stub ran)" "$DEPLOYED"
    ok "kind $kind BUILD=0: record_build_inputs is NOT called" "$(has '^record_build_inputs' && echo 0 || echo 1)"
    ok "kind $kind BUILD=0: the log says nothing is rebuilt" "$(printf '%s\n' "$OUT" | grep -q 'nothing is rebuilt' && echo 1 || echo 0)"
    echo "kind $kind, BUILD=0, refusals (exit 2, nothing changed)"
    local v
    for v in none engine emptyoc; do
      run_case $kind $v 0
      ok "kind $kind BUILD=0, staged build '$v': exit 2 (rc ${rc:-none}), no deploy, no build, no snapshot, no record" "$(
        [ "${rc:-}" = 2 ] && [ "$DEPLOYED" = 0 ] && ! has "^$bn\$" && ! has '^dbsnapshot' && ! has '^record_build_inputs' && ! has '^tfr site apply' && echo 1 || echo 0)"
      [ "$v" != emptyoc ] || ok "kind $kind BUILD=0, an empty OPcache: it says the count and the floor" "$(printf '%s\n' "$OUT" | grep -q 'holds 0 files, under the floor of 400' && echo 1 || echo 0)"
    done
    if [ "$kind" = a ]; then v=notA; else v=noopc; fi
    run_case $kind $v 0
    ok "kind $kind BUILD=0, staged build '$v': exit 2 (rc ${rc:-none}), no deploy, no build" "$(
      [ "${rc:-}" = 2 ] && [ "$DEPLOYED" = 0 ] && ! has "^$bn\$" && echo 1 || echo 0)"
    echo "kind $kind, BUILD=0 names the build (#1670 M1): BUILD_ID must equal the staged id"
    local bi
    for bi in NONE "" other-build-id "${kind}-x"; do
      run_case $kind good 0 "$bi"
      ok "kind $kind BUILD=0, BUILD_ID '${bi:-<empty>}': exit 2 (rc ${rc:-none}), no deploy, no build, no snapshot, no record, and it says BUILD_ID" "$(
        [ "${rc:-}" = 2 ] && [ "$DEPLOYED" = 0 ] && ! has "^$bn\$" && ! has '^dbsnapshot' && ! has '^record_build_inputs' && printf '%s\n' "$OUT" | grep -q 'BUILD_ID' && echo 1 || echo 0)"
    done
    run_case $kind good UNSET other-build-id
    ok "kind $kind: BUILD unset with a BUILD_ID that is not the staged id: BUILD_ID has no effect, the build is made ($bn called, rc ${rc:-none})" "$(has "^$bn\$" && [ "${rc:-}" = 0 ] && echo 1 || echo 0)"
    echo "kind $kind, BUILD unset or 1: the default is unchanged (rebuild, record)"
    for b in UNSET 1; do
      run_case $kind good $b
      ok "kind $kind BUILD=$b: $bn IS called, build deployed, inputs recorded (rc ${rc:-none})" "$(
        [ "${rc:-}" = 0 ] && has "^$bn\$" && [ "$DEPLOYED" = 1 ] && has '^record_build_inputs' && echo 1 || echo 0)"
    done
    run_case $kind none UNSET
    ok "kind $kind BUILD unset with NO staged build: still rebuilds (a build is not needed)" "$(has "^$bn\$" && echo 1 || echo 0)"
  done
}

# #1670 M1: `site update --all` with BUILD=0 is refused (exit 2, before the first site). Two views: the REAL function of lib.sh, and the REAL script (a copy of $SITE in the wfp dir, so it finds its neighbours)
# with a terraform stub that makes any step past the refusal visible (it prints TERRAFORM STUB and exits 99).
b0=$(awk '/^build0_all_check\(\)/,/^}/' "$LIB")
[ -n "$b0" ] || { echo "FAIL: build0_all_check was not extracted from $LIB"; exit 1; }
run_all_fn() {  # run_all_fn <BUILD value or UNSET> <arg>: the status of the real build0_all_check
  local benv=(); [ "$1" = UNSET ] || benv=("BUILD=$1")
  env -u BUILD ${benv[@]+"${benv[@]}"} bash -c "$b0"'
build0_all_check "$1" 2> /dev/null; echo $?' x "$2"
}
run_all_script() {  # run_all_script <BUILD value or UNSET> <arg>: sets rc and OUT of the real script, and STUBBED=1 when a step past the check ran
  local d s benv=(); d=$(mktemp -d -p "$T"); mkdir -p "$d/bin"; printf '#!/bin/sh\necho "TERRAFORM STUB $*" >&2\nexit 99\n' > "$d/bin/terraform"; chmod +x "$d/bin/terraform"
  [ "$1" = UNSET ] || benv=("BUILD=$1")
  # Use an isolated deploy tree so an existing backend override cannot affect
  # this local test. Link read-only dependencies and leave Terraform state empty.
  mkdir -p "$d/deploy/wfp/terraform/shared"
  local item
  for item in "$WFP/../"*; do
    [ "$(basename "$item")" = wfp ] || ln -s "$item" "$d/deploy/$(basename "$item")"
  done
  for item in "$WFP/"*; do
    [ "$(basename "$item")" = terraform ] || ln -s "$item" "$d/deploy/wfp/$(basename "$item")"
  done
  cp "$SITE" "$d/deploy/wfp/site-test"
  s="$d/deploy/wfp/site-test"
  env -u BUILD ${benv[@]+"${benv[@]}"} PATH="$d/bin:$PATH" ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CLOUDFLARE_API_TOKEN=x WFP_STATE=local bash "$s" update "$2" > "$d/out" 2>&1; rc=$?
  OUT=$(cat "$d/out"); STUBBED=0; grep -q 'TERRAFORM STUB' "$d/out" && STUBBED=1
}
run_all_cases() {
  echo "update --all and BUILD=0"
  ok "build0_all_check: BUILD=0 with --all: 2" "$([ "$(run_all_fn 0 --all)" = 2 ] && echo 1 || echo 0)"
  ok "build0_all_check: BUILD=0 with one site: 0" "$([ "$(run_all_fn 0 shop)" = 0 ] && echo 1 || echo 0)"
  ok "build0_all_check: BUILD=1 with --all: 0 (the default path is unchanged)" "$([ "$(run_all_fn 1 --all)" = 0 ] && echo 1 || echo 0)"
  ok "build0_all_check: BUILD unset with --all: 0" "$([ "$(run_all_fn UNSET --all)" = 0 ] && echo 1 || echo 0)"
  run_all_script 0 --all
  ok "the real site script: BUILD=0 update --all exits 2 BEFORE the first site (rc ${rc:-none}), no terraform step ran, and it says why" "$(
    [ "${rc:-}" = 2 ] && [ "$STUBBED" = 0 ] && printf '%s\n' "$OUT" | grep -q 'update --all with BUILD=0 is refused' && echo 1 || echo 0)"
  run_all_script UNSET --all
  ok "the real site script: update --all without BUILD=0 is NOT refused by this check (it goes on to the terraform stub)" "$([ "$STUBBED" = 1 ] && ! printf '%s\n' "$OUT" | grep -q 'update --all with BUILD=0 is refused' && echo 1 || echo 0)"
}
# Run the real update function with enrolled records and fake object storage.
# Infrastructure helpers remain stubs, as in the other update cases.
enrolled_case() {
  local server port
  python3 -I "$HERE/fake-s3.py" "$T/port" > "$T/s3.log" 2>&1 & server=$!
  for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
  if [ ! -s "$T/port" ]; then
    echo "  FAIL fake storage did not start"; fails=$((fails + 1))
    kill "$server" 2>/dev/null; return
  fi
  port=$(cat "$T/port")
  export WFP_S3_ENDPOINT="http://127.0.0.1:$port" WFP_S3_KEY_ID=test WFP_S3_SECRET=test
  export ENROLLED_TEST=1 FIXTURE="$T/enrolled" WFP_MANIFEST_DATABASE_REF=db
  mkdir -p "$FIXTURE"
  python3 -I - "$WFP" "$FIXTURE" <<'PYFIX'
import json, pathlib, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from package_manifest import enroll, attach
d = pathlib.Path(sys.argv[2])
inputs = dict(PLUGINS="alpha", THEMES="", IMPORT_PLUGINS="", IMPORT_THEMES="",
              IMPORT_MU_PLUGINS="", WOO_ACTIVE="", SUITE="", THEME_SUITE="")
build = dict(v=1, inputs=inputs, engine="", build="r1", written="old", tree="", content_id="")
settings = dict(v=1, settings={}, secrets=[])
packages = [dict(kind="plugin", slug="alpha", version="1", source="local:alpha", sha256="a"*64)]
manifest = enroll("shop", build, settings, "db", "r1", "wp", packages)
for name, data in (("previous", attach(build, manifest)), ("current", dict(build, build="r2")),
                   ("settings", settings)):
    (d / (name + ".json")).write_text(json.dumps(data))
PYFIX
  run_case b good UNSET
  if [ "${rc:-}" != 0 ] || [ "$DEPLOYED" != 1 ]; then
    echo "  FAIL enrolled update did not finish (rc ${rc:-none})"; echo "$OUT"; fails=$((fails + 1))
  elif python3 -I "$WFP/build_inputs.py" get bkt "$FIXTURE/stored.json" &&
       python3 -I "$WFP/build_inputs.py" manifest-read "$FIXTURE/stored.json" "$FIXTURE/settings.json" shop db > "$FIXTURE/read.json" &&
       python3 -I -c 'import json,sys; sys.exit(json.load(open(sys.argv[1]))["base_release"] != "r2")' "$FIXTURE/read.json"; then
    echo "  ok   enrolled update deploys and stores the verified inventory"
  else
    echo "  FAIL enrolled update did not store the verified inventory"; fails=$((fails + 1))
  fi
  python3 -I -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["settings"]["PHP_INI"]="changed"; json.dump(d, open(p,"w"))' "$FIXTURE/settings.json"
  run_case b good UNSET
  if [ "${rc:-}" = 1 ] && [ "$DEPLOYED" = 1 ] &&
     python3 -I "$WFP/build_inputs.py" get bkt "$FIXTURE/stale.json" &&
     python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(d["package_manifest"]["manifest"]["base_release"] != "r1")' "$FIXTURE/stale.json"; then
    echo "  ok   changed settings report incomplete recording and retain the prior inventory"
  else
    echo "  FAIL changed settings did not retain the prior inventory (rc ${rc:-none})"; echo "$OUT"; fails=$((fails + 1))
  fi
  kill "$server"; wait "$server" 2>/dev/null
  unset ENROLLED_TEST FIXTURE WFP_S3_ENDPOINT WFP_S3_KEY_ID WFP_S3_SECRET
}
echo "== cases on $SITE"
run_cases
run_all_cases
enrolled_case
. "$HERE/manifest-update-cases.sh"
auto_manifest_case
if [ "${1:-}" = --cases ]; then
  [ "$fails" = 0 ] && { echo "all cases pass"; exit 0; } || { echo "$fails case(s) FAIL"; exit 1; }
fi
[ "$fails" = 0 ] || { echo "$fails case(s) FAIL on the real text; the mutants are not run"; exit 1; }

# ---- mutants: each edits a copy of site or lib.sh; the cases must go RED, or the guard guards nothing
muts=0; stayed=0
mutant() {  # mutant <name> <site|lib> <old> <new>: one exact occurrence of <old> is replaced
  nm=$((nm+1)); [ "$MU" = 1 ] || return 0
  local name=$1 which=$2 old=$3 new=$4 src dst
  if [ "$which" = site ]; then src=$SITE; else src=$LIB; fi
  dst="$T/mut-$name"
  python3 -I - "$src" "$dst" "$old" "$new" <<'PY' || { echo "  FAIL mutant $name: the text to edit was not found exactly once"; fails=$((fails + 1)); return; }
import sys
s = open(sys.argv[1]).read()
assert s.count(sys.argv[3]) == 1, "count %d" % s.count(sys.argv[3])
open(sys.argv[2], "w").write(s.replace(sys.argv[3], sys.argv[4]))
PY
  cmp -s "$src" "$dst" && { echo "  FAIL mutant $name: did not load (file unchanged)"; fails=$((fails + 1)); return; }
  muts=$((muts + 1))
  local rc2
  if [ "$which" = site ]; then SITE=$dst LIB=$LIB bash "$0" --cases >/dev/null 2>&1; rc2=$?; else SITE=$SITE LIB=$dst bash "$0" --cases >/dev/null 2>&1; rc2=$?; fi
  if [ "$rc2" != 0 ]; then echo "  ok   mutant $name goes RED"; else echo "  FAIL mutant $name STAYED GREEN"; stayed=$((stayed + 1)); fails=$((fails + 1)); fi
}
echo "== mutants"
mutant N-update-always-rebuilds site '[ "${BUILD-}" = 0 ]; then
    echo "site $s: BUILD=0: the staged' '[ "${BUILD-}" = NEVER ]; then
    echo "site $s: BUILD=0: the staged'
mutant N-no-early-refusal site 'if [ "${BUILD-}" = 0 ]; then staged_build_check' 'if false; then staged_build_check'
mutant N-records-inputs site 'if [ "${BUILD-}" = 0 ]; then echo "site $s: BUILD=0: no build inputs' 'if false; then echo "site $s: BUILD=0: no build inputs'
mutant N-unset-skips-build site '[ "${BUILD-}" = 0 ]; then
    echo "site $s: BUILD=0: the staged' '[ "${BUILD:-0}" = 0 ]; then
    echo "site $s: BUILD=0: the staged'
mutant N-any-build-skips site '[ "${BUILD-}" = 0 ]; then
    echo "site $s: BUILD=0: the staged' '[ -n "${BUILD-}" ]; then
    echo "site $s: BUILD=0: the staged'
mutant N-site-all-call-gone site 'if [ "$cmd" = update ]; then build0_all_check "$s" || exit 2; fi' ':'
mutant N-all-check-gone lib '[ "${BUILD-}" = 0 ] && [ "${1-}" = "--all" ] || return 0' 'return 0'
mutant N-all-any-build lib '[ "${BUILD-}" = 0 ] && [ "${1-}" = "--all" ] || return 0' '[ -n "${BUILD-}" ] && [ "${1-}" = "--all" ] || return 0'
mutant N-all-any-name lib '[ "${BUILD-}" = 0 ] && [ "${1-}" = "--all" ] || return 0' '[ "${BUILD-}" = 0 ] || return 0'
mutant N-build-id-unchecked lib '[ "${BUILD_ID-}" = "$id" ] || { echo "BUILD=0: name the build' 'true || { echo "BUILD=0: name the build'
mutant N-build-id-any-value lib '[ "${BUILD_ID-}" = "$id" ] || { echo "BUILD=0: name the build' '[ -n "${BUILD_ID-}" ] || { echo "BUILD=0: name the build'
mutant N-no-staged-id-check lib '[ -n "$id" ] || { echo "BUILD=0: no build is staged' 'true || { echo "BUILD=0: no build is staged'
mutant N-approach-a-unchecked lib 'if [ "$kind" = a ]; then a_build_check || return 2' 'if [ "$kind" = a ]; then :'
mutant N-b-opcache-unchecked lib '[ -f "$APP/build/opcache.log" ] || { echo "BUILD=0: the staged' 'true || { echo "BUILD=0: the staged'
mutant N-cache-unchecked lib '  staged_cache_check || return 2
' ''
mutant N-engine-unchecked lib '( . "$APP/engine.sh" && engine_build_check "$APP" ) || return 2
  echo "  staged build' ':
  echo "  staged build'
if [ "$MU" = 1 ]; then echo "mutants: ran $nm of $nm in the list"; else echo "mutants: left out $nm (run with --mutants)"; fi
echo "$muts mutants run, $stayed stayed green"
[ "$fails" = 0 ] && { echo "all pass"; exit 0; } || { echo "$fails FAIL"; exit 1; }
