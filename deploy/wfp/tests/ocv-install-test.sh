#!/usr/bin/env bash
# skyphusion-labs/pagefeather#2377: deploy/wfp/site update installs the options versions table (kind a, versions on).
# `site add` already installs it (site.sh up calls a_ocv_install); the gap was update_one: the new build path AND the no-op
# path ("already at build; nothing to do"). This runs the REAL update_one_inner text of deploy/wfp/site (extracted by awk, the
# method of update-build0-test.sh) with every helper stubbed and logged, EXCEPT the real ocv_install, post_check, provider_apply
# (the real provider table, through node), update_one and update_all. The install itself (a_ocv_install) is a fake that logs its
# call and the token it got as ARGUMENT 2; its own HTTP behaviour is tested in deploy/tests/a-settings-test.sh (section 1b).
# A stub proves the decision path, never the live artifact: a live run on a kind a site is a separate check, not made here.
# Offline. Nothing is uploaded and no account is touched.
#   ocv-install-test.sh            the cases, then the mutants (each must go RED)
#   SITE=<f> SITESH=<f> ocv-install-test.sh --cases    cases only, on other text of deploy/wfp/site and site.sh
set -u
MU=0; [ "${1:-}" != --mutants ] || MU=1; nm=0   # #5050: the mutants run only with --mutants, which CI passes
HERE=$(cd "$(dirname "$0")" && pwd)
WFP=$(cd "$HERE/.." && pwd)
REPO=$(cd "$WFP/../.." && pwd)
SITE=${SITE:-$WFP/site}
SITESH=${SITESH:-$WFP/site.sh}
LIB=$WFP/lib.sh
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

body=$(awk '/^update_one_inner\(\)/,/^}/' "$SITE")
uone=$(awk '/^update_one\(\)/,/^}/' "$SITE")
ocvf=$(awk '/^ocv_install\(\)/,/^}/' "$SITE")
pchk=$(awk '/^post_check\(\) \{$/,/^}$/' "$SITE")
uall=$(awk '/^update_all\(\)/,/^}/' "$LIB")
[ "$(printf '%s\n' "$body" | wc -l)" -gt 100 ] || { echo "FAIL: update_one_inner was not extracted from $SITE"; exit 1; }
printf '%s\n' "$body" | grep -q 'ROLLING BACK' || { echo "FAIL: the extracted update_one_inner has no rollback: wrong extract"; exit 1; }
[ -n "$uone" ] && [ -n "$pchk" ] && [ -n "$uall" ] || { echo "FAIL: update_one, post_check or update_all was not extracted"; exit 1; }
[ -n "$ocvf" ] || { echo "FAIL: ocv_install was not extracted from $SITE (the function does not exist: the update installs nothing)"; exit 1; }

