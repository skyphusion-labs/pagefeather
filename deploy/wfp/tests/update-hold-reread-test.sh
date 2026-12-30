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
  case "${HOLD_IN:-map}" in map) echo other-snap > "$D/map" ;; state) echo other-snap > "$D/state" ;; unread) : > "$D/unread" ;; esac
}
__stub() {
  echo "$*" >> "$CALLS"
  case "$1" in
    site_vars) REC_HOST=h.example.test; REC_CD=""; REC_KIND=${KIND_T:-b-dosql}; REC_HD_ID=""; REC_VARS=(-var "data_hold=$(cat "$D/state")"); return 0 ;;
    tfr) case "$*" in
        "tfr site output -raw spike_token") echo tok ;;
        "tfr site output -raw r2_endpoint") echo ep ;;
        "tfr site output -raw snapshot_token") [ -z "${NO_TOKEN:-}" ] || grep -q '^tfr site apply' "$CALLS" ;;
        "tfr site apply "*) # an apply writes the data_hold it is given to the state and the map, as the entry resource does
          local a h=""; for a in "$@"; do case "$a" in data_hold=*) h=${a#data_hold=} ;; esac; done
          printf '%s' "$h" > "$D/state"; printf '%s' "$h" > "$D/map"; [ "${APPLY_FAIL:-}" != 1 ] || { [ -e "$D/applied" ] || { : > "$D/applied"; return 1; }; } ;;
      esac; return ;;
    entry_data_hold) [ ! -e "$D/unread" ] || return 1; cat "$D/map" ;;
    site_read) [ ! -e "$D/unread" ] || return 1; cat "$D/state" ;;
    entry_build) echo old-build ;;
    entry_config_hash) echo h0 ;;
    config_hash) echo h1 ;;
    update_upload_reasons) echo "build id differs" ;;
    woo_active_for_build) echo 0 ;;
    store_api_code) echo 200 ;;
    media_bucket) echo bkt ;;
    save_rollback_tree) echo old-build ;;
    rollback_deploy_dir|search_on) return 1 ;;
    wait_build) ev verify; return "${VERIFY_RC:-0}" ;;
    build_dosql|build_a) ev build; mkdir -p "$APP/build"; echo 'export default "new-build";' > "$APP/build/build-id.js"; return 0 ;;
    *) return 0 ;;
  esac
}
curl() { echo 200; }
H
for n in $(grep -hoE '^[a-z_0-9]+\(\)' "$WFP/lib.sh" "$WFP/kind-a.sh" "$WFP/../lib/remote-packs.sh" "$WFP/../lib/provider.sh" "$SITE" | tr -d '()' | sort -u); do
  case "$n" in update_one_inner|update_hold_same) continue ;; esac
  printf '%s() { __stub %s "$@"; }\n' "$n" "$n"
done
awk '/^update_hold_same\(\)/,/^}/' "$SITE"
printf '%s\n' "$body"
} > "$T/h.sh"
cat > "$T/snapshot.py" <<'PY'
import os, sys
d = os.environ["D"]
with open(os.environ["CALLS"], "a") as f:
    f.write("snapshot %s\n" % sys.argv[1])
if sys.argv[1] == "dbrestore" and os.environ.get("HOLD_ON") == "dbrestore":
    with open(os.path.join(d, "map"), "w") as f:
        f.write("other-snap\n")
if sys.argv[1] == "dbrestore":
    sys.exit(int(os.environ.get("DBRESTORE_RC", "0")))
PY
# run [VAR=value ...]: one update of site shop. START_STATE is the state hold the run starts with.
run() {
  local d; d=$(mktemp -d "$T/r.XXXXXX"); mkdir -p "$d/app/build" "$d/w"
  : > "$d/map"; : > "$d/calls"; printf '%s' "${START_STATE:-}" > "$d/state"
  # The Worker upload: the first deploy of a run is the new build, the second the rollback.
  cat > "$d/wr" <<'WR'
#!/bin/bash
echo "upload" >> "$CALLS"
n=$(grep -c '^upload$' "$CALLS")
point=upload; [ "$n" = 1 ] || point=rbupload
if [ "${HOLD_ON:-}" = "$point" ]; then
  case "${HOLD_IN:-map}" in map) echo other-snap > "$D/map" ;; state) echo other-snap > "$D/state" ;; unread) : > "$D/unread" ;; esac
fi
WR
  chmod +x "$d/wr"
  env "$@" D="$d" CALLS="$d/calls" APP="$d/app" WR="$d/wr" WDIR="$d/w" WFP="$WFP" NAMESPACE=ns WFP_SNAPSHOT="$T/snapshot.py" \
    bash -c '. "'"$T"'/h.sh"; update_one_inner shop; echo "RC=$?"' > "$d/out" 2>&1
  OUT=$(cat "$d/out"); RC=$(sed -n 's/^RC=//p' "$d/out" | tail -1); CALLS_TXT=$(cat "$d/calls")
  [ -z "${DBG:-}" ] || { echo "--- $*"; cat "$d/out" "$d/calls"; }
}
n() { printf '%s\n' "$CALLS_TXT" | grep -cE -- "$1"; }
says() { printf '%s\n' "$OUT" | grep -qF -- "$1" && echo 1 || echo 0; }
# stopped <rc> <uploads> <applies> <words>
stopped() { [ "$RC" = "$1" ] && [ "$(n '^upload$')" = "$2" ] && [ "$(n '^tfr site apply')" = "$3" ] && [ "$(says "update STOPPED $4")" = 1 ] && echo 1 || echo 0; }

