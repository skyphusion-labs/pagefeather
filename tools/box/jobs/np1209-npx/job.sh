#!/bin/bash
# np1209 npx job (epic #2002, #2051), PHASE 3 of 3: the TRUSTED JOB. Root, WITH the creds1 file, started by the box only after the untrusted phase exited 0,
# every pfjob process is dead (read back), build-done is marked and /root/creds.env arrived. The box runs it under a time limit (box.py job_timeout_s).
# The second creds (the remove token) come only when this job calls /root/need-creds2.
# THE CLAIM: the PUBLISHED npm package pagefeather@0.4.3 installs a WordPress site on a stock Ubuntu LTS box with NO clone of the repository.
# So every product step below is `npx --yes pagefeather@0.4.3 <subcommand>`, run in a NEW EMPTY folder; the job asserts the folder is empty and that no checkout exists.
# Operator step before create: replace __SITE__ (it must start with np1209; the lead's fixed name is np1209x) and __ZONE__ (the SaaS zone NAME, lower-case DNS name)
# with sed, then read the file back. Both are constants of this text: nothing on the box (no state file, no env) decides which site or zone is removed.
# creds.env keys (a fixed list, checked before the file is read): CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID WFP_SAAS_ZONE_ID PSCALE_ORG PS_CREATE_TOKEN_ID PS_CREATE_TOKEN
#   (the onboarding service token, create_databases only; the job maps it to PLANETSCALE_SERVICE_TOKEN_ID and PLANETSCALE_SERVICE_TOKEN as onboarding.md names them).
# creds2.env keys (box.py CREDS2_KEYS): PS_REMOVE_TOKEN_ID PS_REMOVE_TOKEN: a DATABASE-LEVEL token only (see the README for the access list and its limit).
#   It goes ONLY to the one `npx ... site remove np1209x --delete-data` process (as PLANETSCALE_SERVICE_TOKEN_ID and PLANETSCALE_SERVICE_TOKEN, with PSCALE_ORG and
#   DELETE_DATABASE=<the SITE constant>); creds2.env is removed the moment that process ends. On 0.4.2 the PRODUCT deletes the Hyperdrive config and the PlanetScale
#   database (#2054); NO job-side delete stands in for it, and the job only ASSERTS that both are gone.
# Steps, in order; the first failing one stops the job FAILED and its exact (redacted) output is in the results:
#   01 resolve (the package version and integrity, BEFORE the creds are sourced)   [pre-check of the account: STOP exit 19, no setup, no teardown]
#   02 pscale version and org list            03 onboard planetscale
#   04 setup --zone-name                      05 site add --kind a            06 wp-checks (HTTP)
#   07 pre-remove (onboard.env names this database)    08 need-creds2 (only now)    09 site remove --delete-data (exit 0; exit 3 is a FAIL)
#   10 remove-said (the output says the Hyperdrive config and the database were deleted)    11 hyperdrive-gone (GET only: 404)    12 ps-gone (the create token reads the database: not found)
#   13 teardown --zone-name --yes (ONE run: exit 0 and the done line; exit 3 is a FAIL)    14 readbacks (the zone rulesets list must be empty)
# Outputs (BOX_OUTPUTS="out.tgz STOP.txt?"): /root/out stays EMPTY until finalize ships the scanned copy. Terraform is NOT used, so no state: a failed run leaves its pieces for
# the laptop to remove by name (tools/box/README.md, "The np1209 npx job").
# NOT RUN yet: the first real run is the proof.
set -euo pipefail
export HOME=/root
PKG_VERSION=0.4.3
SPEC=pagefeather@$PKG_VERSION
EXPECT_INTEGRITY=sha512-5a9Xud68RY51/tvBz+qRXaVtDOfdn9BsjmwTWI3knaEJoejdreANIlWXGGHxWZhzBD/DogXgWdiFrsxSDMYAlg==   # npm view pagefeather@0.4.3 dist.integrity, read 2026-12-10
SITE=__SITE__
ZONE=__ZONE__
[[ $EXPECT_INTEGRITY =~ ^sha512-[A-Za-z0-9+/]{86}==$ ]] || { echo "EXPECT_INTEGRITY is not a filled sha512 integrity (replace the placeholder with npm view $SPEC dist.integrity)"; exit 9; }
[[ $SITE =~ ^np1209[a-z0-9-]{0,22}$ ]] || { echo "SITE is not a np1209 site name (the operator replaces __SITE__; it must start with np1209)"; exit 9; }
[[ $ZONE =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]] || { echo "ZONE is not a lower-case DNS name (the operator replaces __ZONE__)"; exit 9; }
RT=/root; OUT=$RT/out; O=$RT/stage; RAW=$RT/job.raw; HOMEJ=/home/pfjob/work
WORK=$RT/np1209-work   # the NEW EMPTY folder every product step runs in
ORIGIN=https://$SITE.$ZONE
CHECKOUT_ROOTS="/root /home/pfjob /opt /srv /tmp"
FALLBACK=fallback.$ZONE
mkdir -p "$OUT" "$O"; chmod 700 "$OUT" "$O"; : > "$RAW"; chmod 600 "$RAW"; : > "$RT/vals.extra"; chmod 600 "$RT/vals.extra"
exec >> "$RAW" 2>&1
log() { echo "$(date -u +%FT%TZ) $*"; }
epoch() { date -u +%s; }   # UTC epoch seconds: never local time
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
stepfile() { echo "$O/step-$(printf %02d "$STEPN")-$1.log"; }
# pfjob_file <path>: 0 only when <path> is a regular file and no part of it is a link (readlink -f gives back the literal path).
pfjob_file() { [ -f "$1" ] && [ "$(readlink -f -- "$1")" = "$1" ]; }
# ---- the redactor and its scan: self-contained (there is NO clone on this box, so no scan.py). Values come from a file, one per line; a value of 8 characters or more is
# replaced by [REDACTED] in every file under the directory (plain, URL-quoted, base64 of the whole value); `check` exits 1 when any form is still present or a file is not a
# regular file. It prints counts and file names, never a value.
cat > "$RT/redact.py" <<'PY'
import base64, os, sys, urllib.parse
mode, vf, root = sys.argv[1], sys.argv[2], sys.argv[3]
vals = sorted({l.rstrip("\n") for l in open(vf, encoding="utf-8", errors="replace") if len(l.rstrip("\n")) >= 8}, key=len, reverse=True)
def forms(v):
    b = v.encode()
    return {b, urllib.parse.quote(v, safe="").encode(), base64.b64encode(b), base64.urlsafe_b64encode(b)}