# the fake tree ROOT: a fake a-settings.sh and doctor, and the real provider table (node) through symlinks
FR=$T/root; mkdir -p "$FR/deploy"
ln -s "$REPO/deploy/provision" "$FR/deploy/provision"; ln -s "$REPO/deploy/lib" "$FR/deploy/lib"
cat > "$FR/deploy/a-settings.sh" <<'FAKE'
a_ocv_install() {
  local n; n=$(cat "$CALLS.n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$CALLS.n"
  echo "a_ocv_install $1" >> "$CALLS"
  env > "$CALLS.env"
  [ "$2" = "$(cat "$TOKFILE")" ] || { echo "fake a_ocv_install: the token did not arrive as argument 2" >&2; return 9; }
  [ "${OCV_FAIL_ON:-}" != "$n" ] || { echo "versions table: the install failed (fake)" >&2; return 1; }
  [ "${OCV_RC:-0}" = 0 ] || { echo "versions table: the install failed (fake)" >&2; return "$OCV_RC"; }
  echo "  versions table: installed, complete (fake)"
}
FAKE
cat > "$FR/deploy/doctor" <<'FAKE'
#!/bin/bash
echo "doctor $*" >> "$CALLS"
env > "$CALLS.denv"
exit "${DOCTOR_RC:-0}"
FAKE
chmod 755 "$FR/deploy/doctor"

{
cat <<'H'
set +e +u
__stub() {
  echo "$*" >> "$CALLS"
  case "$1" in
    site_vars) REC_HOST=h.example.test; REC_CD=""; REC_KIND=$KIND_TEST; return 0 ;;
    tfr) case "$*" in "tfr site output -raw spike_token") cat "$TOKFILE" ;; "tfr site output -raw r2_endpoint") echo ep ;; esac; return 0 ;;
    entry_build) echo old-build ;;
    entry_config_hash) echo h0 ;;
    config_hash) echo h1 ;;
    update_upload_reasons) [ "${NOOP:-0}" = 1 ] || echo "build id differs" ;;
    woo_active_for_build) echo 0 ;;
    store_api_code) echo 200 ;;
    media_bucket) echo bkt ;;
    save_rollback_tree) echo "no artifact (stub)"; return 1 ;;
    search_on) return 1 ;;
    kind_a_wait_build|wait_build) return "${VERIFY_RC:-0}" ;;
    build_a|build_dosql)
      mkdir -p "$APP/build"; echo 'export default "rebuilt-a-1";' > "$APP/build/build-id.js"; return 0 ;;
    *) return 0 ;;
  esac
}
curl() { echo "${HOME_HTTP_CODE:-200}"; return "${HOME_CURL_RC:-0}"; }
H
for n in $(grep -hoE '^[a-z_0-9]+\(\)' "$LIB" "$WFP/kind-a.sh" "$WFP/../lib/remote-packs.sh" "$WFP/../lib/file-lock.sh" "$SITE" | tr -d '()' | sort -u); do
  case "$n" in update_one_inner|update_one|update_all|ocv_install|post_check) continue ;; esac
  printf '%s() { __stub %s "$@"; }\n' "$n" "$n"
done
# the REAL provider table (its functions are not stubbed: the later definitions win)
cat "$REPO/deploy/lib/provider.sh"
printf '%s\n' "$pchk" "$ocvf" "$uone" "$uall" "$body"
} > "$T/h.sh"

# run_case <kind a|b> [VAR=value ...]: sets rc, OUT, CALLS_TXT, DENV. The token is in a file, never in the environment.
run_case() {
  local kind=$1; shift
  local d; d=$(mktemp -d -p "$T"); mkdir -p "$d/app/build" "$d/w"
  printf 'tokSECRET%s\n' "$RANDOM$RANDOM" > "$d/tok"
  : > "$d/calls"; rm -f "$d/calls.n"
  printf '#!/bin/sh\nexit 0\n' > "$d/wr"; chmod +x "$d/wr"
  env -u POST_CHECK -u OBJECT_CACHE_VERSIONS -u HYPERDRIVE_PROVIDER -u NOOP -u OCV_RC -u OCV_FAIL_ON -u DOCTOR_RC -u VERIFY_RC \
    "$@" APP="$d/app" WR="$d/wr" CALLS="$d/calls" TOKFILE="$d/tok" KIND_TEST="$kind" NAMESPACE=ns WFP="$WFP" ROOT="$FR" WDIR="$d/w" \
    bash -c '. "'"$T"'/h.sh"; update_one_inner shop; echo "RC=$?"' > "$d/out" 2>&1
  OUT=$(cat "$d/out"); rc=$(sed -n 's/^RC=//p' "$d/out" | tail -1); CALLS_TXT=$(cat "$d/calls"); TOKEN=$(cat "$d/tok")
  DENV=$(cat "$d/calls.denv" 2>/dev/null || true); IENV=$(cat "$d/calls.env" 2>/dev/null || true)
  [ -z "${DBG:-}" ] || { echo "--- $kind $*"; cat "$d/out" "$d/calls"; }
}
has() { printf '%s\n' "$CALLS_TXT" | grep -qE "$1"; }
cnt() { printf '%s\n' "$CALLS_TXT" | grep -cE "$1"; }
first() { printf '%s\n' "$CALLS_TXT" | grep -nE "$1" | head -1 | cut -d: -f1; }
before() { local a b; a=$(first "$1"); b=$(first "$2"); [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ]; }

