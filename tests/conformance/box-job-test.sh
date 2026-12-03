#!/bin/bash
# box-job.sh finalize path, executed (RV-1629 B1 B2, RV-1629b B1 B2 B3, TM-WC1202 T12 T14): a fake /root with canary secrets
# in every encoding, the job's EXIT trap run on its own (BOX_FINALIZE_ONLY=1 with a test body), then 0 canaries in out.tgz,
# in /root/out and in the box.log stand-in. Every gate has a MUTANT run: a copy of the script (or the tooling) with that one
# gate removed. The test passes the mutant only if the canary LEAKS or the assertion FAILS there, so each assertion is shown
# able to go red (a stub that cannot fail proves nothing).
set -u
here=$(cd "$(dirname "$0")" && pwd); fails=0
ok() { if [ "$2" = 0 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/box-job-test.XXXXXX"); trap 'rm -rf "$T"; pkill -P $$ 2>/dev/null' EXIT
CF=CFcanaryTOKEN_aaaa1111bbbb; BR=BRcanaryTOKEN_cccc2222dddd; SEED=SEEDcanaryPW_eeee3333ffff
APW=ADMINpwCANARY_k3Jv9QxLm2; SPK=SPIKEtokCANARY_p8Rz4TnWq7; SNP=SNAPtokCANARY_h5Yb1VcXd6; INV=INVtokCANARY_m2Wg7LsKa9; SLT=SALTCANARY_u4Ne8DfPr3

mkroot() {  # mkroot <dir> <conformance dir>
  local r=$1; mkdir -p "$r/pf/tests/fixtures" "$r/pf/deploy/wfp" "$r/pf/spikes/b2-wordpress" "$r/seed-wc-x" "$r/out" "$r/stage" "$r/tfvals"
  ln -s "$2" "$r/pf/tests/conformance"
  printf 'CLOUDFLARE_API_TOKEN=%s\nCLOUDFLARE_ACCOUNT_ID=acct0123456789\nBROWSER_RUN_TOKEN=%s\n' "$CF" "$BR" > "$r/creds.env"
  printf 'export WP_USERNAME=admin\nexport WP_PASSWORD=%s\n' "$SEED" > "$r/seed-wc-x/creds.env"
  printf 'Pw"s/p+q=xZ12abc\n' > "$r/vals.extra"
  { echo 'seed ok'; echo "password: 'DUMMYsitePW12345'"; echo 'trace of something' ; } > "$r/stage/run-wc.log"
  echo 'seed wc: login ok login_attempts=2' > "$r/stage/seed-wc.log"
  printf 'PK\003\004zipbytes' > "$r/stage/trace.zip"; printf 'har' > "$r/stage/net.har"
  # stand-ins for the deploy tooling finalize calls (the real ones need a Cloudflare account): terraform outputs, the settings record, site remove
  echo 'export ACCOUNT_ID=acct0123456789' > "$r/pf/deploy/wfp/reference.env"
  cat > "$r/pf/deploy/wfp/lib.sh" <<'EOT'
ROOT=/nonexistent-lib-root   # the real lib.sh sets ROOT to the repo root (#1656): a job that reads $ROOT after sourcing it gets this
tfr() { local n=${!#}; case "$*" in *"output -raw"*) [ -f "$BOX_ROOT/tfvals/$n" ] && cat "$BOX_ROOT/tfvals/$n" || return 1;; esac; return 0; }
EOT
  cat > "$r/pf/deploy/wfp/site_settings.py" <<'EOT'
import json, sys
open(sys.argv[3], "w").write(json.dumps({"v": 1, "settings": {"CRON_INTERVAL_MS": "30000"}}))
EOT
  cat > "$r/pf/deploy/wfp/site" <<'EOT'
#!/bin/bash
[ "$1" = remove ] || exit 2
rm -f "$BOX_ROOT"/tfvals/*   # a removed site takes its terraform outputs with it (#1657): a read after the remove finds nothing
[ ! -f "$BOX_ROOT/remove.sleep" ] || exec sleep "$(cat "$BOX_ROOT/remove.sleep")"
exit "$(cat "$BOX_ROOT/remove.rc" 2>/dev/null || echo 0)"
EOT
  chmod +x "$r/pf/deploy/wfp/site"
  cat > "$r/pf/tests/fixtures/load-sample-store.sh" <<'EOT'
#!/bin/bash
# stand-in: loads only when SAMPLE_STORE names a real file; prints readback lines in the real script's shape
[ -s "${SAMPLE_STORE:-}" ] || { echo "sample store: no fixture file at ${SAMPLE_STORE:-unset}; nothing loaded" >&2; exit 1; }
echo "  ok   published products (Store API x-wp-total): 2609"; echo "  ok   orders (wp_wc_orders): 900"
echo "sample store: loaded into $1, every check passed"
EOT
  chmod +x "$r/pf/tests/fixtures/load-sample-store.sh"
  printf '%s\n' 'const x = Number((this.env && this.env.CRON_INTERVAL_MS) || 60000);' 'const y = Number(env.CRON_INTERVAL_MS || 60000);' > "$r/pf/spikes/b2-wordpress/index.js"
  printf %s "$APW" > "$r/tfvals/admin_password"; printf %s "$SPK" > "$r/tfvals/spike_token"; printf %s "$SNP" > "$r/tfvals/snapshot_token"
  printf %s "$INV" > "$r/tfvals/invoice_token"; printf %s "$SLT" > "$r/tfvals/wp_salt"; printf %s bkt-canary > "$r/tfvals/media_bucket"
  # the job body: a site was added, then the job logged every secret (every encoding), then failed before any arm (no runarm, no preseed)
  cat > "$r/body.sh" <<EOT
ADDED=" hbsite"
cat <<'EOM'
raw $CF and $BR and $SEED
b64 $(printf %s "$SEED" | base64) basic $(printf %s "admin:$SEED" | base64) shopmgr $(printf %s "shopmgr:$SEED" | base64) u2 $(printf %s "ab:$SEED" | base64) urlsafe-u3 $(printf %s "abc:$SEED" | base64 | tr '+/' '-_')
urlenc Pw%22s%2Fp%2Bq%3DxZ12abc json Pw\\"s/p+q=xZ12abc
Authorization: Basic ZHVtbXk6ZHVtbXlwdw==
site secrets $APW $SPK $SNP $INV $SLT
shopmgr-site $(printf %s "shopmgr:$APW" | base64) and $(printf %s "shopmgr:$SLT" | base64)
EOM
EOT
}
run() {  # run <root> [script] [VAR=val ...] -> the trap path; stdout+stderr of the script is the box.log stand-in; rc in <root>/rc
  local r=$1 sc=${2:-$here/box-job.sh}; shift; [ $# = 0 ] || shift
  local tok="CLOUDFLARE_API_TOKEN=$CF BROWSER_RUN_TOKEN=$BR"; [ -z "${NOTOK:-}" ] || tok="NOTOKEN=1"   # NOTOK=1: no token in the environment
  ( cd "$r" && env BOX_ROOT="$r" BOX_OUT="$r/out" BOX_FINALIZE_ONLY=1 BOX_TEST_BODY="$r/body.sh" $tok "$@" bash "$sc" > "$r/box.log" 2>&1 ); echo $? > "$r/rc"
}
killrun() {  # killrun <root> <script> <signal> <ready file name> [VAR=val ...]: starts the job, kills it when <ready> exists
  local r=$1 sc=$2 sig=$3 ready=$4; shift 4
  ( cd "$r" || exit 1; exec env BOX_ROOT="$r" BOX_OUT="$r/out" BOX_FINALIZE_ONLY=1 BOX_TEST_BODY="$r/body.sh" CLOUDFLARE_API_TOKEN=$CF BROWSER_RUN_TOKEN=$BR "$@" bash "$sc" > "$r/box.log" 2>&1 ) &
  local pid=$! i=0 kids
  while [ ! -e "$r/$ready" ] && [ $i -lt 150 ]; do sleep 0.1; i=$((i+1)); done
  [ -e "$r/$ready" ] || { echo "  (killrun: $ready never appeared)"; kill -9 $pid 2>/dev/null; return 1; }
  kids=$(pgrep -P $pid 2>/dev/null)
  kill -$sig $pid; [ -z "$kids" ] || kill -9 $kids 2>/dev/null
  wait $pid 2>/dev/null; return 0
}
mutate() {  # mutate <src> <dst> <old> <new>: a copy with ONE edit; the edit must apply (a mutant that did not load proves nothing)
  python3 -I - "$1" "$2" "$3" "$4" <<'PY' || { echo "  FAIL the mutant edit did not apply: $3"; fails=$((fails+1)); }
import sys
s = open(sys.argv[1]).read()
if s.count(sys.argv[3]) != 1:
    sys.exit(1)
open(sys.argv[2], "w").write(s.replace(sys.argv[3], sys.argv[4]))
PY
}
CANARY="$CF|$BR|$SEED|DUMMYsitePW12345|Pw\"s/p\+q=xZ12abc|Pw%22s%2Fp%2Bq%3DxZ12abc|Pw\\\\\"s/p\+q=xZ12abc|ZHVtbXk6ZHVtbXlwdw|$APW|$SPK|$SNP|$INV|$SLT"
for u in "" "admin:" "shopmgr:" "ab:" "abc:"; do for v in "$SEED" "$APW" "$SLT"; do
  CANARY="$CANARY|$(printf %s "$u$v" | base64 | sed 's/=*$//' | tr -d '\n')"; done; done
leak() { grep -rEa "$CANARY" "$@" > /dev/null; }   # exit 0 = a canary is there

echo "== good path (a site was added, no arm ran, the job body never reached runarm or preseed)"
R=$T/good; mkroot "$R" "$here"; run "$R"
ok "finalize exits 0 on a clean outcome" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
ok "out.tgz exists" "$([ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
mkdir "$R/x"; tar -xzf "$R/out/out.tgz" -C "$R/x"
ok "0 canaries in out.tgz (raw, URL, JSON, base64 at every alignment, any user, the 5 site outputs, the config echo)" "$(leak "$R/x" && echo 1 || echo 0)"
ok "0 canaries in the box.log stand-in" "$(leak "$R/box.log" && echo 1 || echo 0)"
ok "0 canaries in /root/out" "$(leak "$R/out" && echo 1 || echo 0)"
ok "the stage is the only place raw files lived: the raw run-wc.log is not in /root/out unredacted" "$(grep -q DUMMYsitePW12345 "$R/out/run-wc.log" && echo 1 || echo 0)"
ok "the trace zip and the HAR were refused (allowlist)" "$([ ! -e "$R/out/trace.zip" ] && [ ! -e "$R/out/net.har" ] && echo 0 || echo 1)"
ok "job.log kept its lines after the redact" "$(grep -q 'finalize start' "$R/out/job.log" && echo 0 || echo 1)"
ok "B2: finalize read the 5 sensitive outputs of the site and said so, with no value in the line" "$(grep -q 'site hbsite: 5 sensitive output(s) registered' "$R/out/finalize-values.txt" && ! leak "$R/out/finalize-values.txt" && echo 0 || echo 1)"

cond_fails() {  # cond_fails <out dir>: how many conditions.txt assertions FAIL (each one counts on its own)
  local f=$1/conditions.txt n=0
  [ -s "$f" ] || n=$((n+1))
  grep -q 'cron_interval_ms: engine default 60000 (index.js at this sha)' "$f" || n=$((n+1))
  grep -q 'cron_interval_ms site hbsite (read back from the deploy record): 30000' "$f" || n=$((n+1))
  grep -q 'preseed: none ran' "$f" || n=$((n+1))
  grep -q "event-name 'write-loss' occurs" "$f" || n=$((n+1))
  grep -q 'job_script_sha256=' "$f" || n=$((n+1))
  grep -q 'seed seed-wc.log: login_attempts=2' "$f" || n=$((n+1))
  echo $n
}
ok "T12/B3a: all 6 assertions on conditions.txt hold (the cron interval read back from the record, the engine default read from the source, no preseed line, an event name, the script sha, login_attempts)" "$([ "$(cond_fails "$R/out")" = 0 ] && echo 0 || echo 1)"
mkdir -p "$T/m"
mutate "$here/box-job.sh" "$T/m/nocron.sh" '    for s in $ADDED; do echo "cron_interval_ms site $s (read back from the deploy record): $(cron_readback "$s")"; done' ''
R=$T/m-cron; mkroot "$R" "$here"; run "$R" "$T/m/nocron.sh"
ok "MUTANT cron-line removed: the conditions assertions go red (>= 1 fails)" "$([ "$(cond_fails "$R/out")" -ge 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/prealways.sh" 'if [ -n "$PRESEED_RAN" ]; then' 'if true; then'
R=$T/m-pre; mkroot "$R" "$here"; run "$R" "$T/m/prealways.sh"
ok "MUTANT preseed line always written: the conditions assertions go red" "$([ "$(cond_fails "$R/out")" -ge 1 ] && echo 0 || echo 1)"

echo "== B2: the removal fails (the credential stays live) and the values are still masked"
R=$T/rmfail; mkroot "$R" "$here"; echo 1 > "$R/remove.rc"; run "$R"
ok "rc is 21 and /root/out has the redacted result, not a STOP" "$([ "$(cat "$R/rc")" = 21 ] && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
ok "0 canaries in out and tar, and the log says the site is STILL UP" "$(! leak "$R/out" "$R/box.log" && grep -q 'STILL UP' "$R/out/job.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/noreg.sh" '  for s in $ADDED; do register_site_values "$s" >> "$O/finalize-values.txt" 2>&1; done' ':'
R=$T/m-reg; mkroot "$R" "$here"; run "$R" "$T/m/noreg.sh"
ok "MUTANT finalize does not read the site outputs: the 5 site values LEAK (the test can go red)" "$(grep -rEa "$APW|$SPK|$SNP|$INV|$SLT" "$R/out" > /dev/null && echo 0 || echo 1)"

echo "== N6: a hung site remove is cut off"
R=$T/hang; mkroot "$R" "$here"; echo 6 > "$R/remove.sleep"; s0=$(date +%s); run "$R" "$here/box-job.sh" BOX_REMOVE_TIMEOUT=1; s1=$(date +%s)
ok "a hung removal ends in a few seconds, rc 21, the site reported STILL UP" "$([ $((s1-s0)) -lt 5 ] && [ "$(cat "$R/rc")" = 21 ] && grep -q 'STILL UP' "$R/out/job.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/notmo.sh" 'tmo "${BOX_REMOVE_TIMEOUT:-900}" deploy/wfp/site remove' 'deploy/wfp/site remove'
R=$T/m-hang; mkroot "$R" "$here"; echo 6 > "$R/remove.sleep"; s0=$(date +%s); run "$R" "$T/m/notmo.sh" BOX_REMOVE_TIMEOUT=1; s1=$(date +%s)
ok "MUTANT no timeout: the run takes the whole sleep (>= 6 s)" "$([ $((s1-s0)) -ge 6 ] && echo 0 || echo 1)"

echo "== B3b: base64 of <user>:value for a user name that is not 3n bytes with its colon"
mkdir -p "$T/mt"; cp "$here"/redact.py "$here"/scan.py "$T/mt/"
python3 -I - "$T/mt/redact.py" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
assert s.count("    forms |= b64_alignments(v)\n") == 1
open(p, "w").write(s.replace("    forms |= b64_alignments(v)\n", "    pass\n"))
PY
grep -q '^    pass$' "$T/mt/redact.py"; ok "the mutant tooling loaded (the edit is in the file)" $?
R=$T/m-b64; mkroot "$R" "$T/mt"; run "$R"
ok "MUTANT base64 alignment layer removed: the pre-ship control goes red (exit >= 20, only STOP.txt naming CONTROL FAILED)" "$([ "$(cat "$R/rc")" -ge 20 ] && [ "$(ls "$R/out")" = STOP.txt ] && grep -q 'CONTROL FAILED' "$R/out/STOP.txt" && echo 0 || echo 1)"

echo "== B1: the job is killed, /root/out must hold nothing raw"
body_killme() {  # body_killme <root>: a raw secret in the stage, then wait
  cat >> "$1/body.sh" <<EOT
echo "raw step file $SEED" > "\$O/run-wc.log"; cat "\$BOX_ROOT/creds.env" > "\$O/step.log"; : > "\$BOX_ROOT/ready"; sleep 30
EOT
}
R=$T/kill9; mkroot "$R" "$here"; body_killme "$R"; killrun "$R" "$here/box-job.sh" KILL ready
ok "SIGKILL mid-body: /root/out holds 0 files and 0 canaries" "$([ -z "$(ls -A "$R/out")" ] && ! leak "$R/out" && echo 0 || echo 1)"
ok "SIGKILL mid-body: the raw file is in the stage (the kill really landed mid-job)" "$([ -s "$R/stage/step.log" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/nostage.sh" 'O=$ROOT/stage ' 'O=$OUT '
R=$T/m-kill9; mkroot "$R" "$here"; body_killme "$R"; killrun "$R" "$T/m/nostage.sh" KILL ready
ok "MUTANT work dir is /root/out again: SIGKILL leaves the raw file there (the test can go red)" "$(leak "$R/out" && echo 0 || echo 1)"
R=$T/kill15; mkroot "$R" "$here"; killrun "$R" "$here/box-job.sh" TERM finalize.paused BOX_TEST_PAUSE=1
ok "SIGTERM inside finalize (after the trap is cleared): /root/out holds 0 files and 0 canaries" "$([ -z "$(ls -A "$R/out")" ] && ! leak "$R/out" && echo 0 || echo 1)"
ok "SIGTERM inside finalize: the raw log is in the stage (the kill landed after job.log was copied)" "$([ -s "$R/stage/job.log" ] && echo 0 || echo 1)"
R=$T/m-kill15; mkroot "$R" "$here"; killrun "$R" "$T/m/nostage.sh" TERM finalize.paused BOX_TEST_PAUSE=1
ok "MUTANT work dir is /root/out again: SIGTERM inside finalize leaves the raw log there (the test can go red)" "$(leak "$R/out" && echo 0 || echo 1)"

echo "== N1: a run with no creds must not ship"
R=$T/empty; mkroot "$R" "$here"; rm -f "$R/creds.env" "$R/seed-wc-x/creds.env" "$R/vals.extra"; NOTOK=1 run "$R"
ok "no creds in the environment (the site values do not count): STOP, exit >= 20, only STOP.txt" "$([ "$(cat "$R/rc")" -ge 20 ] && [ "$(ls "$R/out")" = STOP.txt ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/nomin.sh" '--need CLOUDFLARE_API_TOKEN,BROWSER_RUN_TOKEN ' ''
R=$T/m-empty; mkroot "$R" "$here"; rm -f "$R/creds.env" "$R/seed-wc-x/creds.env" "$R/vals.extra"; NOTOK=1 run "$R" "$T/m/nomin.sh"
ok "MUTANT no --need: the run ships with no creds loaded (the test can go red)" "$([ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"

echo "== red path: a redactor that cannot mask by value (a mutant copy of the tooling)"
M=$T/mut; mkdir -p "$M"; cp "$here"/redact.py "$here"/scan.py "$M"/
python3 - "$M/redact.py" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
s = s.replace("def mask_values(s, forms):\n    n = 0", "def mask_values(s, forms):\n    return s, 0\n    n = 0", 1)
open(p, "w").write(s)
PY
grep -q "return s, 0" "$M/redact.py"; ok "the mutant loaded (the edit is in the file)" $?
R2=$T/bad; mkroot "$R2" "$M"; run "$R2"
ok "the trap STOPs: exit >= 20" "$([ "$(cat "$R2/rc")" -ge 20 ] && echo 0 || echo 1)"
ok "/root/out holds only STOP.txt" "$([ "$(ls "$R2/out")" = STOP.txt ] && echo 0 || echo 1)"
ok "nothing was tarred" "$([ ! -e "$R2/out/out.tgz" ] && echo 0 || echo 1)"
ok "STOP.txt names the cause" "$(grep -q 'STOPPED' "$R2/out/STOP.txt" && echo 0 || echo 1)"
ok "0 canaries in the stopped out dir, the stage and box.log" "$(leak "$R2/out" "$R2/box.log" "$R2/stage" && echo 1 || echo 0)"

echo "== RV-1629c B1: terraform stops answering after the job held the values; the site must not ship unmasked"
tfdie() { echo 'rm -f "$BOX_ROOT"/tfvals/*' ; }
mkbody_arm() {  # mkbody_arm <root> <arm-style: arm|add|armnoclaim> [log of all 5 values]
  local r=$1 st=$2
  { echo 'ADDED=" hbsite"'
    case $st in
      arm) echo 'site_secrets hbsite' ;;                      # an arm read admin_password and spike_token (2 of 5)
      add) echo 'register_site_values hbsite >> "$O/finalize-values.txt"' ;;   # what a good site add does: all 5, token fresh
      armnoclaim) echo 'site_secrets hbsite; ADDOK=""' ;;     # test only: the site makes no claim, so only the values read must be masked
    esac
    tfdie
    if [ "$st" = armnoclaim ]; then echo "echo \"arm used $APW and $SPK\"; echo \"b64 \$(printf %s \"shopmgr:$APW\" | base64)\""
    else echo "echo \"all five: $APW $SPK $SNP $INV $SLT\"; echo \"b64 \$(printf %s \"shopmgr:$SLT\" | base64) \$(printf %s \"shopmgr:$APW\" | base64)\"; echo \"seed-wc: $APW\" > \"\$O/seed-wc.log\""
    fi
  } > "$r/body.sh"
}
R=$T/b1stop; mkroot "$R" "$here"; mkbody_arm "$R" arm; run "$R"
ok "arm read 2 of 5, terraform dies, a log holds all 5: STOP (rc >= 20), only STOP.txt" "$([ "$(cat "$R/rc")" -ge 20 ] && [ "$(ls "$R/out")" = STOP.txt ] && echo 0 || echo 1)"
ok "that STOP: 0 canaries in out, the stage and box.log" "$(leak "$R/out" "$R/stage" "$R/box.log" && echo 1 || echo 0)"
ok "STOP.txt names the cause (2 of 5)" "$(grep -q 'only 2 of 5' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/b1live; mkroot "$R" "$here"; mkbody_arm "$R" arm; echo 1 > "$R/remove.rc"; run "$R"
ok "the removal fails too: STOP, rc >= 21, 0 canaries" "$([ "$(cat "$R/rc")" -ge 21 ] && [ "$(ls "$R/out")" = STOP.txt ] && ! leak "$R/out" "$R/box.log" "$R/stage" && echo 0 || echo 1)"
ok "STOP.txt says LOUDLY that a live site was left up" "$(grep -q 'LIVE SITE LEFT UP: hbsite' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/b1add; mkroot "$R" "$here"; mkbody_arm "$R" add; run "$R"
ok "all 5 read right after the add, then terraform dies: ships (rc 0), 0 canaries in out, the tar and box.log" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && mkdir "$R/x" && tar -xzf "$R/out/out.tgz" -C "$R/x" && ! leak "$R/out" "$R/x" "$R/box.log" && echo 0 || echo 1)"
R=$T/b1noclaim; mkroot "$R" "$here"; mkbody_arm "$R" armnoclaim; run "$R"
ok "an arm read 2 values, terraform dies, no claim: the 2 values are masked at once (0 canaries)" "$([ "$(cat "$R/rc")" = 0 ] && ! leak "$R/out" "$R/box.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/nostopn.sh" '[ "$n" -ge 5 ] ||' '[ "$n" -ge 0 ] ||'
R=$T/m-b1stop; mkroot "$R" "$here"; mkbody_arm "$R" arm; run "$R" "$T/m/nostopn.sh"
ok "MUTANT the count check removed: the 3 unregistered values LEAK (the test can go red)" "$(leak "$R/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/noregadd.sh" 'if [ -n "$v" ]; then addval "$v"; regname' 'if [ -n "$v" ]; then regname'
R=$T/m-b1add; mkroot "$R" "$here"; mkbody_arm "$R" add; run "$R" "$T/m/noregadd.sh"
ok "MUTANT the early read counts but registers no value: the values LEAK" "$(leak "$R/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/nosecadd.sh" '{ addval "$APW"; regname "$1" admin_password; }' '{ regname "$1" admin_password; }'
R=$T/m-b1noclaim; mkroot "$R" "$here"; mkbody_arm "$R" armnoclaim; run "$R" "$T/m/nosecadd.sh"
ok "MUTANT site_secrets does not register the password: the password LEAKS" "$(leak "$R/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/nolive.sh" 'lv="LIVE SITE LEFT UP:$live' 'lv="x$live'
R=$T/m-b1live; mkroot "$R" "$here"; mkbody_arm "$R" arm; echo 1 > "$R/remove.rc"; run "$R" "$T/m/nolive.sh"
ok "MUTANT no live-site line: the STOP.txt assertion goes red" "$(grep -q 'LIVE SITE LEFT UP: hbsite' "$R/out/STOP.txt" && echo 1 || echo 0)"

echo "== RV-1629c B2: a process that outlives the job shell must not write into /root/out"
mkbody_late() {  # a child that holds a step log open: clean lines until leak.on exists, then the secret
  cat >> "$1/body.sh" <<EOT
( exec 3>>"\$O/run-late.log"; while [ ! -e "\$BOX_ROOT/child.stop" ]; do if [ -e "\$BOX_ROOT/leak.on" ]; then echo "late raw $SEED" >&3; else echo "clean line" >&3; fi; sleep 0.1; done ) > /dev/null 2>&1 &
sleep 0.3; : > "\$BOX_ROOT/ready"; sleep 30 & wait \$!
EOT
}
termrun() {  # termrun <root> <script> <secs after the exit before the check>: SIGTERM to the job shell ALONE, the child lives on
  local r=$1 sc=$2 secs=$3
  ( cd "$r" || exit 1; exec env BOX_ROOT="$r" BOX_OUT="$r/out" BOX_FINALIZE_ONLY=1 BOX_TEST_BODY="$r/body.sh" CLOUDFLARE_API_TOKEN=$CF BROWSER_RUN_TOKEN=$BR bash "$sc" > "$r/box.log" 2>&1 ) &
  local pid=$! i=0
  while [ ! -e "$r/ready" ] && [ $i -lt 150 ]; do sleep 0.1; i=$((i+1)); done
  kill -TERM $pid; wait $pid 2>/dev/null; touch "$r/leak.on"; sleep "$secs"; : > "$r/child.stop"; sleep 0.3
}
R=$T/late; mkroot "$R" "$here"; mkbody_late "$R"; termrun "$R" "$here/box-job.sh" 10
ok "the finalize ran on the SIGTERM and shipped (out.tgz and run-late.log are there)" "$([ -s "$R/out/out.tgz" ] && [ -f "$R/out/run-late.log" ] && echo 0 || echo 1)"
ok "10 s after the exit, with the child writing the secret: 0 raw lines in /root/out" "$(leak "$R/out" && echo 1 || echo 0)"
ok "the late writer's lines are not in the shipped copy either (the raw line count in out/run-late.log is 0)" "$([ "$(grep -ac "late raw" "$R/out/run-late.log")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/mvstage.sh" 'for mf in "$x"/*;' 'for mf in "$O"/*;'
R=$T/m-late; mkroot "$R" "$here"; mkbody_late "$R"; termrun "$R" "$T/m/mvstage.sh" 3
ok "MUTANT the stage inode is moved into /root/out: the late raw lines LEAK (the test can go red)" "$(leak "$R/out" && echo 0 || echo 1)"

echo "== RV-1629c N1: the tar scan has a job a test can see (a writer between the scan and the tar)"
cat > "$T/late.sh" <<EOT
echo "late raw $SEED" >> "\$1/run-wc.log"
EOT
R=$T/tarscan; mkroot "$R" "$here"; run "$R" "$here/box-job.sh" BOX_TEST_AFTERSCAN="$T/late.sh"
ok "a value written after the directory scan: STOP (rc >= 20), only STOP.txt, 0 canaries in out" "$([ "$(cat "$R/rc")" -ge 20 ] && [ "$(ls "$R/out")" = STOP.txt ] && ! leak "$R/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/notarscan.sh" 'python3 -I "$S/scan.py" scan --values-file "$vf" "$x" >> "$O/finalize.log" 2>&1' 'true'
R=$T/m-tarscan; mkroot "$R" "$here"; run "$R" "$T/m/notarscan.sh" BOX_TEST_AFTERSCAN="$T/late.sh"
ok "MUTANT the tar scan replaced by true: the late value LEAKS into /root/out" "$(leak "$R/out" && echo 0 || echo 1)"
mkdir -p "$T/mu"; cp "$here"/redact.py "$here"/scan.py "$here"/redact-test.py "$T/mu/"
python3 -I - "$T/mu/redact.py" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
old = "for enc in (base64.b64encode, base64.urlsafe_b64encode):\n            t = enc(raw)"
assert s.count(old) == 1
open(p, "w").write(s.replace(old, "for enc in (base64.b64encode,):\n            t = enc(raw)"))
PY
grep -q 'for enc in (base64.b64encode,):' "$T/mu/redact.py"; ok "the urlsafe mutant loaded (the edit is in the file)" $?
python3 -I "$here/redact-test.py" > /dev/null 2>&1; ok "redact-test.py is green on the real tooling" $?
python3 -I "$T/mu/redact-test.py" > /dev/null 2>&1; ok "MUTANT urlsafe alphabet removed: redact-test.py goes RED" "$([ $? != 0 ] && echo 0 || echo 1)"

echo "== RV-1629c N2: a stale stage or out from an earlier run is emptied at the start of the job"
stale() { echo "stale STALEunknownVALUE99xyz" > "$1/stage/old.log"; echo "stale STALEunknownVALUE99xyz" > "$1/out/old.txt"; }
realrun() { local r=$1 sc=$2; ( cd "$r" && env BOX_ROOT="$r" BOX_OUT="$r/out" PF_SHA=notahexsha CLOUDFLARE_API_TOKEN=$CF BROWSER_RUN_TOKEN=$BR bash "$sc" > "$r/box.log" 2>&1 ); echo $? > "$r/rc"; }
R=$T/stale; mkroot "$R" "$here"; rm -f "$R/stage"/*; stale "$R"; realrun "$R" "$here/box-job.sh"
ok "the real start path (a bad PF_SHA: exit 9) ran the finalize and shipped nothing stale" "$([ "$(cat "$R/rc")" = 9 ] && [ -s "$R/out/out.tgz" ] && ! grep -rqa STALEunknown "$R/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/nostale.sh" 'start_clean   # RV-1629c N2' ':'
R=$T/m-stale; mkroot "$R" "$here"; rm -f "$R/stage"/*; stale "$R"; realrun "$R" "$T/m/nostale.sh"
ok "MUTANT no start_clean: the stale value ships (the test can go red)" "$(grep -rqa STALEunknown "$R/out" && echo 0 || echo 1)"

echo "== RV-1629c: the token must outlive the run"
TE="$here/token-expiry.py"; NOW=1800000000
exp_at() { python3 -I -c 'import sys,datetime; print("{\"result\":{\"expires_on\":\"%s\"}}" % datetime.datetime.fromtimestamp(float(sys.argv[1]), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$1"; }
exp_at $((NOW+1000)) | python3 -I "$TE" --budget 5000 --now $NOW > /dev/null; ok "a token that expires inside the budget: exit 4 (the job refuses)" "$([ $? = 4 ] && echo 0 || echo 1)"
exp_at $((NOW+999999)) | python3 -I "$TE" --budget 5000 --now $NOW > /dev/null; ok "a token that outlives the budget: exit 0" "$([ $? = 0 ] && echo 0 || echo 1)"
echo '{"result":{"id":"x"}}' | python3 -I "$TE" --budget 5000 --now $NOW > "$T/te.out"; ec=$?
ok "no expires_on: exit 5 and the line says NOT READABLE" "$([ $ec = 5 ] && grep -q 'NOT READABLE' "$T/te.out" && echo 0 || echo 1)"
echo 'not json' | python3 -I "$TE" --budget 5000 --now $NOW > /dev/null; ok "an unreadable answer: exit 5, not a pass" "$([ $? = 5 ] && echo 0 || echo 1)"
mutate "$TE" "$T/m/te.py" 'if left < a.budget:' 'if left < 0:'
exp_at $((NOW+1000)) | python3 -I "$T/m/te.py" --budget 5000 --now $NOW > /dev/null; ok "MUTANT the comparison weakened: the expiring token is NOT refused (the test can go red)" "$([ $? = 0 ] && echo 0 || echo 1)"
ok "box-job.sh runs token-expiry.py before any site is added and exits 18 on its exit 4 (structural: the real path needs a Cloudflare token)" "$(awk '/token-expiry.py" --budget/{a=NR} /exit 18/{b=NR} /site add \$s start/{c=NR} END{exit !(a&&b&&c&&a<b&&b<c)}' "$here/box-job.sh" && echo 0 || echo 1)"
echo "== #1656: the sample store path survives sourcing lib.sh, and a failed load stops the arm"
samplebody() {  # samplebody <root> <with fixture 1|0>: the job body calls load_sample, then runs a stand-in arm only when it returned 0
  local r=$1
  [ "$2" = 1 ] && printf 'sample-bytes' > "$r/sample-store.sql.gz"
  cat > "$r/body.sh" <<'EOT'
ADDED=" hbsite"
if load_sample hbsite; then : > "$BOX_ROOT/arm.ran"; fi
EOT
}
R=$T/sample-ok; mkroot "$R" "$here"; samplebody "$R" 1; run "$R"
ok "#1656: the fixture is found after lib.sh is sourced and the arm runs" "$([ -e "$R/arm.ran" ] && echo 0 || echo 1)"
ok "#1656: conditions.txt records the load and its readback counts" "$(grep -q 'sample store (wp arm, site [^)]*): loaded into hbsite (exit 0' "$R/out/conditions.txt" && grep -q 'sample readback:  ok   orders (wp_wc_orders): 900' "$R/out/conditions.txt" && echo 0 || echo 1)"
R=$T/sample-miss; mkroot "$R" "$here"; samplebody "$R" 0; run "$R"
ok "#1656: no fixture file: the load fails, the arm does NOT run, conditions.txt says NOT loaded" "$([ ! -e "$R/arm.ran" ] && grep -q 'sample store (wp arm, site [^)]*): NOT loaded into hbsite (exit 1)' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/samplebug.sh" 'SAMPLE_STORE=$sample tests' 'SAMPLE_STORE=$ROOT/sample-store.sql.gz tests'
R=$T/m-sample; mkroot "$R" "$here"; samplebody "$R" 1; run "$R" "$T/m/samplebug.sh"
ok "MUTANT \$ROOT read after the source (the original bug): the load fails on a present fixture (the test can go red)" "$([ ! -e "$R/arm.ran" ] && grep -q 'NOT loaded' "$R/out/conditions.txt" && echo 0 || echo 1)"
echo "== #1672: each arm runs in a work dir the job installs (wp -> work-wp, wc and wc-api -> work-wc)"
armdirs() {  # armdirs <script> <out file>: runs the real runarm for each suite with stubs; records the work dir vps-run.sh run is given
  local sc=$1 out=$2 rcode
  rcode=$(awk '/^runarm\(\)/{p=1} p{print} p&&/^}/{exit}' "$sc")
  [ -n "$rcode" ] || return 1
  ( ROOT=$out.root C=/c PFD=/ O=$T/armo SUB=s ARM_SECS=5; mkdir -p "$O" "$ROOT"; : > "$out"
    log() { :; }; site_secrets() { APW=x; STOK=x; }; cp() { :; }; timeout() { shift; "$@"; }
    python3() { case "$*" in *seed.py*) printf x > "$3/creds.env" 2>/dev/null;; esac; return 0; }
    bash() { [ "${2:-}" = run ] && echo "$3 ${4#$ROOT/}" >> "$out"; return 0; }
    eval "$rcode"
    for s in wp wc wc-api wc-cpt; do runarm "$s" "site-$s" "$s" X=1; done ) > /dev/null 2>&1
}
armdirs "$here/box-job.sh" "$T/arms.txt"
ok "#1672: wp runs in work-wp" "$(grep -qx 'wp work-wp' "$T/arms.txt" && echo 0 || echo 1)"
ok "#1672: wc runs in work-wc" "$(grep -qx 'wc work-wc' "$T/arms.txt" && echo 0 || echo 1)"
ok "#1672: wc-api runs in work-wc (the dir the job installs)" "$(grep -qx 'wc-api work-wc' "$T/arms.txt" && echo 0 || echo 1)"
ok "#1672: wc-cpt runs in work-wc" "$(grep -qx 'wc-cpt work-wc' "$T/arms.txt" && echo 0 || echo 1)"
inst=$(grep -o 'vps-run.sh install [a-z]* "\$ROOT/work-[a-z-]*"' "$here/box-job.sh" | grep -o 'work-[a-z-]*' | sort -u | tr '\n' ' ')
alldirs_installed() { local d; for d in $(awk '{print $2}' "$1"); do [[ " $inst " == *" $d "* ]] || return 1; done; return 0; }
ok "#1672: every work dir an arm uses is installed by the job (installed: $inst)" "$(alldirs_installed "$T/arms.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/workdir.sh" 'case "$suite" in wc-api|wc-cpt) W=$ROOT/work-wc;; *) W=$ROOT/work-$suite;; esac' 'W=$ROOT/work-$suite'
armdirs "$T/m/workdir.sh" "$T/arms-m.txt"
ok "MUTANT work dir from the suite name (the original bug): wc-api lands in work-wc-api (the test can go red)" "$(grep -qx 'wc-api work-wc-api' "$T/arms-m.txt" && echo 0 || echo 1)"
echo "== #1676: wc-api runs on its own fresh site (SITE_WCAPI), no arm resets a fresh wc-api store, finalize removes all three sites"
armlines() { grep -a '^  runarm \|^  preseed ' "$1"; }   # the arm section of a job script
ok "#1676: the wc-api arm runs on SITE_WCAPI" "$(grep -q '^  runarm wc-api "\$SITE_WCAPI" wc-api ' "$here/box-job.sh" && echo 0 || echo 1)"
ok "#1676: no wc-api runarm uses SITE_WC" "$(grep -q '^  runarm wc-api "\$SITE_WC"' "$here/box-job.sh" && echo 1 || echo 0)"
ok "#1676: the wc-api arm does not seed with SEED_RESET_STORE" "$(grep '^  runarm wc-api ' "$here/box-job.sh" | grep -q SEED_RESET_STORE && echo 1 || echo 0)"
ok "#1676: the wc-api site is added with the wc suite and preseeded like the wc site" "$(grep -q '^if addsite "\$SITE_WCAPI" wc; then' "$here/box-job.sh" && grep -q '^  preseed "\$SITE_WCAPI" twentytwentythree' "$here/box-job.sh" && echo 0 || echo 1)"
ok "#1676: the sites are ordered wp, wc, wc-api" "$(awk '/^if addsite "\$SITE_WP"/{a=NR} /^if addsite "\$SITE_WC" /{b=NR} /^if addsite "\$SITE_WCAPI"/{c=NR} END{exit !(a&&b&&c&&a<b&&b<c)}' "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sameSite.sh" 'runarm wc-api "$SITE_WCAPI" wc-api "SEED_X=1"' 'runarm wc-api "$SITE_WC" wc-api "SEED_X=1"'
ok "MUTANT wc-api back on SITE_WC: the own-site assertion goes red" "$(grep -q '^  runarm wc-api "\$SITE_WCAPI" wc-api ' "$T/m/sameSite.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/resetOn.sh" 'runarm wc-api "$SITE_WCAPI" wc-api "SEED_X=1"' 'runarm wc-api "$SITE_WCAPI" wc-api "SEED_RESET_STORE=1"'
ok "MUTANT wc-api seeds with SEED_RESET_STORE: the no-reset assertion goes red" "$(grep '^  runarm wc-api ' "$T/m/resetOn.sh" | grep -q SEED_RESET_STORE && echo 0 || echo 1)"
three_body() {  # three_body <root>: the three sites added the way the job adds them
  cat > "$1/body.sh" <<'EOT'
ADDED=" $SITE_WP $SITE_WC $SITE_WCAPI"
EOT
}
R=$T/three; mkroot "$R" "$here"; three_body "$R"; rm -f "$R/tfvals/media_bucket"; run "$R" "$here/box-job.sh" SITE_WP=sa SITE_WC=sb SITE_WCAPI=sc
ok "#1676: finalize removes all three sites (remove-sa, remove-sb, remove-sc logs exist and the job log says each exit)" "$(grep -q 'site_remove_sa_exit:0' "$R/out/job.log" && grep -q 'site_remove_sb_exit:0' "$R/out/job.log" && grep -q 'site_remove_sc_exit:0' "$R/out/job.log" && echo 0 || echo 1)"
ok "#1676: conditions.txt names all three sites" "$(grep -q 'sites: wp=sa wc=sb wc-api=sc' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/rm2.sh" '  for s in $ADDED; do   # a site left up' '  for s in $(printf "%s\n" $ADDED | head -2); do   # a site left up'
R=$T/m-three; mkroot "$R" "$here"; three_body "$R"; run "$R" "$T/m/rm2.sh" SITE_WP=sa SITE_WC=sb SITE_WCAPI=sc
ok "MUTANT finalize removes only two sites: the third removal assertion goes red" "$(grep -q 'site_remove_sc_exit:0' "$R/out/job.log" && echo 1 || echo 0)"
echo "== red path: no scan.py at the tested sha"
R3=$T/nosc; mkroot "$R3" "$T/empty"; mkdir -p "$T/empty"; run "$R3"
ok "fails closed: exit >= 20 and only STOP.txt" "$([ "$(cat "$R3/rc")" -ge 20 ] && [ "$(ls "$R3/out")" = STOP.txt ] && echo 0 || echo 1)"
echo "$fails failing case(s)"; [ "$fails" = 0 ]