run
ok "control: with no hold the update uploads once and applies once (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && [ "$(n '^tfr site apply')" = 1 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
START_STATE=kept run
ok "control: a hold that is only in the state since the start is carried, as before (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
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
ok "a hold set during the upload: the build is verified, not recorded, no rollback (rc $RC)" "$([ "$(stopped 1 1 0 'before the record apply')" = 1 ] && [ "$(n '^snapshot dbrestore')" = 0 ] && [ "$(n '^wait_build')" = 1 ] && echo 1 || echo 0)"
ok "...and it names the command that uploads again" "$(says 'FORCE_UPLOAD=1 deploy/wfp/site update shop')"
run VERIFY_RC=1 HOLD_ON=verify
ok "a hold before the rollback: no data restore, no re-deploy, no apply (rc $RC)" "$([ "$(stopped 1 1 0 'before the rollback:')" = 1 ] && [ "$(n '^snapshot dbrestore')" = 0 ] && echo 1 || echo 0)"
run VERIFY_RC=1 HOLD_ON=verify HOLD_IN=unread
ok "the hold cannot be read after a build that fails verify: the build is not recorded, so the next update uploads it again (rc $RC)" "$([ "$RC" = 1 ] && [ "$(n '^tfr site apply')" = 0 ] && [ "$(says 'FORCE_UPLOAD=1 deploy/wfp/site update shop')" = 1 ] && echo 1 || echo 0)"
run VERIFY_RC=1 HOLD_ON=dbrestore
ok "a hold before the rollback upload: the old code is not re-deployed, no rollback apply (rc $RC)" "$([ "$(n '^upload$')" = 1 ] && [ "$(n '^tfr site apply')" = 0 ] && [ "$(says 'update STOPPED before the rollback upload')" = 1 ] && [ "$RC" != 0 ] && echo 1 || echo 0)"
run VERIFY_RC=1 HOLD_ON=rbupload
ok "a hold before the rollback record apply: that apply does not run (rc $RC)" "$([ "$(n '^upload$')" = 2 ] && [ "$(n '^tfr site apply')" = 0 ] && [ "$(says 'update STOPPED before the rollback record apply')" = 1 ] && [ "$RC" != 0 ] && echo 1 || echo 0)"
run VERIFY_RC=1
ok "control: a rollback with no hold restores, re-deploys and applies (rc $RC)" "$([ "$(n '^snapshot dbrestore')" = 1 ] && [ "$(n '^upload$')" = 2 ] && [ "$(n '^tfr site apply')" = 1 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
run VERIFY_RC=1 DBRESTORE_RC=1
ok "control: a failed data restore with no other hold records its own: second apply (rc $RC)" "$([ "$RC" = 3 ] && [ "$(n '^tfr site apply')" = 2 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
held() { [ "$RC" = 3 ] && [ "$(n '^tfr site apply')" = 0 ] && [ "$(says 'update STOPPED before the hold record apply')" = 1 ] && [ "$(says 'is NOT recorded')" = 1 ] && [ "$(says 'the hold is recorded')" = 0 ] && echo 1 || echo 0; }
run VERIFY_RC=1 DBRESTORE_RC=1 HOLD_ON=dbrestore
ok "a hold set during a failed data restore is not replaced: no hold record apply, exit 3 (rc $RC)" "$(held)"
ok "...both keys are named as two" "$(says 'TWO recovery keys: other-snap')"
ok "...both keys are printed" "$([ "$(n "^print_restore_help shop .* other-snap")" -ge 1 ] && [ "$(says 'bkt/_snapshots/')" = 1 ] && [ "$(says 'site restore shop ')" = 1 ] && echo 1 || echo 0)"
run VERIFY_RC=1 DBRESTORE_RC=1 HOLD_ON=rbupload HOLD_IN=unread
ok "the hold cannot be read after a failed data restore: no hold record apply (rc $RC)" "$(held)"
# A hold that is only in the state from the start (the map write failed then): this run's own apply writes it to the map.
# That is not a change by someone else, so the rollback and the hold record go on.
START_STATE=kept run APPLY_FAIL=1
ok "a state hold written to the map by this run's apply does not stop the rollback (rc $RC)" "$([ "$(n '^snapshot dbrestore')" = 1 ] && [ "$(n '^upload$')" = 2 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
START_STATE=kept run VERIFY_RC=1 DBRESTORE_RC=1
ok "...nor the record of a failed data restore after the rollback record apply (rc $RC)" "$([ "$RC" = 3 ] && [ "$(says STOPPED)" = 0 ] && [ "$(says 'the hold is recorded')" = 1 ] && echo 1 || echo 0)"
START_STATE=kept run APPLY_FAIL=1 HOLD_ON=dbrestore
ok "...and a hold that another command sets still stops it (rc $RC)" "$([ "$(n '^upload$')" = 1 ] && [ "$(says 'update STOPPED before the rollback upload')" = 1 ] && echo 1 || echo 0)"
run KIND_T=a
ok "control: a kind a update with no hold uploads once and applies once (rc $RC)" "$([ "$RC" = 0 ] && [ "$(n '^upload$')" = 1 ] && [ "$(n '^tfr site apply')" = 1 ] && [ "$(says STOPPED)" = 0 ] && echo 1 || echo 0)"
run KIND_T=a HOLD_ON=build
ok "a kind a update also stops on a hold set before the upload (rc $RC)" "$(stopped 2 0 0 'before the upload')"
echo "$fails failing check(s)"
exit "$fails"
