#!/usr/bin/env bash
# #5089: site update reads the recovery hold again before the upload and before each apply, the rollback included. A hold that
# another command set after the first read (#515) stops the update; an apply with the values of the start would clear it.
# This runs the REAL update_one_inner and update_hold_same of deploy/wfp/site (cut out by awk, the method of
# ocv-install-test.sh) with every other helper stubbed and logged. The hold appears at a named point of the run.
# A stub proves the decision path, never a live update. Offline.
#   deploy/wfp/tests/update-hold-reread-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
WFP=$(cd "$HERE/.." && pwd)
SITE=$WFP/site
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/update-hold.XXXXXX")
trap 'rm -rf "${T:?}"' EXIT
body=$(awk '/^update_one_inner\(\)/,/^}/' "$SITE")
[ "$(printf '%s\n' "$body" | wc -l)" -gt 100 ] || { echo "FAIL: update_one_inner was not extracted from $SITE"; exit 1; }
{
cat <<'H'
set +e +u
ev() { # ev <point>: at HOLD_ON, the other command records its hold (or breaks the read)
  [ "${HOLD_ON:-}" = "$1" ] || return 0
  case "${HOLD_IN:-map}" in map) echo other-snap > "$D/map" ;; state) echo other-snap > "$D/state" ;; unread) : > "$D/unread" ;;
    both) echo other-snap > "$D/map"; echo third-snap > "$D/state" ;; esac
}
# The site map entry's build and config hash are files, so a second run reads what the first one left.
__stub() {
  echo "$*" >> "$CALLS"
  case "$1" in
    site_vars) REC_HOST=h.example.test; REC_CD=""; REC_KIND=${KIND_T:-b-dosql}; REC_HD_ID=""; REC_VARS=(-var "data_hold=$(cat "$D/state")"); return 0 ;;
    tfr) case "$*" in
        "tfr site output -raw spike_token") echo tok ;;
        "tfr site output -raw r2_endpoint") echo ep ;;
        "tfr site output -raw snapshot_token") [ -z "${NO_TOKEN:-}" ] || grep -q '^tfr site apply' "$CALLS" ;;
        "tfr site apply "*) # an apply writes the data_hold, build and config_hash it is given, as the entry resource does
          local a h="" k; k=$(grep -c '^tfr site apply' "$CALLS")
          [ "${APPLY_FAIL:-0}" != "$k" ] || [ "${APPLY_FAIL_KEEPS:-}" != 1 ] || return 1
          # MARK2_LOST: the second mark fails. RBREC_LOST: the rollback record apply fails. Neither writes.
          case "$k:$*" in 1:*) ;; *"config_hash= "*|*"config_hash=") [ -z "${MARK2_LOST:-}" ] || return 1 ;; *"build=build-A -var config_hash=hash-A"*) [ -z "${RBREC_LOST:-}" ] || return 1 ;; esac
          for a in "$@"; do case "$a" in data_hold=*) h=${a#data_hold=} ;; build=*) printf '%s' "${a#build=}" > "$D/ebuild" ;; config_hash=*) printf '%s' "${a#config_hash=}" > "$D/ehash" ;; esac; done
          # STATE_KEPT, MAP_KEPT: the apply succeeds and that write is lost.
          [ -n "${STATE_KEPT:-}" ] || printf '%s' "$h" > "$D/state"; [ -n "${MAP_KEPT:-}" ] || printf '%s' "$h" > "$D/map"; ev "apply$k"; [ "${APPLY_FAIL:-0}" != "$k" ] || return 1 ;;
      esac; return ;;
    entry_data_hold) [ ! -e "$D/unread" ] || return 1; cat "$D/map" ;;
    site_read) # SREAD_FAIL=1: every state read fails. SREAD_FAIL=after: the reads after an apply fail.
      [ ! -e "$D/unread" ] && [ "${SREAD_FAIL:-}" != 1 ] || return 1
      [ "${SREAD_FAIL:-}" != after ] || ! grep -q '^tfr site apply' "$CALLS" || return 1
      cat "$D/state" ;;
    entry_build) cat "$D/ebuild" ;;
    entry_config_hash) cat "$D/ehash" ;;
    config_hash) echo "${HASH:-hash-B}" ;;
    need_ws|ws_enter|valid_site) return 0 ;;
    row_count) echo 1 ;;
    store_api_code) echo "${STORE:-404}" ;;
    media_bucket) echo bkt ;;
    save_rollback_tree) [ -z "${NO_SAVE:-}" ] || return 1; cat "$D/ebuild" ;;
    rollback_deploy_dir|search_on) return 1 ;;
    rollback_build_ok) [ -z "${MISMATCH:-}" ]; return ;;
    wait_build|kind_a_wait_build) [ -z "${KILL:-}" ] || kill -9 $$; ev verify; return "${VERIFY_RC:-0}" ;;
    build_dosql|build_a) ev build; mkdir -p "$APP/build"; printf 'export default "%s";\n' "${TREE:-build-B}" > "$APP/build/build-id.js"; return 0 ;;
    *) return 0 ;;
  esac
}
curl() { echo "${HOME_CODE:-200}"; }
# The live site reports the build of the last upload ($D/live), only on the route of its kind and only with the site's token.
curl_cfg() {
  [ -z "${LIVE_UNREAD:-}" ] && [ "$1" = 'header = "x-spike-token: tok"' ] || return 7
  case "${KIND_T:-b-dosql} $*" in
    "b-dosql "*/_build) printf '{"build":"%s"}' "$(cat "$D/live")" ;;
    "a "*/_cron-build) printf '{"worker":"%s"}' "$(cat "$D/live")" ;;
    *) return 22 ;;
  esac
}
H
for n in $(grep -hoE '^[a-z_0-9]+\(\)' "$WFP/lib.sh" "$WFP/kind-a.sh" "$WFP/../lib/remote-packs.sh" "$WFP/../lib/provider.sh" "$SITE" | tr -d '()' | sort -u); do
  case "$n" in update_one_inner|update_hold_same|update_mark_before_upload|update_mark_again|update_mark_value|restore_one|update_upload_reasons|update_inputs_check|content_inputs_set|live_build_once|build_field|curl_cfg|print_restore_help|content_id|staged_build_id|upload_has_content|upload_primes_woo|woo_active_for_build|staged_cache_counts|staged_cache_note) continue ;; esac
  printf '%s() { __stub %s "$@"; }\n' "$n" "$n"