fs = [sorted(forms(v), key=len, reverse=True) for v in vals]
bad = n_files = n_hits = 0
for dp, dn, fn in os.walk(root):
    for f in fn:
        p = os.path.join(dp, f); n_files += 1
        if os.path.islink(p) or not os.path.isfile(p):
            print("not a regular file:", os.path.relpath(p, root)); bad += 1; continue
        data = open(p, "rb").read(); new = data
        for group in fs:
            for form in group:
                if form and form in new:
                    n_hits += 1
                    if mode == "redact": new = new.replace(form, b"[REDACTED]")
                    else: print("a secret value is present in", os.path.relpath(p, root)); bad += 1
        if mode == "redact" and new != data: open(p, "wb").write(new)
print("%s: %d values, %d files, %d occurrences%s" % (mode, len(vals), n_files, n_hits, ", FAIL" if bad else ""))
sys.exit(1 if bad else 0)
PY
# ---- finalize: mask by value, scan with a control, tar, scan the tar, ship the EXTRACTED copy
finalize() {
  local rc=$? stop="" vf=$RT/vals.txt x="" f ctl
  trap - EXIT
  set +e; set +o pipefail   # finalize must NEVER end early (#1982): a grep that finds nothing, in a pipe or alone, is not a failure here. Every stage below is checked by name.
  log "finalize start (job rc $rc)"
  cp "$RT/findings-prep.txt" "$O/findings-prep.txt" 2> /dev/null || true
  cp "$RAW" "$O/job.log"
  # pfjob's records are DATA: each is ONE fixed name, read only when no part of its path is a link, staged under its own name, capped
  mkdir -p "$O/untrusted"
  for f in untrusted-version.txt untrusted-help.txt untrusted-version.err untrusted-help.err; do pfjob_file "$HOMEJ/$f" && tail -c 200000 "$HOMEJ/$f" > "$O/untrusted/$f"; done
  {  # findings.txt: what the docs and the package did not give us. Fixed words and tool names only.
    echo "# findings: prerequisites and gaps this run met with the published package (no clone on the box)"
    echo "# a missing tool shows as '<tool>: command not found' in a step file; this file lists each, with the step"
    for f in "$O"/step-*.log; do [ -f "$f" ] || continue; grep -ohE '[A-Za-z0-9._+-]+: command not found' "$f" | sort -u | sed "s|^|FINDING step $(basename "$f" .log): needs |"; done
    cat "$RT/findings-prep.txt" 2> /dev/null | grep '^FINDING\|^limit' || true
    echo "FIXED in 0.4.2: site remove --delete-data deletes the Hyperdrive config and the PlanetScale database (#2054; 0.4.1 left both, and the 0.4.1 job deleted them itself); this job deletes nothing and asserts both are gone"
    echo "FIXED in 0.4.2: teardown --yes finishes in ONE run (#2066: it polls each read-back and removes setup's empty marked ruleset); this job runs it once"
    echo "FIXED in 0.4.3: setup polls its create read-backs (#2093: a read-after-write lag failed run 3 on 0.4.2)"
    echo "FINDING setup and teardown need WFP_SAAS_FALLBACK (a name inside the zone) in the environment: --zone-name alone is not enough; this job set fallback.<zone>"
    echo "FINDING site remove needs WFP_KV_ID and WFP_NAMESPACE in the environment (site add derives them); this job read the KV id from the setup output"
    echo "# the job's own steps use python3 -I, curl, sed, grep, awk, tar, date and sleep (ship with Ubuntu); node, npm and pscale come from prep"
  } > "$O/findings.txt"
  if [ "$rc" = 19 ]; then printf 'STOPPED: job rc 19 before any change. Nothing was made by this run.\n' >> "$O/STOP.txt"
  elif [ "$rc" != 0 ]; then printf 'STOPPED: job rc %s at step %s. The site, its Hyperdrive config, its PlanetScale database and the shared pieces may still exist and bill: remove them by name from the laptop (tools/box/README.md).\n' "$rc" "${FAILED_STEP:-before the first step}" >> "$O/STOP.txt"; fi
  # the values to mask: every creds value except the three identifiers, and what the steps added
  { for f in "$RT/creds.env" "$RT/creds2.env"; do [ -r "$f" ] && sed -n -e '/^\(CLOUDFLARE_ACCOUNT_ID\|WFP_SAAS_ZONE_ID\|PSCALE_ORG\)=/d' -e 's/^[A-Za-z_][A-Za-z0-9_]*=//p' "$f"; done; cat "$RT/vals.extra" 2> /dev/null; } | sort -u > "$vf"
  [ -n "$(awk 'length($0) >= 8 { print; exit }' "$vf")" ] || stop="no secret values to mask"
  if [ -z "$stop" ]; then ctl=$(mktemp -d "$RT/ctl.XXXXXX"); awk 'length($0) >= 8 { print; exit }' "$vf" > "$ctl/planted.txt"; if python3 -I "$RT/redact.py" check "$vf" "$ctl" > /dev/null 2>&1; then stop="the scan did not find a planted value (control)"; fi; rm -rf "$ctl"; fi
  [ -n "$stop" ] || { python3 -I "$RT/redact.py" redact "$vf" "$O" > "$O/finalize.log" 2>&1 || stop="redact failed"; }
  [ -n "$stop" ] || { python3 -I "$RT/redact.py" check "$vf" "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed"; }
  [ -n "$stop" ] || { tar -czf "$RT/out.tgz.tmp" -C "$O" . || stop="tar failed"; }
  if [ -z "$stop" ]; then x=$(mktemp -d "$RT/tarcheck.XXXXXX"); tar -xzf "$RT/out.tgz.tmp" -C "$x" && python3 -I "$RT/redact.py" check "$vf" "$x" >> "$O/finalize.log" 2>&1 || stop="the scan of the tar contents failed"; fi
  if [ -n "$stop" ]; then find "$O" -mindepth 1 -delete; find "$OUT" -mindepth 1 -delete; rm -f "$RT/out.tgz.tmp"; [ -z "$x" ] || rm -rf "$x"; printf 'STOPPED: %s\n' "$stop" > "$OUT/STOP.txt"; exit $(( rc > 20 ? rc : 20 )); fi
  for f in "$x"/*; do [ -f "$f" ] && [ ! -L "$f" ] && mv "$f" "$OUT/"; done; rm -rf "$x"; find "$O" -mindepth 1 -delete
  if ! mv "$RT/out.tgz.tmp" "$OUT/out.tgz"; then printf 'STOPPED: the final move of out.tgz failed\n' > "$OUT/STOP.txt"; exit $(( rc > 20 ? rc : 20 )); fi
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
ckmsg=$(creds_keys_ok "$RT/creds.env" "CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID WFP_SAAS_ZONE_ID PSCALE_ORG PS_CREATE_TOKEN_ID PS_CREATE_TOKEN") || { log "CHECK: $ckmsg: STOP"; printf 'STOPPED: %s\n' "$ckmsg" > "$O/STOP.txt"; exit 19; }
# ---- the NEW EMPTY folder, and no checkout anywhere the job could be using: every product step runs from the npx cache, which is not a checkout
no_checkout() {
  local hit r
  mkdir -p "$WORK" || return 1
  [ -z "$(ls -A "$WORK")" ] || { echo "CHECK: the work folder is not empty"; return 1; }
  for r in $CHECKOUT_ROOTS; do
    [ -d "$r" ] || continue
    hit=$(find "$r" -xdev \( -name .npm -o -name node_modules -o -name work \) -prune -o \( -type d -name .git -o -type f -path '*/deploy/provision/cli.mjs' \) -print -quit 2> /dev/null) || true
    [ -z "$hit" ] || { echo "CHECK: a checkout of the repository is on this box (under $r)"; return 1; }
  done
  echo "work folder $WORK is new and empty; no checkout under: $CHECKOUT_ROOTS"
}
step no-checkout no_checkout
# ---- 01 the package, BEFORE the creds are sourced: npm and npx run without a credential in their environment
resolve() {
  local v i e g lk n=0
  # what npx RUNS must be what the registry answer below describes: no npx cache, node_modules, package.json, .npmrc, global install, npm config variable or registry override may exist first
  for e in "$HOME/.npm/_npx" "$HOME/node_modules" "$HOME/package.json" "$HOME/.npmrc"; do
    [ ! -e "$e" ] || { echo "CHECK: $e exists before the first npx run: the pin would not describe what runs"; return 1; }
  done
  g=$(env | grep -iE '^npm_config_' | cut -d= -f1 || true)
  [ -z "$g" ] || { echo "CHECK: an npm config variable is set: $g"; return 1; }
  g=$(npm config get registry) || return 1
  [ "$g" = https://registry.npmjs.org/ ] || { echo "CHECK: the npm registry is not https://registry.npmjs.org/"; return 1; }
  g=$(npm ls -g --depth=0 --parseable 2>&1 || true)
  case $g in *pagefeather*) echo "CHECK: a global install of pagefeather exists"; return 1;; esac
  cd "$WORK" || return 1
  v=$(npm view "$SPEC" version) || return 1
  i=$(npm view "$SPEC" dist.integrity) || return 1
  echo "npm view $SPEC version: $v"; echo "npm view $SPEC dist.integrity: $i"
  npm view "$SPEC" dist.attestations.url 2> /dev/null | sed 's/^/npm view dist.attestations.url: /' || true
  [ "$v" = "$PKG_VERSION" ] || { echo "CHECK: npm resolved version $v, not $PKG_VERSION"; return 1; }
  [ "$i" = "$EXPECT_INTEGRITY" ] || { echo "CHECK: the integrity npm serves is not the pinned one"; return 1; }
  v=$(npx --yes "$SPEC" --version) || return 1
  echo "npx $SPEC --version: $v"
  [ "$v" = "$PKG_VERSION" ] || { echo "CHECK: the package prints version $v, not $PKG_VERSION"; return 1; }
  for lk in "$HOME"/.npm/_npx/*/node_modules/.package-lock.json; do   # what the install put on disk, read back: exactly the pinned package, with the pinned integrity
    [ -f "$lk" ] || continue
    n=$((n + 1))
    python3 -I -c 'import json,sys; p=json.load(open(sys.argv[1])).get("packages") or {}; ok = set(p) == {"node_modules/pagefeather"} and p["node_modules/pagefeather"].get("integrity") == sys.argv[2]; print("hidden lockfile: packages", sorted(p), "integrity matches the pin:", ok); sys.exit(0 if ok else 1)' "$lk" "$EXPECT_INTEGRITY" || { echo "CHECK: the npx install is not exactly the pinned package"; return 1; }
  done
  [ "$n" = 1 ] || { echo "CHECK: expected one npx hidden lockfile, found $n"; return 1; }
  for i in "$HOME"/.npm/_npx/*/node_modules/pagefeather/package.json; do [ -f "$i" ] && echo "npx cache package.json: $i version $(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$i")"; done
  [ -z "$(ls -A "$WORK")" ] || { echo "CHECK: npx wrote into the work folder"; return 1; }
}
step resolve resolve
set -a; . "$RT/creds.env"; set +a
addval "$CLOUDFLARE_API_TOKEN"; addval "$PS_CREATE_TOKEN"; addval "$PS_CREATE_TOKEN_ID"
export -n PS_CREATE_TOKEN_ID PS_CREATE_TOKEN   # shell variables only: no child holds the create token. The functions that need it (pscale_ok, onboard, ps_gone, readbacks) export the pair for themselves.
export CLOUDFLARE_ACCOUNT_ID WFP_SAAS_ZONE_ID PSCALE_ORG
export WFP_SAAS_FALLBACK=$FALLBACK
# #2067: the harness guard. This job has NO clone on the box (that is its claim), so it carries the core of tests/prod-guard.sh BYTE FOR BYTE
# between the two marker lines below; tests/prod-guard-test.sh compares the block with the file. It refuses the production account and the
# production site map by id, before the first write (the onboarding makes a Hyperdrive config), again before site add, and in the remove subshell.
# BEGIN pg-core
# The core has no dependency: a job that must stand alone (np1209, no clone on the box) carries this block byte for byte; the test compares.
pg_account_is_prod() { case $1 in fabcb25d*) return 0 ;; esac; return 1; }
pg_sitemap_is_prod() { case $1 in 6b50a17e*) return 0 ;; esac; return 1; }
pg_check_account() {  # pg_check_account <id>: 0 only when <id> is an account id and not the production one. Prints at most 8 characters of an id.
  local a
  a=$(printf '%s' "${1-}" | tr 'A-F' 'a-f')
  [[ $a =~ ^[0-9a-f]{32}$ ]] || { echo "harness guard: the account id is missing or is not 32 hex characters: REFUSED" >&2; return 1; }
  if pg_account_is_prod "$a"; then echo "harness guard: the account is the PRODUCTION account (${a:0:8}...): a harness runs on a test account only: REFUSED" >&2; return 1; fi
  return 0
}
pg_check_sitemap() {  # pg_check_sitemap <id>: 0 only when <id> was read, is a KV namespace id and is not the production site map
  local k
  k=$(printf '%s' "${1-}" | tr 'A-F' 'a-f')
  [[ $k =~ ^[0-9a-f]{32}$ ]] || { echo "harness guard: the site map id is missing or could not be read (not 32 hex characters): REFUSED" >&2; return 1; }
  if pg_sitemap_is_prod "$k"; then echo "harness guard: the site map is the PRODUCTION one (${k:0:8}...): a harness writes to a test stack only: REFUSED" >&2; return 1; fi
  return 0
}
# END pg-core
guard_account() { pg_check_account "$CLOUDFLARE_ACCOUNT_ID" || { FAILED_STEP="harness guard (the account)"; log "CHECK: the harness guard refused the account: STOP"; exit 23; }; }
guard_account
cfget() {  # cfget <path> <outfile>: prints the HTTP code; the body is in <outfile>. The token goes to curl on a config line, never argv.
  curl -q -sS -o "$2" -w '%{http_code}' -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/$1"
}
# Cloudflare's managed rulesets are always on a Pro zone. Count only zone-kind rulesets.
# An invalid list cannot establish that the zone has none.
ruleset_counts() {
  python3 -I - "$1" <<'PY_RULESETS'
import collections, json, sys

try:
    with open(sys.argv[1]) as source:
        response = json.load(source)
except (OSError, ValueError):
    sys.exit(1)
if not isinstance(response, dict) or response.get("success") is not True:
    sys.exit(1)
rulesets = response.get("result")
if not isinstance(rulesets, list):
    sys.exit(1)
counts = collections.Counter()
for ruleset in rulesets:
    if not isinstance(ruleset, dict):
        sys.exit(1)
    kind = ruleset.get("kind")
    if not isinstance(kind, str) or not kind:
        sys.exit(1)
    counts[kind] += 1
print("%d|%s" % (counts.get("zone", 0), ", ".join("%d %s" % (n, k) for k, n in sorted(counts.items())) or "none"))
PY_RULESETS
}
# ---- the PRE-CHECK of the account (lead addendum, sprint psa1206 shares this account). The shared pieces must be OURS or absent: a WfP namespace already present, a fallback
# origin already set, or a 100:: DNS record already on the zone means they are not ours. Then STOP, exit 19: no setup and no teardown --yes is ever run. A read that fails is a STOP too
# (absence is not proven). Counts only in the record.
precheck() {
  local code n=0 bad=0 zn out kinds
  code=$(cfget "zones/$WFP_SAAS_ZONE_ID" "$RT/pre-zone.json") || { echo "the zone could not be read (the request failed)"; return 1; }
  zn=$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["result"]["name"] if d.get("success") else "")' "$RT/pre-zone.json" 2> /dev/null) || zn=""
  if [ "$code" != 200 ] || [ "$zn" != "$ZONE" ]; then echo "STOP: the zone read answered HTTP $code and its name is not the constant ZONE"; bad=1; fi
  code=$(cfget "accounts/$CLOUDFLARE_ACCOUNT_ID/workers/dispatch/namespaces" "$RT/pre-ns.json") || code=0
  n=$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); r=d.get("result") or []; print(len(r) if d.get("success") and isinstance(r,list) else -1)' "$RT/pre-ns.json" 2> /dev/null) || n=-1
  if [ "$code" != 200 ] || [ "$n" -lt 0 ]; then echo "STOP: the WfP namespace list could not be read (HTTP $code)"; bad=1
  elif [ "$n" -gt 0 ]; then echo "STOP: $n WfP namespace(s) are already in this account: the shared pieces are not ours"; bad=1
  else echo "ok: no WfP namespace in the account"; fi
  code=$(cfget "zones/$WFP_SAAS_ZONE_ID/custom_hostnames/fallback_origin" "$RT/pre-fo.json") || code=0
  n=$(python3 -I -c '
import json, sys
try: d = json.load(open(sys.argv[1]))
except Exception: print("unreadable"); sys.exit(0)
code = sys.argv[2]; errs = [e.get("code") for e in (d.get("errors") or [])]
r = d.get("result") or {}
if code == "404" and 1551 in errs: print("absent")
elif code == "200" and d.get("success") and not (r.get("origin") if isinstance(r, dict) else r): print("absent")
elif code == "200" and d.get("success"): print("set")
else: print("unreadable")' "$RT/pre-fo.json" "$code" 2> /dev/null) || n=unreadable
  case $n in absent) echo "ok: no fallback origin is set on the zone";; set) echo "STOP: a fallback origin is already set on the zone: the shared pieces are not ours"; bad=1;; *) echo "STOP: the fallback origin could not be read (HTTP $code)"; bad=1;; esac
  code=$(cfget "zones/$WFP_SAAS_ZONE_ID/dns_records?content=100%3A%3A&per_page=100" "$RT/pre-dns.json") || code=0
  n=$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); r=d.get("result"); print(len([x for x in r if x.get("content")=="100::"]) if d.get("success") and isinstance(r,list) else -1)' "$RT/pre-dns.json" 2> /dev/null) || n=-1
  if [ "$code" != 200 ] || [ "$n" -lt 0 ]; then echo "STOP: the 100:: DNS records could not be read (HTTP $code)"; bad=1
  elif [ "$n" -gt 0 ]; then echo "STOP: $n DNS record(s) with content 100:: are already on the zone: the shared pieces are not ours"; bad=1
  else echo "ok: no 100:: DNS record on the zone"; fi
  code=$(cfget "zones/$WFP_SAAS_ZONE_ID/rulesets" "$RT/pre-rs.json") || code=0
  out=$(ruleset_counts "$RT/pre-rs.json" 2> /dev/null) || out="-1|unreadable"
  n=${out%%|*}; kinds=${out#*|}
  if [ "$code" != 200 ] || [ "$n" -lt 0 ]; then echo "STOP: the zone rulesets could not be read (HTTP $code)"; bad=1
  elif [ "$n" -gt 0 ]; then echo "STOP: $n zone-kind ruleset(s) are already on the zone (by kind: $kinds): the shared pieces are not ours (and the final empty check would not mean anything)"; bad=1
  else echo "ok: no zone-kind ruleset on the zone (by kind: $kinds)"; fi
  return "$bad"
}
pre_rc=0; precheck > "$O/precheck.log" 2>&1 || pre_rc=$?
if [ "$pre_rc" != 0 ]; then
  log "PRECHECK: the shared pieces are not ours (or could not be read): STOP, no setup, no teardown"
  { echo "STOPPED: the account pre-check failed (the shared pieces are not ours, or could not be read); no setup and no teardown was run."; grep '^STOP' "$O/precheck.log"; } > "$O/STOP.txt"
  exit 19
