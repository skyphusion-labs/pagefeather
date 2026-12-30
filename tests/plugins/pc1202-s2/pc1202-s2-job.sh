#!/bin/bash
# pc1202 stage s2, PHASE 3 of 3: the TRUSTED JOB. Root, WITH the creds, started by the box only after: the untrusted phase exited 0,
# every pfjob process is dead (read back), build-done is marked, and /root/creds.env arrived. It fetches NOTHING from the network
# but the Cloudflare API, the two sites and Vultr-independent R2 state: no zip, no package, no clone.
# creds.env names (values never printed): CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID PC_LOG_TOKEN, and from the laptop prep PC_ADMIN_PASSWORD_A
#   (the kind a admin password, already installed there) and A_PREP_AT (the UTC time of the prep record). NO database name: this box never gets one.
# Outputs (BOX_OUTPUTS="out.tgz STOP.txt?"): /root/out/ stays EMPTY until finalize ships the scanned copy. A failed step stops the job
# (set -e) and an empty out.tgz marks the box FAILED (box.py, M6).
# S2-ONE (lead ruling, #1649 7384819342): ONE box per tier (/root/tier, written by prep), and each bundle holds the base plus ONE plugin plus the known-bad
# fixture. Order: check every tarball -> per plugin (in order): stage, deploy (the first of tier b is `site add`, every other is `site update`),
# bindings read-back, the tier's first good deploy also checks the store (b: sample store load; a: read-only), identity, harness for that one plugin
# (its own control is the fixture) -> finalize (sites removed, values masked, scan with control, tar scanned, extracted copy shipped).
# A deploy that fails AND rolled back itself is DATA for that plugin (verdict breaks, cause memory or deploy, from the site's own Worker outcome in
# Workers Observability) and the job goes on; a refused update, a failed rollback, a failed `site add` or a wrong control STOPS the job.
# #1696 M2: before creds.env is read, its key NAMES must be exactly the fixed set of the tier (creds_keys_ok); any other name, a missing or repeated one,
# a line that is not KEY=value or a value with a shell character stops the job (exit 19) and names the key, never a value.
# #1696 M4 (the LIMIT, chosen over a product change): the temporary R2 credentials minted ON this box (tier b: the sample store loader and `site remove`, deploy/wfp/r2_temp.py, read by
# r2-empty.sh and clear-uploads.sh as R2_CRED_FILE) are in no value class and no mask, because the product code writes them to a file it removes and never hands them to this job.
# Proven by test, not by mask: deploy/wfp/tests/r2-temp-test.sh (the mint prints no value) and tests/fixtures/tests/clear-uploads-test.sh (no credential value in the CURL_LOG or the output of clear-uploads.sh), and s2-test.sh (this limit stays stated here and in conditions.txt).
# The credential lives up to 6 h (loader) or 1 h (site remove), and a replaced site reuses the bucket name, so a leaked value would reach that bucket until it expires.
# NOT RUN yet: the first real run is s2. Steps marked CHECK stop the job when the read-back does not hold.
set -euo pipefail
export HOME=/root
RT=/root; OUT=$RT/out; O=$RT/stage; PFD=$RT/pf; RAW=$RT/job.raw; HOMEJ=/home/pfjob/work
SS=/root/sample-store.sql.gz           # RT, not ROOT: deploy/wfp/lib.sh reassigns ROOT (#1656); lib.sh is sourced only in subshells here
APP=$PFD/runtime
mkdir -p "$OUT" "$O"; chmod 700 "$OUT" "$O"; : > "$RAW"; chmod 600 "$RAW"; : > "$RT/vals.extra"; chmod 600 "$RT/vals.extra"; : > "$RT/vals.classes"; chmod 600 "$RT/vals.classes"
exec >> "$RAW" 2>&1
log() { echo "$(date -u +%FT%TZ) $*"; }
# BEGIN stoptrap
# #1852: an exit before the finalize trap, or a set -e death inside finalize, shipped nothing, so the cause was invisible (box.log holds nothing of this job). Only SOURCE TEXT and exit
# codes leave the box here. BASH_COMMAND can contain evaluated text from eval or a sourced file.
# Before finalize, source only validated credentials or scripts from the root-owned checkout.
# Non-printable characters become ?, and the line is cut to 300 characters.
# No job-log line is shipped (its tail can carry untrusted tar entry text and values). The ERR trap RECORDS the last failing command to a root-owned file under $RT. Before finalize the
# EXIT trap writes STOP.txt, only for a non-zero exit with no STOP.txt yet, so a failure that a caller handled (|| list, if) can never put a stray STOP.txt in a good run. Inside finalize
# (an EXIT trap cannot set a second EXIT trap, so there is none) the ERR trap records the step at once.
# A handled failure can also fire ERR. Remove that record after the archive ships.
set -E
STOP_PHASE=main; FSTEP=start; ERRREC=$RT/err.last
stop_write() {  # stop_write <rc> [fallback text]: STOP.txt from the last recorded failure when its rc is this rc, else the fallback; never over an existing STOP.txt
  local rc=$1 erc eline ecmd note
  [ ! -e "$OUT/STOP.txt" ] || return 0
  if IFS=$'\t' read -r erc eline ecmd < "$ERRREC" 2> /dev/null && [ "$erc" = "$rc" ]; then note="rc $rc at line $eline: $ecmd"; else note=${2:-"exit $rc"}; fi
  note=$(printf %s "$note" | LC_ALL=C tr -c '[:print:]' '?' | cut -c1-300)
  printf 'STOPPED: %s\n' "$note" > "$OUT/STOP.txt" 2> /dev/null || true
}
err_rec() {  # err_rec <rc> <line> <command text>
  printf '%s\t%s\t%s\n' "$1" "$2" "$3" > "$ERRREC" 2> /dev/null || true
  # inside finalize (itself an EXIT trap) bash leaves BASH_COMMAND and LINENO at the command that started the trap, so the record is dropped and the step label FSTEP (a constant) is named
  if [ "$STOP_PHASE" = finalize ]; then : > "$ERRREC" 2> /dev/null || true; stop_write "$1" "exit $1 in finalize step ${FSTEP:-start}"; fi
}
trap 'err_rec "$?" "$LINENO" "$BASH_COMMAND"' ERR
stop_on_exit() {
  local rc=$?
  trap - EXIT ERR
  if [ "$rc" != 0 ]; then stop_write "$rc" "exit $rc before finalize"; fi
  exit "$rc"
}
trap stop_on_exit EXIT
# END stoptrap
TIER=$(cat /root/tier 2> /dev/null) || TIER=""; case $TIER in a|b) ;; *) echo "no tier (the prep writes /root/tier)"; exit 9;; esac
# BEGIN ainputs
# #1820: what the tier a site IS is an input the prep wrote (root-owned, like /root/tier), never a constant in this file: the database region the Worker is placed in
# (<cloud>:<region>), the host in words for conditions.txt, and the OBJECT_CACHE_VERSIONS the site records (0 on a provider with no triggers, such as PlanetScale; 1 where the
# versions table and its 3 triggers exist). A tier b box takes "none" for all three.
read_a_inputs() {  # read_a_inputs <tier> <dir>: sets A_PLACEMENT A_HOST_LABEL A_OCV; 0, or 1 with the reason on stdout
  local t=$1 d=$2 p h o re_h='^[A-Za-z0-9][A-Za-z0-9 ._-]{2,59}$'
  p=$(cat "$d/a-placement" 2> /dev/null) || p=""; h=$(cat "$d/a-host-label" 2> /dev/null) || h=""; o=$(cat "$d/a-ocv" 2> /dev/null) || o=""
  if [ "$t" = b ]; then
    [ "$p/$h/$o" = "none/none/none" ] || { echo "tier b takes no kind a input (a-placement, a-host-label, a-ocv must read none)"; return 1; }
  else
    [[ $p =~ ^[a-z]{3,5}:[a-z0-9-]{3,30}$ ]] || { echo "a-placement is not <cloud>:<region>"; return 1; }
    [[ $h =~ $re_h ]] || { echo "a-host-label is not 3 to 60 plain characters"; return 1; }
    [[ $o =~ ^[01]$ ]] || { echo "a-ocv is not 0 or 1"; return 1; }
  fi
  A_PLACEMENT=$p; A_HOST_LABEL=$h; A_OCV=$o
}
tier_env() {  # the kind a environment of a `site` call: the placement is the INPUT, never a constant; `site update` otherwise keeps the recorded one (#1502)
  if [ "$TIER" = a ]; then export KIND=a PLACEMENT="$A_PLACEMENT"; fi
}
# F1 (RV-PSA1206-1827): the call runs in THIS shell, never in $(...): a command substitution is a subshell and A_PLACEMENT, A_HOST_LABEL and A_OCV would never reach a_pre. The reason goes to a file.
read_a_inputs "$TIER" "$RT" > "$RT/ainputs.msg" || { log "CHECK: $(cat "$RT/ainputs.msg"): STOP"; exit 21; }
# END ainputs
# BEGIN clocklog
clocklog() {  # RULING PC-CLOCK: the box clock against its time source, logged once at job start. A missing or failing chronyc is a line, never a stop (the window bounds no longer use this clock).
  local l
  log "clock: box utc $(date -u +%s.%N)"
  if command -v chronyc > /dev/null 2>&1; then
    chronyc tracking 2>&1 | while IFS= read -r l; do log "clock: $l"; done || true
  else
    log "clock: chronyc not found, no offset read"
  fi
  if command -v ss > /dev/null 2>&1; then log "clock: ss -lun: $(ss -lun 2>&1 | tr '\n' ';')"; else log "clock: ss not found"; fi  # N6: what the box listens on over UDP (chrony serves no client by default)
}
# END clocklog
clocklog
# BEGIN valclasses
# RULING VALS-CLASSES (#1649): the credential classes THIS box holds, a fixed list per tier (never computed). The box has no vultr key, no
# database credential and no browser-run token, so it names 5 of the 8 pc_lib.CANARY_CLASSES and the harness checks exactly those (PC_VALUE_CLASSES).
# Every value is added WITH its class (addval <class> <value>): vals.extra holds the plain values (the mask list), vals.classes the class=value lines.
# A value of a class that is in neither list stops the job. MASK_ONLY values are masked by value and are not checked by the harness.
CLASSES_A="admin-password operator-token cf-deploy-token cf-log-token r2-key"
CLASSES_B="admin-password operator-token cf-deploy-token cf-log-token r2-key"
MASK_ONLY="snapshot-token invoice-token wp-salt"
CLASSES=$CLASSES_B; [ "$TIER" != a ] || CLASSES=$CLASSES_A
addval() {  # addval <class> <value>: an empty value is skipped (a declared class with no value is refused later, by the harness)
  local c=$1 v=${2-} k ok=""
  for k in $CLASSES $MASK_ONLY; do [ "$k" != "$c" ] || ok=1; done
  [ -n "$ok" ] || { echo "addval: the class '$c' is not declared for tier $TIER"; exit 63; }
  [ -n "$v" ] || return 0
  printf '%s\n' "$v" >> "$RT/vals.extra"
  case " $CLASSES " in *" $c "*) printf '%s=%s\n' "$c" "$v" >> "$RT/vals.classes" ;; esac
}
# END valclasses
SITE_A=pc1202a; SITE_B=pc1202b; ADDED=""   # pc1202a (made in s1, store loaded there) is NOT removed by this job: the lead removes it at item 7. ADDED lists only sites this job adds.
cd "$PFD"; C=tests/conformance; S=$PFD/$C
# BEGIN credskeys
# #1696 M2: creds.env is SOURCED, so it is read only after its key names are proven to be the fixed set of the tier, each once, as KEY=value lines (blank lines allowed).
# The value is checked for a shell character too (a quote, a space, $, a backtick or ; would run when sourced). The reason names a line NUMBER for a key outside the fixed set (that "key" can be a whole bare secret that ends in base64 padding, #1817), a key of the fixed set, or a missing key; never a value.
creds_keys_ok() {  # creds_keys_ok <file> <tier>: 0, or 1 with the reason on stdout
  local f=$1 t=$2 want line k v n=0 seen=" "
  want="CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID PC_LOG_TOKEN"; [ "$t" != a ] || want="$want PC_ADMIN_PASSWORD_A A_PREP_AT"
  [ -r "$f" ] || { echo "creds.env cannot be read"; return 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1)); [ -n "$line" ] || continue
    [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || { echo "creds.env line $n is not KEY=value"; return 1; }
    k=${BASH_REMATCH[1]}; v=${BASH_REMATCH[2]}
    case " $want " in *" $k "*) ;; *) echo "creds.env line $n has a key that is not in the fixed set of tier $t"; return 1 ;; esac
    case $seen in *" $k "*) echo "creds.env names the key $k twice"; return 1 ;; esac
    seen="$seen$k "
    [[ $v =~ ^[A-Za-z0-9_.:@+/=-]*$ ]] || { echo "creds.env: the value of $k has a character outside A-Za-z0-9_.:@+/=-"; return 1; }
  done < "$f"
  for k in $want; do case $seen in *" $k "*) ;; *) echo "creds.env lacks the key $k"; return 1 ;; esac; done
  return 0
}
# END credskeys
ckmsg=$(creds_keys_ok "$RT/creds.env" "$TIER") || { log "CHECK: $ckmsg: STOP"; printf 'STOPPED: %s\n' "$ckmsg" > "$OUT/STOP.txt"; exit 19; }
set -a; . "$RT/creds.env"; set +a
addval cf-deploy-token "$CLOUDFLARE_API_TOKEN"; addval cf-log-token "${PC_LOG_TOKEN:-}"; addval admin-password "${PC_ADMIN_PASSWORD_A:-}"
SITE=$SITE_B; [ "$TIER" != a ] || SITE=$SITE_A
[ "$TIER" = b ] || [ -n "${PC_ADMIN_PASSWORD_A:-}" ] || { log "creds.env has no PC_ADMIN_PASSWORD_A (the laptop prep makes it)"; exit 16; }
[ "$TIER" = b ] || [[ ${A_PREP_AT:-} =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || { log "creds.env has no A_PREP_AT as a UTC time"; exit 17; }
A_LOAD_PATH="SQL client load in s1 from the laptop (#1478); laptop prep record ${A_PREP_AT:-}"   # every tier A row states how its store got there
cfapi() { curl -q -fsS -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1"; }
tid=$(cfapi tokens/verify | jq -r .result.id); [ -n "$tid" ] && [ "$tid" != null ] || { log "token verify FAILED"; exit 14; }
printf %s "$(cfapi tokens/verify)" | python3 -I "$S/token-expiry.py" --budget 28800 || [ $? != 4 ] || { log "token expires before the run can end"; exit 18; }
export AWS_ACCESS_KEY_ID=$tid AWS_SECRET_ACCESS_KEY; AWS_SECRET_ACCESS_KEY=$(printf %s "$CLOUDFLARE_API_TOKEN" | sha256sum | cut -d" " -f1); addval r2-key "$AWS_SECRET_ACCESS_KEY"
# #2067: the account is the one in creds.env, NEVER deploy/wfp/reference.env (that file is the production account: pc1202a lived on the production
# site map). The shared harness guard (tests/prod-guard.sh) refuses the production account and the production site map by id, before the first write
# and again in every subshell that calls deploy/wfp.
# shellcheck source=../../prod-guard.sh
. tests/prod-guard.sh
ACCOUNT_ID=$CLOUDFLARE_ACCOUNT_ID; export ACCOUNT_ID WFP_STATE=r2
pg_guard_wfp || { log "CHECK: the harness guard refused the account or the site map (production is never a test target): STOP"; exit 23; }
SUB=$(cfapi workers/subdomain | jq -r .result.subdomain); [ -n "$SUB" ] && [ "$SUB" != null ] || { log "no workers subdomain"; exit 15; }
tf_out() { ( . deploy/wfp/lib.sh && tfr site init -input=false >/dev/null && tfr site workspace select "$1" >/dev/null && SITE_TF_WORKSPACE=$1 tfr site output -raw "$2" ); }
# BEGIN tfsecrets
# #1696 M1 (and M8): a failed or EMPTY read of one of a site's five terraform secrets is a failure, never a skipped value (the old tfadd turned it into "" and went on, so the output could ship with
# that secret out of the mask). tfadd returns 1 on it. tf_secrets tries all five (the others are still masked) and returns 1 when any failed. tf_final is the finalize rule: the site this job
# OWNS ($SITE) must read in full, else the ship stops; a failed read of another site is only a result the caller may ignore.
tfadd() { local v; v=$(tf_out "$1" "$2" 2>/dev/null) && [ -n "$v" ] || return 1; addval "$3" "$v"; }   # tfadd <site> <output name> <class>
tf_secrets() { local s=$1 rc=0; tfadd "$s" admin_password admin-password || rc=1; tfadd "$s" spike_token operator-token || rc=1; tfadd "$s" snapshot_token snapshot-token || rc=1; tfadd "$s" invoice_token invoice-token || rc=1; tfadd "$s" wp_salt wp-salt || rc=1; return $rc; }
tf_final() { tf_secrets "$1" || [ "$1" != "$SITE" ]; }   # tf_final <site>: 1 when the site this job owns could not be read in full
# END tfsecrets

# ---- finalize: the shape of tests/conformance/box-job.sh (RV-1629 lessons): remove the sites, mask by value, scan with a control, tar, scan the tar, ship the EXTRACTED copy
finalize() {
  local rc=$? s stop="" vf=$RT/vals.txt x="" n
  trap - EXIT; STOP_PHASE=finalize; log "finalize start (job rc $rc)"   # #1852: from here the ERR trap ships STOP.txt for a set -e death
  FSTEP=tf_read; for s in $SITE_A $ADDED; do tf_final "$s" || { log "CHECK: the terraform secrets of $s cannot all be read: STOP"; stop="the terraform secrets of $s could not all be read (they would be missing from the mask)"; }; done
  FSTEP=site_remove; for s in $ADDED; do ( export WFP_STATE=r2; pg_guard_wfp && timeout 900 deploy/wfp/site remove "$s" ) > "$O/remove-$s.log" 2>&1 || { log "SITE $s STILL UP"; stop="site $s still up (remove failed)"; rc=${rc:-21}; [ $rc != 0 ] || rc=21; }; done
  FSTEP=copy_log; cp "$RAW" "$O/job.log"
  FSTEP=gather
  python3 -I "$S/scan.py" gather --out "$vf" --need CLOUDFLARE_API_TOKEN --env CLOUDFLARE_API_TOKEN,AWS_SECRET_ACCESS_KEY,PC_LOG_TOKEN,PC_ADMIN_PASSWORD_A --env-file "$RT/creds.env" --lines-file "$RT/vals.extra" > "$RT/gather.out" 2>&1 || stop="${stop:-could not gather the secret values}"
  FSTEP=redact; [ -n "$stop" ] || { python3 -I "$S/redact.py" --values-file "$vf" --enforce "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"; }
  FSTEP=scan; [ -n "$stop" ] || { python3 -I "$S/scan.py" check --values-file "$vf" "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed"; }
  FSTEP=tar; [ -n "$stop" ] || { tar -czf "$RT/out.tgz.tmp" -C "$O" . || stop="tar failed"; }
  FSTEP=tar_scan; if [ -z "$stop" ]; then x=$(mktemp -d "$RT/tarcheck.XXXXXX"); tar -xzf "$RT/out.tgz.tmp" -C "$x" && python3 -I "$S/scan.py" scan --values-file "$vf" "$x" >> "$O/finalize.log" 2>&1 || stop="the scan of the tar contents failed"; fi
  FSTEP=stop_write; if [ -n "$stop" ]; then find "$O" -mindepth 1 -delete; find "$OUT" -mindepth 1 -delete; rm -f "$RT/out.tgz.tmp"; [ -z "$x" ] || rm -rf "$x"; printf 'STOPPED: %s\n' "$stop" > "$OUT/STOP.txt"; exit $(( rc > 20 ? rc : 20 )); fi
  FSTEP=ship; for f in "$x"/*; do [ -f "$f" ] && [ ! -L "$f" ] && mv "$f" "$OUT/"; done; rm -rf "$x"; find "$O" -mindepth 1 -delete
  mv "$RT/out.tgz.tmp" "$OUT/out.tgz"
  rm -f "$OUT/STOP.txt"
  log "finalize ok"; exit "$rc"
}
trap finalize EXIT

# ---- 1. the staged builds: DATA from the untrusted phase, checked, then extracted into the root-owned clone
# BEGIN tgzcheck
# tgz_check <tgz> <workdir> (B4): prints the refusal and returns its code, 0 when clean. The listing is written to a FILE, tar's own exit
# status is read, and the checks read the whole file with awk. NEVER `tar ... | grep -q` here: under pipefail a lister killed by the
# closed pipe turns a hit into status 141 and the refusal is skipped, and the untrusted phase chooses the length of the list.
tgz_check() {
  local tgz=$1 w=$2 L=$2/list.txt V=$2/listv.txt
  tar -tzf "$tgz" > "$L" 2> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed"; return 30; }
  tar -tvzf "$tgz" > "$V" 2>> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed (verbose)"; return 30; }
  [ -s "$L" ] || { echo "CHECK: build tarball is empty"; return 30; }
  if ! awk 'substr($0,1,1) !~ /^[-d]$/ { bad = 1 } END { exit bad }' "$V"; then
    echo "CHECK: build tarball holds a link or a special file: refused"
    # pc1202s2c: the refusal named no entry. Log at most 20 as DATA (the listing line, which carries a link's target; never followed), every
    # byte that is not printable replaced by ?, each line cut to 300 characters.
    LC_ALL=C awk 'substr($0,1,1) !~ /^[-d]$/ { n++; if (n <= 20) print "  entry: " substr($0,1,300) } END { if (n > 20) print "  ... and " n - 20 " more" }' "$V" | LC_ALL=C tr -c '[:print:]\n' '?'
    return 31
  fi
  awk '$0 ~ /^\// || $0 ~ /(^|\/)\.\.(\/|$)/ { bad = 1 } END { exit bad }' "$L" || { echo "CHECK: build tarball has an absolute or .. path: refused"; return 32; }
  awk '$0 !~ /^build\// { bad = 1 } END { exit bad }' "$L" || { echo "CHECK: build tarball has an entry outside build/: refused"; return 33; }
  return 0
}
# END tgzcheck
# build-ids.txt is pfjob's word: one line "<tier> <slug> <id>" per bundle, our tier only, no repeated slug, 1 to 20 lines, every slug a line of the
# plugin list that root cloned (pc-top.txt, not pfjob's copy), every tarball present. Each tarball is copied to root's own file, checked as data.
SLUGS=$(awk -v t="$TIER" '$1 == t { print $2 }' "$HOMEJ/build-ids.txt" 2> /dev/null) || SLUGS=""
nsl=$(wc -w <<< "$SLUGS" | tr -d ' ')
[ "$nsl" -ge 1 ] && [ "$nsl" -le 20 ] || { log "CHECK: $nsl bundle(s) for tier $TIER in build-ids.txt (1 to 20 wanted)"; exit 30; }
# BEGIN idsok
# S1 (ernst RV7-ONE): two slugs with the SAME build id would make the second `site update` "nothing to do" (exit 0) and the harness would run plugin 2 on bundle 1.
ids_ok() { awk -v t="$2" 'NF != 3 || $1 != t || seen[$2]++ || ids[$3]++ { bad = 1 } END { exit bad }' "$1"; }
# END idsok
ids_ok "$HOMEJ/build-ids.txt" "$TIER" || { log "CHECK: build-ids.txt has a line of another tier, a repeated plugin, a repeated build id or a line that is not <tier> <slug> <id>"; exit 30; }
for slug in $SLUGS; do
  [[ $slug =~ ^[a-z0-9][a-z0-9-]{0,60}$ ]] || { log "CHECK: a bundle slug is not a slug"; exit 30; }
  awk -v s="$slug" '!/^#/ && $1 == s && $1 != "pc-known-bad" { f = 1 } END { exit !f }' tests/plugins/pc-top.txt || { log "CHECK: bundle slug $slug is not in the plugin list"; exit 30; }
  [ -s "$HOMEJ/build-$TIER-$slug.tgz" ] || { log "CHECK: no build-$TIER-$slug.tgz"; exit 30; }
  cp "$HOMEJ/build-$TIER-$slug.tgz" "$RT/build-$TIER-$slug.tgz"   # root's own copy is what is checked and extracted (pfjob is dead and locked by now)
  w=$(mktemp -d "$RT/tgzchk.XXXXXX"); trc=0; tmsg=$(tgz_check "$RT/build-$TIER-$slug.tgz" "$w") || trc=$?; rm -rf "$w"
  [ "$trc" = 0 ] || { log "$tmsg ($TIER $slug)"; exit "$trc"; }
done
read_id() { awk -v t="$TIER" -v s="$1" '$1 == t && $2 == s { print $3 }' "$HOMEJ/build-ids.txt"; }
# BEGIN buildid
# A build id has the form of pc_lib.BUILD_ID_RE. The staged id is checked against it before it goes to terraform, to an R2 key (the rollback
# artifact) or to the harness (RV4-PACKS NIT). staged_id <slug>: the recorded id of that bundle (this box's tier), or return 72 when it is empty or malformed.
# `-hot` is exactly what runtime/build-id.sh:36 appends (id="$id-hot", after -e<8 hex>, before -wpcli; #1556), nothing wider (pagefeather#1877).
id_form_ok() { local re='^[0-9a-f]{12}(-dirty)?(-a)?(-e[0-9a-f]{8})?(-hot)?(-wpcli)?(-c[0-9a-f]{8})?(-wooprimed)?$'; [[ $1 =~ $re ]]; }
staged_id() { local id; id=$(read_id "$1"); id_form_ok "$id" || return 72; printf '%s' "$id"; }
# END buildid
# BEGIN stage
# B3 (ernst RV7-ONE): `deploy_one ... || drc=$?` turns `set -e` OFF inside deploy_one and stage, so EVERY step here stops the job by itself.
stage() {  # stage <slug>: build/ of this bundle into the trusted clone, no link, build id equals the recorded one
  rm -rf "$APP/build" || { log "CHECK: the old build tree cannot be cleared ($1): STOP"; exit 39; }
  tar -xzf "$RT/build-$TIER-$1.tgz" -C "$APP" --no-same-owner --no-same-permissions || { log "CHECK: the build tarball did not extract ($1): STOP"; exit 39; }
  chown -R root:root "$APP/build" || { log "CHECK: the staged build cannot be chowned ($1): STOP"; exit 39; }
  find "$APP/build" -type l > "$RT/stage-links.txt" || { log "CHECK: the staged build cannot be searched for links ($1): STOP"; exit 39; }
  [ ! -s "$RT/stage-links.txt" ] || { log "CHECK: a link in the staged build ($1)"; exit 34; }
  id_form_ok "$(read_id "$1")" || { log "CHECK: the recorded build id of $1 is not a build id: STOP"; exit 38; }
  [ "$(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js")" = "$(read_id "$1")" ] || { log "CHECK: staged build id differs from the recorded one ($1)"; exit 35; }
  log "staged build $TIER $1: $(read_id "$1")"
}
# END stage

# ---- 2. deploy with BUILD=0, flags as the conformance throwaways, HTTP_ALLOW_HOSTS absent or exactly the engine default list, no browser/AI/search/queue/analytics binding, MAIL_FROM unset (every site carries the EMAIL send_email binding; measured on both tiers)
TS="TURNSTILE_LOGIN=off TURNSTILE_LOSTPASSWORD=off TURNSTILE_SITEKEY=1x00000000000000000000AA TURNSTILE_SECRET=1x0000000000000000000000000000000AA"
# ALLOW_PLAIN_BUILD=1 (lead ruling S2-ONE (3), subject to ernst's ruling; option C, reading content from the staged id, is backlog on #1673): after one good deploy the
# live build id ends in -c<8 hex> and a BUILD=0 update has no content input, so update_inputs_check (deploy/wfp/lib.sh) refuses the NEXT update. The flag drops ONLY
# that content-id refusal; the Store API (WooCommerce) refusal stays. It is set for these two throwaway sites only.
# BEGIN plainguard
# ALLOW_PLAIN_BUILD=1 is ALLOWED (ernst RV7-ONE section 1) with BUILD=0 only, on the two pc1202 throwaways only. plain_guard <site> <BUILD value>: 0, or 43.
plain_guard() { case ${1-} in pc1202a|pc1202b) ;; *) return 43 ;; esac; [ "${2-}" = 0 ] || return 43; return 0; }
# END plainguard
# BEGIN fetchcheck
# fetch_absent_ok <deploy log>: 0 when the log is a REAL deploy log (at least one "site <name>: " line; measured on the three real logs of s1/s2d/s2e, both tiers) and
# names no fetch.sh. 1: fetch.sh is named. 2: the log is missing or empty or is not a deploy log: "absent" proves nothing there (a missing file also made `grep -q` exit 2, which
# the old `grep -q ... && exit 41 || true` read as "no fetch.sh").
fetch_absent_ok() {
  grep -Eq '^site [A-Za-z0-9_-]+: ' "$1" 2> /dev/null || return 2
  if grep -q 'fetch.sh' "$1"; then return 1; fi
  return 0
}
# END fetchcheck
deploy_one() {  # deploy_one <slug> <add|update>: 0, or the status of `site`; the log is $O/deploy-<slug>.log
  local slug=$1 verb=$2 rc=0; stage "$slug" || exit $?
  [ "$verb" != add ] || ADDED="$ADDED $SITE"   # before the add, so finalize removes a site whose add failed half way
  ( eval "export $TS"; export CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1 WOO_ACTIVE=1 BUILD=0 ALLOW_PLAIN_BUILD=1
    tier_env
    plain_guard "$SITE" "$BUILD" || exit 43
    BUILD_ID=$(staged_id "$slug") || exit 72; export BUILD_ID   # #1670 M1: BUILD=0 names the build it deploys, and `site update` refuses a name that is not the staged id
    PC_ROOT="$PFD" PC_FIXTURE=1 SITE="$SITE" tests/plugins/pc-fixture.sh --check-build "$TIER" "$BUILD_ID" "$APP/build" || exit 43
    pg_guard_wfp || exit 23   # #2067: in this subshell, in its environment, before the write
    deploy/wfp/site "$verb" "$SITE" ) > "$O/deploy-$slug.log" 2>&1 || rc=$?
  [ "$rc" != 23 ] || { log "CHECK: the harness guard refused the account or the site map ($slug, $SITE): STOP"; exit 23; }
  [ "$rc" != 43 ] || { log "CHECK: the plain build or fixture guard refused ($slug, $SITE): STOP"; exit 43; }
  fetch_absent_ok "$O/deploy-$slug.log" || { log "CHECK: a fetch.sh line after the creds arrived, or no real deploy log ($slug)"; exit 41; }
  return $rc
}
# BEGIN deployfail
# deploy_failed_ok <log>: a failed `site update` is DATA for its plugin only when its log shows that the new build was uploaded, the VERIFY step failed (the build did
# not go live, or the front page did not answer 200), and the site rolled the code back and re-deployed the saved build. Kind a prints "ROLLING BACK the code to", kind b
# "ROLLING BACK to <id>. NOTE:" (deploy/wfp/site). Every other fault after the upload (redaction read-back, site map entry, the old build not returning, a restore that
# FAILED, a refused rollback, a key not put back) is an infrastructure fault, NOT data (B1, B4): the job stops. Returns 0 or 1. The caller then reads the site back
# (rolled_back_ok).
deploy_failed_ok() {
  local l=$1 p='^site [A-Za-z0-9_-]+: '
  grep -Eq "${p}upload build " "$l" || return 1
  grep -Eq "${p}ROLLING BACK (the code )?to " "$l" || return 1
  grep -Eq "${p}re-deployed " "$l" || return 1
  grep -Eq "${p}the site did not answer 200 after the update|^the new (worker )?build [^ ]+ did not go live in " "$l" || return 1
  if grep -q 'did NOT read back' "$l"; then return 1; fi
  if grep -q 'did not record' "$l"; then return 1; fi
  if grep -q 'update STOPPED' "$l"; then return 1; fi
  if grep -q 'did not return to' "$l"; then return 1; fi
  if grep -q 'REFUSED' "$l"; then return 1; fi
  if grep -q 'FAILED' "$l"; then return 1; fi
  if grep -q 'NOT re-deployed' "$l"; then return 1; fi
  if grep -q 'ROLLBACK LEFT' "$l"; then return 1; fi
  return 0
}
# END deployfail
# BEGIN edgeunmeasured
# deploy_edge_unmeasured_ok <log> (pagefeather#1857): 0 only when `site update` UPLOADED the new build, the new build went live, and the ONLY failed checks are the guest page-cache
# reads ("second answer is not a HIT") while every operator read passed. This is a HARNESS condition of kind a, not a plugin verdict: OBSERVABILITY=1 (which the log read needs)
# makes guest pages read no HIT on the BASE build with no plugin active too (measured 2026-12-07 on pc1202a; the defect itself is pagefeather#1859). So the job goes on and
# records that the edge cache was not measured; the plugin's own row comes from pc_run unchanged. A refused update, a rollback, a failed redaction read-back or ANY other failed
# check stays 1 (the caller then stops or reads the deploy as failed).
deploy_edge_unmeasured_ok() {
  local l=$1 p='^site [A-Za-z0-9_-]+: ' n h
  grep -Eq "${p}upload build " "$l" || return 1
  grep -Eq "${p}updated [^ ]+ -> [^ ]+$" "$l" || return 1
  grep -Eq '^  worker build [^ ]+ live after ' "$l" || return 1
  n=$(sed -n 's/^site check: FAILED (\([0-9][0-9]*\))$/\1/p' "$l")
  [ -n "$n" ] && [ "$n" -ge 1 ] || return 1
  h=$(grep -Ec '^FAIL  guest GET [^ ]*: second answer is not a HIT' "$l") || h=0
  [ "$h" = "$n" ] || return 1
  [ "$(grep -c '^FAIL' "$l")" = "$n" ] || return 1
  grep -Eq '^PASS  operator GET /: ' "$l" || return 1
  if grep -Eq 'ROLLING BACK|REFUSED|did NOT read back|did not record|did not return to|NOT re-deployed|ROLLBACK LEFT|update STOPPED' "$l"; then return 1; fi
  return 0
}
# END edgeunmeasured
# BEGIN rbread
# rolled_back_ok <old build id> (B1): after a clean rollback ROOT reads the site back: the live build id is the one that was live before this update and the front
# page answers 200. Up to 3 reads, RB_SLEEP seconds apart (a rollback may still be settling). live_id and front_code read the live site (below). Returns 0 or 1.
rolled_back_ok() {
  local want=${1-} got code n
  [ -n "$want" ] || return 1
  for n in 1 2 3; do
    got=$(live_id) || got=""
    code=$(front_code) || code=""
    if [ "$got" = "$want" ] && [ "$code" = 200 ]; then return 0; fi
    [ "$n" = 3 ] || sleep "${RB_SLEEP:-10}"
  done
  return 1
}
# END rbread
live_id() {  # the live build id of this tier's site from the tier's ONE route (b: /_build field build; a: /_cron-build field worker), or empty (pc_lib.OP_ROUTES)
  local route=/_build field=build tok id
  [ "$TIER" != a ] || { route=/_cron-build; field=worker; }
  tok=$(tf_out "$SITE" spike_token) || return 1; addval operator-token "$tok"
  id=$(curl -q -s -m 60 -K <(printf 'header = "x-spike-token: %s"\n' "$tok") "https://wp-$SITE.$SUB.workers.dev$route" | python3 -I -c 'import json,sys
try:
    d = json.load(sys.stdin); v = d.get(sys.argv[1]) if isinstance(d, dict) else None
except Exception:
    v = None
print(v if isinstance(v, str) else "")' "$field") || id=""
  id_form_ok "$id" || return 1
  printf '%s' "$id"
}
front_code() { curl -q -s -o /dev/null -w '%{http_code}' -m 60 "https://wp-$SITE.$SUB.workers.dev/?nocache=$RANDOM"; }
KV_ID=$( . deploy/wfp/lib.sh && tfr shared init -input=false >/dev/null && tfr shared output -raw kv_namespace_id ); [ -n "$KV_ID" ] || { log "KV_ID unreadable"; exit 33; }
# BEGIN httpallow
# s2e-b STOP (2026-12-03): a new b-dosql site carries the engine DEFAULT list explicitly, so "absent only" refused it at plugin 1. Lead ruling: on tier b accept absent OR EXACTLY the
# default list, read from the deploy code (runtime/http-allow.mjs, DEFAULT_HTTP_ALLOW_HOSTS, line 12 at 9c7259be) of root's own clone, never typed here. s2e-a STOP: kind a writes the default explicitly too (measured 2026-12-03), so the rule holds on BOTH tiers.
default_http_allow() { env -u HTTP_ALLOW_HOSTS node "$APP/http-allow.mjs"; }   # the helper's own CLI, called as deploy/wfp/lib.sh:650 calls it: unset in the environment gives the default
http_allow_ok() {  # http_allow_ok <value read from the site> <default list>: 0 when absent, or exactly the default; the default must be non-empty
  [ "$1" = "absent (engine default)" ] && return 0
  [ -n "$2" ] && [ "$1" = "$2" ]
}
# END httpallow
# BEGIN bindread
# What a binding read can PROVE. An empty, truncated or error reply reads as "no HTTP_ALLOW_HOSTS" and "no MAIL_FROM" exactly like a healthy site, so each absence is
# trusted only after the reply is shown to be a real one. The reply of GET .../dispatch/namespaces/wp-wfp/scripts/site-<s>/bindings is {"result":[{"name","type","text"?}...]}
# (deploy/wfp/bindings.py listed(), line 204); both tiers bind SPIKE_TOKEN as secret_text (measured s2e, 2026-12-03).
bindings_read_ok() { jq -e -s 'length == 1 and (.[0] | (.result | type == "array") and ([.result[] | select(.name == "SPIKE_TOKEN")] | length == 1))' "$1" > /dev/null 2>&1; }
http_allow_read() {  # the value of HTTP_ALLOW_HOSTS, "absent (engine default)", or a marker when it is set without a text value or more than once
  jq -r '[.result[] | select(.name == "HTTP_ALLOW_HOSTS")] | if length == 0 then "absent (engine default)" elif length == 1 then (.[0].text // "set, no text value") else "set more than once" end' "$1"
}
mail_from_absent() { jq -e -s 'length == 1 and (.[0] | (.result | type == "array" and length > 0) and ([.result[] | select(.name == "MAIL_FROM")] | length == 0))' "$1" > /dev/null 2>&1; }
# forbidden_ok <bindings.py output>: no forbidden type, AND the file is a real read (both tiers bind the PHP_RUNTIME Durable Object; a file that lacks it proves nothing)
forbidden_ok() {
  grep -aq '"durable_object_namespace PHP_RUNTIME"' "$1" || return 1
  if grep -aEq '"(browser|ai|queue|analytics_engine|vectorize) ' "$1"; then return 1; fi
  return 0
}
# END bindread
# BEGIN checkbind
check_bindings() {  # after every good deploy: the bindings of this tier's site, no forbidden type, HTTP_ALLOW_HOSTS absent or the default, no MAIL_FROM; each absence read from a reply shown to be real
  local s=$SITE hdef B   # NOT `local ... B=...$s`: the $s of the same local line is expanded before s is set (s2f-b STOP, rc 1, "s: unbound variable", 2026-12-04)
  B=$RT/bindings-api-$s.json
  local binding_site=$s hd
  if [ "$TIER" = a ]; then
    hd=$(tf_out "$s" hyperdrive_id 2>/dev/null) || hd=""
    [[ $hd =~ ^[0-9a-f]{32}$ ]] || { log "CHECK: cannot read the Hyperdrive ID recorded for $s: STOP"; exit 34; }
    binding_site="$s=$hd"
  fi
  ( NAMESPACE=wp-wfp KV_ID=$KV_ID python3 -I deploy/wfp/bindings.py "$binding_site" ) > "$O/bindings-$s.json" 2> "$O/bindings-$s.err" || { log "bindings check FAILED ($s)"; exit 34; }
  forbidden_ok "$O/bindings-$s.json" || { log "a forbidden binding type is present, or the bindings.py output is not a real read ($s): STOP"; exit 35; }
  cfapi "workers/dispatch/namespaces/wp-wfp/scripts/site-$s/bindings" > "$B" || { log "CHECK: the bindings of $s cannot be read from the API: STOP"; exit 46; }
  bindings_read_ok "$B" || { log "CHECK: the bindings reply of $s is not a real one (no result array, or no SPIKE_TOKEN once): absence proves nothing: STOP"; exit 46; }
  http_allow_read "$B" > "$O/http-allow-hosts-$s.txt"
  hdef=$(default_http_allow) || hdef=""
  http_allow_ok "$(cat "$O/http-allow-hosts-$s.txt")" "$hdef" || { log "CHECK: HTTP_ALLOW_HOSTS on $s is neither absent nor exactly the default list: STOP"; exit 36; }
  mail_from_absent "$B" || { log "CHECK: MAIL_FROM is set on $s"; exit 37; }
}
# END checkbind
# ---- 3. the store, ONCE, after the tier's first good deploy. b-dosql: the sample store is loaded (the DO's SQLite keeps it across the later updates). Kind a: NO import
# here (409 on kind a, #1478) and NO database credential or route on this box; the store was loaded in s1 from the laptop and the laptop prep (pc1202-s2-a-prep.sh) read the
# orders, installed the versions table if missing and the admin password. This job only READS the Store API and /_ocversions status.
# BEGIN apre
ocv_complete() {  # the object-cache versions table is there, with exactly its 3 triggers, and the site calls it complete
  python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if d.get("ok") is True and d.get("table") and len(d.get("triggers") or []) == 3 and d.get("complete") is True else 1)' "$1" 2>/dev/null
}
ocv_none() {  # #1820: the passing state of a site that records OBJECT_CACHE_VERSIONS=0 (no triggers, Vitess): a real answer (ok true) that says there is no table and no trigger. Checked by name: a reply with a table or a trigger fails
  python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if d.get("ok") is True and d.get("table") is False and d.get("triggers") == [] and d.get("complete") is False else 1)' "$1" 2>/dev/null
}
ocv_expected() {  # ocv_expected <status json> <0|1>: the versions state the site records, read back
  if [ "$2" = 0 ]; then ocv_none "$1"; else ocv_complete "$1"; fi
}
a_pre() {  # a_pre: READ-ONLY on kind a. This box has no database credential and no route to it. Any mismatch returns non-zero BEFORE any plugin row.
  local url="https://wp-$SITE_A.$SUB.workers.dev" tok products st ocvtxt
  products=$(curl -q -s -o /dev/null -D - -m 120 "$url/?rest_route=/wc/store/v1/products&per_page=1&nocache=$RANDOM" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-wp-total"{print $2}') || products=""
  [ "$products" = 2609 ] || { log "CHECK: published products on $SITE_A (Store API) are '$products', not 2609: STOP"; return 51; }
  tok=$(tf_out "$SITE_A" spike_token); addval operator-token "$tok"
  st=$(curl -q -s -f -m 60 -K <(printf 'header = "x-spike-token: %s"\n' "$tok") "$url/_ocversions?op=status") || st='{}'
  ocv_expected "$st" "$A_OCV" || { log "CHECK: the versions state on $SITE_A is not what the site records (OBJECT_CACHE_VERSIONS=$A_OCV: 1 means the table with its 3 triggers, 0 means no table and no trigger; the laptop prep installs it for 1; this job never does): STOP"; return 60; }
  if [ "$A_OCV" = 0 ]; then ocvtxt="OBJECT_CACHE_VERSIONS=0 read back (no versions table, no triggers: $A_HOST_LABEL has none)"; else ocvtxt="versions table complete with 3 triggers"; fi
  echo "sample store: kind a read back here, not imported: 2609 products by the Store API, $ocvtxt. Orders 900, the prefix and the identity were read and installed by the laptop prep at ${A_PREP_AT}. Load path: ${A_LOAD_PATH}" >> "$O/conditions.txt"
}
a_identity_files() {  # a_identity_files <site> <dir>: the env file and the run record from the password the LAPTOP installed (creds PC_ADMIN_PASSWORD_A); the record is built by pc_lib itself
  local s=$1 d=$2
  PC_A_PW=${PC_ADMIN_PASSWORD_A:-} python3 -I -c 'import json,os,sys
sys.path.insert(0, "tests/plugins"); import pc_lib as P
site, env, rec = sys.argv[1:4]; pw = os.environ["PC_A_PW"]
assert pw and not pw.startswith("-") and all(c.isalnum() or c in "_-" for c in pw)
for path, body in ((env, "PC_ADMIN_PASSWORD=%s\n" % pw), (rec, json.dumps({"site": site, "source": P.IDENTITY_SOURCE, "email": P.admin_identity(site)[1], "login_used": False}, sort_keys=True) + "\n")):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f: f.write(body)' "$s" "$d/env" "$d/rec"
}
tag_rows() {  # tag_rows <rows.jsonl> <text>: every row gets "load_path"; none, or a row that is not an object, fails
  python3 -I -c 'import json,sys
rows=[json.loads(l) for l in open(sys.argv[1]) if l.strip()]
assert rows and all(isinstance(r,dict) for r in rows)
for r in rows: r["load_path"]=sys.argv[2]
open(sys.argv[1]+".tmp","w").write("".join(json.dumps(r,sort_keys=True)+"\n" for r in rows))' "$1" "$2" && mv "$1.tmp" "$1"
}
# END apre
store_check() {
  if [ "$TIER" = b ]; then
    ( . tests/fixtures/sample-store.env; SAMPLE_STORE=$SS WFP_STATE=r2 tests/fixtures/load-sample-store.sh "$SITE_B" ) > "$O/sample-store-$SITE_B.log" 2>&1 || { log "CHECK: sample store did not load on $SITE_B: STOP"; echo "sample store: NOT loaded on $SITE_B" >> "$O/conditions.txt"; exit 50; }
    echo "sample store: loaded on $SITE_B (2609 / 900 / 1 read back by the loader)" >> "$O/conditions.txt"
  else
    a_pre || { arc=$?; echo "sample store: kind a NOT intact" >> "$O/conditions.txt"; exit "$arc"; }
  fi
  STORE_DONE=1
}

# ---- 4. the harness identity: a random admin password per site, put into WordPress's admin row (ID 1) in its native form, then ONE login by pc_run
install_identity() {  # install_identity <site> <a|b>: the password goes through a 600 file and stdin, never argv
  local s=$1 t=$2 d; d=$(mktemp -d "$RT/ident.XXXXXX"); chmod 700 "$d"
  if [ "$t" = a ]; then a_identity_files "$s" "$d" || { log "CHECK: identity files for $s"; exit 62; }; log "identity for $s: from the laptop prep, installed there"; IDENT_DIR=$d; return 0; fi
  python3 -I tests/plugins/pc_lib.py identity "$s" "$RT/vals.extra" "$d/env" "$d/rec" >/dev/null || { log "CHECK: the identity files for $s were not made"; exit 62; }
  # shellcheck disable=SC1091
  . "$d/env" || { log "CHECK: the identity env of $s does not read"; exit 62; }; printf %s "$PC_ADMIN_PASSWORD" > "$d/pw" || exit 62; unset PC_ADMIN_PASSWORD
  php -r '$p = stream_get_contents(STDIN); echo "\$wp" . password_hash(base64_encode(hash_hmac("sha384", $p, "wp-sha384", true)), PASSWORD_BCRYPT);' < "$d/pw" > "$d/hash" || { log "CHECK: the password hash for $s was not made"; exit 62; }
  local tok; tok=$(tf_out "$s" spike_token); addval operator-token "$tok"; addval admin-password "$(cat "$d/pw")"; local O_="https://wp-$s.$SUB.workers.dev" r
  python3 -I -c 'import json,sys; print(json.dumps({"sql": "UPDATE wp_users SET user_pass = ?, user_activation_key = ? WHERE ID = 1", "params": [open(sys.argv[1]).read(), ""]}))' "$d/hash" > "$d/q.ndjson"
  r=$(curl -q -s -m 120 -X POST -K <(printf 'header = "x-spike-token: %s"\n' "$tok") -H 'content-type: application/x-ndjson' --data-binary "@$d/q.ndjson" "$O_/_dbimport?append=1")
  case "$r" in *'"ok":true'*'"statements":1'*) log "identity installed on $s" ;; *) log "CHECK: identity install FAILED on $s"; exit 61 ;; esac
  rm -f "$d/pw" "$d/hash" "$d/q.ndjson" "$d/q.sql"; IDENT_DIR=$d
}

# ---- 5. the harness, for ONE plugin per run. The operator token goes to the tier's ONE route to read the build id, never in a plugin window (pc_run, tests in pc_test.py)
# The bundle holds the base (WooCommerce, active, --base-active) plus this plugin plus the known-bad fixture: the fixture is the control (--controls pc-known-bad), so every
# deploy has its own.
run_harness() {  # run_harness <slug>
  local slug=$1 s=$SITE tier d host bid; host="wp-$s.$SUB.workers.dev"; tier=b-dosql; [ "$TIER" != a ] || tier=a
  # B6: the harness is given the STAGED build id and stops (before any row) when the live site reports another one (pc_run, PC_BUILD_ID).
  bid=$(staged_id "$slug") || { log "CHECK: no valid staged build id for $slug: STOP"; return 72; }
  install_identity "$s" "$TIER"; d=$IDENT_DIR
  ( . "$d/env"
    env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root PC_BASE="https://$host" PC_BUILD_ID="$bid" PC_ZONE="$SUB.workers.dev" PC_ADMIN_PASSWORD="$PC_ADMIN_PASSWORD" PC_OP_TOKEN="$(tf_out "$s" spike_token)" \
      PC_SECRET_VALUES_FILE="$RT/vals.extra" PC_VALUE_CLASSES="${CLASSES// /,}" PC_VALUE_CLASS_FILE="$RT/vals.classes" PC_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" PC_SERVICE="site-$s" PC_LOG_TOKEN="$PC_LOG_TOKEN" \
      python3 -I tests/plugins/pc_run.py --tier "$tier" --live --identity "$d/rec" --work "$RT/work-$s-$slug" --out "$O/rows-$slug" --only "$slug" --controls pc-known-bad --base-active woocommerce ) > "$O/pc-run-$slug.log" 2>&1
  local rx=$?; log "pc_run_${slug}_exit:$rx"
  [ -f "$O/rows-$slug/rows.jsonl" ] && cp "$O/rows-$slug/rows.jsonl" "$O/rows-$slug.jsonl"
  rm -rf "$O/rows-$slug" "$d"
  return $rx
}
collect_rows() {  # collect_rows <slug>: the plugin's row file joins the site's file; kind a rows get the load path first (none, or an untagged row, fails)
  local slug=$1 f=$O/rows-$1.jsonl
  [ -f "$f" ] || return 0
  if [ "$TIER" = a ]; then tag_rows "$O/rows-$slug.jsonl" "$A_LOAD_PATH" || { log "CHECK: the kind a rows are not tagged with the load path"; return 71; }; fi
  cat "$f" >> "$O/rows-$SITE.jsonl" || { log "CHECK: the rows of $slug could not be added to the site file"; return 74; }
  rm -f "$f"
}
deploy_row() {  # deploy_row <slug> <since ms>: the row of a plugin whose deploy failed and rolled back, its cause read from the site's own Worker outcome
  local slug=$1 since=$2 bid tier; tier=b-dosql; [ "$TIER" != a ] || tier=a
  bid=$(staged_id "$slug") || return 72
  env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root PC_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" PC_SERVICE="site-$SITE" PC_LOG_TOKEN="$PC_LOG_TOKEN" \
    python3 -I tests/plugins/pc_deploy_row.py --slug "$slug" --tier "$tier" --build-id "$bid" --since-ms "$since" --out "$O/rows-$slug.jsonl" >> "$O/deploy-row-$slug.log" 2>&1
}

# BEGIN rowcount
# S2 (ernst RV7-ONE): exactly one row per slug of this box, not counting the control row (pc-known-bad), and no other row. rows_ok <rows.jsonl> <slug>...: 0 or non-zero.
rows_ok() {
  python3 -I -c 'import json,sys
f, want = sys.argv[1], sys.argv[2:]
got = sorted(str(json.loads(l).get("slug")) for l in open(f) if l.strip())
got = [s for s in got if s != "pc-known-bad"]
sys.exit(0 if got == sorted(want) and len(set(want)) == len(want) else 1)' "$@"
}
# END rowcount

# BEGIN brick
# RULING BRICK and RULING NOT-OFF (#1649): a plugin that left the b-dosql site broken or not shown as off (pc_run exit 4: it read breaks and could not then be shown as off) is DATA, and the run goes on on a
# FRESH site: the secrets of the bricked site are read first (finalize cannot read them once it is gone), the site is removed, the removal must read back every part gone,
# and the next bundle is a `site add` again with the sample store reloaded. A bricked site is never reused. On tier a nothing is replaced: the MySQL store cannot be reloaded
# from the box (no database credential, by design), so exit 4 on tier a stops the tier (the lead reloads pfa_pc1202 from the laptop before any later tier a box).
brick_mask() {  # the five terraform secrets of $SITE into the mask: each is read ONCE into $v, an empty or failed read stops (return 1), and that same $v is added (#1696 M1 and M8: no second read that could fail open)
  local s=$SITE v
  v=$(tf_out "$s" admin_password 2>/dev/null) || return 1; [ -n "$v" ] || return 1; addval admin-password "$v"
  v=$(tf_out "$s" spike_token 2>/dev/null) || return 1; [ -n "$v" ] || return 1; addval operator-token "$v"
  v=$(tf_out "$s" snapshot_token 2>/dev/null) || return 1; [ -n "$v" ] || return 1; addval snapshot-token "$v"
  v=$(tf_out "$s" invoice_token 2>/dev/null) || return 1; [ -n "$v" ] || return 1; addval invoice-token "$v"
  v=$(tf_out "$s" wp_salt 2>/dev/null) || return 1; [ -n "$v" ] || return 1; addval wp-salt "$v"
}
brick_replace_b() {  # brick_replace_b <slug> [cooldown s, default 75; the test passes a short one, no environment knob]: remove $SITE, read back every part gone, wait, make the next bundle a fresh add with the store reloaded. 0, or 47 / 48. RB_WAITED = the seconds waited.
  local l=$O/remove-brick-$1.log cool=${2:-75} rm_done
  ( export WFP_STATE=r2; pg_guard_wfp && timeout 900 deploy/wfp/site remove "$SITE" ) > "$l" 2>&1 || { log "CHECK: the bricked site $SITE could not be removed ($1): STOP"; return 47; }
  grep -q 'every part is gone' "$l" || { log "CHECK: the removal of $SITE does not read back every part gone ($1): STOP"; return 48; }
  # RULING R2-WAIT (s2h4-b): Cloudflare refuses a same-name R2 bucket for 60 s after it was deleted (10073). The next add of this name waits until 75 s have passed since the removal FINISHED.
  # A 10073 on a FIRST add (no removal before it) is not waited out: it stays a STOP.
  rm_done=$(date +%s); while [ $(( $(date +%s) - rm_done )) -lt "$cool" ]; do sleep 1; done; RB_WAITED=$(( $(date +%s) - rm_done ))
  ADDED=${ADDED% $SITE}; B_ADDED=0; STORE_DONE=0
}
# END brick

# ---- 6. the plugins of this box, in order, one bundle each
STORE_DONE=0; B_ADDED=0; i=0; PRE_ID=""
# C1 is a READ, not a stop (lead ruling 2026-12-03, after s2e-a left pc1202a on a -c build): the live id of the site before this box's first deploy goes into conditions.txt.
if [ "$TIER" = a ]; then L0=$(live_id) || L0=unreadable; echo "site $SITE live build id before this box's first deploy: $L0 (read, not a stop)" >> "$O/conditions.txt"
else echo "site $SITE: added by this box's first bundle (no earlier build)" >> "$O/conditions.txt"; fi
echo "limit (#1696 M4): the temporary R2 credentials minted on this box (tier b: the sample store loader and site remove) are in no value class and no mask; they are never printed and never in a curl argv or the output (deploy/wfp/tests/r2-temp-test.sh, tests/fixtures/tests/clear-uploads-test.sh), the file is removed after the step, and each reaches only its own bucket (up to 6 h for the loader, 1 h for site remove; a replaced site reuses the bucket name), which this job removes." >> "$O/conditions.txt"
for slug in $SLUGS; do
  i=$((i + 1)); log "plugin $i of $nsl: $slug"
  verb=update; [ "$TIER" = a ] || [ "$B_ADDED" = 1 ] || verb=add
  if [ "$verb" = update ]; then PRE_ID=$(live_id) || PRE_ID=""; [ -n "$PRE_ID" ] || { log "CHECK: the live build id of $SITE before the update of $slug is not readable: STOP"; exit 42; }; fi
  since=$(( $(date +%s) * 1000 )); drc=0
  deploy_one "$slug" "$verb" || drc=$?
  if [ "$drc" != 0 ] && [ "$verb" = update ] && deploy_edge_unmeasured_ok "$O/deploy-$slug.log"; then
    log "$slug: edge cache not measured: the update went live and the operator reads passed; guest pages read no HIT, which OBSERVABILITY=1 on kind a causes on the base build too (pagefeather#1857)"
    echo "$slug: edge cache not measured: the update went live and the operator reads passed; guest pages read no HIT, which OBSERVABILITY=1 on kind a causes on the base build too (pagefeather#1857)" >> "$O/conditions.txt"; drc=0
  fi
  if [ "$drc" != 0 ]; then
    [ "$verb" = update ] || { log "deploy $SITE FAILED on its first add ($slug): STOP"; exit 40; }
    deploy_failed_ok "$O/deploy-$slug.log" || { log "deploy $SITE FAILED ($slug) and its log does not show a clean rollback: STOP"; exit 40; }
    rolled_back_ok "$PRE_ID" || { log "CHECK: after the rollback of $slug the site does not read the old build $PRE_ID with a 200 front page: STOP"; exit 44; }
    log "deploy of $slug FAILED and rolled back, and the site reads the old build $PRE_ID with a 200 front page: a row (breaks, cause from the site's own log)"
    echo "$slug: the deploy failed and the site rolled back by itself; no control ran for this bundle because it never went live (the fixture is in it, but not served)." >> "$O/conditions.txt"
    deploy_row "$slug" "$since" || { log "CHECK: no row for the failed deploy of $slug"; exit 73; }
    collect_rows "$slug" || exit $?
    continue
  fi
  [ "$verb" != add ] || B_ADDED=1
  check_bindings
  # #1696 M1: right after the tier's first good deploy the five secrets of the site are read into the mask (tier b needs its admin_password in the harness list before the loader uses it); a failed read stops
  [ "$STORE_DONE" = 1 ] || { tf_secrets "$SITE" || { log "CHECK: the five terraform secrets of $SITE cannot all be read after its first good deploy: STOP"; exit 49; }; store_check; }
  hx=0; run_harness "$slug" || hx=$?
  collect_rows "$slug" || { crx=$?; [ "$hx" != 0 ] || hx=$crx; }
  if [ "$hx" = 4 ] && [ "$TIER" = a ]; then log "tier a: $slug left the site broken (exit 4): its row is kept and the tier STOPS (the store cannot be reloaded from the box)"; exit 4; fi
  if [ "$hx" = 4 ]; then
    log "plugin $slug left $SITE broken (exit 4): its row is kept, the site is thrown away and replaced"
    echo "$slug: could not be shown as off on $SITE (breaks; the row carries deactivate fail, and site_left_broken only when the site was shown broken); the site is thrown away and the next bundle is a fresh site with the store reloaded." >> "$O/conditions.txt"
    brick_mask || { log "CHECK: the secrets of $SITE cannot all be read before its removal ($slug): STOP"; exit 49; }
    brick_replace_b "$slug" || exit $?
    echo "$slug: $SITE was removed and read back gone; the next add waited ${RB_WAITED} s after the removal finished (Cloudflare refuses a same-name R2 bucket for 60 s, error 10073)." >> "$O/conditions.txt"
    continue
  fi
  [ "$hx" = 0 ] || { log "harness exit $hx on $slug: STOP"; exit "$hx"; }
done
rows_ok "$O/rows-$SITE.jsonl" $SLUGS || { log "CHECK: the rows of $SITE are not exactly one per plugin of this box ($nsl): STOP"; exit 45; }
if [ "$TIER" = a ]; then kat="kind a placement $A_PLACEMENT on Hyperdrive to the $A_HOST_LABEL database (versions flag OBJECT_CACHE_VERSIONS=$A_OCV), its store loaded in s1 from the laptop (no import) and read back"; else kat="no kind a site on this box"; fi
echo "vantage: Vultr ${BOX_REGION:-unrecorded} box (plan ${BOX_PLAN:-unrecorded}), tier $TIER only; one bundle per plugin (WooCommerce base, the plugin, the known-bad fixture) on the SAME site, updated in turn; $kat; b-dosql sample store loaded once (2609/900/1); conformance build flags; HTTP_ALLOW_HOSTS absent or the engine default list (read back at every deploy); no browser/AI/search/queue/analytics binding and MAIL_FROM unset (the EMAIL send_email binding every site carries is present on both tiers, measured 2026-12-03); BUILD=0 deploys of builds made by pfjob (ALLOW_PLAIN_BUILD=1, throwaway sites)" >> "$O/conditions.txt"
log "job end"