done
awk '/^update_hold_same\(\)/,/^}/' "$SITE"
# The real help, recorded as a call too: its printed commands are run below.
awk '/^print_restore_help\(\)/,/^}/' "$WFP/lib.sh" | sed 's/^print_restore_help()/real_restore_help()/'
echo 'print_restore_help() { echo "print_restore_help $*" >> "$CALLS"; real_restore_help "$@"; }'
awk '/^update_mark_before_upload\(\)/,/^}/' "$SITE"
awk '/^update_mark_again\(\)/,/^}/;/^update_mark_value\(\)/,/^}/' "$SITE"
grep '^CONTENT_MARK=' "$WFP/lib.sh"
awk '/^restore_one\(\)/,/^}/' "$SITE"
awk '/^update_upload_reasons\(\)/,/^}/;/^update_inputs_check\(\)/,/^}/;/^content_inputs_set\(\)/;/^content_id\(\)/;/^staged_build_id\(\)/;/^upload_has_content\(\)/;/^upload_primes_woo\(\)/,/^}/;/^staged_cache_counts\(\)/;/^staged_cache_note\(\)/,/^}/;/^woo_active_for_build\(\)/,/^}/;/^live_build_once\(\)/,/^}/;/^build_field\(\)/,/^}/' "$WFP/lib.sh"
printf '%s\n' "$body"
} > "$T/h.sh"
cat > "$T/snapshot.py" <<'PY'
import os, sys
d = os.environ["D"]
with open(os.environ["CALLS"], "a") as f:
    f.write("snapshot %s %s\n" % (sys.argv[1], sys.argv[-1]))
if sys.argv[1] == "dbrestore" and os.environ.get("HOLD_ON") == "dbrestore":
    name = os.environ.get("HOLD_IN", "map")
    with open(os.path.join(d, name), "w") as f:
        f.write("other-snap\n")
if sys.argv[1] == "dbrestore":
    sys.exit(int(os.environ.get("DBRESTORE_RC", "0")))
PY
# run [VAR=value ...]: one update of site shop. START_STATE is the state hold the run starts with.
d=""
run() {
  if [ -z "${NEXT:-}" ]; then
    d=$(mktemp -d "$T/r.XXXXXX"); mkdir -p "$d/app/build" "$d/w"
    printf '%s' "${START_MAP:-}" > "$d/map"; printf '%s' "${START_STATE:-}" > "$d/state"
    printf '%s' "${START_LIVE:-${START_BUILD:-build-A}}" > "$d/live"; printf '%s' "${START_BUILD:-build-A}" > "$d/ebuild"; printf '%s' "${START_HASH-hash-A}" > "$d/ehash"
  fi
  : > "$d/calls"; rm -f "$d/unread"
  # STAGED: the build that is in $APP/build before the run (BUILD=0 uploads it).
  # STAGED_WOO: the WooCommerce files in its OPcache (600 files in all).
  [ -z "${STAGED:-}" ] || { printf 'export default "%s";\n' "$STAGED" > "$d/app/build/build-id.js"
    python3 -I -c 'import sys, zipfile; n = int(sys.argv[2]); z = zipfile.ZipFile(sys.argv[1], "w"); [z.writestr("w/plugins/woocommerce/%d.bin" % i if i < n else "w/%d.bin" % i, "x") for i in range(600)]' "$d/app/build/opcache.zip" "${STAGED_WOO:-0}"
    ln -sf "$WFP/../../runtime/opcache-check.py" "$d/app/opcache-check.py"; }
  # The Worker upload: the first deploy of a run is the new build, the second the rollback.
  cat > "$d/wr" <<'WR'
#!/bin/bash
echo "upload" >> "$CALLS"
n=$(grep -c '^upload$' "$CALLS")
point=upload; [ "$n" = 1 ] || point=rbupload
[ "$n" = 1 ] || [ -z "${RBFAIL:-}" ] || exit 1
# STALE: the upload ran, and the site still answers with the old build.
if [ -n "${STALE:-}" ]; then :; elif [ "$n" = 1 ]; then sed 's/.*default "\(.*\)";/\1/' "$APP/build/build-id.js" > "$D/live"; else printf build-A > "$D/live"; fi
if [ "${HOLD_ON:-}" = "$point" ]; then
  case "${HOLD_IN:-map}" in map) echo other-snap > "$D/map" ;; state) echo other-snap > "$D/state" ;; unread) : > "$D/unread" ;; esac
fi
WR
  chmod +x "$d/wr"
  env "$@" D="$d" CALLS="$d/calls" APP="$d/app" WR="$d/wr" WDIR="$d/w" WFP="$WFP" NAMESPACE=ns WFP_SNAPSHOT="$T/snapshot.py" \
    bash -c '. "'"$T"'/h.sh"; ${CMD:-update_one_inner} shop ${KEY:-}; echo "RC=$?"' > "$d/out" 2>&1
  OUT=$(cat "$d/out"); RC=$(sed -n 's/^RC=//p' "$d/out" | tail -1); CALLS_TXT=$(cat "$d/calls")
  [ -z "${DBG:-}" ] || { echo "--- $*"; cat "$d/out" "$d/calls"; }
}
n() { printf '%s\n' "$CALLS_TXT" | grep -cE -- "$1"; }
says() { printf '%s\n' "$OUT" | grep -qF -- "$1" && echo 1 || echo 0; }
# stopped <rc> <uploads> <applies> <words>
stopped() { [ "$RC" = "$1" ] && [ "$(n '^upload$')" = "$2" ] && [ "$(n '^tfr site apply')" = "$3" ] && [ "$(says "update STOPPED $4")" = 1 ] && echo 1 || echo 0; }