fi
log "precheck ok"
# ---- 02, 03 pscale and the onboarding
pscale_ok() {
  local PLANETSCALE_SERVICE_TOKEN_ID=$PS_CREATE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN=$PS_CREATE_TOKEN
  export PLANETSCALE_SERVICE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN
  pscale version || return 1; pscale org list || return 1
}
step pscale pscale_ok
onboard() {
  local PLANETSCALE_SERVICE_TOKEN_ID=$PS_CREATE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN=$PS_CREATE_TOKEN
  export PLANETSCALE_SERVICE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN
  cd "$WORK" || return 1
  npx --yes "$SPEC" onboard planetscale --name "$SITE" --out "$WORK/onboard.env" || return 1
  python3 -I -c 'import os,sys; sys.exit(0 if (os.stat(sys.argv[1]).st_mode & 0o777) == 0o600 else 1)' "$WORK/onboard.env" || { echo "CHECK: onboard.env is not mode 600"; return 1; }
  grep -q '^HYPERDRIVE_ID=[0-9a-f]\{32\}$' "$WORK/onboard.env" || { echo "CHECK: onboard.env has no HYPERDRIVE_ID"; return 1; }
  grep -q "^PS_DATABASE=$SITE\$" "$WORK/onboard.env" && grep -q "^PS_ORG=$PSCALE_ORG\$" "$WORK/onboard.env" || { echo "CHECK: onboard.env does not name this site database and organization"; return 1; }
  pscale api "organizations/$PSCALE_ORG/databases/$SITE" > "$RT/db-read.json" || return 1
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print("cloudflare_billed:", d.get("cloudflare_billed")); sys.exit(0 if d.get("cloudflare_billed") is True else 1)' "$RT/db-read.json"
}
step onboard onboard
HID=$(sed -n 's/^HYPERDRIVE_ID=\([0-9a-f]\{32\}\)$/\1/p' "$WORK/onboard.env")
[ -n "$HID" ] || { FAILED_STEP="read the hyperdrive id"; exit 22; }
# ---- 04 setup
setup_zone() { cd "$WORK" || return 1; npx --yes "$SPEC" setup --zone-name "$ZONE" || return 1; }
step setup setup_zone
KVID=$(sed -n 's/^setup done\. WFP_KV_ID=\([0-9a-f]\{32\}\)$/\1/p' "$(stepfile setup)")
[ -n "$KVID" ] || { FAILED_STEP="read the site map id from the setup output"; exit 22; }
guard_account; pg_check_sitemap "$KVID" || { FAILED_STEP="harness guard (the site map)"; log "CHECK: the harness guard refused the site map: STOP"; exit 23; }   # #2067: before the site is added
# ---- 05 site add (kind a, MySQL through Hyperdrive, the onboard contract). stdout is the JSON that holds the admin password ONCE: it goes to a root file, never to a step log.
site_add() {
  cd "$WORK" || return 1
  npx --yes "$SPEC" site add "$SITE" --kind a --hyperdrive "$HID" > "$RT/add.json" || return 1
  python3 -I -c '
import json, sys
d = json.load(open(sys.argv[1])); a = d.get("admin") or {}
pw = a.pop("password", None)
print(json.dumps(d, indent=2)); print("admin password present:", bool(pw))
sys.exit(0 if d.get("installed") is True and pw else 1)' "$RT/add.json"
}
chmod 600 "$RT/vals.extra"; : > "$RT/add.json"; chmod 600 "$RT/add.json"
step site-add site_add
T_ADD=$(epoch)
ADMINPW=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["admin"]["password"])' "$RT/add.json") || { FAILED_STEP="read the admin password"; exit 22; }
addval "$ADMINPW"
echo "site add finished at epoch $T_ADD (UTC)" >> "$O/epochs.txt"
# ---- 06 the HTTP checks on https://<site>.<zone>/ (one User-Agent on every request: Cloudflare answers Python-urllib with 403 error 1010)
cat > "$RT/wpcheck.py" <<'PY'
import http.cookiejar, os, sys, time, urllib.error, urllib.parse, urllib.request
o = os.environ["ORIGIN"]; pw = os.environ.pop("WPPW")
UA = "pf-np1209-npx/1"
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k): return None
jar = http.cookiejar.CookieJar()
plain = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
nored = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect)
def get(op, url):
    try:
        with op.open(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=120) as r: return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e: return e.code, e.read().decode("utf-8", "replace")
    except (urllib.error.URLError, OSError): return 0, ""
