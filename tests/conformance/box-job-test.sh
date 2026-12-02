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
  local r=$1; mkdir -p "$r/pf/tests" "$r/pf/deploy/wfp" "$r/pf/spikes/b2-wordpress" "$r/seed-wc-x" "$r/out" "$r/stage" "$r/tfvals"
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
tfr() { local n=${!#}; case "$*" in *"output -raw"*) [ -f "$BOX_ROOT/tfvals/$n" ] && cat "$BOX_ROOT/tfvals/$n" || return 1;; esac; return 0; }
EOT
  cat > "$r/pf/deploy/wfp/site_settings.py" <<'EOT'
import json, sys
open(sys.argv[3], "w").write(json.dumps({"v": 1, "settings": {"CRON_INTERVAL_MS": "30000"}}))
EOT
  cat > "$r/pf/deploy/wfp/site" <<'EOT'
#!/bin/bash
[ "$1" = remove ] || exit 2
[ ! -f "$BOX_ROOT/remove.sleep" ] || exec sleep "$(cat "$BOX_ROOT/remove.sleep")"
exit "$(cat "$BOX_ROOT/remove.rc" 2>/dev/null || echo 0)"
EOT
  chmod +x "$r/pf/deploy/wfp/site"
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

echo "== red path: no scan.py at the tested sha"
R3=$T/nosc; mkroot "$R3" "$T/empty"; mkdir -p "$T/empty"; run "$R3"
ok "fails closed: exit >= 20 and only STOP.txt" "$([ "$(cat "$R3/rc")" -ge 20 ] && [ "$(ls "$R3/out")" = STOP.txt ] && echo 0 || echo 1)"
echo "$fails failing case(s)"; [ "$fails" = 0 ]