run_cases() {
  echo "kind a, versions on (unset: the default), the new build"
  run_case a
  ok "rc 0 (rc ${rc:-none}), the new build was uploaded and recorded" "$([ "${rc:-}" = 0 ] && has '^record_settings' && has '^write_rollback_artifact' && echo 1 || echo 0)"
  ok "the install ran ONCE, at the site origin" "$([ "$(cnt '^a_ocv_install https://h.example.test$')" = 1 ] && echo 1 || echo 0)"
  ok "the install ran AFTER record_settings and write_rollback_artifact" "$(before '^record_settings' '^a_ocv_install' && before '^write_rollback_artifact' '^a_ocv_install' && echo 1 || echo 0)"
  ok "the install ran BEFORE the post check (doctor)" "$(before '^a_ocv_install' '^doctor ' && echo 1 || echo 0)"
  ok "the post check was told the table is required (VERSIONS_REQUIRED=1)" "$(printf '%s\n' "$DENV" | grep -qx 'VERSIONS_REQUIRED=1' && echo 1 || echo 0)"
  ok "the token reached the install as ARGUMENT 2 (the fake returns 9 otherwise) and is in no exported variable of it" "$(! printf '%s\n' "$IENV" | grep -qF "$TOKEN" && ! printf '%s\n' "$IENV" | grep -q '^SPIKE_TOKEN=' && has '^a_ocv_install' && ! printf '%s\n' "$OUT" | grep -q 'did not arrive' && echo 1 || echo 0)"
  ok "no line of the update prints the token" "$(printf '%s\n' "$OUT" | grep -qF "$TOKEN" && echo 0 || echo 1)"

  echo "an unreachable host leaves the uploaded Worker in place"
  for kind in a b; do
    run_case "$kind" NO_SNAPSHOT=1 VERIFY_RC=4
    ok "kind $kind: no rollback or settings record when the build probe cannot connect" "$([ "${rc:-}" = 4 ] && ! printf '%s' "$OUT" | grep -q 'ROLLING BACK' && ! has '^record_settings' && echo 1 || echo 0)"
  done
  run_case a HOME_CURL_RC=6 HOME_HTTP_CODE=000
  ok "the home page fails DNS after a good build probe: exit 4 and no rollback" "$([ "${rc:-}" = 4 ] && ! printf '%s' "$OUT" | grep -q 'ROLLING BACK' && echo 1 || echo 0)"
  run_case a VERIFY_RC=1
  ok "a reachable host serving the wrong build still enters rollback" "$([ "${rc:-}" = 1 ] && printf '%s' "$OUT" | grep -q 'ROLLING BACK' && echo 1 || echo 0)"

  echo "kind a: a failed install (the build is live and recorded)"
  run_case a OCV_RC=1
  ok "rc is not 0 (rc ${rc:-none}): the update FAILS" "$([ "${rc:-0}" != 0 ] && echo 1 || echo 0)"
  ok "BOTH records exist before the install ran (settings, rollback artifact)" "$(before '^record_settings' '^a_ocv_install' && before '^write_rollback_artifact' '^a_ocv_install' && echo 1 || echo 0)"
  ok "NO rollback: no ROLLING BACK line, no re-deploy, no data restore" "$(printf '%s\n' "$OUT" | grep -qE 'ROLLING BACK|re-deploy|dbrestore' && echo 0 || echo 1)"
  ok "it says the new build stays live and is NOT rolled back" "$(printf '%s\n' "$OUT" | grep -q 'NOT rolled back' && echo 1 || echo 0)"
  ok "the update did not stop at the install: the site map and the post check still ran" "$(has '^doctor ' && echo 1 || echo 0)"

  echo "kind a: the no-op path (same build, nothing to upload)"
  run_case a NOOP=1
  ok "the no-op says nothing to do, rc 0 (rc ${rc:-none})" "$(printf '%s\n' "$OUT" | grep -q 'nothing to do' && [ "${rc:-}" = 0 ] && echo 1 || echo 0)"
  ok "the no-op path STILL installs the table (once, at the origin)" "$([ "$(cnt '^a_ocv_install https://h.example.test$')" = 1 ] && echo 1 || echo 0)"
  ok "the no-op uploaded nothing and rolled nothing back" "$(printf '%s\n' "$OUT" | grep -qE 'upload build|ROLLING BACK' && echo 0 || echo 1)"
  run_case a NOOP=1 OCV_RC=1
  ok "the no-op with a failed install: rc is not 0 (rc ${rc:-none}), no rollback" "$([ "${rc:-0}" != 0 ] && ! printf '%s\n' "$OUT" | grep -q 'ROLLING BACK' && printf '%s\n' "$OUT" | grep -q 'install FAILED' && echo 1 || echo 0)"

  echo "the gate: the value after keep_settings and provider_apply, the same value the check gets"
  run_case a OBJECT_CACHE_VERSIONS=0
  ok "an explicit OBJECT_CACHE_VERSIONS=0: NO install call, rc 0, and it says so (rc ${rc:-none})" "$([ "${rc:-}" = 0 ] && ! has '^a_ocv_install' && printf '%s\n' "$OUT" | grep -q 'OBJECT_CACHE_VERSIONS=0, none installed' && echo 1 || echo 0)"
  run_case a OBJECT_CACHE_VERSIONS=0 NOOP=1
  ok "an explicit 0 on the no-op path: NO install call (rc ${rc:-none})" "$([ "${rc:-}" = 0 ] && ! has '^a_ocv_install' && echo 1 || echo 0)"
  run_case a HYPERDRIVE_PROVIDER=planetscale
  ok "a PlanetScale site (the real provider table derives 0): NO install call, rc 0 (rc ${rc:-none})" "$([ "${rc:-}" = 0 ] && ! has '^a_ocv_install' && echo 1 || echo 0)"
  run_case a HYPERDRIVE_PROVIDER=azure
  ok "an Azure site: the install runs (control: the PlanetScale case is not red for another reason)" "$([ "${rc:-}" = 0 ] && [ "$(cnt '^a_ocv_install')" = 1 ] && echo 1 || echo 0)"
  run_case a OBJECT_CACHE_VERSIONS=1
  ok "an explicit OBJECT_CACHE_VERSIONS=1: the install runs" "$([ "$(cnt '^a_ocv_install')" = 1 ] && echo 1 || echo 0)"
  run_case b NO_SNAPSHOT=1
  ok "a b-dosql site: NO install call, rc 0 (rc ${rc:-none})" "$([ "${rc:-}" = 0 ] && ! has '^a_ocv_install' && echo 1 || echo 0)"

  echo "POST_CHECK=0 skips the check, never the install"
  run_case a POST_CHECK=0
  ok "POST_CHECK=0: the install ran, the check did not (rc ${rc:-none})" "$([ "${rc:-}" = 0 ] && [ "$(cnt '^a_ocv_install')" = 1 ] && ! has '^doctor ' && printf '%s\n' "$OUT" | grep -q 'SKIPPED (POST_CHECK=0)' && echo 1 || echo 0)"
  run_case a POST_CHECK=0 NOOP=1
  ok "POST_CHECK=0 on the no-op path: the install ran" "$([ "$(cnt '^a_ocv_install')" = 1 ] && echo 1 || echo 0)"

  echo "the inert case: a provider that cannot make triggers leaves no table, and the check is red with a named fix"
  # a_ocv_install returns 0 with a WARNING there (a-settings-test.sh, notrig); the check then says what to do (site-check-test.sh,
  # notable_hdr with VERSIONS_REQUIRED=1). Here: a red check fails the update, and it still does not roll back.
  run_case a DOCTOR_RC=1
  ok "a red post check fails the update (rc ${rc:-none}) and does not roll back, and says how to run the check by hand" "$([ "${rc:-0}" != 0 ] && ! printf '%s\n' "$OUT" | grep -q 'ROLLING BACK' && printf '%s\n' "$OUT" | grep -q 'post-install check FAILED' && echo 1 || echo 0)"

  echo "update --all: one failed site stops the rest, and the summary names both"
  d=$(mktemp -d -p "$T"); mkdir -p "$d/app/build" "$d/w"; printf 'tokSECRET1\n' > "$d/tok"; : > "$d/calls"; rm -f "$d/calls.n"
  printf '#!/bin/sh\nexit 0\n' > "$d/wr"; chmod +x "$d/wr"
  env -u POST_CHECK -u OBJECT_CACHE_VERSIONS -u HYPERDRIVE_PROVIDER OCV_FAIL_ON=2 APP="$d/app" WR="$d/wr" CALLS="$d/calls" TOKFILE="$d/tok" KIND_TEST=a NAMESPACE=ns WFP="$WFP" ROOT="$FR" WDIR="$d/w" \
    bash -c '. "'"$T"'/h.sh"; update_all update_one one two three; echo "RC=$?"' > "$d/out" 2>&1
  OUT=$(cat "$d/out")
  ok "the second site's install fails: rc 1, the summary names updated one, failed two, not reached three" "$(printf '%s\n' "$OUT" | grep -q 'updated: one; failed: two; not reached: three' && printf '%s\n' "$OUT" | grep -q '^RC=1$' && echo 1 || echo 0)"
  ok "the third site was not reached: two installs, not three" "$([ "$(cat "$d/calls.n")" = 2 ] && echo 1 || echo 0)"

  echo "site add: site.sh up installs it (the call site that already existed)"
  g=$(grep -n 'a_ocv_install "\$ORIGIN" "\$SPIKE_TOKEN"' "$SITESH" | wc -l | tr -d ' ')
  ok "site.sh calls a_ocv_install once, for kind a with versions not 0, after install_wordpress" "$([ "$g" = 1 ] && grep -q 'if \[ "\$SITE_KIND" = a \] && \[ "\${OBJECT_CACHE_VERSIONS:-1}" != 0 \]; then' "$SITESH" && [ "$(grep -n 'a_ocv_install "\$ORIGIN"' "$SITESH" | cut -d: -f1)" -gt "$(grep -n 'install_wordpress "\$ORIGIN"' "$SITESH" | cut -d: -f1)" ] && echo 1 || echo 0)"
  ok "site add runs post_check (VERSIONS_REQUIRED=1 through post_check) after site.sh up" "$(awk '/"\$WFP\/site.sh" up "\$s"/{u=NR} /^  post_check "https:/{p=NR} END{exit !(u && p && u<p)}' "$SITE" && echo 1 || echo 0)"
}