bad = 0
def want(name, ok, detail):
    global bad
    print(("ok   " if ok else "FAIL ") + name + " " + detail); bad += 0 if ok else 1
st = 0
for i in range(int(os.environ.get("TRIES", "12"))):   # the new host can need a minute to answer: bounded, never forever
    st, b = get(plain, o + "/")
    if st == 200: break
    time.sleep(10)
want("home answers 200", st == 200, "(HTTP %s)" % st)
st, b = get(plain, o + "/wp-login.php")
want("wp-login.php answers 200", st == 200, "(HTTP %s)" % st)
form = urllib.parse.urlencode({"log": "admin", "pwd": pw, "testcookie": "1", "wp-submit": "Log In", "redirect_to": o + "/wp-admin/"}).encode()
try:
    with nored.open(urllib.request.Request(o + "/wp-login.php", data=form, headers={"User-Agent": UA, "content-type": "application/x-www-form-urlencoded"}), timeout=120) as r: st = r.status
except urllib.error.HTTPError as e: st = e.code
want("admin login answers 302", st == 302, "(HTTP %s)" % st)
st, b = get(plain, o + "/wp-admin/")
want("/wp-admin/ answers 200 and shows the Dashboard", st == 200 and "Dashboard" in b, "(HTTP %s)" % st)
sys.exit(1 if bad else 0)
PY
wpcheck() { ORIGIN=$ORIGIN WPPW=$ADMINPW python3 -I "$RT/wpcheck.py"; }
step wp-checks wpcheck
echo "wp-checks finished at epoch $(epoch) (UTC)" >> "$O/epochs.txt"
# ---- the remove. On 0.4.2 the PRODUCT's own `site remove --delete-data` deletes the site, its Hyperdrive config and its PlanetScale database (#2054, deploy/provision/data-teardown.mjs);
# NO job-side delete stands in for it. The job asserts the result: the remove output, a Hyperdrive GET (404) and a PlanetScale read (not found).
pre_remove() {  # before the remove token arrives: the database named in onboard.env is this site's database
  grep -q "^PS_DATABASE=$SITE\$" "$WORK/onboard.env" || { echo "CHECK: onboard.env does not name the database $SITE"; return 1; }
}
step pre-remove pre_remove
# the second creds arrive only now, right before the remove
need_creds2() { /root/need-creds2; }
step need-creds2 need_creds2
ckmsg=$(creds_keys_ok "$RT/creds2.env" "PS_REMOVE_TOKEN_ID PS_REMOVE_TOKEN") || { log "CHECK: $ckmsg: STOP"; exit 21; }
addval "$(sed -n 's/^PS_REMOVE_TOKEN=//p' "$RT/creds2.env")"; addval "$(sed -n 's/^PS_REMOVE_TOKEN_ID=//p' "$RT/creds2.env")"
site_remove() (  # a SUBSHELL: the remove token is in the environment of the one remove process below and nowhere else; creds2.env is removed the moment it ends. DELETE_DATABASE is the constant SITE.
  cd "$WORK" || exit 1
  pg_check_account "$CLOUDFLARE_ACCOUNT_ID" && pg_check_sitemap "$KVID" || exit 23   # #2067: in this subshell, before the write
  . "$RT/creds2.env"
  rc=0
  env WFP_KV_ID="$KVID" WFP_NAMESPACE=wp-wfp PLANETSCALE_SERVICE_TOKEN_ID="$PS_REMOVE_TOKEN_ID" PLANETSCALE_SERVICE_TOKEN="$PS_REMOVE_TOKEN" DELETE_DATABASE="$SITE" npx --yes "$SPEC" site remove "$SITE" --delete-data --confirm "$SITE" || rc=$?
  rm -f "$RT/creds2.env"
  exit "$rc"
)
step site-remove site_remove   # exit 0 only: exit 3 (KEPT, PARTIAL) is a FAIL
RMLOG=$(stepfile site-remove)
remove_said() {
  grep -qF "  deleted: Hyperdrive config $HID is gone (read back HTTP 404)" "$RMLOG" || { echo "CHECK: the remove output does not say the Hyperdrive config was deleted"; return 1; }
  grep -qF "  deleted: PlanetScale database $SITE (organization $PSCALE_ORG) is gone (read back HTTP 404" "$RMLOG" || { echo "CHECK: the remove output does not say the PlanetScale database was deleted"; return 1; }
  ! grep -q 'LEFT BEHIND' "$RMLOG" || { echo "CHECK: the remove output names a part it left behind"; return 1; }
}
step remove-said remove_said
hd_gone() {  # GET only: the job deletes nothing
  local c
  c=$(cfget "accounts/$CLOUDFLARE_ACCOUNT_ID/hyperdrive/configs/$HID" "$RT/hd-get.json") || return 1
  echo "GET hyperdrive config $HID after the remove: HTTP $c"
  [ "$c" = 404 ] || return 1
}
step hyperdrive-gone hd_gone
ps_gone() {
  local rc=0 out PLANETSCALE_SERVICE_TOKEN_ID=$PS_CREATE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN=$PS_CREATE_TOKEN
  export PLANETSCALE_SERVICE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN
  out=$(pscale api "organizations/$PSCALE_ORG/databases/$SITE" 2>&1) || rc=$?
  echo "pscale api read of the database with the create token: exit $rc"; echo "$out"
  [ "$rc" != 0 ] && grep -qiE 'not.?found|does not exist|404' <<< "$out" || { echo "CHECK: the create token still reads the database, or the read failed for another reason"; return 1; }
}
step ps-gone ps_gone
# ---- teardown: exit 0 and the done line. Exit 3 ("NOT complete") is a FAIL here.
teardown_zone() {
  local rc=0
  cd "$WORK" || return 1
  npx --yes "$SPEC" teardown --zone-name "$ZONE" --yes > "$RT/teardown.out" 2>&1 || rc=$?
  cat "$RT/teardown.out"; echo "teardown exit $rc"
  [ "$rc" = 0 ] || return 1
  grep -qx 'teardown done: every piece was deleted and read back gone\.' "$RT/teardown.out" || { echo "CHECK: no teardown done line"; return 1; }
}
step teardown teardown_zone
# ---- list read-backs with the run token: none of the run's names (or the shared pieces) are left
readbacks() {
  local c names out n left=0 PLANETSCALE_SERVICE_TOKEN_ID=$PS_CREATE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN=$PS_CREATE_TOKEN
  export PLANETSCALE_SERVICE_TOKEN_ID PLANETSCALE_SERVICE_TOKEN
  c=$(cfget "accounts/$CLOUDFLARE_ACCOUNT_ID/workers/dispatch/namespaces" "$RT/rb-ns.json") || return 1; echo "WfP namespaces: HTTP $c: $(python3 -I -c 'import json,sys; print([n.get("namespace_name") for n in json.load(open(sys.argv[1])).get("result") or []])' "$RT/rb-ns.json")"
  [ "$c" = 200 ] && python3 -I -c 'import json,sys; sys.exit(1 if (json.load(open(sys.argv[1])).get("result") or []) else 0)' "$RT/rb-ns.json" || { echo "CHECK: a WfP namespace is left"; left=1; }
  c=$(cfget "accounts/$CLOUDFLARE_ACCOUNT_ID/storage/kv/namespaces?per_page=100" "$RT/rb-kv.json") || return 1; echo "KV namespaces: HTTP $c: $(python3 -I -c 'import json,sys; print([n.get("title") for n in json.load(open(sys.argv[1])).get("result") or []])' "$RT/rb-kv.json")"
  [ "$c" = 200 ] && ! grep -qE "wp-wfp-sites|wp-wfp-$SITE" "$RT/rb-kv.json" || { echo "CHECK: a KV namespace of the run is left"; left=1; }
  c=$(cfget "accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts" "$RT/rb-sc.json") || return 1; echo "Workers scripts: HTTP $c: $(python3 -I -c 'import json,sys; print([n.get("id") for n in json.load(open(sys.argv[1])).get("result") or []])' "$RT/rb-sc.json")"
  [ "$c" = 200 ] && ! grep -qE '"(wp-dispatch|wp-wfp-outbound)"' "$RT/rb-sc.json" || { echo "CHECK: a Worker of the shared pieces is left"; left=1; }
  c=$(cfget "accounts/$CLOUDFLARE_ACCOUNT_ID/hyperdrive/configs" "$RT/rb-hd.json") || return 1; echo "Hyperdrive configs: HTTP $c: $(python3 -I -c 'import json,sys; print([n.get("name") for n in json.load(open(sys.argv[1])).get("result") or []])' "$RT/rb-hd.json")"
  [ "$c" = 200 ] && ! grep -qE "\"$HID\"|\"$SITE\"|\"wp-wfp-$SITE\"" "$RT/rb-hd.json" || { echo "CHECK: a Hyperdrive config of the run is left"; left=1; }
  c=$(cfget "zones/$WFP_SAAS_ZONE_ID/workers/routes" "$RT/rb-rt.json") || return 1; echo "zone routes: HTTP $c: $(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1])).get("result") or []))' "$RT/rb-rt.json") route(s)"
  [ "$c" = 200 ] && python3 -I -c 'import json,sys; sys.exit(1 if (json.load(open(sys.argv[1])).get("result") or []) else 0)' "$RT/rb-rt.json" || { echo "CHECK: a zone route is left"; left=1; }
  c=$(cfget "zones/$WFP_SAAS_ZONE_ID/rulesets" "$RT/rb-rs.json") || return 1
  out=$(ruleset_counts "$RT/rb-rs.json" 2> /dev/null) || out="-1|unreadable"
  n=${out%%|*}
  echo "zone rulesets: HTTP $c: $n zone-kind (by kind: ${out#*|})"
  { [ "$c" = 200 ] && [ "$n" = 0 ]; } || { echo "CHECK: a zone-kind ruleset is left (a setup container), or the list cannot be read"; left=1; }
  c=$(cfget "zones/$WFP_SAAS_ZONE_ID/dns_records?content=100%3A%3A&per_page=100" "$RT/rb-dns.json") || return 1; echo "DNS records 100:: : HTTP $c: $(python3 -I -c 'import json,sys; print(len([x for x in json.load(open(sys.argv[1])).get("result") or [] if x.get("content")=="100::"]))' "$RT/rb-dns.json") record(s)"
  [ "$c" = 200 ] && python3 -I -c 'import json,sys; sys.exit(1 if [x for x in json.load(open(sys.argv[1])).get("result") or [] if x.get("content")=="100::"] else 0)' "$RT/rb-dns.json" || { echo "CHECK: a 100:: DNS record is left"; left=1; }
  c=$(cfget "zones/$WFP_SAAS_ZONE_ID/custom_hostnames?per_page=50" "$RT/rb-ch.json") || return 1; echo "custom hostnames: HTTP $c: $(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1])).get("result") or []))' "$RT/rb-ch.json") hostname(s)"
  [ "$c" = 200 ] && python3 -I -c 'import json,sys; sys.exit(1 if (json.load(open(sys.argv[1])).get("result") or []) else 0)' "$RT/rb-ch.json" || { echo "CHECK: a custom hostname is left"; left=1; }
  c=$(cfget "accounts/$CLOUDFLARE_ACCOUNT_ID/r2/buckets" "$RT/rb-r2.json") || return 1; echo "R2 buckets: HTTP $c"
  [ "$c" = 200 ] && ! grep -q "wp-wfp-$SITE" "$RT/rb-r2.json" || { echo "CHECK: the media bucket of the run is left"; left=1; }
  echo "pscale org list:"; pscale org list || return 1
  return "$left"
}
step readbacks readbacks
echo "np1209 npx job ok"