run
ok "control: with no hold the update uploads once, with one apply before and one after (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && [ "$(n '^tfr site apply')" = 2 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
run NO_TOKEN=1 HOLD_ON=build
ok "a hold before the snapshot token apply: no apply, no upload, exit 2 (rc $RC)" "$(stopped 2 0 0 'before the snapshot token apply')"
run HOLD_ON=build
ok "a hold in the map before the upload: nothing uploaded, no apply, exit 2 (rc $RC)" "$(stopped 2 0 0 'before the upload')"
ok "...with the recovery steps" "$(n '^print_restore_help shop .* other-snap' | grep -qx 1 && echo 1 || echo 0)"
run HOLD_ON=build HOLD_IN=state
ok "a hold in the state before the upload: nothing uploaded, exit 2 (rc $RC)" "$(stopped 2 0 0 'before the upload')"
run HOLD_ON=build HOLD_IN=unread
ok "the hold cannot be read again before the upload: nothing uploaded (rc $RC)" "$(stopped 2 0 0 'before the upload')"
run HOLD_ON=upload
ok "a hold set during the upload: the build is verified, not recorded, no rollback (rc $RC)" "$([ "$(stopped 1 1 1 'before the record apply')" = 1 ] && [ "$(n '^snapshot dbrestore')" = 0 ] && [ "$(n '^wait_build')" = 1 ] && echo 1 || echo 0)"
ok "...and it names the command that uploads again" "$(says 'FORCE_UPLOAD=1 deploy/wfp/site update shop')"
run VERIFY_RC=1 HOLD_ON=verify
ok "a hold before the rollback: no data restore, no re-deploy, no apply (rc $RC)" "$([ "$(stopped 1 1 1 'before the rollback:')" = 1 ] && [ "$(n '^snapshot dbrestore')" = 0 ] && echo 1 || echo 0)"
run VERIFY_RC=1 HOLD_ON=verify HOLD_IN=unread
ok "the hold cannot be read after a build that fails verify: the build is not recorded, so the next update uploads it again (rc $RC)" "$([ "$RC" = 1 ] && [ "$(n '^tfr site apply')" = 1 ] && [ "$(says 'FORCE_UPLOAD=1 deploy/wfp/site update shop')" = 1 ] && echo 1 || echo 0)"
run VERIFY_RC=1 HOLD_ON=dbrestore
ok "a hold before the rollback upload: the old code is not re-deployed, no rollback apply (rc $RC)" "$([ "$(n '^upload$')" = 1 ] && [ "$(n '^tfr site apply')" = 1 ] && [ "$(says 'update STOPPED before the rollback upload')" = 1 ] && [ "$RC" != 0 ] && echo 1 || echo 0)"
run VERIFY_RC=1 HOLD_ON=rbupload
ok "a hold before the rollback record apply: that apply does not run (rc $RC)" "$([ "$(n '^upload$')" = 2 ] && [ "$(n '^tfr site apply')" = 1 ] && [ "$(says 'update STOPPED before the rollback record apply')" = 1 ] && [ "$RC" != 0 ] && echo 1 || echo 0)"
run VERIFY_RC=1
ok "control: a rollback with no hold restores, re-deploys and applies (rc $RC)" "$([ "$(n '^snapshot dbrestore')" = 1 ] && [ "$(n '^upload$')" = 2 ] && [ "$(n '^tfr site apply')" = 2 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
run VERIFY_RC=1 DBRESTORE_RC=1
ok "control: a failed data restore with no other hold records its own: the hold record apply (rc $RC)" "$([ "$RC" = 3 ] && [ "$(n '^tfr site apply')" = 3 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
held() { [ "$RC" = 3 ] && [ "$(n '^tfr site apply')" = 1 ] && [ "$(says 'update STOPPED before the hold record apply')" = 1 ] && [ "$(says 'is NOT in the record of the site')" = 1 ] && [ "$(says 'the hold is recorded')" = 0 ] && echo 1 || echo 0; }
run VERIFY_RC=1 DBRESTORE_RC=1 HOLD_ON=dbrestore
ok "a hold set during a failed data restore is not replaced: no hold record apply, exit 3 (rc $RC)" "$(held)"
ok "...both keys are named as two" "$(says 'TWO recovery keys: other-snap')"
ok "...both keys are printed" "$([ "$(n "^print_restore_help shop .* other-snap")" -ge 1 ] && [ "$(says 'bkt/_snapshots/')" = 1 ] && [ "$(says 'site restore shop snap')" = 0 ] && [ "$(says 'site restore shop other-snap ')" = 1 ] && echo 1 || echo 0)"
run VERIFY_RC=1 DBRESTORE_RC=1 HOLD_ON=rbupload HOLD_IN=unread
ok "the hold cannot be read after a failed data restore: no hold record apply (rc $RC)" "$(held)"
run KIND_T=a
ok "control: a kind a update with no hold uploads once, with two applies (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && [ "$(n '^tfr site apply')" = 2 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
run KIND_T=a HOLD_ON=build
ok "a kind a update also stops on a hold set before the upload (rc $RC)" "$(stopped 2 0 0 'before the upload')"

# The apply with the OLD build and an EMPTY config hash, before the upload (#5089 review).
ent() { echo "$(cat "$d/ebuild")/$(cat "$d/ehash")"; }
Z=0000000000000000000000000000000000000000000000000000000000000000

restored() { [ "$RC" = "$1" ] && [ "$(n '^snapshot dbrestore')" = "$2" ] && [ "$(n '^tfr site apply')" = "$3" ] && echo 1 || echo 0; }
both() { echo "$(cat "$d/map")/$(cat "$d/state")"; }
# cmds: the key of each printed "restore it" command, in order; "none" for a command with no key.
cmds() { printf '%s\n' "$OUT" | sed -n 's/^  restore it:  deploy\/wfp\/site restore shop *\([^ (]*\).*/\1/p' | sed 's/^$/none/' | paste -sd' ' -; }
# runs <what> <key>: run the printed command for <key> on the site as it was left. It restores that snapshot and clears the hold.
runs() {
  local k=$2
  NEXT=1 run CMD=restore_one KEY="$k"
  ok "$1: the printed command restores $k and clears the hold (rc $RC)" "$([ "$(restored 0 1 "$(n '^tfr site apply')")" = 1 ] && [ "$(n "^snapshot dbrestore $k\$")" = 1 ] && [ "$(both)" = / ] && echo 1 || echo 0)"
}

# #5158: an update starts only when the site map and the state both hold nothing.
held_start() { [ "$RC" = 2 ] && [ "$(n '^upload$')" = 0 ] && [ "$(n '^tfr site apply')" = 0 ] && [ "$(says 'update REFUSED: a data restore failed')" = 1 ] && [ "$(n "^print_restore_help shop .* $1")" = 1 ] && echo 1 || echo 0; }
for k in b-dosql a; do
  START_STATE=kept run KIND_T=$k
  ok "kind $k: a hold that is only in the state refuses the update at the start (rc $RC)" "$([ "$(held_start kept)" = 1 ] && [ "$(says 'site map none, Terraform state kept')" = 1 ] && echo 1 || echo 0)"