echo "== cases on $SITE"
run_cases
if [ "${1:-}" = --cases ]; then
  [ "$fails" = 0 ] && { echo "all cases pass"; exit 0; } || { echo "$fails case(s) FAIL"; exit 1; }
fi
[ "$fails" = 0 ] || { echo "$fails case(s) FAIL on the real text; the mutants are not run"; exit 1; }

muts=0; stayed=0
mutant() {  # mutant <name> <site|sitesh> <old> <new>: one exact occurrence of <old> is replaced
  nm=$((nm+1)); [ "$MU" = 1 ] || return 0
  local name=$1 which=$2 old=$3 new=$4 src dst out rc2
  if [ "$which" = site ]; then src=$SITE; else src=$SITESH; fi
  dst="$T/mut-$name"
  python3 -I - "$src" "$dst" "$old" "$new" <<'PY' || { echo "  FAIL mutant $name: the text to edit was not found exactly once"; fails=$((fails + 1)); return; }
import sys
s = open(sys.argv[1]).read()
assert s.count(sys.argv[3]) == 1, "count %d" % s.count(sys.argv[3])
open(sys.argv[2], "w").write(s.replace(sys.argv[3], sys.argv[4]))
PY
  cmp -s "$src" "$dst" && { echo "  FAIL mutant $name: did not load (file unchanged)"; fails=$((fails + 1)); return; }
  muts=$((muts + 1))
  if [ "$which" = site ]; then out=$(SITE=$dst SITESH=$SITESH bash "$0" --cases 2>&1); rc2=$?; else out=$(SITE=$SITE SITESH=$dst bash "$0" --cases 2>&1); rc2=$?; fi
  if [ "$rc2" != 0 ]; then echo "  ok   mutant $name goes RED: $(printf '%s\n' "$out" | grep -m1 '^  FAIL' | cut -c1-110)"; else echo "  FAIL mutant $name STAYED GREEN"; stayed=$((stayed + 1)); fails=$((fails + 1)); fi
}
echo "== mutants"
mutant M1-new-build-call-removed site '    ocv_install "$ORIGIN" "$SITE_KIND" "$TOK" || { echo "site $s: UPDATED and recorded' '    : || { echo "site $s: UPDATED and recorded'
mutant M2-noop-call-removed site '    ocv_install "$ORIGIN" "$SITE_KIND" "$TOK" || { echo "site $s: nothing to upload' '    : || { echo "site $s: nothing to upload'
mutant M3-failure-swallowed site 'NOT rolled back. Fix the cause and run the update again" >&2; rec_rc=1; }' 'NOT rolled back. Fix the cause and run the update again" >&2; :; }'
mutant M4-noop-failure-swallowed site 'run the update again" >&2; noop_rc=1; }' 'run the update again" >&2; :; }'
mutant M5-zero-still-installs site '  if [ "${OBJECT_CACHE_VERSIONS:-1}" = 0 ]; then echo "site ${s:-}: options versions table:' '  if [ "${OBJECT_CACHE_VERSIONS:-1}" = never ]; then echo "site ${s:-}: options versions table:'
mutant M6-b-dosql-installs site '  [ "$2" = a ] || return 0
  if [ "${OBJECT_CACHE_VERSIONS:-1}"' '  if [ "${OBJECT_CACHE_VERSIONS:-1}"'
mutant M7-post-check-0-skips-install site 'ocv_install() {
  [ "$2" = a ] || return 0' 'ocv_install() {
  [ "${POST_CHECK:-1}" != 0 ] || return 0
  [ "$2" = a ] || return 0'
mutant M8-install-before-the-records site '    write_rollback_artifact "$bucket" "$new" "${rollback:-}"
    # #2377: the options versions table, AFTER' '    ocv_install "$ORIGIN" "$SITE_KIND" "$TOK" || rec_rc=1
    write_rollback_artifact "$bucket" "$new" "${rollback:-}"
    # #2377: the options versions table, AFTER'
mutant M9-check-not-told-required site ' VERSIONS_REQUIRED=1 "$ROOT/deploy/doctor"' ' "$ROOT/deploy/doctor"'
mutant M10-token-exported site '  ( . "$ROOT/deploy/a-settings.sh" && a_ocv_install "$1" "$3" ) || return 1' '  ( export SPIKE_TOKEN=$3; . "$ROOT/deploy/a-settings.sh" && a_ocv_install "$1" "$3" ) || return 1'
mutant M11-site-sh-call-removed sitesh '      ( . "$ROOT/deploy/a-settings.sh" && a_ocv_install "$ORIGIN" "$SPIKE_TOKEN" ) || exit 1' '      :'
if [ "$MU" = 1 ]; then echo "mutants: ran $nm of $nm in the list"; else echo "mutants: left out $nm (run with --mutants)"; fi
echo "$muts mutants run, $stayed stayed green"
[ "$fails" = 0 ] && { echo "all pass"; exit 0; } || { echo "$fails FAIL"; exit 1; }
