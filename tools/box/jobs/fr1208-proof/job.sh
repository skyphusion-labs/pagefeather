#!/bin/bash
# fr1208 run 3 (clean-room proof, epic #1914, #1972), PHASE 3 of 3: the TRUSTED JOB. Root, WITH the creds1 file, started by the box only after the untrusted
# phase exited 0, every pfjob process is dead (read back), build-done is marked and /root/creds.env arrived. The box runs it under a time limit
# (box.py, tune job_timeout_s). The second creds (the remove token) come only when this job calls need_creds2.
# Operator step before create: replace __SITE__ (the site AND database name: lower-case letters, digits, dashes) with sed, then read the file back.
# DELETE_DATABASE below is that constant: it is never read from _build/planetscale.json, the site map or any state on the box (TM-FR1208-BOX 5).
# creds.env keys (a fixed list, checked before the file is read): CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID PSCALE_ORG PS_CREATE_TOKEN_ID PS_CREATE_TOKEN
#   (the onboarding service token, create_databases only; the job maps it to PLANETSCALE_SERVICE_TOKEN_ID and PLANETSCALE_SERVICE_TOKEN as onboarding.md names them).
# creds2.env keys (box.py CREDS2_KEYS): PS_REMOVE_TOKEN_ID PS_REMOVE_TOKEN: a DATABASE-LEVEL token only (read_database, read_branch and delete_database on the site database,
#   NO organization delete_databases; measured enough on run 2, TM-FR1208-BOX 22 and 23). The lead mints it when wants-creds2 reads 200. It is read only into the subshell
#   that runs `site remove`; no terraform, node or curl child of any other step holds it.
# Steps, in order; the first failing one stops the job FAILED and its exact (redacted) output is in the results:
#   01 onboarding PlanetScale steps (pscale version, org list, onboard --check, onboard --name, the cloudflare_billed read)
#   02 SITES=none up.sh                       03 KIND=a WOO_ACTIVE=1 ONBOARD_ENV=onboard.env site add
#   04 deploy/doctor --check right after the add     05 doctor --check again after 180 s (epoch seconds, never local time)
#   06 admin login 302, /wp-admin/ 200 Dashboard, plugins.php shows WooCommerce active, Store API 200, /shop/ 200
#   07 need_creds2                            08 site remove (confirmed by name), then pscale database show must read not found
#   09 a second site remove on the account with no Hyperdrive config (#1939), BEFORE down.sh: the namespace is still there, Hyperdrive lists []
#   10 down.sh                                11 list read-backs
# Outputs (BOX_OUTPUTS="out.tgz STOP.txt?"): /root/out stays EMPTY until finalize ships the scanned copy. Terraform state is local to this box, so nothing but the
# remove on this box can remove the site; a failed run leaves it for the laptop: see tools/box/README.md (TM-FR1208-BOX 21).
# NOT RUN yet: the first real run is the proof.
set -euo pipefail
export HOME=/root
DELETE_DATABASE=__SITE__
SITE=$DELETE_DATABASE
[[ $SITE =~ ^[a-z0-9][a-z0-9-]{2,22}$ ]] || { echo "SITE is not a site name (the operator replaces __SITE__)"; exit 9; }
RT=/root; OUT=$RT/out; O=$RT/stage; PFD=$RT/pf; RAW=$RT/job.raw; HOMEJ=/home/pfjob/work
APP=$PFD/runtime
mkdir -p "$OUT" "$O"; chmod 700 "$OUT" "$O"; : > "$RAW"; chmod 600 "$RAW"; : > "$RT/vals.extra"; chmod 600 "$RT/vals.extra"
exec >> "$RAW" 2>&1
log() { echo "$(date -u +%FT%TZ) $*"; }
epoch() { date -u +%s; }   # UTC epoch seconds for every wait: never local time
addval() { [ -n "${1-}" ] || return 0; printf '%s\n' "$1" >> "$RT/vals.extra"; }
FAILED_STEP=""; STEPN=0
step() {  # step <name> <command...>: the output goes to its own step file; a non-zero exit stops the job
  local name=$1 rc=0 t0; shift
  STEPN=$((STEPN + 1)); t0=$(epoch)
  "$@" > "$O/step-$(printf %02d "$STEPN")-$name.log" 2>&1 || rc=$?
  printf '%02d %s rc %s start %s end %s\n' "$STEPN" "$name" "$rc" "$t0" "$(epoch)" >> "$O/steps.txt"
  if [ "$rc" != 0 ]; then FAILED_STEP="$STEPN $name"; log "STEP $STEPN $name FAILED (rc $rc)"; exit 22; fi
  log "step $STEPN $name ok"
}
# pfjob_file <path>: 0 only when <path> is a regular file and no part of it is a link (readlink -f gives back the literal path). pfjob owns
# /home/pfjob/work and could make it, or a directory in it, a link to /root, /proc or /var/lib/cloud; it is dead and locked before root reads (reap), so this holds.
pfjob_file() { [ -f "$1" ] && [ "$(readlink -f -- "$1")" = "$1" ]; }
# ---- finalize: the shape of tests/conformance/box-job.sh and the pc1202 s2 job: mask by value, scan with a control, tar, scan the tar, ship the EXTRACTED copy
finalize() {
  local rc=$? S=$PFD/tests/conformance stop="" vf=$RT/vals.txt x="" f missing_log=""
  local -a missed=()
  trap - EXIT
  set +e; set +o pipefail   # finalize must NEVER end early (#1982): a grep that finds nothing, in a pipe or alone, is not a failure here. Every stage below is checked by name.
  log "finalize start (job rc $rc)"
  cp "$RT/findings-prep.txt" "$O/findings-prep.txt" 2> /dev/null || true
  cp "$RAW" "$O/job.log" || { rm -f "$O/job.log"; missing_log=1; }
  # #2034: the memwatch record (root) and the build's dev.log copy (pfjob's, DATA: regular files only, capped), then memory and dmesg at the end
  # pfjob's side is ONE fixed name, read only when no part of its path is a link (pfjob_file), and staged under its own name, so it can neither point root
  # at another file nor replace a memwatch file (ernst, #2035 F1)
  mkdir -p "$O/diag"; for f in "$RT"/diag/*; do [ -f "$f" ] && [ ! -L "$f" ] && tail -c 2000000 "$f" > "$O/diag/$(basename "$f")"; done
  pfjob_file "$HOMEJ/diag/dev-a.log" && tail -c 2000000 "$HOMEJ/diag/dev-a.log" > "$O/diag/pfjob-dev-a.log"
  { free -m; dmesg 2> /dev/null | tail -n 60; } > "$O/diag/end.txt" 2>&1
  {  # findings.txt: what the docs did not name (TM: each missing prerequisite is a finding). Fixed words and tool names only.
    echo "# findings: prerequisites the run needed that docs/guide/start-here-mysql.md and onboarding.md do not name"
    echo "# a missing tool shows as '<tool>: command not found' in a step file; this file lists each, with the step"
    for f in "$O"/step-*.log; do [ -f "$f" ] || continue; grep -ohE '[A-Za-z0-9._+-]+: command not found' "$f" | sort -u | sed "s|^|FINDING step $(basename "$f" .log): needs |"; done
    cat "$RT/findings-prep.txt" 2> /dev/null | grep '^FINDING\|^limit' || true
    echo "# the job's own steps use python3 -I, curl, tar, awk, sed, grep, date and sleep only (python3 is named by the docs; the rest ship with Ubuntu)"
  } > "$O/findings.txt"
  [ "$rc" = 0 ] || printf 'STOPPED: job rc %s at step %s. The site, its Hyperdrive config and its PlanetScale database may still exist and bill: remove them by name from the laptop (tools/box/README.md).\n' "$rc" "${FAILED_STEP:-before the first step}" > "$O/STOP.txt"
  [ -z "$missing_log" ] || printf 'STOPPED: missing job.log because its copy failed\n' >> "$O/STOP.txt"
  python3 -I "$S/scan.py" gather --out "$vf" --need CLOUDFLARE_API_TOKEN --env CLOUDFLARE_API_TOKEN,PLANETSCALE_SERVICE_TOKEN,PLANETSCALE_SERVICE_TOKEN_ID --env-file "$RT/creds.env" --env-file "$RT/creds2.env" --lines-file "$RT/vals.extra" > "$RT/gather.out" 2>&1 || stop="could not gather the secret values"
  [ -n "$stop" ] || { python3 -I "$S/redact.py" --values-file "$vf" --enforce "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"; }
  [ -n "$stop" ] || { python3 -I "$S/scan.py" check --values-file "$vf" "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed"; }
  [ -n "$stop" ] || { tar -czf "$RT/out.tgz.tmp" -C "$O" . || stop="tar failed"; }
  if [ -z "$stop" ]; then x=$(mktemp -d "$RT/tarcheck.XXXXXX"); tar -xzf "$RT/out.tgz.tmp" -C "$x" && python3 -I "$S/scan.py" scan --values-file "$vf" "$x" >> "$O/finalize.log" 2>&1 || stop="the scan of the tar contents failed"; fi
  if [ -n "$stop" ]; then find "$O" -mindepth 1 -delete; find "$OUT" -mindepth 1 -delete; rm -f "$RT/out.tgz.tmp"; [ -z "$x" ] || rm -rf "$x"; printf 'STOPPED: %s\n' "$stop" > "$OUT/STOP.txt"; exit $(( rc > 20 ? rc : 20 )); fi
  for f in "$x"/*; do
    if [ -f "$f" ] && [ ! -L "$f" ] && ! mv "$f" "$OUT/"; then
      missed+=("${f##*/}")
    fi
  done
  for f in "${missed[@]}"; do printf 'STOPPED: could not move %s into the output\n' "$f" >> "$OUT/STOP.txt"; done
  rm -rf "$x"; find "$O" -mindepth 1 -delete
  if ! mv "$RT/out.tgz.tmp" "$OUT/out.tgz"; then printf 'STOPPED: the final move of out.tgz failed\n' >> "$OUT/STOP.txt"; rm -f "$RT/out.tgz.tmp"; exit $(( rc > 20 ? rc : 20 )); fi
  log "finalize ok"; exit "$rc"
}
trap finalize EXIT
# ---- the creds: key names first, then the file is sourced
creds_keys_ok() {  # creds_keys_ok <file> <names>: 0, or 1 with the reason on stdout (a line NUMBER, never a value)
  local f=$1 want=$2 line k v n=0 seen=" "
  [ -r "$f" ] || { echo "creds.env cannot be read"; return 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1)); [ -n "$line" ] || continue
    [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || { echo "creds.env line $n is not KEY=value"; return 1; }
    k=${BASH_REMATCH[1]}; v=${BASH_REMATCH[2]}
    case " $want " in *" $k "*) ;; *) echo "creds.env line $n has a key that is not in the fixed list"; return 1 ;; esac
    case $seen in *" $k "*) echo "creds.env names the key $k twice"; return 1 ;; esac
    seen="$seen$k "
    [[ $v =~ ^[A-Za-z0-9_.:@+/=-]*$ ]] || { echo "creds.env: the value of $k has a character outside A-Za-z0-9_.:@+/=-"; return 1; }
  done < "$f"
  for k in $want; do case $seen in *" $k "*) ;; *) echo "creds.env lacks the key $k"; return 1 ;; esac; done
}
ckmsg=$(creds_keys_ok "$RT/creds.env" "CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID PSCALE_ORG PS_CREATE_TOKEN_ID PS_CREATE_TOKEN") || { log "CHECK: $ckmsg: STOP"; printf 'STOPPED: %s\n' "$ckmsg" > "$O/STOP.txt"; exit 19; }
set -a; . "$RT/creds.env"; set +a
addval "$CLOUDFLARE_API_TOKEN"; addval "$PS_CREATE_TOKEN"; addval "$PS_CREATE_TOKEN_ID"
export PLANETSCALE_SERVICE_TOKEN_ID=$PS_CREATE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN=$PS_CREATE_TOKEN
unset PS_CREATE_TOKEN_ID PS_CREATE_TOKEN
export CLOUDFLARE_ACCOUNT_ID
cd "$PFD"
# ---- tarballs from the untrusted phase are DATA: checked, then extracted into root's own clone
tgz_check() {  # tgz_check <tgz> <workdir>: prints the refusal and returns non-zero, 0 when clean. The listing goes to a FILE (no pipe under pipefail).
  local tgz=$1 w=$2 L=$2/list.txt V=$2/listv.txt
  tar -tzf "$tgz" > "$L" 2> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed"; return 30; }
  tar -tvzf "$tgz" > "$V" 2>> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed (verbose)"; return 30; }
  [ -s "$L" ] || { echo "CHECK: build tarball is empty"; return 30; }
  awk 'substr($0,1,1) !~ /^[-d]$/ { bad = 1 } END { exit bad }' "$V" || { echo "CHECK: build tarball holds a link or a special file: refused"; return 31; }
  awk '$0 ~ /^\// || $0 ~ /(^|\/)\.\.(\/|$)/ { bad = 1 } END { exit bad }' "$L" || { echo "CHECK: build tarball has an absolute or .. path: refused"; return 32; }
  awk '$0 !~ /^build\// { bad = 1 } END { exit bad }' "$L" || { echo "CHECK: build tarball has an entry outside build/: refused"; return 33; }
}
stage_build() {  # stage_build <b|a>
  local w; w=$(mktemp -d "$RT/tgzchk.XXXXXX")
  [ -s "$HOMEJ/build-$1.tgz" ] || { echo "CHECK: no build-$1.tgz"; return 30; }
  pfjob_file "$HOMEJ/build-$1.tgz" && pfjob_file "$HOMEJ/build-ids.txt" || { echo "CHECK: build-$1.tgz or build-ids.txt is reached through a link: refused"; return 30; }
  cp "$HOMEJ/build-$1.tgz" "$RT/build-$1.tgz"   # root's own copy is what is checked and extracted (pfjob is dead and locked by now)
  tgz_check "$RT/build-$1.tgz" "$w" || return $?
  rm -rf "$w" "$APP/build"
  tar -xzf "$RT/build-$1.tgz" -C "$APP" --no-same-owner --no-same-permissions || return 34
  echo "staged build $1: $(grep "^$1 " "$HOMEJ/build-ids.txt" | cut -d' ' -f2)"
}
cfapi() { curl -q -fsS -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1"; }
tf_site() { ( cd "$PFD/deploy/wfp/terraform/site" && terraform workspace select "$SITE" > /dev/null && terraform output -raw "$1" ); }   # onboarding.md form
# Every function a step runs checks each command itself (|| return): `set -e` is off inside a function that runs in an || list.
# ---- 01 the onboarding PlanetScale steps (onboarding.md, "Get PlanetScale through Cloudflare")
onboarding() {
  pscale version || return 1
  pscale org list || return 1
  node deploy/onboard/onboard.mjs planetscale --check || return 1
  node deploy/onboard/onboard.mjs planetscale --name "$SITE" --out onboard.env || return 1
  pscale api "organizations/$PSCALE_ORG/databases/$SITE" > "$RT/db-read.json" || return 1
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print("cloudflare_billed:", d.get("cloudflare_billed")); sys.exit(0 if d.get("cloudflare_billed") is True else 1)' "$RT/db-read.json"
}
# #2067: the shared harness guard (tests/prod-guard.sh) refuses the production account and the production site map by id, on the EFFECTIVE values,
# before the FIRST write (the onboarding makes a Hyperdrive config on the account) and again before each later write and in the remove subshell. up.sh makes the shared stack, so a state that holds
# nothing yet may pass here (--creating); every later call needs the site map id to read, and not to be production's.
# shellcheck source=../../../../tests/prod-guard.sh
. tests/prod-guard.sh
pg_guard_wfp --creating || { FAILED_STEP="harness guard (before the onboarding)"; log "CHECK: the harness guard refused the account or the site map: STOP"; exit 23; }
step onboarding onboarding
# ---- 02, 03: the shared pieces and the site, each from the staged build (BUILD=0: root builds nothing, TM-FR1208-BOX 1)
step stage-b stage_build b
step up env BUILD=0 SITES=none ./deploy/wfp/up.sh
step stage-a stage_build a
pg_guard_wfp || { FAILED_STEP="harness guard (before site add)"; log "CHECK: the harness guard refused the account or the site map: STOP"; exit 23; }
step site-add env BUILD=0 KIND=a WOO_ACTIVE=1 ONBOARD_ENV=onboard.env ./deploy/wfp/site add "$SITE"
T_ADD=$(epoch)
# the secrets of the site are masked from here on (the add printed the admin password once)
for o in admin_password spike_token snapshot_token invoice_token wp_salt; do v=$(tf_site "$o" 2> /dev/null) && addval "$v" || true; done
SPIKE=$(tf_site spike_token) || { FAILED_STEP="read the spike token"; exit 22; }
ADMINPW=$(tf_site admin_password) || { FAILED_STEP="read the admin password"; exit 22; }
SUB=$(cfapi workers/subdomain | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["result"]["subdomain"])') || { FAILED_STEP="read the workers subdomain"; exit 22; }
[[ $SUB =~ ^[a-z0-9-]+$ ]] || { log "no workers subdomain"; exit 15; }
ORIGIN=https://wp-$SITE.$SUB.workers.dev
doctor() { SPIKE_TOKEN=$SPIKE deploy/doctor --check "$ORIGIN"; }   # the token is in the environment of the one command, never argv
step doctor-1 doctor
wait_until() { local t=$1; while [ "$(epoch)" -lt "$t" ]; do sleep 5; done; echo "waited until epoch $t, now $(epoch)"; }
step wait-180 wait_until $((T_ADD + 180))
step doctor-2 doctor
cat > "$RT/wpcheck.py" <<'PY'
import http.cookiejar, json, os, re, sys, urllib.error, urllib.parse, urllib.request
o = os.environ["ORIGIN"]; pw = os.environ.pop("WPPW")
UA = "pf-fr1208-proof/1"   # ONE User-Agent on EVERY request: Cloudflare answers Python-urllib with 403 error 1010 (#2023)
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k): return None
jar = http.cookiejar.CookieJar()
plain = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
nored = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect)
def get(op, url):
    try:
        with op.open(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=120) as r: return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e: return e.code, e.read().decode("utf-8", "replace")