done
START_MAP=kept run
ok "a hold that is only in the map refuses the update at the start (rc $RC)" "$([ "$(held_start kept)" = 1 ] && [ "$(says 'site map kept, Terraform state none')" = 1 ] && echo 1 || echo 0)"
START_MAP=one START_STATE=two run
ok "two different holds refuse the update at the start, with both named (rc $RC)" "$([ "$(held_start one)" = 1 ] && [ "$(says 'site map one, Terraform state two')" = 1 ] && echo 1 || echo 0)"
for k in one two; do
  START_MAP=one START_STATE=two run
  ok "two different holds: each gets a command with its key (rc $RC)" "$([ "$(cmds)" = 'one two' ] && echo 1 || echo 0)"
  runs "two holds at the start" "$k"
done
for k in other-snap third-snap; do
  run HOLD_ON=build HOLD_IN=both
  ok "two different holds set during the update: each gets a command with its key (rc $RC)" "$([ "$RC" = 2 ] && [ "$(cmds)" = 'other-snap third-snap' ] && echo 1 || echo 0)"
  runs "two holds during the update" "$k"
done
START_MAP=kept START_STATE=kept run
ok "control: the same hold in both places refuses, with no line on a difference (rc $RC)" "$([ "$(held_start kept)" = 1 ] && [ "$(says 'do not agree')" = 0 ] && echo 1 || echo 0)"

# #5144 and #5158: site restore. No update ran before these.
run CMD=restore_one KEY=snap1 DBRESTORE_RC=1
ok "#5144: a failed restore of a site with no hold records its key, read back (rc $RC)" "$([ "$(restored 1 1 1)" = 1 ] && [ "$(both)" = snap1/snap1 ] && [ "$(ent)" = build-A/hash-A ] && [ "$(says 'the hold is recorded (data_hold=snap1, read back)')" = 1 ] && [ "$(says 'the hold stays')" = 0 ] && [ "$(cmds)" = snap1 ] && echo 1 || echo 0)"
NEXT=1 run
ok "...then site update is refused (rc $RC)" "$(held_start snap1)"
NEXT=1 run CMD=restore_one
ok "...and site restore with no key restores it and clears both (rc $RC)" "$([ "$(restored 0 1 1)" = 1 ] && [ "$(both)" = / ] && echo 1 || echo 0)"
for rc in 4 5; do
  run CMD=restore_one KEY=snap1 DBRESTORE_RC=$rc
  ok "a restore that sent nothing (exit $rc) sets no hold and names none (rc $RC)" "$([ "$(restored 1 1 0)" = 1 ] && [ "$(both)" = / ] && [ "$(says 'hold stays')" = 0 ] && [ "$(says data_hold)" = 0 ] && echo 1 || echo 0)"
done
run CMD=restore_one KEY=snap1 DBRESTORE_RC=1 APPLY_FAIL=1 APPLY_FAIL_KEEPS=1
ok "#5144: the printed command names the key when the record apply fails (rc $RC)" "$([ "$(cmds)" = snap1 ] && echo 1 || echo 0)"
ok "#5144: the hold record apply fails: it says that the hold is not confirmed, never that one stays (rc $RC)" "$([ "$(restored 1 1 1)" = 1 ] && [ "$(says 'NOT confirmed')" = 1 ] && [ "$(says 'hold is recorded')" = 0 ] && [ "$(says 'hold stays')" = 0 ] && echo 1 || echo 0)"
runs "the record apply failed" snap1
run CMD=restore_one KEY=snap1 DBRESTORE_RC=1 MAP_KEPT=1
ok "#5144: the record apply succeeds and the map write is lost: the hold is not confirmed (rc $RC)" "$([ "$(restored 1 1 1)" = 1 ] && [ "$(says 'NOT confirmed')" = 1 ] && [ "$(says 'hold is recorded')" = 0 ] && [ "$(cmds)" = snap1 ] && echo 1 || echo 0)"
run CMD=restore_one KEY=snap1 DBRESTORE_RC=1 HOLD_ON=dbrestore
ok "#5144: a hold set during the failed restore is not replaced (rc $RC)" "$([ "$(restored 1 1 0)" = 1 ] && [ "$(cat "$d/map")" = other-snap ] && [ "$(says 'it was not replaced (site map other-snap')" = 1 ] && echo 1 || echo 0)"
ok "#5144: ...and both keys get a command (rc $RC)" "$([ "$(cmds)" = 'snap1 other-snap' ] && [ "$(says 'two keys')" = 1 ] && echo 1 || echo 0)"
runs "another hold during the restore" snap1
run CMD=restore_one KEY=snap1 DBRESTORE_RC=1 HOLD_ON=dbrestore HOLD_IN=state
ok "#5144: a hold set only in the state during the failed restore is not replaced (rc $RC)" "$([ "$(restored 1 1 0)" = 1 ] && [ "$(says 'it was not replaced (site map none, Terraform state other-snap')" = 1 ] && [ "$(cmds)" = 'snap1 other-snap' ] && echo 1 || echo 0)"
runs "another hold in the state" other-snap
START_MAP=kept START_STATE=kept run CMD=restore_one MAP_KEPT=1
ok "#5158: the map still holds after the clear apply: not done (rc $RC)" "$([ "$(restored 1 1 1)" = 1 ] && [ "$(both)" = kept/ ] && [ "$(says 'could not be verified as cleared')" = 1 ] && [ "$(says 'restore shop: done')" = 0 ] && echo 1 || echo 0)"
START_STATE=kept run CMD=restore_one
ok "#5158: a hold only in the state: restore with no key restores it and clears both (rc $RC)" "$([ "$(restored 0 1 1)" = 1 ] && [ "$(says '_snapshots/kept ')" = 1 ] && [ "$(both)" = / ] && [ "$(says 'the hold is cleared (read back)')" = 1 ] && echo 1 || echo 0)"
START_STATE=kept run CMD=restore_one KEY=snap1
ok "#5158: ...and with another key it clears the state hold too (rc $RC)" "$([ "$(restored 0 1 1)" = 1 ] && [ "$(both)" = / ] && echo 1 || echo 0)"
START_STATE=kept run CMD=restore_one KEY=snap1 DBRESTORE_RC=1
ok "#5158: a failed restore keeps a state-only hold, and says which (rc $RC)" "$([ "$(restored 1 1 0)" = 1 ] && [ "$(both)" = /kept ] && [ "$(says 'the hold stays (data_hold=kept)')" = 1 ] && echo 1 || echo 0)"
START_MAP=one START_STATE=two run CMD=restore_one
ok "#5158: two different holds and no key: refused, both named, nothing sent (rc $RC)" "$([ "$(restored 2 0 0)" = 1 ] && [ "$(says 'site map one, Terraform state two')" = 1 ] && [ "$(says 'Nothing was changed')" = 1 ] && echo 1 || echo 0)"
START_MAP=one START_STATE=two run CMD=restore_one KEY=two
ok "...with a key, it restores that one and clears both (rc $RC)" "$([ "$(restored 0 1 1)" = 1 ] && [ "$(both)" = / ] && echo 1 || echo 0)"
START_MAP=kept START_STATE=kept run CMD=restore_one STATE_KEPT=1
ok "#5158: the state still holds after the clear apply: not done (rc $RC)" "$([ "$RC" = 1 ] && [ "$(says 'could not be verified as cleared')" = 1 ] && [ "$(says 'restore shop: done')" = 0 ] && echo 1 || echo 0)"
START_STATE=kept run CMD=restore_one SREAD_FAIL=after
ok "#5158: a state-only hold, and the state read fails after the clear: not done (rc $RC)" "$([ "$(restored 1 1 1)" = 1 ] && [ "$(says 'could not be verified as cleared')" = 1 ] && [ "$(says 'restore shop: done')" = 0 ] && echo 1 || echo 0)"
run CMD=restore_one KEY=snap1 SREAD_FAIL=1
ok "#5158: a state hold that cannot be read: refused, nothing sent (rc $RC)" "$([ "$(restored 2 0 0)" = 1 ] && [ "$(says 'could not read the recovery hold')" = 1 ] && echo 1 || echo 0)"
run SREAD_FAIL=1
ok "...and site update is refused at its start, before a snapshot or a build (rc $RC)" "$([ "$RC" = 2 ] && [ "$(says 'update REFUSED: could not read the site map entry or the recovery hold')" = 1 ] && [ "$(n '^(upload|build|snapshot |tfr site apply)')" = 0 ] && echo 1 || echo 0)"