bad = 0
def want(name, ok, detail):
    global bad
    print(("ok   " if ok else "FAIL ") + name + " " + detail); bad += 0 if ok else 1
get(plain, o + "/wp-login.php")
form = urllib.parse.urlencode({"log": "admin", "pwd": pw, "testcookie": "1", "wp-submit": "Log In", "redirect_to": o + "/wp-admin/"}).encode()
try:
    with nored.open(urllib.request.Request(o + "/wp-login.php", data=form, headers={"User-Agent": UA, "content-type": "application/x-www-form-urlencoded"}), timeout=120) as r: st = r.status
except urllib.error.HTTPError as e: st = e.code
want("admin login answers 302", st == 302, "(HTTP %s)" % st)
st, b = get(plain, o + "/wp-admin/")
want("/wp-admin/ answers 200 and shows the Dashboard", st == 200 and "Dashboard" in b, "(HTTP %s)" % st)
st, b = get(plain, o + "/wp-admin/plugins.php")
rows = re.findall(r'<tr[^>]*data-plugin="woocommerce/woocommerce\.php"[^>]*>', b)
want("plugins.php shows WooCommerce active", st == 200 and len(rows) == 1 and "active" in rows[0].split("class=")[-1].split(">")[0], "(HTTP %s, %d row)" % (st, len(rows)))
st, b = get(plain, o + "/?rest_route=/wc/store/v1/products&per_page=1")
want("Store API answers 200", st == 200, "(HTTP %s)" % st)
st, b = get(plain, o + "/shop/")
want("/shop/ answers 200", st == 200, "(HTTP %s)" % st)
sys.exit(1 if bad else 0)
PY
wpcheck() { ORIGIN=$ORIGIN WPPW=$ADMINPW python3 -I "$RT/wpcheck.py"; }
step wp-checks wpcheck
# ---- the remove: the second creds arrive only here
need_creds2() { /root/need-creds2; }
step need-creds2 need_creds2
ckmsg=$(creds_keys_ok "$RT/creds2.env" "PS_REMOVE_TOKEN_ID PS_REMOVE_TOKEN") || { log "CHECK: $ckmsg: STOP"; exit 19; }
addval "$(sed -n 's/^PS_REMOVE_TOKEN=//p' "$RT/creds2.env")"; addval "$(sed -n 's/^PS_REMOVE_TOKEN_ID=//p' "$RT/creds2.env")"
remove_and_read() (  # the body is a SUBSHELL ( ), so the creds2 token and its PLANETSCALE_ names die with it: no later step, down.sh or finalize holds them (TM 4). DELETE_DATABASE is the constant above.
  set -a; . "$RT/creds2.env"; set +a
  export PLANETSCALE_SERVICE_TOKEN_ID=$PS_REMOVE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN=$PS_REMOVE_TOKEN
  unset PS_REMOVE_TOKEN_ID PS_REMOVE_TOKEN
  pg_guard_wfp || exit 1   # #2067: in this subshell, in its environment, before the write
  DELETE_DATABASE=$DELETE_DATABASE ./deploy/wfp/site remove "$SITE" || exit 1
  rc=0
  out=$(pscale database show "$SITE" --org "$PSCALE_ORG" 2>&1) || rc=$?
  echo "pscale database show: exit $rc"; echo "$out"
  [ "$rc" != 0 ] || { echo "CHECK: pscale database show still shows the database"; exit 1; }
  # pscale 0.360.0 says "database <name> does not exist in organization <org>" with exit 2 (measured run 3 attempt 5); older text said not found
  [ "$rc" = 2 ] && grep -qiE 'not.?found|does not exist' <<< "$out" || { echo "CHECK: pscale database show failed, but not as gone (exit 2 with not found or does not exist)"; exit 1; }
)
step site-remove remove_and_read
rm -f "$RT/creds2.env"
second_remove() {  # #1939: no Hyperdrive config is left, the namespace still is. A clean refusal or no-op; never a crash on the empty list.
  local rc=0
  pg_guard_wfp || return 1   # #2067
  ./deploy/wfp/site remove "$SITE" || rc=$?
  echo "second site remove: exit $rc"
  [ "$rc" = 0 ] || [ "$rc" = 2 ] || { echo "CHECK: exit $rc is neither a no-op (0) nor a clean refusal (2)"; return 1; }
}
step second-remove second_remove
! grep -qiE 'Traceback|TypeError|ReferenceError|unbound variable|command not found|Cannot read prop' "$O"/step-*-second-remove.log || { FAILED_STEP="second-remove (a crash text)"; exit 22; }
pg_guard_wfp || { FAILED_STEP="harness guard (before down.sh)"; log "CHECK: the harness guard refused the account or the site map: STOP"; exit 23; }   # #2067
step down ./deploy/wfp/down.sh
readbacks() {
  local ns hd kv
  ns=$(cfapi workers/dispatch/namespaces | python3 -I -c 'import json,sys; print(" ".join(sorted(n.get("namespace_name","") for n in json.load(sys.stdin).get("result") or [])))') || return 1
  hd=$(cfapi hyperdrive/configs | python3 -I -c 'import json,sys; print(" ".join(sorted(n.get("name","") for n in json.load(sys.stdin).get("result") or [])))') || return 1
  kv=$(cfapi storage/kv/namespaces | python3 -I -c 'import json,sys; print(" ".join(sorted(n.get("title","") for n in json.load(sys.stdin).get("result") or [])))') || return 1
  echo "dispatch namespaces: [$ns]"; echo "hyperdrive configs: [$hd]"; echo "kv namespaces: [$kv]"
  echo "pscale org list:"; pscale org list || return 1
  case " $ns " in *" wp-wfp "*) echo "CHECK: the dispatch namespace is still there"; return 1;; esac
  [ -z "$hd" ] || { echo "CHECK: a Hyperdrive config is left"; return 1; }
  case " $kv " in *wp-wfp-sites*) echo "CHECK: the site map KV namespace is still there"; return 1;; esac
}
step readbacks readbacks
echo "run 3 ok"