run CMD=restore_one KEY=snap1 DBRESTORE_RC=1 HOLD_ON=dbrestore HOLD_IN=unread
ok "#5144: the hold cannot be read after the failed restore: none is written, and it says so (rc $RC)" "$([ "$(restored 1 1 0)" = 1 ] && [ "$(says 'none was written')" = 1 ] && echo 1 || echo 0)"

run HOLD_ON=upload
ok "before the upload the entry names the old build with no config hash (rc $RC)" "$([ "$(ent)" = build-A/ ] && echo 1 || echo 0)"
START_HASH= run
ok "an entry with no config hash needs no apply before the upload (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && [ "$(n '^tfr site apply')" = 1 ] && [ "$(ent)" = build-B/hash-B ] && echo 1 || echo 0)"
run APPLY_FAIL=1 APPLY_FAIL_KEEPS=1
ok "that apply fails: nothing is uploaded, exit 1, and it says so (rc $RC)" "$([ "$RC" = 1 ] && [ "$(n '^upload$')" = 0 ] && [ "$(says 'could not be marked before the upload')" = 1 ] && [ "$(says 'nothing was uploaded')" = 1 ] && echo 1 || echo 0)"
run HOLD_ON=apply1
ok "a hold set during that apply: nothing uploaded, exit 2 (rc $RC)" "$(stopped 2 0 1 'before the upload')"

# Two runs. The first leaves build B live (or may have); the second, a plain update from the old tree A, must upload.
again_uploads() { # again_uploads <label> [VAR=value ...]: the second run
  local label=$1; shift
  NEXT=1 run TREE=build-A HASH=hash-A "$@"
  ok "$label: the next plain update from the old tree uploads (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && [ "$(says 'upload build build-A')" = 1 ] && [ "$(ent)" = build-A/hash-A ] && echo 1 || echo 0)"
}
for k in b-dosql a; do
  run KIND_T=$k VERIFY_RC=1 RBFAIL=1; again_uploads "kind $k: verify fails, the rollback upload fails" KIND_T=$k
  run KIND_T=$k VERIFY_RC=1 NO_SAVE=1; again_uploads "kind $k: verify fails, no saved artifact" KIND_T=$k
  run KIND_T=$k VERIFY_RC=4; again_uploads "kind $k: verify incomplete (exit 4)" KIND_T=$k
  # A settings change only: the build id is that of the entry, so only the hash can tell.
  run KIND_T=$k VERIFY_RC=4 TREE=build-A HASH=hash-new; again_uploads "kind $k: a settings change only, exit 4" KIND_T=$k
  run KIND_T=$k HOLD_ON=upload; : > "$d/map"; again_uploads "kind $k: a stop between the upload and the record apply" KIND_T=$k
  run KIND_T=$k KILL=1; again_uploads "kind $k: a kill between the upload and the record apply" KIND_T=$k
done
run DBRESTORE_RC=1 VERIFY_RC=1 RBFAIL=1
ok "a partial restore and a failed rollback upload: the hold record apply keeps the empty hash (rc $RC)" "$([ "$RC" = 3 ] && [ "$(ent)" = build-A/ ] && echo 1 || echo 0)"
NEXT=1 run CMD=restore_one
ok "...site restore clears the hold and writes the empty hash back (rc $RC)" "$([ "$RC" = 0 ] && [ ! -s "$d/map" ] && [ "$(ent)" = build-A/ ] && echo 1 || echo 0)"
again_uploads "...after that restore"

# The record apply writes the new build and hash, and exits non-zero (#5089 recheck). The run rolls back. The second run is
# from the NEW tree: it must upload, or a message of the first run must name the command that does.
new_uploads() { # new_uploads <label> [VAR=value ...]
  local label=$1; shift
  NEXT=1 run TREE=build-B HASH=hash-B "$@"
  ok "$label: the next plain update from the new tree uploads (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && [ "$(says 'upload build build-B')" = 1 ] && [ "$(ent)" = build-B/hash-B ] && echo 1 || echo 0)"
}
for k in b-dosql a; do
  run KIND_T=$k APPLY_FAIL=2 RBREC_LOST=1
  ok "kind $k: record apply fails, rollback record apply fails: the text is true (rc $RC)" "$([ "$(says 'may keep no config hash')" = 1 ] && [ "$(ent)" = build-A/ ] && echo 1 || echo 0)"
  new_uploads "kind $k: record apply and rollback record apply fail" KIND_T=$k
  run KIND_T=$k APPLY_FAIL=2 HOLD_ON=rbupload; : > "$d/map"
  new_uploads "kind $k: record apply fails, hold before the rollback record apply" KIND_T=$k
  run KIND_T=$k APPLY_FAIL=2 MARK2_LOST=1
  ok "kind $k: the second mark fails: the rollback still runs and the command is named (rc $RC)" "$([ "$(n '^upload$')" = 2 ] && [ "$(says 'could NOT be marked again')" = 1 ] && [ "$(says 'FORCE_UPLOAD=1 deploy/wfp/site update shop')" = 1 ] && echo 1 || echo 0)"
  new_uploads "kind $k: record apply and second mark fail" KIND_T=$k
  run KIND_T=$k APPLY_FAIL=2 MARK2_LOST=1 RBREC_LOST=1
  ok "kind $k: second mark and rollback record apply fail: no claim that the next update uploads (rc $RC)" "$([ "$(says 'it can name build build-B while the old code runs. From the tree that you want live, run: FORCE_UPLOAD=1')" = 1 ] && [ "$(says 'keeps no config hash')$(says 'may keep no config hash')" = 00 ] && echo 1 || echo 0)"
  run KIND_T=$k APPLY_FAIL=2 MARK2_LOST=1 HOLD_ON=rbupload
  ok "kind $k: second mark fails, then a hold: the stop names the new build and the command (rc $RC)" "$([ "$(says 'the site map entry can name build build-B. From the tree that you want live, run: FORCE_UPLOAD=1')" = 1 ] && [ "$(says 'keeps no config hash')" = 0 ] && echo 1 || echo 0)"
done

# What the stops say.
run APPLY_FAIL=2 HOLD_ON=apply2
ok "verified but not recorded: the rollback stop does not say NOT verified (rc $RC)" "$([ "$(says 'build-B is live and verified but not recorded')" = 1 ] && [ "$(says 'NOT verified')" = 0 ] && echo 1 || echo 0)"
run VERIFY_RC=1 HOLD_ON=dbrestore
ok "a stop after the data restore says that the new code runs on the old data (rc $RC)" "$([ "$(says 'The data was restored from the snapshot.')" = 1 ] && [ "$(says 'the new code now runs on the data from before the update')" = 1 ] && echo 1 || echo 0)"
run VERIFY_RC=1 RBFAIL=1
ok "a failed rollback upload names the command for the old tree (rc $RC)" "$(says 'From the tree of build build-A, run: FORCE_UPLOAD=1 deploy/wfp/site update shop')"
run VERIFY_RC=1 NO_SAVE=1
ok "...and so does a rollback with no saved artifact (rc $RC)" "$(says 'From the tree of build build-A, run: FORCE_UPLOAD=1 deploy/wfp/site update shop')"
ok "the start line says the recorded build" "$(says 'the recorded build is build-A')"

# Kind a: the stops after the upload, and the help, which must not name the commands that refuse kind a.
run KIND_T=a HOLD_ON=upload
ok "kind a: a hold before the record apply stops it (rc $RC)" "$(stopped 1 1 1 'before the record apply')"
run KIND_T=a VERIFY_RC=1 HOLD_ON=verify
ok "kind a: a hold before the rollback stops it (rc $RC)" "$(stopped 1 1 1 'before the rollback:')"
run KIND_T=a VERIFY_RC=1 HOLD_ON=rbupload
ok "kind a: a hold before the rollback record apply stops it (rc $RC)" "$([ "$(n '^upload$')" = 2 ] && [ "$(n '^tfr site apply')" = 1 ] && [ "$(says 'update STOPPED before the rollback record apply')" = 1 ] && [ "$RC" != 0 ] && echo 1 || echo 0)"
help=$(bash -c "$(awk '/^print_restore_help\(\)/,/^}/' "$WFP/lib.sh"); SITE_KIND=a print_restore_help shop https://h bkt k" 2>&1)
ok "kind a: the printed help names only the apply that clears the hold" "$(printf '%s' "$help" | grep -qF -- '-var data_hold=' && ! printf '%s' "$help" | grep -qE 'site restore|dbrestore' && echo 1 || echo 0)"

# #5215: with BUILD=0 the staged build id says whether the run has content, not the content inputs of the run.
S=build-S-c1a2b3c4d
for k in b-dosql a; do
  STAGED=$S run KIND_T=$k BUILD=0 VERIFY_RC=4
  ok "kind $k #5215 A: a staged content build with no content input is marked before its upload (rc $RC)" "$([ "$RC" = 4 ] && [ "$(cat "$d/live")" = "$S" ] && [ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"
  NEXT=1 run KIND_T=$k TREE=build-A HASH=hash-A
  ok "kind $k #5215 A: ...the next plain update is refused (rc $RC)" "$([ "$RC" = 2 ] && [ "$(n '^upload$')" = 0 ] && [ "$(says 'was STARTED by an earlier update and not verified')" = 1 ] && echo 1 || echo 0)"
  STAGED=$S NEXT=1 run KIND_T=$k BUILD=0
  ok "kind $k #5215 A: ...and the same BUILD=0 command goes on (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && [ "$(cat "$d/live")" = "$S" ] && echo 1 || echo 0)"
  START_BUILD=$S STAGED=build-P run KIND_T=$k BUILD=0 PLUGINS=x
  ok "kind $k #5215 B: recorded content inputs and a staged plain build over a content build: refused (rc $RC)" "$([ "$RC" = 2 ] && [ "$(n '^upload$')" = 0 ] && [ "$(n '^tfr site apply')" = 0 ] && [ "$(says "the recorded build $S was made with content inputs")" = 1 ] && [ "$(says 'BUILD=0: the staged build decides')" = 1 ] && echo 1 || echo 0)"
  START_BUILD=$S STAGED=build-P run KIND_T=$k BUILD=0 PLUGINS=x ALLOW_PLAIN_BUILD=1
  ok "kind $k #5215 B: ...ALLOW_PLAIN_BUILD=1 keeps its meaning (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && echo 1 || echo 0)"
  # The WooCommerce half: with BUILD=0 only the staged OPcache proves priming, not WOO_ACTIVE (#5225).
  STAGED=build-P run KIND_T=$k BUILD=0 STORE=200 WOO_ACTIVE=1
  ok "kind $k #5215 C: a live store, WOO_ACTIVE=1 and a staged plain build: refused (rc $RC)" "$([ "$RC" = 2 ] && [ "$(n '^upload$')" = 0 ] && [ "$(n '^tfr site apply')" = 0 ] && [ "$(says 'WooCommerce is active on the live site')" = 1 ] && [ "$(says 'holds 0 WooCommerce files (floor 500)')" = 1 ] && echo 1 || echo 0)"
  STAGED=build-P STAGED_WOO=600 run KIND_T=$k BUILD=0 STORE=200
  ok "kind $k #5215 C: a live store and a staged primed build with WOO_ACTIVE unset goes on (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && echo 1 || echo 0)"
  STAGED=build-P run KIND_T=$k BUILD=0 STORE=000 WOO_ACTIVE=1
  ok "kind $k #5215 C: no Store API answer, WOO_ACTIVE=1 and a staged plain build: refused (rc $RC)" "$([ "$RC" = 2 ] && [ "$(n '^upload$')" = 0 ] && [ "$(says 'WOO_ACTIVE=1 says that the site is a store')" = 1 ] && echo 1 || echo 0)"
  # The entry has no hash and a plain recorded id, and the site reports a content build: only the live id can tell.
  START_HASH= START_LIVE=$S run KIND_T=$k
  ok "kind $k: the live build id alone refuses a plain update (rc $RC)" "$([ "$RC" = 2 ] && [ "$(n '^upload$')" = 0 ] && [ "$(says "the live build $S was made with content inputs")" = 1 ] && echo 1 || echo 0)"
done

# The build that the live site reports (#5089): an update that stopped after its upload leaves a newer build live than the
# entry records. A plain update must not put stock WordPress over it.
C=build-B-c1a2b3c4d
refused() { [ "$RC" = 2 ] && [ "$(n '^upload$')" = 0 ] && [ "$(n '^tfr site apply')" = 0 ] && [ "$(says "$1")" = 1 ] && [ "$(says 'nothing was changed')" = 1 ] && echo 1 || echo 0; }
passed() { [ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && echo 1 || echo 0; }
for k in b-dosql a; do
  run KIND_T=$k PLUGINS=x TREE=$C VERIFY_RC=4
  ok "kind $k: a content update stops with exit 4 (rc $RC)" "$([ "$RC" = 4 ] && [ "$(cat "$d/live")" = "$C" ] && [ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"
  NEXT=1 run KIND_T=$k TREE=build-A HASH=hash-A
  ok "kind $k: ...the next plain update is refused (rc $RC)" "$(refused 'was STARTED by an earlier update and not verified. It may not have arrived')"
  NEXT=1 run KIND_T=$k PLUGINS=x TREE=$C
  ok "kind $k: ...and the same content inputs pass (rc $RC)" "$(passed)"
  run KIND_T=$k PLUGINS=x TREE=$C VERIFY_RC=4; NEXT=1 run KIND_T=$k TREE=build-A HASH=hash-A ALLOW_PLAIN_BUILD=1
  ok "kind $k: ALLOW_PLAIN_BUILD=1 lets a plain build over it (rc $RC)" "$(passed)"
  run KIND_T=$k PLUGINS=x TREE=$C VERIFY_RC=4; NEXT=1 run KIND_T=$k TREE=build-A HASH=hash-A LIVE_UNREAD=1
  ok "kind $k: live id not readable, no recorded hash: a plain build is refused (rc $RC)" "$(refused 'was STARTED by an earlier update and not verified. It may not have arrived')"
  NEXT=1 run KIND_T=$k PLUGINS=x TREE=$C LIVE_UNREAD=1
  ok "kind $k: ...a run with content inputs is not refused by this (rc $RC)" "$(passed)"
  START_HASH= run KIND_T=$k LIVE_UNREAD=1
  ok "kind $k: live id not readable and no recorded hash, no mark: a plain build is refused (rc $RC)" "$(refused 'could not be read, and the site map entry has no config hash')"
  run KIND_T=$k LIVE_UNREAD=1
  ok "kind $k: live id not readable with a recorded hash: as before (rc $RC)" "$(passed)"
  run KIND_T=$k
  ok "kind $k: an update of a normal site is unchanged: the live id is read and plain (rc $RC)" "$([ "$(passed)" = 1 ] && [ "$(says 'the live site reports build build-A;')" = 1 ] && echo 1 || echo 0)"
done

# The mark (#5089): a content update stopped in the verify wait, while the site still answers with the old build. The live id
# and the recorded id are both plain, so only the mark can refuse the next plain update.
# stale: the upload ran, and the site still reports build-A.
for k in b-dosql a; do
  run KIND_T=$k PLUGINS=x TREE=$C KILL=1 STALE=1
  ok "kind $k: a content update stopped in the verify wait leaves the mark" "$([ "$(ent)" = "build-A/$Z" ] && [ "$(n '^upload$')" = 1 ] && echo 1 || echo 0)"
  NEXT=1 run KIND_T=$k TREE=build-A HASH=hash-A
  ok "kind $k: ...a plain update is refused while the site still reports the old build (rc $RC)" "$([ "$(refused 'was STARTED by an earlier update and not verified. It may not have arrived')" = 1 ] && [ "$(says 'ALLOW_PLAIN_BUILD=1')" = 1 ] && echo 1 || echo 0)"
  ok "kind $k: ...and the mark stays" "$([ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"
  NEXT=1 run KIND_T=$k PLUGINS=x TREE=$C VERIFY_RC=4
  ok "kind $k: ...the same inputs pass, and a run that does not verify keeps the mark (rc $RC)" "$([ "$RC" = 4 ] && [ "$(n '^upload$')" = 1 ] && [ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"
  NEXT=1 run KIND_T=$k TREE=build-A HASH=hash-A ALLOW_PLAIN_BUILD=1 VERIFY_RC=4
  ok "kind $k: ...ALLOW_PLAIN_BUILD=1 passes, and it does not drop the mark before a verified record (rc $RC)" "$([ "$RC" = 4 ] && [ "$(n '^upload$')" = 1 ] && [ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"
  NEXT=1 run KIND_T=$k PLUGINS=x TREE=$C
  ok "kind $k: ...a verified record takes the mark away (rc $RC)" "$([ "$RC" = 0 ] && [ "$(ent)" = "$C/hash-B" ] && echo 1 || echo 0)"
  run KIND_T=$k TREE=build-B KILL=1 STALE=1
  NEXT=1 run KIND_T=$k
  ok "kind $k: a stopped plain update does not lock out the next plain update (rc $RC)" "$([ "$(passed)" = 1 ] && [ "$(ent)" = build-B/hash-B ] && echo 1 || echo 0)"
  START_HASH= run KIND_T=$k
  ok "kind $k: an old entry that never had a hash, with a plain live id, passes (rc $RC)" "$(passed)"
  START_HASH= run KIND_T=$k PLUGINS=x TREE=$C KILL=1
  ok "kind $k: a content update marks an entry with no hash too" "$([ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"
  run KIND_T=$k PLUGINS=x TREE=$C HOME_CODE=500
  ok "kind $k: a verified rollback record takes the mark away (rc $RC)" "$([ "$(n '^upload$')" = 2 ] && [ "$(ent)" = build-A/hash-A ] && echo 1 || echo 0)"
  START_HASH=$Z run KIND_T=$k PLUGINS=x TREE=$C HOME_CODE=500
  ok "kind $k: the rollback of a run that started marked keeps the mark (rc $RC)" "$([ "$(n '^upload$')" = 2 ] && [ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"
  run KIND_T=$k PLUGINS=x TREE=$C APPLY_FAIL=2 RBFAIL=1
  ok "kind $k: the second mark is the mark again (record apply fails, rollback upload fails)" "$([ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"
done

START_HASH=$Z run PLUGINS=x TREE=$C VERIFY_RC=1 DBRESTORE_RC=1
ok "the hold record of a failed data restore keeps the mark (rc $RC)" "$([ "$(says 'the hold is recorded')" = 1 ] && [ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"
NEXT=1 run CMD=restore_one
ok "...and site restore, which clears the hold, keeps it (rc $RC)" "$([ "$RC" = 0 ] && [ "$(says 'the hold is cleared')" = 1 ] && [ "$(ent)" = "build-A/$Z" ] && echo 1 || echo 0)"

# No config hashes to the mark (config_hash.py, run here), so a marked entry never gives "nothing to do", for the recorded build too.
printf 'name = "site-shop"\n' > "$T/c.toml"; printf '{"SPIKE_TOKEN":"x"}' > "$T/s.json"
real=$(python3 -I "$WFP/config_hash.py" "$T/c.toml" "$T/s.json")
ok "config_hash.py gives a hash that is not the mark" "$([[ "$real" =~ ^[0-9a-f]{64}$ ]] && [ "$real" != "$Z" ] && echo 1 || echo 0)"
for k in b-dosql a; do
  for how in PLUGINS=x ALLOW_PLAIN_BUILD=1; do
    START_HASH=$Z run KIND_T=$k "$how" TREE=build-A HASH="$real"
    ok "kind $k, $how: a marked entry with the recorded build uploads, never nothing to do (rc $RC)" "$([ "$(n '^upload$')" = 1 ] && [ "$(says 'nothing to do')" = 0 ] && [ "$(says 'a content upload was started and not verified')" = 1 ] && [ "$(says "$Z")" = 0 ] && echo 1 || echo 0)"
  done
done
START_HASH=$real run TREE=build-A HASH="$real"
ok "control: the same run with that hash recorded is nothing to do (rc $RC)" "$([ "$(n '^upload$')" = 0 ] && [ "$(says 'nothing to do')" = 1 ] && echo 1 || echo 0)"

# The log readers of the plugin job (tests/plugins/pc1202-s2) on lines that THIS site printed: a failed rollback record and a
# stop on the hold are faults of the run, never a plugin result.
JOB=$WFP/../../tests/plugins/pc1202-s2/pc1202-s2-job.sh
eval "$(awk '/^# BEGIN deployfail/,/^# END deployfail/;/^# BEGIN edgeunmeasured/,/^# END edgeunmeasured/' "$JOB")"
dfo() { printf '%s\n' "$1" > "$T/log"; deploy_failed_ok "$T/log" && echo 0 || echo 1; }
dg() { printf '%s\n' "$1" > "$T/log"; deploy_edge_unmeasured_ok "$T/log" && echo 0 || echo 1; }
run HOME_CODE=500; clean=$OUT
ok "control: the log of a clean rollback is a plugin result" "$([ "$(dfo "$clean")" = 0 ] && echo 1 || echo 0)"
edge='site shop: upload build X (was Y); reason: build changed
site shop: updated Y -> X
  worker build X live after 1 s
PASS  operator GET /: 200
FAIL  guest GET /: second answer is not a HIT
site check: FAILED (1)'
ok "control: the edge-cache log passes" "$([ "$(dg "$edge")" = 0 ] && echo 1 || echo 0)"
reader_stops() { # reader_stops <label> <words> [VAR=value ...]: the line of that run that holds <words> stops both readers
  local label=$1 words=$2 line; shift 2
  run "$@"; line=$(printf '%s\n' "$OUT" | grep -F -- "$words" | head -1)
  ok "$label: both log readers stop on the real line" "$([ -n "$line" ] && [ "$(dfo "$clean
$line")" = 1 ] && [ "$(dg "$edge
$line")" = 1 ] && echo 1 || echo 0)"
}
reader_stops "rollback record apply failed" 'the rollback record apply failed' HOME_CODE=500 RBREC_LOST=1
reader_stops "rollback record apply failed after a failed record" 'the rollback record apply failed' APPLY_FAIL=2 MARK2_LOST=1 RBREC_LOST=1
reader_stops "a hold before the rollback record apply" 'update STOPPED before the rollback record apply' HOME_CODE=500 HOLD_ON=rbupload
for k in b-dosql a; do
  reader_stops "kind $k: the old build does not come back" 'did not return to' KIND_T=$k VERIFY_RC=1
  reader_stops "kind $k: no saved build" 'no saved build artifact' KIND_T=$k VERIFY_RC=1 NO_SAVE=1
done
reader_stops "the saved build is another build" 'is not this site' VERIFY_RC=1 MISMATCH=1
run HOME_CODE=500 HOLD_ON=rbupload
ok "...and the whole log of that run is not a plugin result" "$([ "$(dfo "$OUT")" = 1 ] && echo 1 || echo 0)"
echo "$fails failing check(s)"
exit "$fails"
