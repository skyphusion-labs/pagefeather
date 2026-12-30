#!/bin/bash
# box-job.sh finalize path, executed (RV-1629 B1 B2, RV-1629b B1 B2 B3, TM-WC1202 T12 T14): a fake /root with canary secrets
# in every encoding, the job's EXIT trap run on its own (BOX_FINALIZE_ONLY=1 with a test body), then 0 canaries in out.tgz,
# in /root/out and in the box.log stand-in. Every gate has a MUTANT run: a copy of the script (or the tooling) with that one
# gate removed. The test passes the mutant only if the canary LEAKS or the assertion FAILS there, so each assertion is shown
# able to go red (a stub that cannot fail proves nothing).
# The MUTANT runs (#5050) happen only with --mutants, which ci.yml passes, so a local run is not a mutation suite. Without the flag
# mutate() writes no copy and ok() counts each MUTANT line as left out.
set -u
here=$(cd "$(dirname "$0")" && pwd); fails=0
MU=0; [ "${1:-}" != --mutants ] || MU=1; ran=0; left=0
ok() { case $1 in *MUTANT*) [ "$MU" = 1 ] || { left=$((left+1)); return 0; }; ran=$((ran+1)) ;; esac
  if [ "$2" = 0 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/box-job-test.XXXXXX"); trap 'rm -rf "$T"; pkill -P $$ 2>/dev/null' EXIT
CF=CFcanaryTOKEN_aaaa1111bbbb; BR=BRcanaryTOKEN_cccc2222dddd; SEED=SEEDcanaryPW_eeee3333ffff
APW=ADMINpwCANARY_k3Jv9QxLm2; SPK=SPIKEtokCANARY_p8Rz4TnWq7; SNP=SNAPtokCANARY_h5Yb1VcXd6; INV=INVtokCANARY_m2Wg7LsKa9; SLT=SALTCANARY_u4Ne8DfPr3

# #5200: the gather refuses a secret with a character outside A-Za-z0-9_.- . The form proofs here need such a value (vals.extra of mkroot), so the copy of
# the tooling has that ONE line opened and every other file is the job's own. VET=1 keeps the line: the check itself is tested with it.
confdir() {  # confdir <conformance dir> <new dir>: links to every file, scan.py a copy
  local f; mkdir "$2" || return 1
  for f in "$1"/*; do [ ! -e "$f" ] || ln -s "$f" "$2/"; done
  [ -f "$1/scan.py" ] && [ -z "${VET:-}" ] || return 0
  rm "$2/scan.py"; sed 's/^PLAIN = .*/PLAIN = re.compile(r"(?s).*")/' "$1/scan.py" > "$2/scan.py"
  grep -qxF 'PLAIN = re.compile(r"(?s).*")' "$2/scan.py" || { echo "  FAIL the value check line of scan.py was not opened"; fails=$((fails+1)); }
}
mkroot() {  # mkroot <dir> <conformance dir>
  local r=$1; [ ! -e "$r/pf/tests/conformance" ] || { echo "  FAIL mkroot ran twice on one root (its symlink would land inside the real tests/conformance): $r"; fails=$((fails+1)); return 1; }
  mkdir -p "$r/pf/tests/fixtures" "$r/pf/deploy/wfp" "$r/pf/runtime" "$r/seed-wc-x" "$r/out" "$r/stage" "$r/tfvals"
  confdir "$2" "$r/pf/tests/conformance"; ln -s "$here/../ci" "$r/pf/tests/ci"   # scan.py reads ../ci
  ln -s "$here/../prod-guard.sh" "$r/pf/tests/prod-guard.sh"   # #2067: the shared harness guard, as the job sources it from its clone
  printf 'CLOUDFLARE_API_TOKEN=%s\nCLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788\nBROWSER_RUN_TOKEN=%s\n' "$CF" "$BR" > "$r/creds.env"
  printf 'export WP_USERNAME=admin\nexport WP_PASSWORD=%s\n' "$SEED" > "$r/seed-wc-x/creds.env"
  printf 'Pw"s/p+q=xZ12abc\n' > "$r/vals.extra"
  { echo 'seed ok'; echo "password: 'DUMMYsitePW12345'"; echo 'trace of something' ; } > "$r/stage/run-wc.log"
  echo 'seed wc: login ok login_attempts=2' > "$r/stage/seed-wc.log"
  printf 'PK\003\004zipbytes' > "$r/stage/trace.zip"; printf 'har' > "$r/stage/net.har"
  # stand-ins for the deploy tooling finalize calls (the real ones need a Cloudflare account): terraform outputs, the settings record, site remove
  echo 'export ACCOUNT_ID=fabcb25d9c7eb087110ec474a03e50d2' > "$r/pf/deploy/wfp/reference.env"   # the PRODUCTION account: a job that sources this file fails the account asserts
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
  printf '%s\n' 'const x = Number((this.env && this.env.CRON_INTERVAL_MS) || 60000);' 'const y = Number(env.CRON_INTERVAL_MS || 60000);' > "$r/pf/runtime/index.js"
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
fake_timeout() {  # fake_timeout <file>: a stand-in that drops every option of timeout and its limit, then runs the command
  cat > "$1" <<'EOT'
#!/bin/bash
while case ${1-} in -k|-s) shift ;; -*) true ;; *) false ;; esac; do shift; done
shift; exec "$@"
EOT
  chmod +x "$1"
}
job_consts() { grep -E '^(FINAL_SECS|REPEAT_SECS)=' "$1"; }   # the constants a cut-out piece of the job reads, from the job script itself
mutate() {  # mutate <src> <dst> <old> <new>: a copy with ONE edit; the edit must apply (a mutant that did not load proves nothing)
  [ "$MU" = 1 ] || return 0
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
fn() {  # fn <script> <name>: the source of one function of a job script (a one-liner, or up to the first line that is only a closing brace)
  local l; l=$(grep -n "^$2() {" "$1" | head -1 | cut -d: -f1); [ -n "$l" ] || return 1
  if sed -n "${l}p" "$1" | grep -q '}[[:space:]]*$'; then sed -n "${l}p" "$1"; else sed -n "${l},\$p" "$1" | awk '{print} /^}/{exit}'; fi
}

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
R=$T/jobfail-rmfail; mkroot "$R" "$here"; echo 1 > "$R/remove.rc"; echo 'exit 22' >> "$R/body.sh"; run "$R"
ok "a failed job with a failed remove exits 21 and records the original job status" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'finalize start (job rc 22)' "$R/out/job.log" && grep -q 'STILL UP' "$R/out/job.log" && echo 0 || echo 1)"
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
if [ "$MU" = 1 ]; then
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
else left=$((left+1))
fi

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
mutate "$here/box-job.sh" "$T/m/nomin.sh" '--need CLOUDFLARE_API_TOKEN,BROWSER_RUN_TOKEN${mysql_need:+,$mysql_need} ' ''
R=$T/m-empty; mkroot "$R" "$here"; rm -f "$R/creds.env" "$R/seed-wc-x/creds.env" "$R/vals.extra"; NOTOK=1 run "$R" "$T/m/nomin.sh"
ok "MUTANT no --need: the run ships with no creds loaded (the test can go red)" "$([ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"

echo "== red path: a redactor that cannot mask by value (a mutant copy of the tooling)"
if [ "$MU" = 1 ]; then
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
fi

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
mutate "$here/box-job.sh" "$T/m/nostopn.sh" '[ "$n" -ge "$NSENS" ] ||' '[ "$n" -ge 0 ] ||'
R=$T/m-b1stop; mkroot "$R" "$here"; mkbody_arm "$R" arm; run "$R" "$T/m/nostopn.sh"
ok "MUTANT the count check removed: the 3 unregistered values LEAK (the test can go red)" "$(leak "$R/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/noregadd.sh" 'if [ -n "$v" ]; then addval "$v"; regname' 'if [ -n "$v" ]; then regname'
R=$T/m-b1add; mkroot "$R" "$here"; mkbody_arm "$R" add; run "$R" "$T/m/noregadd.sh"
ok "MUTANT the early read counts but registers no value: the values LEAK" "$(leak "$R/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/nosecadd.sh" '{ addval "$APW"; regname "$1" admin_password; }' '{ regname "$1" admin_password; }'
R=$T/m-b1noclaim; mkroot "$R" "$here"; mkbody_arm "$R" armnoclaim; run "$R" "$T/m/nosecadd.sh"
ok "MUTANT site_secrets does not register the password: the password LEAKS" "$(leak "$R/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/nolive.sh" 'lv="$lv""LIVE SITE LEFT UP:$live' 'lv="$lv""x$live'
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
python3 -I "$here/redact-test.py" > /dev/null 2>&1; ok "redact-test.py is green on the real tooling" $?
if [ "$MU" = 1 ]; then
mkdir -p "$T/mu"; cp "$here"/redact.py "$here"/scan.py "$here"/redact-test.py "$T/mu/"
python3 -I - "$T/mu/redact.py" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
old = "for enc in (base64.b64encode, base64.urlsafe_b64encode):\n            t = enc(raw)"
assert s.count(old) == 1
open(p, "w").write(s.replace(old, "for enc in (base64.b64encode,):\n            t = enc(raw)"))
PY
grep -q 'for enc in (base64.b64encode,):' "$T/mu/redact.py"; ok "the urlsafe mutant loaded (the edit is in the file)" $?
python3 -I "$T/mu/redact-test.py" > /dev/null 2>&1; ok "MUTANT urlsafe alphabet removed: redact-test.py goes RED" "$([ $? != 0 ] && echo 0 || echo 1)"
else left=$((left+1))
fi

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
# Run the real preflight lines with a fake token verification response.
token_preflight() (
  local script=$1
  S=$here ARMS=wp ARM_SECS=3600
  eval "$(job_consts "$script")"   # the budget line reads the job constants (#4732)
  cfapi() { cat "$T/verify.json"; }
  log() { printf '%s\n' "$*"; }
  sed -n '/^ver=$(cfapi tokens\/verify)/,/exit 18; }$/p' "$script" > "$T/token-preflight.sh"
  [ -s "$T/token-preflight.sh" ] || exit 1
  . "$T/token-preflight.sh"
  exit 0
)
exp_at "$(($(date +%s) + 3600))" | jq '.result.id = "fixture-id"' > "$T/verify.json"
token_preflight "$here/box-job.sh" > "$T/token-preflight.out"; ec=$?
ok "the job preflight exits 18 on a token that expires inside its budget" "$([ "$ec" = 18 ] && grep -q 'token expires before the run can end' "$T/token-preflight.out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/expiry.sh" '[ $texp != 4 ]' '[ $texp != 9 ]'
token_preflight "$T/m/expiry.sh" > "$T/token-preflight.out"; ec=$?
ok "MUTANT checking the wrong expiry status bypasses exit 18" "$([ "$ec" = 0 ] && echo 0 || echo 1)"
exp_at "$(($(date +%s) + 86400))" | jq '.result.id = "fixture-id"' > "$T/verify.json"
token_preflight "$here/box-job.sh" > "$T/token-preflight.out"
ok "the job preflight permits a token that outlives its budget" $?
# #1639: execute addsite with a stand-in deployment and recorder.
early_read() (
  local script=$1
  ROOT="$T/early-read"; O="$ROOT/out"; C="$ROOT/content"; PFD=$ROOT
  mkdir -p "$O" "$C"
  printf '#!/bin/bash\necho IMPORT_CONTENT=/fixture\n' > "$C/prepare-content.sh"
  SITE_WP=fixture; SITE_WC=wc; SITE_WCAPI=api; SITE_KIND=b-dosql
  ADDOK=""; ADDED=""; TS=""
  want_arm() { [ "$1" = wp ]; }
  resources_add() { :; }
  jobfail() { return 1; }
  log() { :; }
  deploy_site() { [ "$1" = fixture ] && printf '%s\n' built > "$O/deployed"; }
  register_site_values() { [ -s "$O/deployed" ] && [ "$ADDOK" = " fixture" ] && printf 'recorded %s\n' "$1"; }
  sed -n '/^addsite() {/,/^}/p' "$script" > "$ROOT/addsite.sh"
  . "$ROOT/addsite.sh"
  : > "$O/finalize-values.txt"
  addsite fixture wp && grep -qx 'recorded fixture' "$O/finalize-values.txt"
)
early_read "$here/box-job.sh"
ok "#1639: a successful add registers its site values before returning" $?
mutate "$here/box-job.sh" "$T/m/early-read.sh" 'ADDOK="$ADDOK $s"; register_site_values "$s"' 'ADDOK="$ADDOK $s"; :'
early_read "$T/m/early-read.sh"
ok "MUTANT #1639: removing the early read fails its behaviour check" "$([ "$?" != 0 ] && echo 0 || echo 1)"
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
ok "#1656: conditions.txt records the load and its readback counts" "$(grep -q 'sample store (store site [^)]*): loaded into hbsite (exit 0' "$R/out/conditions.txt" && grep -q 'sample readback:  ok   orders (wp_wc_orders): 900' "$R/out/conditions.txt" && echo 0 || echo 1)"
R=$T/sample-miss; mkroot "$R" "$here"; samplebody "$R" 0; run "$R"
ok "#1656: no fixture file: the load fails, the arm does NOT run, conditions.txt says NOT loaded" "$([ ! -e "$R/arm.ran" ] && grep -q 'sample store (store site [^)]*): NOT loaded into hbsite (exit 1)' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/samplebug.sh" 'SAMPLE_STORE=$sample tests' 'SAMPLE_STORE=$ROOT/sample-store.sql.gz tests'
R=$T/m-sample; mkroot "$R" "$here"; samplebody "$R" 1; run "$R" "$T/m/samplebug.sh"
ok "MUTANT \$ROOT read after the source (the original bug): the load fails on a present fixture (the test can go red)" "$([ ! -e "$R/arm.ran" ] && grep -q 'NOT loaded' "$R/out/conditions.txt" && echo 0 || echo 1)"
echo "== #1672: each arm runs in a work dir the job installs (wp -> work-wp, wc and wc-api -> work-wc)"
armdirs() {  # armdirs <script> <out file>: runs the real runarm for each suite with stubs; records the work dir vps-run.sh run is given
  local sc=$1 out=$2 kind=${3:-b-dosql} rcode
  rcode=$(awk '/^runarm\(\)/{p=1} p{print} p&&/^}/{exit}' "$sc")
  [ -n "$rcode" ] || return 1
  ( ROOT=$out.root C=/c PFD=/ O=$T/armo SUB=s ARM_SECS=5 RECORDING=on SITE_KIND=$kind; mkdir -p "$O" "$ROOT"; : > "$out" "$out.tier"
    case $kind in b-dosql) PF_TIER_VAL=WfP;; *) PF_TIER_VAL=Hyperdrive;; esac; jobfail() { :; }; eval "$(fn "$sc" site_url)"
    log() { :; }; site_secrets() { APW=x; STOK=x; }; cp() { :; }; timeout() { shift 2; "$@"; }
    python3() { case "$*" in *seed.py*) printf x > "$3/creds.env" 2>/dev/null;; esac; return 0; }
    bash() { [ "${2:-}" = run ] && { echo "$3 ${4#$ROOT/}" >> "$out"; echo "$3 $PF_TIER" >> "$out.tier"; }; return 0; }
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
ok "#1676: the sites are ordered wp, wc, wc-api" "$(awk '/^wp_arm_run$/{a=NR} /^if addsite "\$SITE_WC" /{b=NR} /^if addsite "\$SITE_WCAPI"/{c=NR} END{exit !(a&&b&&c&&a<b&&b<c)}' "$here/box-job.sh" && echo 0 || echo 1)"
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
ok "#1676: conditions.txt names all three sites" "$(grep -q 'sites: wp=sa (clean WordPress, wp suite only) wc=sb wc-api=sc store=' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/rm2.sh" '  for s in $ADDED; do   # a site left up' '  for s in $(printf "%s\n" $ADDED | head -2); do   # a site left up'
R=$T/m-three; mkroot "$R" "$here"; three_body "$R"; run "$R" "$T/m/rm2.sh" SITE_WP=sa SITE_WC=sb SITE_WCAPI=sc
ok "MUTANT finalize removes only two sites: the third removal assertion goes red" "$(grep -q 'site_remove_sc_exit:0' "$R/out/job.log" && echo 1 || echo 0)"
echo "== TM-BL1203 (#1680): one job, three tiers (b-dosql, kind a, approach A)"
P40=0123456789abcdef0123456789abcdef01234567
MYPW1=MYSQLpwCANARYwp_Qx7Lm2Vb9; MYPW2=MYSQLpwCANARYwc_Hd4Nr8Zt3; MYPW3=MYSQLpwCANARYapi_Jf6Ys1Kc5; MYPW4=MYSQLpwCANARYstore_Wz5Pq1Ld8
MYSITES="SITE_WP=bl1203a SITE_WC=bl1203b SITE_WCAPI=bl1203c SITE_STORE=bl1203d"
STACKENV="NAMESPACE=cf1209-wfp SITEMAP_TITLE=cf1209-wfp-sites OUTBOUND_NAME=cf1209-wfp-outbound STATE_BUCKET_NAME=cf1209-tfstate"   # the test-account stack names (pagefeather#2069)
mysql_creds() {  # mysql_creds <root> [WP database] [WP user]: the MySQL tier keys of creds.env (names the lead makes on the laptop)
  local d=${2:-bl1203a} u=${3:-k3m9x2q7wp01}
  { echo "MYSQL_HOST=us-east.connect.psdb.cloud"; echo "PLACEMENT=aws:us-east-1"
    echo "MYSQL_DATABASE_WP=$d"; echo "MYSQL_USER_WP=$u"; echo "MYSQL_PASSWORD_WP=$MYPW1"
    echo "MYSQL_DATABASE_WC=bl1203b"; echo "MYSQL_USER_WC=k3m9x2q7wc02"; echo "MYSQL_PASSWORD_WC=$MYPW2"
    echo "MYSQL_DATABASE_WCAPI=bl1203c"; echo "MYSQL_USER_WCAPI=k3m9x2q7wa03"; echo "MYSQL_PASSWORD_WCAPI=$MYPW3"
    echo "MYSQL_DATABASE_STORE=bl1203d"; echo "MYSQL_USER_STORE=k3m9x2q7st04"; echo "MYSQL_PASSWORD_STORE=$MYPW4"; } >> "$1/creds.env"  # gitleaks:allow (a planted fake)
}
prerun() {  # prerun <root> <script> [VAR=val ...]: the REAL start path with a valid PF_SHA; apt-get and curl are stubs that log (a line in <root>/apicalls = an API call was reached)
  local r=$1 sc=$2 c; shift 2
  mkdir -p "$r/bin"
  for c in apt-get curl; do printf '#!/bin/bash\necho "%s $*" >> "%s/apicalls"\nexit 1\n' "$c" "$r" > "$r/bin/$c"; chmod +x "$r/bin/$c"; done
  ( cd "$r" && env PATH="$r/bin:$PATH" BOX_ROOT="$r" BOX_OUT="$r/out" PF_SHA=$P40 CLOUDFLARE_API_TOKEN=$CF BROWSER_RUN_TOKEN=$BR $STACKENV "$@" bash "$sc" > "$r/box.log" 2>&1 ); echo $? > "$r/rc"
}
refused() { [ "$(cat "$1/rc")" = 19 ] && [ ! -s "$1/apicalls" ]; }   # exit 19 and no apt-get or curl was called
wentOn() { [ -s "$1/apicalls" ] && echo 0 || echo 1; }              # a MUTANT "goes red" when the run reaches the first API call

echo "-- MUST 1, 3: names and creds are checked before any API call"
R=$T/p-pc; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh" SITE_WP=bl1203pc1202
ok "MUST 3: a site named bl1203pc1202 (b-dosql) is refused: exit 19, no apt-get or curl call, the reason in job.log" "$(refused "$R" && grep -q 'site name bl1203pc1202 contains pc1202' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/p-pc.sh" 'site name $s contains $FORBID_TAG: refused"; bad=1;;' 'site name $s contains $FORBID_TAG: refused";;'
R=$T/m-p-pc; mkroot "$R" "$here"; prerun "$R" "$T/m/p-pc.sh" SITE_WP=bl1203pc1202
ok "MUTANT pc1202 site check removed: the run reaches the first API call (the test can go red)" "$(wentOn "$R")"

R=$T/p-adm; mkroot "$R" "$here"; mysql_creds "$R" bl1203a wpadmin; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUST 1: a short admin-style login as MYSQL_USER_WP is refused before any API call, and its value is not in STOP.txt" "$(refused "$R" && grep -q 'MYSQL_USER_WP is not a PlanetScale login name' "$R/out/STOP.txt" && ! grep -q wpadmin "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/p-adm.sh" '[[ $u =~ $USER_RE ]] ||' 'true ||'
R=$T/m-p-adm; mkroot "$R" "$here"; mysql_creds "$R" bl1203a wpadmin; prerun "$R" "$T/m/p-adm.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUTANT user-name check removed: the run reaches the first API call" "$(wentOn "$R")"

R=$T/p-pcdb; mkroot "$R" "$here"; mysql_creds "$R" pc1202; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUST 3: MYSQL_DATABASE_WP=pc1202 is refused before any API call" "$(refused "$R" && grep -q 'MYSQL_DATABASE_WP \[pc1202\]' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-other; mkroot "$R" "$here"; mysql_creds "$R" other; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUST 3: a database that is not bl1203<x> (other) is refused" "$(refused "$R" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/p-db.sh" '[[ $d =~ $DB_RE ]] ||' 'true ||'
R=$T/m-p-db; mkroot "$R" "$here"; mysql_creds "$R" other; prerun "$R" "$T/m/p-db.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUTANT database-name pattern removed: other gets through to the first API call" "$(wentOn "$R")"
R=$T/p-fb; mkroot "$R" "$here"; mysql_creds "$R" bl1203pc1202x; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUST 3: bl1203pc1202x matches the prefix but names pc1202: refused by the second layer" "$(refused "$R" && grep -q 'name for WP contains pc1202' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/p-fb.sh" 'for $t contains $FORBID_TAG: refused"; bad=1;;' 'for $t contains $FORBID_TAG: refused";;'
R=$T/m-p-fb; mkroot "$R" "$here"; mysql_creds "$R" bl1203pc1202x; prerun "$R" "$T/m/p-fb.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUTANT the pc1202 second layer removed: that name gets through" "$(wentOn "$R")"
R=$T/p-tag; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" SITE_WP=hb1202c SITE_WC=hb1202d SITE_WCAPI=hb1202e SITE_KIND=a WP_STORE=preloaded
ok "MUST 3: site names that do not carry the tag (hb1202c) are refused on a MySQL tier" "$(refused "$R" && grep -q 'does not carry bl1203' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/p-tag.sh" 'does not carry $SITE_TAG: refused"; bad=1;;' 'does not carry $SITE_TAG: refused";;'
R=$T/m-p-tag; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/p-tag.sh" SITE_WP=hb1202c SITE_WC=hb1202d SITE_WCAPI=hb1202e SITE_KIND=a WP_STORE=preloaded
ok "MUTANT the bl1203 tag check removed: the default names get through" "$(wentOn "$R")"
R=$T/p-bad; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=zzz WP_STORE=preloaded
ok "a SITE_KIND that is not a tier is refused" "$(refused "$R" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/p-bad.sh" '[ -z "$TIER_BAD" ] ||' 'true ||'
R=$T/m-p-bad; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/p-bad.sh" $MYSITES SITE_KIND=zzz WP_STORE=preloaded
ok "MUTANT the tier check removed: an unknown tier gets through" "$(wentOn "$R")"
R=$T/p-aawp; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a
ok "pagefeather#3512: approach-a with the wp arm and no WP_STORE passes the preflight (the clean wp site needs no sample store, so no loader)" "$(wentOn "$R")"
R=$T/p-aalat; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a ARMS="wp latency"
ok "approach-a with a latency arm (it measures the store site) and no WP_STORE is refused" "$(refused "$R" && grep -q 'unless WP_STORE=preloaded' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/p-aawp.sh" 'or latency unless WP_STORE=preloaded"; bad=1; fi' 'or latency unless WP_STORE=preloaded"; fi'
R=$T/m-p-aalat; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/p-aawp.sh" $MYSITES SITE_KIND=approach-a ARMS="wp latency"
ok "MUTANT the approach-a store refusal removed: wp latency without WP_STORE gets through" "$(wentOn "$R")"
R=$T/p-lat-nowp; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded ARMS=latency
ok "ARMS=latency without wp is refused (the clean wp suite is the verdict of the job)" "$(refused "$R" && grep -q 'ARMS must also name wp' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-store-same; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_STORE=bl1203a SITE_KIND=a WP_STORE=preloaded
ok "pagefeather#3512: a store site name equal to the wp site name is refused (the four site names must differ)" "$(refused "$R" && grep -q 'the four site names must differ' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/p-store-same.sh" ' && [ "$SITE_STORE" != "$SITE_WP" ]' ''
R=$T/m-p-store-same; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/p-store-same.sh" $MYSITES SITE_STORE=bl1203a SITE_KIND=a WP_STORE=preloaded
ok "MUTANT the store-versus-wp name check removed: the clean wp site and the store site may be one site" "$(wentOn "$R")"
for k in a approach-a; do
  R=$T/p-ok-$k; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=$k "ARMS=wc wc-api"
  ok "positive control, tier $k: a clean config passes the preflight, reaches apt-get (stubbed to fail: exit 10) and logs its PF_TIER" "$([ "$(cat "$R/rc")" = 10 ] && [ -s "$R/apicalls" ] && grep -q "tier $k, PF_TIER=Hyperdrive" "$R/out/job.log" && echo 0 || echo 1)"
done
R=$T/p-ok-b; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh"
ok "positive control, tier b-dosql (the default names, no MySQL keys): passes the preflight, logs PF_TIER=WfP" "$([ "$(cat "$R/rc")" = 10 ] && grep -q 'tier b-dosql, PF_TIER=WfP' "$R/out/job.log" && echo 0 || echo 1)"

echo "-- MUST 7: a MySQL password is not in the job environment, only in its own deploy subshell"
loadcheck() {  # loadcheck <script> <root>: the real load_creds; prints <MYSQL_PASSWORD names in the env>|<mysql_pw WP>|<MYSQL_HOST in the env>
  ( ROOT=$2; eval "$(fn "$1" cred)"; eval "$(fn "$1" mysql_pw)"; eval "$(fn "$1" load_creds)"; load_creds
    printf '%s|%s|%s' "$(env | cut -d= -f1 | grep -c '^MYSQL_PASSWORD')" "$(mysql_pw WP)" "${MYSQL_HOST:-}" )
}
R=$T/ld; mkroot "$R" "$here"; mysql_creds "$R"
ok "MUST 7: after load_creds no MYSQL_PASSWORD name is in the env; mysql_pw still reads the value; the public keys did load" "$([ "$(loadcheck "$here/box-job.sh" "$R")" = "0|$MYPW1|us-east.connect.psdb.cloud" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ld.sh" "grep -vE '^(export )?(MYSQL_PASSWORD|AZ_MYSQL_ADMIN_PASSWORD|BOXLOG_)' \"\$ROOT/creds.env\" > \"\$f\"" 'cat "$ROOT/creds.env" > "$f"'
ok "MUTANT the loader sources the whole creds file: the env holds 4 MYSQL_PASSWORD names (the test can go red)" "$([ "$(loadcheck "$T/m/ld.sh" "$R" | cut -d'|' -f1)" = 4 ] && echo 0 || echo 1)"

echo "-- MUST 6, 7, 14: the add (kind a and approach A): resources first, password in the deploy only, grants guard fails closed"
GOODG='{"grants":["GRANT USAGE ON *.* TO `bl1203au`@`%`","GRANT ALL PRIVILEGES ON `bl1203a`.* TO `bl1203au`@`%`"],"database":"bl1203a"}'
BADG='{"grants":["GRANT USAGE ON *.* TO `bl1203au`@`%`","GRANT ALL PRIVILEGES ON `bl1203a`.* TO `bl1203au`@`%`","GRANT SELECT ON `pc1202`.* TO `bl1203au`@`%`"],"database":"bl1203a"}'
addrun() {  # addrun <script> <dir> <kind> <grants json> <grants http code> [state code]: the real addsite twice (wp site, then wc site) with the edges stubbed
  local sc=$1 AR=$2 kind=$3 gj=$4 gc=$5 stc=${6:-200} src=${7:-0} rmrc=${8:-0}
  mkdir -p "$AR/pf/deploy/wfp" "$AR/stage"; echo "$src" > "$AR/site.rc"; printf 'ACCOUNT_ID=32ce15b8c0ffee001122334455667788\n' > "$AR/pf/deploy/wfp/reference.env"
  ln -sf "$here/../../deploy/wfp/grants_check.py" "$AR/pf/deploy/wfp/grants_check.py"
  cat > "$AR/pf/deploy/wfp/site" <<'STUB'
#!/bin/bash
res=$(grep -c "^site " "$ROOT/resources.txt" 2>/dev/null); res=${res:-0}
echo "site $* kind=${KIND:-} pwset=${MYSQL_PASSWORD:+yes} res=$res" >> "$AR/deploys"
env | cut -d= -f1 | sort > "$AR/deploy-env.names"
exit "$(cat "$AR/site.rc" 2>/dev/null || echo 0)"
STUB
  cat > "$AR/pf/deploy/deploy.sh" <<'STUB'
#!/bin/bash
res=$(grep -c "^site " "$ROOT/resources.txt" 2>/dev/null); res=${res:-0}
echo "dbclock=${DB_CLOCK_TICK-unset}" >> "$AR/dbclock"
echo "seqlock=${OBJECT_CACHE_SEQLOCK-unset} l2=${OBJECT_CACHE_L2-unset} throwaway=${THROWAWAY-unset}" >> "$AR/ocenv"
echo "bsp=${BOOT_SQL_PREFETCH-unset}" >> "$AR/bspenv"
echo "deploy.sh NAME=$NAME VARIANT=$VARIANT MYSQL=$MYSQL STATE=$DEPLOY_STATE BUCKET=$STATE_BUCKET pwset=${MYSQL_PASSWORD:+yes} db=$MYSQL_DATABASE media=$MEDIA provider=$HYPERDRIVE_PROVIDER sqlmode=${HYPERDRIVE_SQL_MODE:-unset} res=$res" >> "$AR/deploys"
env | cut -d= -f1 | sort > "$AR/deploy-env.names"
exit "$(cat "$AR/site.rc" 2>/dev/null || echo 0)"
STUB
  chmod +x "$AR/pf/deploy/wfp/site" "$AR/pf/deploy/deploy.sh"
  printf 'CLOUDFLARE_API_TOKEN=x\n' > "$AR/creds.env"; mysql_creds "$AR"; printf '%s' "$gj" > "$AR/grants.json"
  mkdir -p "$AR/pf/deploy/lib"; cp "$here/../../deploy/lib/grants-guard.sh" "$AR/pf/deploy/lib/"
  ( ROOT=$AR; export ROOT AR; PFD=$AR/pf; O=$AR/stage; C=tests/conformance; SUB=sub; MYSQL_PROVIDER=${TEST_MP:-planetscale}; SITE_KIND=$kind; ARMS="${TEST_ARMS:-wp wc wc-api}"; TS=""; ADDED=""; ADDOK=""; DB_CLOCK_TICK=${TEST_DCT:-}; OBJECT_CACHE_L2=${TEST_L2:-}; BOOT_SQL_PREFETCH=${TEST_BSP:-}   # a plain shell variable like the job's own, NOT exported: the add must export it
    SITE_WP=bl1203a; SITE_WC=bl1203b; SITE_WCAPI=bl1203c; SITE_STORE=bl1203d; STATE_BUCKET_NAME=wp-on-cf-tfstate; CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788; GRANTS_CODE=$gc; STATE_CODE=$stc; GRANTS_RETRY_S=0; REMOVE_RC=$rmrc
    for f in standalone mysql_tier cred mysql_pw mysql_env resources_add deploy_site grants_guard site_url want_arm store_needed jobfail failed_site_remove addsite add_log_class add_log_cause; do eval "$(fn "$sc" $f)"; done
    log() { :; }; sleep() { :; }; bash() { echo IMPORT_CONTENT=/x; }; register_site_values() { :; }; tf_out() { echo tok; }
    state_code() { echo "$STATE_CODE"; }; site_remove() { echo "$1" >> "$AR/removes"; return "$REMOVE_RC"; }
    curl() { local o="" u=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && o=$2; u=$1; shift; done; if [ -n "$o" ]; then case $u in *bl1203b*) sed 's/bl1203a/bl1203b/g' "$AR/grants.json" > "$o";; *bl1203d*) sed 's/bl1203a/bl1203d/g' "$AR/grants.json" > "$o";; *) cat "$AR/grants.json" > "$o";; esac; fi; echo x >> "$AR/asks"; if [ "$(wc -l < "$AR/asks")" -le "${TEST_404_FIRST:-0}" ]; then echo "No site at this address." > "$o"; printf 404; else printf %s "$GRANTS_CODE"; fi; }
    addsite bl1203a "wp wc"; echo $? > "$AR/rc1"
    addsite bl1203b wc; echo $? > "$AR/rc2"
    addsite bl1203d "wp wc"; echo $? > "$AR/rc3"
    echo "$ADDED" > "$AR/added"
    env | cut -d= -f1 | grep -c '^MYSQL_PASSWORD' > "$AR/parent-pw-names" ) > "$AR/harness.out" 2>&1
}
A=$T/aa-ok; addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
ok "approach A, a clean grants answer for each site: both adds succeed (rc 0), no tier stop" "$([ "$(cat "$A/rc1")" = 0 ] && [ "$(cat "$A/rc2")" = 0 ] && [ ! -e "$A/tier.stop" ] && [ "$(grep -c deploy.sh "$A/deploys")" = 2 ] && echo 0 || echo 1)"
ok "MUST 14: the resources file named the site BEFORE deploy.sh ran (the stub counted 1 site line at its start)" "$(grep -q 'deploy.sh NAME=bl1203a .* res=1$' "$A/deploys" && echo 0 || echo 1)"
ok "approach A is deployed by deploy.sh VARIANT=a MYSQL=external with R2 state, and with the site's own database" "$(grep -q 'NAME=bl1203a VARIANT=a MYSQL=external STATE=r2 BUCKET=wp-on-cf-tfstate pwset=yes db=bl1203a' "$A/deploys" && echo 0 || echo 1)"
ok "approach A deploys with MEDIA=1 and HYPERDRIVE_PROVIDER=planetscale (the provider table then derives the sql mode; the job sets none)" "$(grep -q 'media=1 provider=planetscale sqlmode=unset' "$A/deploys" && echo 0 || echo 1)"
ok "MUST 7: the password was in the deploy command (positive control) and is in NO job-level env after the add (0 names)" "$(grep -qx 'MYSQL_PASSWORD' "$A/deploy-env.names" && [ "$(cat "$A/parent-pw-names")" = 0 ] && echo 0 || echo 1)"
ok "MUST 14: resources.txt lists the worker, the Hyperdrive config, the KV namespace, the state key and the lead-owned database and user (names only)" "$(grep -q '^worker bl1203a' "$A/resources.txt" && grep -q '^hyperdrive-config bl1203a' "$A/resources.txt" && grep -q '^kv-namespace bl1203a-oc' "$A/resources.txt" && grep -q '^r2-bucket bl1203a-media' "$A/resources.txt" && grep -q '^terraform-state env:/bl1203a/deploy/bl1203a/terraform.tfstate' "$A/resources.txt" && grep -q 'mysql-database bl1203a user k3m9x2q7wp01 (a PlanetScale database made and dropped by the lead' "$A/resources.txt" && ! grep -q "$MYPW1" "$A/resources.txt" && echo 0 || echo 1)"
A=$T/aa-bad; addrun "$here/box-job.sh" "$A" approach-a "$BADG" 200
ok "MUST 6: approach A, the grants answer names a second schema (pc1202): the site is REFUSED (rc != 0) and the tier is stopped" "$([ "$(cat "$A/rc1")" != 0 ] && [ -e "$A/tier.stop" ] && grep -q 'site add bl1203a failed (exit 42)' "$A/jobfail.txt" && echo 0 || echo 1)"
ok "MUST 6: the stopped tier adds no second site (deploy.sh ran once, the next addsite refused)" "$([ "$(cat "$A/rc2")" != 0 ] && [ "$(grep -c deploy.sh "$A/deploys")" = 1 ] && echo 0 || echo 1)"
A=$T/aa-404; addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 404
ok "MUST 6: approach A, the grants endpoint answers 404: fail closed (refused, tier stopped)" "$([ "$(cat "$A/rc1")" != 0 ] && [ -e "$A/tier.stop" ] && echo 0 || echo 1)"
ok "#2748: a 404 on every try is asked 10 times, then refused (a good grants body does not turn a 404 into a pass)" "$([ "$(wc -l < "$A/asks" | tr -d ' ')" = 10 ] && echo 0 || echo 1)"
A=$T/aa-404t; TEST_404_FIRST=3 TEST_ARMS=wp addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
ok "#2748: three transient 404s, then good grants: the site passes" "$([ "$(cat "$A/rc1")" = 0 ] && [ ! -e "$A/tier.stop" ] && echo 0 || echo 1)"
A=$T/aa-404w; TEST_404_FIRST=3 addrun "$here/box-job.sh" "$A" approach-a "$BADG" 200
ok "#2748: transient 404s, then wide grants: still refused" "$([ "$(cat "$A/rc1")" != 0 ] && [ -e "$A/tier.stop" ] && echo 0 || echo 1)"
A=$T/aa-404r; addrun "$here/box-job.sh" "$A" approach-a '/_sqlimport is for variant a only (MySQL through Hyperdrive)' 404
ok "#2748: the 404 of the runtime itself is final: one ask" "$([ "$(cat "$A/rc1")" != 0 ] && [ "$(wc -l < "$A/asks" | tr -d ' ')" = 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/a-404.sh" 'pf_grants_retry "$code" "$try" "$f" || break' 'break'
A=$T/m-aa-404; TEST_404_FIRST=3 TEST_ARMS=wp addrun "$T/m/a-404.sh" "$A" approach-a "$GOODG" 200
ok "MUTANT the box guard never asks again: the transient 404 case goes red" "$([ "$(cat "$A/rc1")" != 0 ] && echo 0 || echo 1)"
A=$T/ka-ok; addrun "$here/box-job.sh" "$A" a "$GOODG" 200
ok "kind a: site add runs with KIND=a and the password in its own env; the password is in no job-level env" "$(grep -q 'site add bl1203a kind=a pwset=yes' "$A/deploys" && [ "$(cat "$A/parent-pw-names")" = 0 ] && [ "$(cat "$A/rc1")" = 0 ] && echo 0 || echo 1)"
A=$T/ka-bad; addrun "$here/box-job.sh" "$A" a "$BADG" 200
ok "MUST 6: kind a, a second schema in the grants: refused by the job guard too (belt and braces over site add's own)" "$([ "$(cat "$A/rc1")" != 0 ] && [ -e "$A/tier.stop" ] && echo 0 || echo 1)"
A=$T/bd-ok; addrun "$here/box-job.sh" "$A" b-dosql "$BADG" 200
ok "b-dosql: no grants guard, no MySQL env: the add runs plain (rc 0, KIND unset, no password) even with a bad grants answer on hand" "$(grep -q 'site add bl1203a kind= pwset= ' "$A/deploys" && [ "$(cat "$A/rc1")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/a-guard.sh" 'if [ $rc = 0 ] && mysql_tier; then' 'if false; then'
A=$T/m-aa-bad; addrun "$T/m/a-guard.sh" "$A" approach-a "$BADG" 200
ok "MUTANT the grants guard is not called: the second schema is ACCEPTED (rc 0, no tier stop; the test can go red)" "$([ "$(cat "$A/rc1")" = 0 ] && [ ! -e "$A/tier.stop" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/a-res1.sh" 'resources_add "$s" "$t"   # BEFORE the first create' ':   # '
mutate "$T/m/a-res1.sh" "$T/m/a-res2.sh" 'deploy_site "$s" "$t" ) > $O/add-$s.log 2>&1' 'deploy_site "$s" "$t" ) > $O/add-$s.log 2>&1; resources_add "$s" "$t"'
A=$T/m-aa-res; addrun "$T/m/a-res2.sh" "$A" approach-a "$GOODG" 200
ok "MUTANT the resources file is written AFTER the create: deploy.sh saw 0 site lines (the MUST 14 assertion goes red)" "$(grep -q 'deploy.sh NAME=bl1203a .* res=0$' "$A/deploys" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/a-stop.sh" '[ ! -e "$ROOT/tier.stop" ] ||' 'true ||'
A=$T/m-aa-stop; addrun "$T/m/a-stop.sh" "$A" approach-a "$BADG" 200
ok "MUTANT no tier stop: the next site IS added after a refusal (deploy.sh ran twice)" "$([ "$(grep -c deploy.sh "$A/deploys")" = 2 ] && echo 0 || echo 1)"
A=$T/aa-state; addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200 404
ok "MUST 13: a state probe that reads 404 right after the deploy has no positive control: the job records a failure" "$(grep -q 'state probe has no positive control on bl1203a' "$A/jobfail.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/a-state.sh" '[ "$(state_code "$s")" = 200 ] ||' 'true ||'
A=$T/m-aa-state; addrun "$T/m/a-state.sh" "$A" approach-a "$GOODG" 200 404
ok "MUTANT the positive control removed: a blind state probe passes (the test can go red)" "$([ ! -s "$A/jobfail.txt" ] && echo 0 || echo 1)"

echo "-- MUST 3, 13: removal names one exact site; approach A state is read back gone (HEAD 404 only)"
rmrun() {  # rmrun <script> <dir> <kind> <site> [state code]: the real site_remove, state_gone and state_code; prints the rc; the calls land in <dir>/calls
  local sc=$1 AR=$2 kind=$3 site=$4 stc=${5:-404}
  mkdir -p "$AR/pf/deploy/wfp" "$AR/pf/tools" "$AR/pf/tests"; printf 'ACCOUNT_ID=32ce15b8c0ffee001122334455667788\nexport ACCOUNT_ID\n' > "$AR/pf/deploy/wfp/reference.env"; : > "$AR/calls"; rm -f "$AR/curl.cfg"
  [ -e "$AR/pf/tests/prod-guard.sh" ] || ln -s "$here/../prod-guard.sh" "$AR/pf/tests/prod-guard.sh"   # #2067
  [ -e "$AR/pf/tools/box" ] || ln -s "$here/../../tools/box" "$AR/pf/tools/box"
  ( ROOT=$AR; export AR; PFD=$AR/pf; SITE_KIND=$kind; STATE_BUCKET_NAME=wp-on-cf-tfstate; CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788; AWS_ACCESS_KEY_ID=kidFIXTURE0123; AWS_SECRET_ACCESS_KEY=secFIXTURE0123456789abcdef; STATE_CODE=$stc  # gitleaks:allow (a planted fake)
    export CLOUDFLARE_ACCOUNT_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
    PROD_ACCOUNT=fabcb25d9c7eb087110ec474a03e50d2; TEST_ACCOUNT_PREFIXES="32ce15b8 b7fc7545"; for f in acct_check stack_env site_remove state_code state_gone; do eval "$(fn "$sc" $f)"; done
    tmo() { shift; echo "$*" >> "$AR/calls"; }
    curl() { local a; while [ $# -gt 0 ]; do [ "$1" = -K ] && cat "$2" > "$AR/curl.cfg"; shift; done; printf %s "$STATE_CODE"; }
    site_remove "$site"; echo $? ) 2>/dev/null | tail -1
}
A=$T/rm-glob; r1=$(rmrun "$here/box-job.sh" "$A" a 'bl1203*'); r2=$(rmrun "$here/box-job.sh" "$A" a 'a b'); r3=$(rmrun "$here/box-job.sh" "$A" a '')
ok "MUST 3: a glob, a name with a space and an empty name are each refused (rc 64) and no remove command ran" "$([ "$r1$r2$r3" = 646464 ] && [ ! -s "$A/calls" ] && echo 0 || echo 1)"
r4=$(rmrun "$here/box-job.sh" "$A" a bl1203x)
ok "MUST 3: an exact name runs exactly one remove (positive control: the refusal is the glob, not the harness)" "$([ "$r4" = 0 ] && [ "$(wc -l < "$A/calls" | tr -d ' ')" = 1 ] && grep -q 'deploy/wfp/site remove bl1203x$' "$A/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/rm-glob.sh" '""|*[!a-z0-9]*) echo "site_remove: refusing' '"") echo "site_remove: refusing'
A=$T/m-rm-glob; r1=$(rmrun "$T/m/rm-glob.sh" "$A" a 'bl1203*')
ok "MUTANT the name check removed: the glob reaches the remove command" "$([ "$r1" != 64 ] && grep -q 'site remove bl1203\*' "$A/calls" && echo 0 || echo 1)"
A=$T/rm-aa; r=$(rmrun "$here/box-job.sh" "$A" approach-a bl1203x 404)
ok "MUST 13: approach A: deploy/destroy.sh ran, then the state key was probed: 404 is gone (rc 0)" "$([ "$r" = 0 ] && grep -q 'deploy/destroy.sh$' "$A/calls" && echo 0 || echo 1)"
ok "MUST 13: the probe is a presigned HEAD of env:/bl1203x/deploy/bl1203x/terraform.tfstate in the state bucket, and no secret key is in the request" "$(grep -q 'wp-on-cf-tfstate/env%3A/bl1203x/deploy/bl1203x/terraform.tfstate' "$A/curl.cfg" && ! grep -q 'secFIXTURE' "$A/curl.cfg" && echo 0 || echo 1)"
for c in 200 403 000; do
  A=$T/rm-aa-$c; r=$(rmrun "$here/box-job.sh" "$A" approach-a bl1203x $c)
  ok "MUST 13: the state probe answers $c: NOT shown gone (rc 1)" "$([ "$r" = 1 ] && echo 0 || echo 1)"
done
mutate "$here/box-job.sh" "$T/m/rm-state.sh" 'if [ "$c" = 404 ]; then echo "state read-back' 'if [ "$c" != 000 ]; then echo "state read-back'
A=$T/m-rm-aa; r=$(rmrun "$T/m/rm-state.sh" "$A" approach-a bl1203x 200)
ok "MUTANT any answer but 000 counts as gone: a state that is still there (200) reads gone (the test can go red)" "$([ "$r" = 0 ] && echo 0 || echo 1)"

echo "-- MUST 13, 14 in finalize: approach A sites are removed by destroy.sh, the state read back, resources shipped"
mkaa() {  # mkaa <root>: the approach A stand-ins (terraform, tf-backend, destroy.sh, curl) on top of mkroot
  local r=$1
  mkdir -p "$r/pf/deploy/terraform" "$r/pf/tools" "$r/bin"; ln -s "$here/../../tools/box" "$r/pf/tools/box"
  printf 'site_state() { return 0; }\n' > "$r/pf/deploy/tf-backend.sh"
  printf '#!/bin/bash\nn=${!#}\nif [ "$1" = output ]; then [ -f "$BOX_ROOT/tfvals/$n" ] && cat "$BOX_ROOT/tfvals/$n" || exit 1; fi\nexit 0\n' > "$r/bin/terraform"
  printf '#!/bin/bash\necho "NAME=$NAME STATE=$DEPLOY_STATE BUCKET=$STATE_BUCKET" >> "$BOX_ROOT/destroy.called"\nrm -f "$BOX_ROOT"/tfvals/*\nexit "$(cat "$BOX_ROOT/destroy.rc" 2>/dev/null || echo 0)"\n' > "$r/pf/deploy/destroy.sh"
  printf '#!/bin/bash\ncat "$BOX_ROOT/state.code" 2>/dev/null || printf 000\n' > "$r/bin/curl"
  chmod +x "$r/bin/terraform" "$r/pf/deploy/destroy.sh" "$r/bin/curl"; mysql_creds "$r"
  cat > "$r/body.sh" <<EOT
ADDED=" bl1203x"
resources_add bl1203x ""
echo "site secrets $APW $SPK $INV $SLT"
EOT
}
aarun() { run "$1" "${2:-$here/box-job.sh}" SITE_KIND=approach-a PATH="$1/bin:$PATH" AWS_ACCESS_KEY_ID=kidFIXTURE0123 AWS_SECRET_ACCESS_KEY=secFIXTURE0123456789abcdef CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788; }  # gitleaks:allow (a planted fake)
R=$T/fa-ok; mkroot "$R" "$here"; mkaa "$R"; echo 404 > "$R/state.code"; aarun "$R"
ok "approach A finalize, state 404: rc 0 and out.tgz shipped" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
ok "MUST 13: destroy.sh ran for the exact site with R2 state, and the log shows the 404 read-back" "$(grep -q 'NAME=bl1203x STATE=r2 BUCKET=wp-on-cf-tfstate' "$R/destroy.called" && grep -q 'terraform.tfstate HTTP 404 (gone)' "$R/out/remove-bl1203x.log" && echo 0 || echo 1)"
ok "approach A reads 4 sensitive outputs (no snapshot_token) and masks them: 0 canaries in out, finalize-values says 4" "$(grep -q 'site bl1203x: 4 sensitive output(s) registered' "$R/out/finalize-values.txt" && ! grep -rEa "$APW|$SPK|$INV|$SLT" "$R/out" > /dev/null && echo 0 || echo 1)"
ok "MUST 14: resources.txt shipped with the exact names (names only)" "$(grep -q '^terraform-state env:/bl1203x/deploy/bl1203x/terraform.tfstate in wp-on-cf-tfstate' "$R/out/resources.txt" && echo 0 || echo 1)"
ok "conditions.txt: the tier line says approach-a, PF_TIER=Hyperdrive; the cron line says approach A reads it itself" "$(grep -q 'tier: kind=approach-a PF_TIER=Hyperdrive' "$R/out/conditions.txt" && grep -q 'not read back here (approach A' "$R/out/conditions.txt" && echo 0 || echo 1)"
R=$T/fa-200; mkroot "$R" "$here"; mkaa "$R"; echo 200 > "$R/state.code"; aarun "$R"
ok "MUST 13: the state still reads 200 after destroy.sh: rc 21, the site reported STILL UP" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'STILL UP' "$R/out/job.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/fa-state.sh" '      state_gone "$s" ;;' '      true ;;'
R=$T/m-fa-200; mkroot "$R" "$here"; mkaa "$R"; echo 200 > "$R/state.code"; aarun "$R" "$T/m/fa-state.sh"
ok "MUTANT no state read-back: a live state ends rc 0 (the test can go red)" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
R=$T/fa-drc; mkroot "$R" "$here"; mkaa "$R"; echo 404 > "$R/state.code"; echo 1 > "$R/destroy.rc"; aarun "$R"
ok "destroy.sh failing: rc 21, STILL UP (the state read-back is not reached)" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'STILL UP' "$R/out/job.log" && echo 0 || echo 1)"

echo "-- MUST 10: every MySQL password is masked by value, and a run that holds none STOPS"
b64s() { printf %s "$1" | base64 | sed 's/=*$//' | tr -d '\n'; }
PWCANARY="$MYPW1|$MYPW2|$MYPW3|$(b64s "$MYPW2")|$(b64s "u:$MYPW3")|$(b64s "$MYPW1" | tr '+/' '-_')"
pwleak() { grep -rEa "$PWCANARY" "$@" > /dev/null; }
plant_body() { cat >> "$1/body.sh" <<EOT
echo "pw $MYPW1 b64 $(printf %s "$MYPW2" | base64) basic $(printf %s "u:$MYPW3" | base64) urlsafe $(printf %s "$MYPW1" | base64 | tr '+/' '-_') plain $MYPW3" > "\$O/seed-x.log"
EOT
}
R=$T/pw-ok; mkroot "$R" "$here"; mysql_creds "$R"; plant_body "$R"; run "$R" "$here/box-job.sh" SITE_KIND=a
ok "MUST 10: kind a, the 3 passwords planted in a stage file (raw, base64, basic, urlsafe): the file shipped, 0 passwords in out.tgz, out and box.log" "$(mkdir -p "$R/x" && tar -xzf "$R/out/out.tgz" -C "$R/x" && [ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/seed-x.log" ] && ! pwleak "$R/x" "$R/out" "$R/box.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/pw1.sh" 'mysql_need=$(mysql_need_names)' 'mysql_need='
mutate "$T/m/pw1.sh" "$T/m/pw2.sh" '${envf[@]+"${envf[@]}"} --lines-file' '--lines-file'
R=$T/m-pw-ok; mkroot "$R" "$here"; mysql_creds "$R"; plant_body "$R"; run "$R" "$T/m/pw2.sh" SITE_KIND=a
ok "MUTANT the gather holds no MySQL password (not named, creds file not read): the passwords LEAK into out (the test can go red)" "$(pwleak "$R/out" && echo 0 || echo 1)"
R=$T/pw-stop; mkroot "$R" "$here"; mysql_creds "$R"; grep -v '^MYSQL_PASSWORD_WP=' "$R/creds.env" > "$R/c2" && mv "$R/c2" "$R/creds.env"; plant_body "$R"; run "$R" "$here/box-job.sh" SITE_KIND=a
ok "MUST 10: MYSQL_PASSWORD_WP missing from the creds: the job STOPs (exit >= 20, only STOP.txt, the cause names the key)" "$([ "$(cat "$R/rc")" -ge 20 ] && [ "$(ls "$R/out")" = STOP.txt ] && grep -q 'MYSQL_PASSWORD_WP' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/pw3.sh" 'mysql_need=$(mysql_need_names)' 'mysql_need='
R=$T/m-pw-stop; mkroot "$R" "$here"; mysql_creds "$R"; grep -v '^MYSQL_PASSWORD_WP=' "$R/creds.env" > "$R/c2" && mv "$R/c2" "$R/creds.env"; plant_body "$R"; run "$R" "$T/m/pw3.sh" SITE_KIND=a
ok "MUTANT --need without the MySQL names: the run with no WP password SHIPS (the test can go red)" "$([ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
R=$T/pw-b; mkroot "$R" "$here"; run "$R" "$here/box-job.sh"
ok "b-dosql needs no MySQL password: the default tier is unchanged (rc 0, ships)" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"

echo "-- MUST 11, 12: a failed step fails the job; PF_TIER per tier; the test total per tier"
vbody() {  # vbody <root> <arm> <total> <seed ok 1|0> <run rc> <summarize rc> <report 1|0> [ARMS]: a stand-in arm (runarm in a subshell, edges stubbed), then job_verdict
  local r=$1 arm=$2 total=$3 seedok=$4 runrc=$5 sumrc=$6 report=$7 arms=${8:-$2}
  cat > "$r/body.sh" <<EOT
ADDED=""
. "\$BOX_ROOT/runarm.src"
repeat_step() { :; }   # #4732: its cases are in box-repeats-test.sh
SUB=s; ARM_SECS=5; ARMS="$arms"
( site_secrets() { APW=x; STOK=x; }
  timeout() { shift 2; "\$@"; }
  python3() { case "\$*" in *seed.py*) [ $seedok = 1 ] && printf x > "\$3/creds.env";; *summarize*) return $sumrc;; esac; return 0; }
  bash() { if [ "\${2:-}" = run ]; then echo "\$PF_TIER" > "\$BOX_ROOT/pftier.seen"; return $runrc; fi; return 0; }
  cp() { [ $report = 1 ] && printf '{"stats":{"expected":$total,"unexpected":0,"skipped":0,"flaky":0}}' > "\$2"; return 0; }
  runarm $arm sitex $arm SEED_X=1 )
job_verdict
EOT
}
vrun() { fn "${2:-$here/box-job.sh}" runarm > "$1/runarm.src"; run "$1" "${2:-$here/box-job.sh}" "${@:3}"; }   # runarm is defined after the finalize-only hook: the body brings the version under test
v() { local R=$1; shift; mkroot "$R" "$here"; mysql_creds "$R"; vbody "$R" "$@"; }
R=$T/v-good; v "$R" wc 230 1 0 0 1; vrun "$R" "" SITE_KIND=a
ok "MUST 11 positive control: a clean wc arm (230 tests) on kind a ends rc 0 and ships" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
ok "MUST 12: the arm was given PF_TIER=Hyperdrive (vps-run saw it) and conditions.txt records the arm, the tier and the total" "$([ "$(cat "$R/pftier.seen")" = Hyperdrive ] && grep -q 'arm wc PF_TIER=Hyperdrive' "$R/out/conditions.txt" && grep -q 'tier: kind=a PF_TIER=Hyperdrive' "$R/out/conditions.txt" && grep -q 'arm wc total: 230 of expected 230 for tier a (MATCH)' "$R/out/conditions.txt" && echo 0 || echo 1)"
R=$T/v-fail1; v "$R" wc 230 1 1 0 1; vrun "$R" "" SITE_KIND=a
ok "MUST 11: Playwright exit 1 (some tests failed) is a RESULT, not a failed step: rc 0" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
R=$T/v-b; v "$R" wc 230 1 0 0 1; vrun "$R"
ok "MUST 12: b-dosql (the default) runs the arm with PF_TIER=WfP" "$([ "$(cat "$R/pftier.seen")" = WfP ] && echo 0 || echo 1)"
R=$T/v-aa; v "$R" wc 230 1 0 0 1; vrun "$R" "" SITE_KIND=approach-a
ok "MUST 12: approach-a runs the arm with PF_TIER=Hyperdrive" "$([ "$(cat "$R/pftier.seen")" = Hyperdrive ] && echo 0 || echo 1)"
echo "-- #4715: the recording setting (box-recording-test.sh holds the cases; here are its mutants)"
rec() { [ -f "$1" ] || return 1; BOX_JOB=$1 bash "$here/box-recording-test.sh" >/dev/null 2>&1; }
ok "#4715 positive control: the recording cases pass on the real box-job.sh" "$(rec "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/rec1.sh" 'PF_RECORDING=$RECORDING PF_KILL_AFTER' 'PF_KILL_AFTER'
ok "MUTANT runarm does not pass the recording setting: the cases go red" "$(rec "$T/m/rec1.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rec2.sh" 'case $RECORDING in on|off) ;;' 'case $RECORDING in *) ;;'
ok "MUTANT the preflight accepts any recording word: the cases go red" "$(rec "$T/m/rec2.sh" && echo 1 || echo 0)"
echo "-- #4732: the repeat step (box-repeats-test.sh holds the cases; here are its mutants)"
reps() { [ -f "$1" ] || return 1; BOX_JOB=$1 bash "$here/box-repeats-test.sh" >/dev/null 2>&1; }
ok "#4732 positive control: the repeat cases pass on the real box-job.sh" "$(reps "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/rep1.sh" 'total_ok "$label" "$O/report-$label.json"; then repeat_step' 'true; then repeat_step'
ok "MUTANT an arm with a wrong total is repeated: the cases go red" "$(reps "$T/m/rep1.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep2.sh" 'PF_REPEAT_EACH=$each PF_RECORDING' 'PF_RECORDING'
ok "MUTANT the counted run does not repeat: the cases go red" "$(reps "$T/m/rep2.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep3.sh" 'timeout --signal=INT "$rsecs" bash' 'bash'
ok "MUTANT the repeat runs have no time limit: the cases go red" "$(reps "$T/m/rep3.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep4.sh" '"$X/counted" "$base" "$creds" "$tier" "$REPEAT_SECS" off' '"$X/counted" "$base" "$creds" "$tier" "$REPEAT_SECS" on'
ok "MUTANT the counted run records: the cases go red" "$(reps "$T/m/rep4.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep5.sh" 'NSUITE * (ARM_SECS + REPEAT_SECS + ' 'NSUITE * (ARM_SECS + '
ok "MUTANT the budget leaves out the counted run: the cases go red" "$(reps "$T/m/rep5.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep7.sh" '2 * (REPEAT_PREPARE_SECS + REPEAT_KILL_S)' '2 * (REPEAT_PREPARE_SECS)'
ok "MUTANT the budget leaves out the KILL time of the repeat runs: the cases go red" "$(reps "$T/m/rep7.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep8.sh" 'PF_KILL_AFTER=$((rsecs + REPEAT_KILL_S))' 'PF_KILL_AFTER=$((rsecs + 900))'
ok "MUTANT a repeat run gets a longer KILL time than the budget counts: the cases go red" "$(reps "$T/m/rep8.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep9.sh" 'timeout --signal=KILL "$REPEAT_PARSE_SECS" python3 -I $C/repeats.py select' 'python3 -I $C/repeats.py select'
ok "MUTANT the select has no time limit: the cases go red" "$(reps "$T/m/rep9.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep12.sh" 'rm -rf "${ROOT:?}/repeat-${label:?}"' 'true "${ROOT:?}/repeat-${label:?}"'
ok "MUTANT the files of an earlier job stay: the cases go red" "$(reps "$T/m/rep12.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep13.sh" 'repeat_count "$label" not-run   #' ':   #'
ok "MUTANT the counts are written only after the recorded run: the cases go red" "$(reps "$T/m/rep13.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep14.sh" 'case $rc in 0|1)' 'case $rc in *)'
ok "MUTANT a cut recorded run is evidence that ran: the cases go red" "$(reps "$T/m/rep14.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep10.sh" '"$(repeat_name_secs "$label")"; repeat_note' '""; repeat_note'
ok "MUTANT the counted run is one command for all names: the cases go red" "$(reps "$T/m/rep10.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep15.sh" '--run-dir "$rdir" --skip-welcome-guide )' '--run-dir "$rdir" )'
ok "MUTANT the repeat prepare checks the welcome guide: the cases go red" "$(reps "$T/m/rep15.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep16.sh" '|| return "$REPEAT_REFUSED_RC"' '|| return 1'
ok "MUTANT a refused prepare has the exit of a failed test: the cases go red" "$(reps "$T/m/rep16.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep17.sh" '--cache on --run-dir "$R" )' '--cache on --run-dir "$R" --skip-welcome-guide )'
ok "MUTANT the scored prepare skips the welcome guide: the cases go red" "$(reps "$T/m/rep17.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/rep11.sh" '*) echo none;; esac; }' '*) echo w-b-dosql;; esac; }'
ok "MUTANT an unknown SITE_KIND gets the hint of a kind: the cases go red" "$(reps "$T/m/rep11.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/tier.sh" 'PF_TIER=$arm_tier timeout' 'PF_TIER=WfP timeout'
R=$T/m-v-tier; v "$R" wc 230 1 0 0 1; vrun "$R" "$T/m/tier.sh" SITE_KIND=a
ok "MUTANT PF_TIER hardcoded to WfP (the old line): kind a runs as WfP (the test can go red)" "$([ "$(cat "$R/pftier.seen")" = WfP ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/tier2.sh" '  a)          PF_TIER_VAL=Hyperdrive;' '  a)          PF_TIER_VAL=WfP;'
R=$T/m-v-tier2; v "$R" wc 230 1 0 0 1; vrun "$R" "$T/m/tier2.sh" SITE_KIND=a
ok "MUTANT the tier table maps kind a to WfP: the arm and conditions.txt say WfP (the test can go red)" "$([ "$(cat "$R/pftier.seen")" = WfP ] && grep -q 'tier: kind=a PF_TIER=WfP' "$R/out/conditions.txt" && echo 0 || echo 1)"
vfail() { local name=$1 R; shift; R=$T/v-$name; v "$R" "$@"; vrun "$R" "" SITE_KIND=a
  ok "MUST 11: a failed step ($name) ends rc 22, the box would mark FAILED, and the redacted results still ship" "$([ "$(cat "$R/rc")" = 22 ] && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"; }
vfail seed wc 230 0 0 0 1
vfail run3 wc 230 1 3 0 1
vfail summarize wc 230 1 0 3 1
vfail noreport wc 230 1 0 0 0
vfail total wc 214 1 0 0 1
vfail missingarm wc 230 1 0 0 1 "wc wc-api"
ok "MUST 11: the wrong total says MISMATCH, not measured, in conditions.txt" "$(grep -q 'arm wc total: 214 of expected 230 for tier a (MISMATCH, a README cell reads not measured)' "$T/v-total/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/v1.sh" '; exit 22; fi
  if [ -s "$ROOT/storefail.txt" ]' '; fi
  if [ -s "$ROOT/storefail.txt" ]'
R=$T/m-v1; v "$R" wc 230 1 3 0 1; vrun "$R" "$T/m/v1.sh" SITE_KIND=a
ok "MUTANT job_verdict never exits non-zero: a failed run exits 0 (the test can go red)" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
# ---- #3376 canary fail-fast: in a canary (MODE=canary) the first defect ends the job at the next gate, the next arm does not run; a round runs every arm ----
cbody() {  # cbody <root> <mode> <seed ok 1|0> <run rc> <summarize rc> <total>: a stand-in wc arm, the gate, then a marker for the next arm, then job_verdict
  local r=$1 mode=$2 seedok=$3 runrc=$4 sumrc=$5 total=$6
  cat > "$r/body.sh" <<EOT
ADDED=""
. "\$BOX_ROOT/runarm.src"
repeat_step() { :; }   # #4732: its cases are in box-repeats-test.sh
SUB=s; ARM_SECS=9000; MODE=$mode; ARMS=wc   # only the arm the stand-in runs: job_verdict calls jobfail "arm <a>: no report" for every ARMS arm with no report (c-good wants rc 0)
( site_secrets() { APW=x; STOK=x; }
  timeout() { shift 2; "\$@"; }
  python3() { case "\$*" in *seed.py*) [ $seedok = 1 ] && printf x > "\$3/creds.env";; *summarize*) return $sumrc;; esac; return 0; }
  bash() { if [ "\${2:-}" = run ]; then return $runrc; fi; return 0; }
  cp() { printf '{"stats":{"expected":$total,"unexpected":0,"skipped":0,"flaky":0}}' > "\$2"; return 0; }
  runarm wc sitex wc SEED_X=1 )
canary_gate
echo ran > "\$BOX_ROOT/next.ran"   # the step after the gate (a marker, not a real arm): it exists only if canary_gate returned and did not exit 22
job_verdict
EOT
}
line_ok_of() { python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); from boxlog.contract import line_ok; sys.exit(0 if line_ok(sys.stdin.read().rstrip("\n")) else 1)' "$here"; }
c() { local R=$1; shift; mkroot "$R" "$here"; mysql_creds "$R"; cbody "$R" "$@"; vrun "$R" "${CSCRIPT:-}" SITE_KIND=a; }
R=$T/c-seed; c "$R" canary 0 0 0 230
ok "#3376: a canary whose wc seed fails ends rc 22 at the gate, the next arm does not run, the log names the fail-fast" "$([ "$(cat "$R/rc")" = 22 ] && [ ! -e "$R/next.ran" ] && grep -rqF 'canary fail-fast (pagefeather 3376)' "$R" && echo 0 || echo 1)"
ok "pagefeather#3554: the canary fail-fast job log line passes the stream contract (line_ok), so it reaches the live stream" "$(l=$(grep -aF 'canary fail-fast (pagefeather 3376)' "$R/out/job.log" | head -1); [ -n "$l" ] && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cff.sh" 'canary fail-fast (pagefeather 3376)' 'canary fail-fast (#3376)'
R=$T/m-c-ff; CSCRIPT=$T/m/cff.sh c "$R" canary 0 0 0 230
ok "MUTANT pagefeather#3554: the fail-fast line carries a # again: line_ok withholds it from the stream (the test can go red)" "$(l=$(grep -aF 'canary fail-fast (#3376)' "$R/out/job.log" | head -1); [ -n "$l" ] && ! printf %s "$l" | line_ok_of && echo 0 || echo 1)"
R=$T/c-run3; c "$R" canary 1 3 0 230
ok "#3376: a canary whose wc run exits 3 does not run the next arm" "$([ "$(cat "$R/rc")" = 22 ] && [ ! -e "$R/next.ran" ] && echo 0 || echo 1)"
R=$T/c-round; c "$R" round 0 0 0 230
ok "#3376: a round whose wc seed fails still runs the next arm and ends rc 22 at job_verdict" "$([ "$(cat "$R/rc")" = 22 ] && [ -e "$R/next.ran" ] && echo 0 || echo 1)"
R=$T/c-good; c "$R" canary 1 0 0 230
ok "#3376: a clean canary arm passes the gate: the step after the gate runs (next.ran) and job_verdict ends rc 0" "$([ "$(cat "$R/rc")" = 0 ] && [ -e "$R/next.ran" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cstop.sh" '  d=$(canary_defect) || return 0' '  d=$(canary_defect) || d=forced'
R=$T/m-cstop; CSCRIPT=$T/m/cstop.sh c "$R" canary 1 0 0 230
ok "MUTANT the gate stops every canary: c-good goes red (rc 22, no next.ran)" "$([ "$(cat "$R/rc")" = 22 ] && [ ! -e "$R/next.ran" ] && echo 0 || echo 1)"
R=$T/c-cut; c "$R" canary 1 124 1 100
ok "#3376: a canary arm cut by the time cap (run exit 124, short total) is no defect: the next arm runs" "$([ -e "$R/next.ran" ] && echo 0 || echo 1)"
R=$T/c-cut3; c "$R" canary 1 124 3 100
ok "#3376: a summarize STOP (exit 3) is a defect also on a cut canary arm: the next arm does not run" "$([ "$(cat "$R/rc")" = 22 ] && [ ! -e "$R/next.ran" ] && echo 0 || echo 1)"
R=$T/c-total; c "$R" canary 1 0 0 100
ok "#3376: a short total on an arm the cap did not cut is a defect: the next arm does not run" "$([ ! -e "$R/next.ran" ] && echo 0 || echo 1)"
# #3391 (ernst F1): the cut text inside other output, not on its own log() line, is no cut. The body writes it into the raw log before the gate; the arm's run exited 0, so no real cut line exists
R=$T/c-noise; mkroot "$R" "$here"; mysql_creds "$R"; cbody "$R" canary 1 0 0 100
noise='echo "npm notice: arm wc_run_exit:124 end" >> "$RAW"'; awk -v l="$noise" '/^canary_gate$/{print l}1' "$R/body.sh" > "$R/body.sh.n" && mv "$R/body.sh.n" "$R/body.sh"
vrun "$R" "" SITE_KIND=a
ok "#3391: the cut text inside step output is no cut: a short total stays a defect, the next arm does not run" "$(grep -qF 'npm notice: arm wc_run_exit:124 end' "$R/body.sh" && [ "$(cat "$R/rc")" = 22 ] && [ ! -e "$R/next.ran" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cgate.sh" '  canary_mode || return 0
  d=$(canary_defect) || return 0' '  return 0
  d=$(canary_defect) || return 0'
R=$T/m-cgate; CSCRIPT=$T/m/cgate.sh c "$R" canary 0 0 0 230
ok "MUTANT canary_gate is a no-op: the canary runs the next arm after a failed seed (the test can go red)" "$([ -e "$R/next.ran" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ccut.sh" '    [ -n "$a" ] && grep -qxE "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z arm ${a}_run_exit:124 end" "$RAW" 2>/dev/null && continue' '    :'
R=$T/m-ccut; CSCRIPT=$T/m/ccut.sh c "$R" canary 1 124 1 100
ok "MUTANT no cut exception: a capped canary arm stops the job (the test can go red)" "$([ ! -e "$R/next.ran" ] && echo 0 || echo 1)"
for x in 'canary_install wp $rc wp' 'canary_install wc $rc "wc wc-api"'; do
  ok "#3376: the job calls $x after its install" "$(grep -qF "; canary_install ${x#canary_install }" "$here/box-job.sh" && echo 0 || echo 1)"
done
R=$T/c-arm; c "$R" round 0 0 0 230
ok "#3376: MODE, not the arm cap, makes a canary: a round at any ARM_SECS still runs the next arm" "$([ -e "$R/next.ran" ] && echo 0 || echo 1)"
ok "#3376: a canary gate follows the wp arm, the wc arm and the wc-api arm" "$([ "$(grep -c '^canary_gate$' "$here/box-job.sh")" = 3 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/v2.sh" '|| jobfail "arm $label run exit $rx"' '|| :'
R=$T/m-v2; v "$R" wc 230 1 3 0 1; vrun "$R" "$T/m/v2.sh" SITE_KIND=a
ok "MUTANT a run exit of 3 is not a failure: rc 0" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/v3.sh" '|| jobfail "arm $label: test total' '|| : "arm $label: test total'
R=$T/m-v3; v "$R" wc 214 1 0 0 1; vrun "$R" "$T/m/v3.sh" SITE_KIND=a
ok "MUTANT the total check removed: 214 tests on wc passes as measured" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/v4.sh" '[ $sm = 0 ] || jobfail "arm $label summarize exit $sm"' '[ $sm = 0 ] || :'
R=$T/m-v4; v "$R" wc 230 1 0 3 1; vrun "$R" "$T/m/v4.sh" SITE_KIND=a
ok "MUTANT a failed summarize is not a failure: rc 0" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/v5.sh" '  for a in $ARMS; do case $a in serial|cache|import|upgrade|latency) ;; *) [ -s "$O/report-$a.json" ] || jobfail "arm $a: no report";; esac; done   # latency is no verdict arm: its failure is its own state in latency.txt (TM-LT1218 MUST 22)
' ''
R=$T/m-v5; v "$R" wc 230 1 0 0 1 "wc wc-api"; vrun "$R" "$T/m/v5.sh" SITE_KIND=a
ok "MUTANT the requested-arm report check removed: a requested arm with no report ends rc 0" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
vtot() { local kind=$1 arm=$2 total=$3 want=$4 R; R=$T/v-t-$kind-$arm-$total; v "$R" $arm $total 1 0 0 1; vrun "$R" "" SITE_KIND=$kind
  ok "MUST 12: $arm with $total tests on tier $kind: rc $want ($([ $want = 0 ] && echo MATCH || echo MISMATCH), the total follows the tier)" "$([ "$(cat "$R/rc")" = $want ] && echo 0 || echo 1)"; }
vtot b-dosql wc-api 239 0; vtot a wc-api 210 0; vtot approach-a wc-api 210 0; vtot b-dosql wc-api 210 22; vtot a wc-api 239 22; vtot a wp 118 0; vtot b-dosql wp 118 0; vtot a wp 22 22; vtot b-dosql wp 22 22   # 118 at the WordPress 7.2 pin (#3025); 22 was the 7.1.5 total and is now a MISMATCH
mutate "$here/box-job.sh" "$T/m/tot.sh" 'if [ "$2" = b-dosql ] || [ "$2" = paid-dosql ]; then echo 239; else echo 210; fi' 'if [ "$2" = b-dosql ] || [ "$2" = paid-dosql ]; then echo 210; else echo 239; fi'
R=$T/m-t; v "$R" wc-api 239 1 0 0 1; vrun "$R" "$T/m/tot.sh" SITE_KIND=b-dosql
ok "MUTANT the wc-api totals swapped (210 and 239): b-dosql with 239 tests is now a MISMATCH (the test can go red)" "$([ "$(cat "$R/rc")" = 22 ] && echo 0 || echo 1)"

echo "-- lt1218 #2996 (ernst review of #3014 F2): the latency arm in the job: ships latency.txt (MUST 17), a hang ends ARM_TIMEOUT with rc 0 (MUST 8), the arm never fails the job (MUST 22)"
latbody() {  # latbody <root> <ok|fail|sleep>: a stand-in latency_arm.py (the real latency_arm_run runs it through tmo and env -i), then job_verdict
  local r=$1 mode=$2
  mkdir -p "$r/fakec"
  cat > "$r/fakec/latency_arm.py" <<EOT
import sys, time
a = sys.argv[1:]
out = a[a.index("--out") + 1]
if "$mode" == "sleep":
    time.sleep(60)
if "$mode" == "fail":
    sys.exit(3)
open(out, "w").write("cell browse 1 note $SEED\\nstate MEASURED\\n")
EOT
  cat > "$r/body.sh" <<'EOT'
. "$BOX_ROOT/latrun.src"
. "$BOX_ROOT/jv.src"
ARMS=latency; SUB=s; C=$BOX_ROOT/fakec; ADDED=" $SITE_STORE"; ADDOK=" $SITE_STORE"; LATENCY_SITE_READY=1   # the store site was added (the latency arm always measures it, pagefeather#3555): the trap reads its 5 outputs (the tfvals of mkroot) and removes it
tmo() { if [ "$1" = -k ]; then shift 3; timeout -k 1 2 "$@"; else timeout "$@"; fi; }   # the box tmo, but the arm call (tmo -k 30 900) is cut to 2 s; every other call (the finalize reads) is the real one
latency_arm_run
job_verdict
EOT
}
latrun() { local R=$1 mode=$2 sc=${3:-$here/box-job.sh}; mkroot "$R" "$here"; latbody "$R" "$mode"; fn "$sc" latency_arm_run > "$R/latrun.src"; fn "$sc" job_verdict > "$R/jv.src"; run "$R" "$sc"; }
R=$T/lat-ok; latrun "$R" ok
ok "latency: a job with latency in ARMS ends rc 0, ships latency.txt, 0 canaries in out, tar and box.log (the canary in the arm output was redacted)" "$(mkdir -p "$R/x" && tar -xzf "$R/out/out.tgz" -C "$R/x" && [ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/latency.txt" ] && [ -s "$R/x/latency.txt" ] && grep -q 'state MEASURED' "$R/out/latency.txt" && ! leak "$R/x" "$R/out" "$R/box.log" && grep -q 'finalize start (job rc 0)' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/lat-sleep; latrun "$R" sleep
ok "MUST 8: a sleeping arm is killed, latency.txt says state ARM_TIMEOUT, the job ends rc 0 and the finalize ran to its end" "$([ "$(cat "$R/rc")" = 0 ] && [ "$(cat "$R/out/latency.txt")" = "state ARM_TIMEOUT" ] && grep -Eq 'arm latency_exit:(124|137)' "$R/out/job.log" && grep -q 'finalize start (job rc 0)' "$R/out/job.log" && [ -s "$R/out/out.tgz" ] && [ ! -s "$R/jobfail.txt" ] && echo 0 || echo 1)"
R=$T/lat-fail; latrun "$R" fail
ok "MUST 22: an arm that exits 3 gives state ARM_FAILED and the job ends rc 0, no jobfail line" "$([ "$(cat "$R/rc")" = 0 ] && [ "$(cat "$R/out/latency.txt")" = "state ARM_FAILED" ] && [ ! -s "$R/jobfail.txt" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/latjf.sh" '  log "arm latency_exit:$rc window end $(date -u +%FT%TZ)"' '  log "arm latency_exit:$rc window end $(date -u +%FT%TZ)"
  [ $rc = 0 ] || jobfail "arm latency: exit $rc"'
R=$T/m-lat-fail; latrun "$R" fail "$T/m/latjf.sh"
ok "MUTANT the arm calls jobfail on a failed run: the job ends rc 22 (the MUST 22 check can go red)" "$([ "$(cat "$R/rc")" = 22 ] && grep -q 'arm latency: exit 3' "$R/jobfail.txt" && echo 0 || echo 1)"
latwc() {  # latwc <root> <script>: the latency arm of a WC job (ARMS names wc), with the wc site AND the store site added: only the arm runs (no verdict), so the job log names the site it measured
  local R=$1 sc=$2; mkroot "$R" "$here"; latbody "$R" ok; fn "$sc" latency_arm_run > "$R/latrun.src"; fn "$sc" job_verdict > "$R/jv.src"
  sed -e 's/^ARMS=latency;/ARMS="wp wc latency";/' -e 's/ADDED=" $SITE_STORE"; ADDOK=" $SITE_STORE"/ADDED=" $SITE_WC $SITE_STORE"; ADDOK=" $SITE_WC $SITE_STORE"/' -e '/^job_verdict$/d' "$R/body.sh" > "$R/body.new" && mv "$R/body.new" "$R/body.sh"
  run "$R" "$sc"
}
R=$T/lat-wc; latwc "$R" "$here/box-job.sh"
ok "pagefeather#3555: the latency arm of a WC job measures the STORE site (WOO=1 pages), never the wc site: the job log names a site ending in d" "$(grep -aq 'arm latency window start .* (site [a-z0-9]*d, WOO=1)' "$R/out/job.log" && ! grep -aq 'arm latency window start .* (site [a-z0-9]*b,' "$R/out/job.log" && [ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/lw1.sh" 'site=$SITE_STORE; woo=0; ! want_arm wc || woo=1' 'site=$SITE_STORE; woo=0; ! want_arm wc || { woo=1; site=$SITE_WC; }'
R=$T/m-lat-wc; latwc "$R" "$T/m/lw1.sh"
ok "MUTANT pagefeather#3555: latency points back at the wc site on a wc job: the job log names the wc site (the test above can go red)" "$(grep -aq 'arm latency window start .* (site [a-z0-9]*b, WOO=1)' "$R/out/job.log" && echo 0 || echo 1)"
latprep() {  # latprep <root> <script> [VAR=val ...]: the REAL store_site_arms and latency_arm_run of a WC job, the prep stubbed to make the product marker, and a stand-in arm that can measure ONLY when the marker exists (as WOO=1 can only run when a product can be bought)
  local R=$1 sc=$2 f; shift 2; mkroot "$R" "$here"; latbody "$R" ok
  { for f in latency_arm_run store_site_arms store_stop jobfail store_verdict job_verdict; do fn "$sc" $f; done; } > "$R/latrun.src"
  cat > "$R/fakec/latency_arm.py" <<'EOT'
import os, sys
a = sys.argv[1:]
out = a[a.index("--out") + 1]
if not os.path.exists(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "products")):
    sys.exit(3)
open(out, "w").write("cell browse 1 note x\nstate MEASURED\n")
EOT
  cat > "$R/body.sh" <<'EOT'
. "$BOX_ROOT/latrun.src"
ARMS="wp wc latency"; SUB=s; C=$BOX_ROOT/fakec; MODE=round; ADDED=" $SITE_WC $SITE_STORE"; ADDOK=" $SITE_WC $SITE_STORE"; STORE_CTX=1
tmo() { if [ "$1" = -k ]; then shift 3; timeout -k 1 2 "$@"; else timeout "$@"; fi; }
store_db_update() { :; }
latency_store_prep() { [ "${PREP_RC:-0}" = 0 ] || { jobfail "latency prep: SETUP=1 exit $PREP_RC"; return 1; }; : > "$BOX_ROOT/products"; return 0; }
store_site_arms; STORE_CTX=""
latency_arm_run
echo "{}" > "$O/report-wp.json"; echo "{}" > "$O/report-wc.json"   # the wp and wc suites are not under test here
job_verdict
EOT
  run "$R" "$sc" "$@"
}
R=$T/lp-ok; latprep "$R" "$here/box-job.sh"
ok "pagefeather#3555: with the prep done, the WOO=1 arm has a product and its cells read MEASURED (rc 0)" "$([ "$(cat "$R/rc")" = 0 ] && grep -q 'state MEASURED' "$R/out/latency.txt" && echo 0 || echo 1)"
R=$T/lp-fail; latprep "$R" "$here/box-job.sh" PREP_RC=1
ok "pagefeather#3555: a failed prep is rc 26, the arm does not run (no MEASURED), the wp and wc rows are not in jobfail.txt" "$([ "$(cat "$R/rc")" = 26 ] && [ ! -s "$R/jobfail.txt" ] && [ -s "$R/storefail.txt" ] && ! grep -aq 'state MEASURED' "$R/out/latency.txt" 2>/dev/null && grep -aq 'arm latency: the store was not ready' "$R/out/job.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/lp1.sh" 'latency_store_prep && LATENCY_SITE_READY=1; }' 'LATENCY_SITE_READY=1; }'
R=$T/m-lp1; latprep "$R" "$T/m/lp1.sh"
ok "MUTANT pagefeather#3555: the prep is skipped: the arm finds no product and must NOT report MEASURED (it reads ARM_FAILED), so every WOO=1 cell would not be a number" "$(! grep -aq 'state MEASURED' "$R/out/latency.txt" && grep -aq 'state ARM_FAILED' "$R/out/latency.txt" && echo 0 || echo 1)"
prepunit() {  # prepunit <root> <script> [VAR=val ...]: the REAL latency_store_prep, the load tool and the readback stubbed at tmo (the calls and the env they got land in tmo.calls)
  local R=$1 sc=$2 f; shift 2; mkroot "$R" "$here"; mysql_creds "$R"; mkdir -p "$R/pfd"
  { for f in latency_store_prep jobfail store_verdict job_verdict; do fn "$sc" $f; done; } > "$R/lps.src"
  cat > "$R/body.sh" <<'EOT'
. "$BOX_ROOT/lps.src"
ARMS="wc latency"; SUB=s; SITE_STORE=bl1203d; SITE_KIND=approach-a; MODE=round; STORE_CTX=1; PFD=$BOX_ROOT/pfd
site_secrets() { APW=PWplanted99xyz; STOK=x; addval "$APW"; }
tmo() { echo "tmo $* | SETUP=${SETUP:-} WOO=${WOO:-} CLEANUP=${CLEANUP:-} BUYERS=${BUYERS:-}" >> "$BOX_ROOT/tmo.calls"; case "$*" in *tests/load/load.py*) return "${SETUP_RC:-0}";; *) printf '%s\n' "${COUNT-5}"; return 0;; esac; }
latency_store_prep; echo $? > "$BOX_ROOT/prep.rc"
STORE_CTX=""
echo "{}" > "$O/report-wp.json"; echo "{}" > "$O/report-wc.json"
job_verdict
EOT
  run "$R" "$sc" "$@"
}
R=$T/pu-ok; prepunit "$R" "$here/box-job.sh"
ok "pagefeather#3555: the prep runs the load tool ONCE with SETUP=1 WOO=1 and no buyers, admins or cleanup, then reads back the products; its log line passes line_ok" "$([ "$(cat "$R/prep.rc")" = 0 ] && [ "$(grep -c 'tests/load/load.py' "$R/tmo.calls")" = 1 ] && grep -q 'env SECONDS=2 python3 -I tests/load/load.py | SETUP=1 WOO=1 CLEANUP=0 BUYERS=0' "$R/tmo.calls" && [ "$(wc -l < "$R/tmo.calls" | tr -d ' ')" = 2 ] && l=$(grep -aF 'latency prep: SETUP=1 done, 5 products qualify' "$R/out/job.log" | head -1) && [ -n "$l" ] && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
R=$T/pu-setup; prepunit "$R" "$here/box-job.sh" SETUP_RC=1
ok "pagefeather#3555: a failed SETUP=1 run is a STORE failure with its own short line, and there is no readback" "$([ "$(cat "$R/prep.rc")" = 1 ] && grep -q 'latency prep: SETUP=1 exit 1' "$R/storefail.txt" && [ ! -s "$R/jobfail.txt" ] && [ "$(wc -l < "$R/tmo.calls" | tr -d ' ')" = 1 ] && l=$(grep -aF 'latency prep: the SETUP=1 run exit 1' "$R/out/job.log" | head -1) && [ -n "$l" ] && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
for cn in 0 ""; do
  R=$T/pu-count-${cn:-empty}; prepunit "$R" "$here/box-job.sh" COUNT="$cn"
  ok "pagefeather#3555: a readback of '${cn:-nothing}' products is a STORE failure (no product qualifies), with a line that passes line_ok" "$([ "$(cat "$R/prep.rc")" = 1 ] && grep -q 'latency prep: no purchasable product after SETUP=1' "$R/storefail.txt" && l=$(grep -aF 'latency prep: no product qualifies' "$R/out/job.log" | head -1) && [ -n "$l" ] && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
done
mutate "$here/box-job.sh" "$T/m/pu1.sh" '*[!0-9]*|0) log "latency prep' '*[!0-9]*) log "latency prep'
R=$T/m-pu1; prepunit "$R" "$T/m/pu1.sh" COUNT=0
ok "MUTANT pagefeather#3555: a readback of 0 products passes: the prep reports success on a store with nothing to buy (the check above can go red)" "$([ "$(cat "$R/prep.rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/pu2.sh" 'SETUP=1 WOO=1 LEVELS=1 BUYERS=0' 'SETUP=0 WOO=1 LEVELS=1 BUYERS=0'
R=$T/m-pu2; prepunit "$R" "$T/m/pu2.sh"
ok "MUTANT pagefeather#3555: the prep runs the load tool with SETUP=0, so it makes no product (the SETUP=1 check above can go red)" "$(grep -q '| SETUP=0 WOO=1' "$R/tmo.calls" && echo 0 || echo 1)"

echo "-- RV-1685 m1, m4: ANY failed or refused MySQL add stops the tier and takes the site down at once (real deploy/wfp/site exits: 2 after its own refusal, 1 when its remove did not finish)"
removed_once() { [ "$(grep -cx bl1203a "$1/removes" 2>/dev/null)" = 1 ]; }
A=$T/ka-rc2; addrun "$here/box-job.sh" "$A" a "$GOODG" 200 200 2
ok "m1: kind a, site add refused the user itself (it removed every part and exited 2, not 42): the tier is STOPPED, no second site is added" "$([ "$(cat "$A/rc1")" = 2 ] && [ -e "$A/tier.stop" ] && [ "$(cat "$A/rc2")" != 0 ] && [ "$(grep -c 'site add' "$A/deploys")" = 1 ] && grep -q 'site add bl1203a failed (exit 2)' "$A/jobfail.txt" && echo 0 || echo 1)"
ok "m4: that site is removed AT ONCE (one remove of the exact name) and is no longer in ADDED for finalize" "$(removed_once "$A" && [ -z "$(tr -d ' \n' < "$A/added")" ] && echo 0 || echo 1)"
A=$T/ka-rc1; addrun "$here/box-job.sh" "$A" a "$GOODG" 200 200 1 1
ok "m1: kind a, site add exit 1 (its own remove did not finish): the tier is stopped and the next site is not added" "$([ "$(cat "$A/rc1")" = 1 ] && [ -e "$A/tier.stop" ] && [ "$(grep -c 'site add' "$A/deploys")" = 1 ] && echo 0 || echo 1)"
ok "m4: the remove at once failed: the site stays in ADDED so finalize tries again and reports it STILL UP" "$(removed_once "$A" && grep -q bl1203a "$A/added" && echo 0 || echo 1)"
A=$T/aa-rc1; addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200 200 1
ok "m1, m4: approach A, deploy.sh exit 1: the tier is stopped, the site is removed at once, the next site is not deployed" "$([ -e "$A/tier.stop" ] && removed_once "$A" && [ "$(grep -c deploy.sh "$A/deploys")" = 1 ] && echo 0 || echo 1)"
A=$T/aa-bad2; addrun "$here/box-job.sh" "$A" approach-a "$BADG" 200
ok "m4: approach A, the grants guard refused a site that was added: it is removed at once, not at finalize" "$(removed_once "$A" && [ -e "$A/tier.stop" ] && echo 0 || echo 1)"
A=$T/bd-rc2; addrun "$here/box-job.sh" "$A" b-dosql "$GOODG" 200 200 2
ok "b-dosql (positive control, the rule is for the MySQL tiers): a failed add records the failure and stops nothing" "$([ "$(cat "$A/rc1")" = 2 ] && [ ! -e "$A/tier.stop" ] && [ ! -e "$A/removes" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/m1.sh" 'if [ $rc != 0 ] && mysql_tier; then : > "$ROOT/tier.stop"; failed_site_remove "$s"; fi' 'if [ $rc = 42 ] && mysql_tier; then : > "$ROOT/tier.stop"; failed_site_remove "$s"; fi'
A=$T/m-ka-rc2; addrun "$T/m/m1.sh" "$A" a "$GOODG" 200 200 2
ok "MUTANT the tier stops only on exit 42 (the old line): the exit 2 of a real refusal does NOT stop it, a second site is added (the test can go red)" "$([ ! -e "$A/tier.stop" ] && [ "$(grep -c 'site add' "$A/deploys")" = 2 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/m4.sh" ': > "$ROOT/tier.stop"; failed_site_remove "$s"; fi' ': > "$ROOT/tier.stop"; : ; fi'
A=$T/m-ka-rm; addrun "$T/m/m4.sh" "$A" a "$GOODG" 200 200 2
ok "MUTANT the failed site is not removed at once: no remove ran (the test can go red)" "$([ ! -e "$A/removes" ] && echo 0 || echo 1)"

echo "-- RV-1685 m2: a refused preflight ships its reason in STOP.txt with exit 19, with no clone on the box"
R=$T/p-nopf; mkroot "$R" "$here"; rm -rf "$R/pf"; prerun "$R" "$here/box-job.sh" SITE_WP=bl1203pc1202
ok "m2: no clone (the real box at this point): exit 19, no API call, /root/out holds only STOP.txt and it names the refusal" "$(refused "$R" && [ "$(ls "$R/out")" = STOP.txt ] && grep -q 'site name bl1203pc1202 contains pc1202' "$R/out/STOP.txt" && grep -q 'exit 19' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/m2.sh" 'trap - EXIT; find "$O" "$OUT" -mindepth 1 -delete 2>/dev/null' ':'
R=$T/m-p-nopf; mkroot "$R" "$here"; rm -rf "$R/pf"; prerun "$R" "$T/m/m2.sh" SITE_WP=bl1203pc1202
ok "MUTANT the finalize trap stays armed (the old path): the run ends exit 20 with the reason 'no scan.py/redact.py', not 19 (the test can go red)" "$([ "$(cat "$R/rc")" = 20 ] && grep -q 'no scan.py' "$R/out/STOP.txt" && ! grep -q 'exit 19' "$R/out/STOP.txt" && echo 0 || echo 1)"

echo "-- RV-1685 m5: the creds.env key names are an allowlist; any other key refuses the job"
R=$T/k-stray; mkroot "$R" "$here"; mysql_creds "$R"; echo 'MYSQL_USER=wpadminFIXTURE' >> "$R/creds.env"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded  # gitleaks:allow (a planted fake)
ok "m5: a stray MYSQL_USER key (the admin login under a name the job does not use) is refused; the key NAME is in STOP.txt, the value is not" "$(refused "$R" && grep -q 'creds.env key MYSQL_USER is not on the allowlist' "$R/out/STOP.txt" && ! grep -q wpadminFIXTURE "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/k-pw; mkroot "$R" "$here"; echo 'WPADMIN_PASSWORD=zzFIXTURE123456' >> "$R/creds.env"; prerun "$R" "$here/box-job.sh"  # gitleaks:allow (a planted fake)
ok "m5: b-dosql, an admin password under another name is refused" "$(refused "$R" && grep -q 'creds.env key WPADMIN_PASSWORD is not on the allowlist' "$R/out/STOP.txt" && ! grep -q zzFIXTURE "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/k-bh; mkroot "$R" "$here"; echo 'MYSQL_HOST=wpref-mysql.example.test' >> "$R/creds.env"; prerun "$R" "$here/box-job.sh"
ok "m5: b-dosql takes no MySQL key: MYSQL_HOST is refused there" "$(refused "$R" && grep -q 'creds.env key MYSQL_HOST is not allowed on tier b-dosql' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/k-junk; mkroot "$R" "$here"; echo 'justsomewordsFIXTURE' >> "$R/creds.env"; prerun "$R" "$here/box-job.sh"  # gitleaks:allow (a planted fake)
ok "m5: a line that is not KEY=value is refused by its line number, and its text is not echoed" "$(refused "$R" && grep -q 'creds.env line 4 is not KEY=value' "$R/out/STOP.txt" && ! grep -q justsomewords "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/k-exp; mkroot "$R" "$here"; sed -i.bak 's/^CLOUDFLARE_ACCOUNT_ID=/export CLOUDFLARE_ACCOUNT_ID=/' "$R/creds.env"; prerun "$R" "$here/box-job.sh"
ok "m5 positive control: an allowed key with an export prefix, and the three b-dosql keys, pass (the run reaches apt-get)" "$([ "$(cat "$R/rc")" = 10 ] && [ -s "$R/apicalls" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/k1.sh" '*) echo "creds.env key $k is not on the allowlist: refused (the job takes no other key)"; bad=1 ;;' '*) ;;'
R=$T/m-k-stray; mkroot "$R" "$here"; mysql_creds "$R"; echo 'MYSQL_USER=wpadminFIXTURE' >> "$R/creds.env"; prerun "$R" "$T/m/k1.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded  # gitleaks:allow (a planted fake)
ok "MUTANT the allowlist has no catch-all: the stray MYSQL_USER key gets through to the first API call (the test can go red)" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/k2.sh" 'mysql_tier || { echo "creds.env key $k is not allowed on tier $SITE_KIND (no MySQL): refused"; bad=1; }' ': '
R=$T/m-k-bh; mkroot "$R" "$here"; echo 'MYSQL_HOST=wpref-mysql.example.test' >> "$R/creds.env"; prerun "$R" "$T/m/k2.sh"
ok "MUTANT b-dosql allows the MySQL keys: MYSQL_HOST gets through" "$(wentOn "$R")"

echo "-- RV-1685 m7 (ernst mutants 2, 4, 5, 8): the name anchors, MUST 10 on approach A, a failed preseed, an unreadable marker"
R=$T/p-lead; mkroot "$R" "$here"; mysql_creds "$R" wpadmin_bl1203a; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "m7: a database name that only ENDS in the tag (wpadmin_bl1203a) is refused" "$(refused "$R" && grep -q 'MYSQL_DATABASE_WP' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-trail; mkroot "$R" "$here"; mysql_creds "$R" 'bl1203a x'; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "m7: a database name with something after it (bl1203a x) is refused" "$(refused "$R" && grep -q 'MYSQL_DATABASE_WP' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/re1.sh" 'DB_RE="^${SITE_TAG}' 'DB_RE="${SITE_TAG}'
R=$T/m-p-lead; mkroot "$R" "$here"; mysql_creds "$R" wpadmin_bl1203a; prerun "$R" "$T/m/re1.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUTANT DB_RE without the start anchor: wpadmin_bl1203a gets through (the test can go red)" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/re2.sh" '{1,40}\$"; USER_RE' '{1,40}"; USER_RE'
R=$T/m-p-trail; mkroot "$R" "$here"; mysql_creds "$R" 'bl1203a x'; prerun "$R" "$T/m/re2.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUTANT DB_RE without the end anchor: bl1203a x gets through" "$(wentOn "$R")"
R=$T/pw-aa; mkroot "$R" "$here"; mkaa "$R"; plant_body "$R"; echo 404 > "$R/state.code"; aarun "$R"
ok "m7, MUST 10 on approach A: the 3 MySQL passwords planted in a stage file (raw, base64, basic, urlsafe): shipped, 0 passwords in out.tgz, out and box.log" "$(mkdir -p "$R/x" && tar -xzf "$R/out/out.tgz" -C "$R/x" && [ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/seed-x.log" ] && ! pwleak "$R/x" "$R/out" "$R/box.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/aa-need.sh" 'mysql_need_tags() { local t; mysql_tier || return 0; for t in $(arm_tags);' 'mysql_need_tags() { local t; [ "$SITE_KIND" = a ] || return 0; for t in $(arm_tags);'
R=$T/pw-aa-stop; mkroot "$R" "$here"; mkaa "$R"; grep -v '^MYSQL_PASSWORD_WP=' "$R/creds.env" > "$R/c2" && mv "$R/c2" "$R/creds.env"; plant_body "$R"; echo 404 > "$R/state.code"; aarun "$R"
ok "m7, MUST 10 on approach A: MYSQL_PASSWORD_WP missing from the creds: the job STOPs (exit >= 20, only STOP.txt, the cause names the key)" "$([ "$(cat "$R/rc")" -ge 20 ] && [ "$(ls "$R/out")" = STOP.txt ] && grep -q 'MYSQL_PASSWORD_WP' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/m-pw-aa; mkroot "$R" "$here"; mkaa "$R"; grep -v '^MYSQL_PASSWORD_WP=' "$R/creds.env" > "$R/c2" && mv "$R/c2" "$R/creds.env"; plant_body "$R"; echo 404 > "$R/state.code"; aarun "$R" "$T/m/aa-need.sh"
ok "MUTANT approach A has no MySQL --need: the run with no WP password SHIPS (the test can go red)" "$([ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
pbody() {  # pbody <root>: the real preseed in a subshell, python3 stubbed to answer PYRC, then job_verdict
  { fn "${2:-$here/box-job.sh}" preseed; fn "${2:-$here/box-job.sh}" seed_failed_note; } > "$1/preseed.src"
  cat > "$1/body.sh" <<'EOT'
ADDED=""; ARMS=""
. "$BOX_ROOT/preseed.src"
SUB=s
# python3 answers PYRC for seed.py only (and writes the seed.json SEEDJSON when given); the note's own python3 -c is the real one
( site_secrets() { APW=x; STOK=x; }; python3() { case "$*" in *seed.py*) [ -z "${SEEDJSON:-}" ] || printf '%s' "$SEEDJSON" > "$ROOT/seed-pre-sitex/seed.json"; return "$PYRC";; esac; command python3 "$@"; }; preseed sitex twentytwentythree )
job_verdict
EOT
}
R=$T/ps-fail; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=1
ok "m7: a preseed that fails (seed.py exit 1) fails the job: rc 22, and conditions.txt names it" "$([ "$(cat "$R/rc")" = 22 ] && grep -q 'preseed sitex exit 1' "$R/out/conditions.txt" && echo 0 || echo 1)"
R=$T/ps-ok; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=0
ok "m7 positive control: a preseed that works ends rc 0" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ps.sh" '[ $px = 0 ] || { seed_failed_note "pre-$site" "$D" $px; jobfail "preseed $site exit $px"; }' '[ $px = 0 ] || :'
R=$T/m-ps; mkroot "$R" "$here"; pbody "$R" "$T/m/ps.sh"; run "$R" "$T/m/ps.sh" PYRC=1
ok "MUTANT a failed preseed is not a failure: rc 0 (the test can go red)" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"

# pagefeather#4937: a failed upgrade seed or check names its failed checks, with the HTTP status when a check kept it
unote() {  # unote <root> <file content, or - for no file>: run the real upgrade_failed_note on upgrade-after.json
  mkdir -p "$1"; [ "$2" = - ] || printf '%s' "$2" > "$1/upgrade-after.json"
  ( log() { echo "$*"; }; eval "$(fn "$here/box-job.sh" upgrade_failed_note)"; upgrade_failed_note check "$1/upgrade-after.json" 1 ) > "$1/note.log" 2>&1
}
unote "$T/un1" '{"checks": {"login": {"ok": false, "status": 503, "detail": "PLANT-detail"}, "front-page": {"ok": true}, "counts-equal": {"ok": false, "detail": "PLANT"}}}'
ok "pagefeather#4937: a failed upgrade check: one line with the failed names and the status, no detail, and it passes line_ok" "$([ "$(cat "$T/un1/note.log")" = 'upgrade check exit 1, failed checks: login status=503,counts-equal' ] && line_ok_of < "$T/un1/note.log" && echo 0 || echo 1)"
unote "$T/un2" -
ok "pagefeather#4937: no upgrade file is said" "$([ "$(cat "$T/un2/note.log")" = 'upgrade check exit 1, failed checks: no readable upgrade-after.json' ] && echo 0 || echo 1)"
unote "$T/un3" '{"checks": '
ok "pagefeather#4937: an upgrade file that cannot be read is said" "$(grep -qF 'no readable upgrade-after.json' "$T/un3/note.log" && echo 0 || echo 1)"
unote "$T/un4" '{"checks": {"front-page": {"ok": true}}}'
ok "pagefeather#4937: an upgrade file with no failed check is said, not read as a pass" "$(grep -qF 'exit 1, failed checks: upgrade-after.json lists no failed check' "$T/un4/note.log" && echo 0 || echo 1)"
unote "$T/un5" '{"checks": {"PLANT secret": {"ok": false, "status": "PLANT"}}}'
ok "pagefeather#4937: a check name that is not a closed word is other, a status that is not a number is dropped" "$([ "$(cat "$T/un5/note.log")" = 'upgrade check exit 1, failed checks: other' ] && echo 0 || echo 1)"
ok "pagefeather#4937: both upgrade failure paths call the note" "$(grep -qF 'upgrade_failed_note seed "$O/upgrade-before.json" $rc; jobfail' "$here/box-job.sh" && grep -qF 'upgrade_failed_note check "$O/upgrade-after.json" $rc; jobfail' "$here/box-job.sh" && echo 0 || echo 1)"

# pagefeather#3600: a failed seed or preseed names its failed checks in the stream (COLLECT deletes seed.json at teardown)
seedline() { grep -aF "seed pre-sitex exit 1, failed checks: " "$1/out/job.log" | head -1; }
R=$T/ps-note; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=1 'SEEDJSON={"failed": ["login-ok", "reset: store (x)"]}'
ok "pagefeather#3600: a failed preseed logs ONE line naming the failed checks of seed.json (characters outside a safe set become _), and the line passes line_ok" "$(l=$(seedline "$R"); [ -n "$l" ] && [ "$(grep -ac 'seed pre-sitex exit 1' "$R/out/job.log")" = 1 ] && printf %s "$l" | grep -qF 'failed checks: login-ok,reset: store (x)' && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
R=$T/ps-note-none; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=1
ok "pagefeather#3600: a preseed that left no seed.json says so, never a guessed check" "$(l=$(seedline "$R"); printf %s "$l" | grep -qF 'failed checks: no readable seed.json' && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
LONGJSON=$(python3 -c 'import json; print(json.dumps({"failed": ["x" * 45] + ["check-%02d-with-a-long-name-here" % i for i in range(30)]}))')
R=$T/ps-note-long; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=1 "SEEDJSON=$LONGJSON"
ok "pagefeather#3600: 31 long failed checks give a line that passes line_ok (a 45 character name is split, the list cut with a count)" "$(l=$(seedline "$R"); printf %s "$l" | grep -q 'more)$' && printf %s "$l" | grep -qF "$(printf 'x%.0s' $(seq 1 24)) x" && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
R=$T/ps-note-ok; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=0
ok "pagefeather#3600: a preseed that works logs no failed-checks line" "$([ -z "$(seedline "$R")" ] && ! grep -aq 'failed checks:' "$R/out/job.log" && echo 0 || echo 1)"
ok "pagefeather#3600: the arm seed failure path calls the same note" "$(grep -qF 'seed_failed_note "$label" "$D" $sx' "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sn1.sh" '{ seed_failed_note "pre-$site" "$D" $px; jobfail' '{ jobfail'
R=$T/m-sn1; mkroot "$R" "$here"; pbody "$R" "$T/m/sn1.sh"; run "$R" "$T/m/sn1.sh" PYRC=1 'SEEDJSON={"failed": ["login-ok"]}'
ok "MUTANT the preseed no longer logs the failed checks: no line (the test above can go red)" "$([ -z "$(seedline "$R")" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sn2.sh" 'str(item))[:60]' 'str(item))[:0]'
R=$T/m-sn2; mkroot "$R" "$here"; pbody "$R" "$T/m/sn2.sh"; run "$R" "$T/m/sn2.sh" PYRC=1 'SEEDJSON={"failed": ["login-ok"]}'
ok "MUTANT the names are emptied: the line names no check (the test above can go red)" "$(seedline "$R" | grep -qF 'failed checks: login-ok' && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/sn3.sh" '([A-Za-z0-9_-]{24})' '([A-Za-z0-9_-]{44})'
R=$T/m-sn3; mkroot "$R" "$here"; pbody "$R" "$T/m/sn3.sh"; run "$R" "$T/m/sn3.sh" PYRC=1 "SEEDJSON=$LONGJSON"
ok "MUTANT names are not split every 24 characters: a 45 character name makes a line that line_ok withholds (the long-name test can go red)" "$(l=$(seedline "$R"); [ -n "$l" ] && ! printf %s "$l" | line_ok_of && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sn4.sh" 'seed_failed_note "$label" "$D" $sx; ' ''
ok "MUTANT the arm seed failure path no longer calls the note (the structural test above can go red)" "$(grep -qF 'seed_failed_note "$label" "$D" $sx' "$T/m/sn4.sh" && echo 1 || echo 0)"

# pagefeather#4937: a refused seed says why in the stream: closed words, the HTTP status and engine header names only
R=$T/ps-ref; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=2 'SEEDJSON={"refused": {"reason": "no-answer", "step": "wp-login", "status": 0}}'
ok "pagefeather#4937: a refused preseed logs the reason, the step and status 0 (no answer), and the line passes line_ok" "$(l=$(grep -aF 'seed pre-sitex exit 2, ' "$R/out/job.log"); printf %s "$l" | grep -qF 'exit 2, refused: reason=no-answer step=wp-login status=0' && printf %s "$l" | line_ok_of && ! grep -aqF 'refused headers:' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/ps-ref-h; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=2 'SEEDJSON={"refused": {"reason": "no-throwaway-marker", "step": "global-styles-reset", "status": 503, "headers": {"x-isolate-reset": "storage", "x-write-loss": "rolled-back", "x-sql-failure": "other", "x-platform-error": "internal", "x-overloaded": "1"}}}'
ok "pagefeather#4937: the longest refusal: two lines, each passes line_ok, with all five engine headers" "$(a=$(grep -aF 'refused: reason=no-throwaway-marker step=global-styles-reset status=503' "$R/out/job.log"); b=$(grep -aF 'seed pre-sitex refused headers: x-isolate-reset=storage x-write-loss=rolled-back x-sql-failure=other x-platform-error=internal x-overloaded=1' "$R/out/job.log"); [ -n "$a" ] && [ -n "$b" ] && printf %s "$a" | line_ok_of && printf %s "$b" | line_ok_of && echo 0 || echo 1)"
R=$T/ps-ref-bad; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=2 'SEEDJSON={"refused": {"reason": "PLANT secret", "step": "a@b.example", "status": "PLANT", "headers": {"x-overloaded": "PLANT", "set-cookie": "PLANT"}}}'
ok "pagefeather#4937: a value that is not a closed word is other, a header that is not an engine header is dropped" "$(grep -aqF 'refused: reason=other step=other status=?' "$R/out/job.log" && grep -aqF 'refused headers: x-overloaded=other' "$R/out/job.log" && ! grep -aqE 'PLANT|b\.example|set-cookie' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/ps-ref-cut; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=2 'SEEDJSON={"refused": {"reason": '
ok "pagefeather#4937: a seed.json that cannot be read says so" "$(grep -aqF 'seed pre-sitex exit 2, failed checks: no readable seed.json' "$R/out/job.log" && echo 0 || echo 1)"

# pagefeather#4818: a failed customer check also streams what each request answered and what was read back, as closed words
CUSTJSON='{"failed": ["customer: role customer, the email, Jane Smith, and a form login"], "checks": {"customer: role customer, the email, Jane Smith, and a form login": {"fields": {"name": false, "login": true}}}, "customer": {"find": {"status": 200}, "save": {"status": 201}, "name": {"status": 500, "code": "db_update_error", "x-pf-call": "22222222-3333-4444-5555-666666666666"}, "answer": "none", "read": {"status": 200, "got": "old"}, "again": [{"status": 200, "got": "old"}, {"status": 200, "got": "new"}]}}'
custline() { grep -aF "seed pre-sitex customer $2: " "$1/out/job.log" | head -1; }
cust_ok() { local a b; a=$(custline "$1" requests); b=$(custline "$1" "read back"); printf %s "$a" | grep -qF 'customer requests: find=200 save=201 name=500/db_update_error read=200' && printf %s "$b" | grep -qF 'customer read back: answer=none read=old again=old,new wrong=name' && printf %s "$a" | line_ok_of && printf %s "$b" | line_ok_of; }
R=$T/ps-cust; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=1 "SEEDJSON=$CUSTJSON"
ok "pagefeather#4818: a failed customer check streams two lines (requests and read back) that pass line_ok, without the request id" "$(cust_ok "$R" && ! grep -aq '22222222-3333' "$R/out/job.log" && [ "$(grep -ac 'seed pre-sitex exit 1' "$R/out/job.log")" = 1 ] && echo 0 || echo 1)"
CUSTBAD=$(python3 -c 'import json; n="customer: role customer"; bad="someone@host.example"; long="c"*15+"_"+"c"*15; r=lambda: {"status": 500, "code": long, "x-d1-failures": bad, "x-write-loss": bad}; print(json.dumps({"failed": [n], "checks": {n: {"fields": dict.fromkeys(("username","roles","email","first_name","last_name","name","login", bad), False)}}, "customer": {"find": r(), "save": r(), "name": r(), "read": {"status": bad, "code": bad, "got": bad}, "answer": bad, "again": [{"got": bad}, {"got": bad}]}}))')
R=$T/ps-cust-bad; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=1 "SEEDJSON=$CUSTBAD"
ok "pagefeather#4818: a value outside the closed words is other or ?, never copied, and the longest lines still pass line_ok" "$(a=$(custline "$R" requests); b=$(custline "$R" "read back"); [ -n "$a" ] && [ -n "$b" ] && ! grep -aq 'host.example' "$R/out/job.log" && printf %s "$a" | grep -qF 'read=?/other' && printf %s "$b" | grep -qF 'answer=other read=other again=other,other wrong=username,roles,email,first_name,last_name,name,login write_dbfail=other,other write_loss=other,other' && printf %s "$a" | line_ok_of && printf %s "$b" | line_ok_of && echo 0 || echo 1)"
R=$T/ps-cust-odd; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=1 'SEEDJSON={"failed": ["customer: x"], "customer": 7}'
ok "pagefeather#4818: a customer record that cannot be read still leaves the failed check names" "$(printf %s "$(seedline "$R")" | grep -qF 'failed checks: customer: x' && [ -z "$(custline "$R" requests)" ] && echo 0 || echo 1)"
CUSTOTHER=$(printf %s "$CUSTJSON" | sed 's/"failed": \["customer:/"failed": ["other:/')
R=$T/ps-cust-other; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=1 "SEEDJSON=$CUSTOTHER"
ok "pagefeather#4818: a passing customer check adds no customer line" "$([ -n "$(seedline "$R")" ] && ! grep -aq 'customer requests: ' "$R/out/job.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sn5.sh" 'log "seed $1 customer $more"' ':'
R=$T/m-sn5; mkroot "$R" "$here"; pbody "$R" "$T/m/sn5.sh"; run "$R" "$T/m/sn5.sh" PYRC=1 "SEEDJSON=$CUSTJSON"
ok "MUTANT the customer lines are not logged (the two-line test can go red)" "$(cust_ok "$R" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/sn6.sh" 'return v if v in allowed else "other"' 'return str(v)'
R=$T/m-sn6; mkroot "$R" "$here"; pbody "$R" "$T/m/sn6.sh"; run "$R" "$T/m/sn6.sh" PYRC=1 "SEEDJSON=$CUSTBAD"
ok "MUTANT the read back words are copied as they are: the hostile value reaches the log (the closed words test can go red)" "$(grep -aq 'host.example' "$R/out/job.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sn7.sh" 'and len(code) <= 31 and re.fullmatch("[a-z]+([_-][a-z]+)+", code)' ''
R=$T/m-sn7; mkroot "$R" "$here"; pbody "$R" "$T/m/sn7.sh"; run "$R" "$T/m/sn7.sh" PYRC=1 "SEEDJSON=$CUSTBAD"
ok "MUTANT the error code is not checked: the hostile code of the read row reaches the log (the closed words test can go red)" "$(grep -aqF 'read=?/someone@host.example' "$R/out/job.log" && echo 0 || echo 1)"

# pagefeather#4818: a nonce is not an error code, and the engine counts of the two writes reach the line
CUSTSIG='{"failed": ["customer: x"], "checks": {"customer: x": {"fields": {"name": false}}}, "customer": {"save": {"status": 200}, "name": {"status": 200, "code": "3fa9c1d2e4", "x-d1-failures": "1", "x-write-loss": "unknown"}, "answer": "old", "read": {"status": 200, "got": "old"}}}'
R=$T/ps-cust-sig; mkroot "$R" "$here"; pbody "$R"; run "$R" "$here/box-job.sh" PYRC=1 "SEEDJSON=$CUSTSIG"
ok "pagefeather#4818: the failed statement count and the write loss of the two writes reach the read back line; a nonce in the code does not" "$(a=$(custline "$R" requests); b=$(custline "$R" "read back"); printf %s "$a" | grep -qF 'name=200/other' && printf %s "$b" | grep -qF 'wrong=name write_dbfail=-,1 write_loss=-,unknown' && ! grep -aq 3fa9c1d2e4 "$R/out/job.log" && printf %s "$a" | line_ok_of && printf %s "$b" | line_ok_of && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sn8.sh" '+ signals]' ']'
R=$T/m-sn8; mkroot "$R" "$here"; pbody "$R" "$T/m/sn8.sh"; run "$R" "$T/m/sn8.sh" PYRC=1 "SEEDJSON=$CUSTSIG"
ok "MUTANT the write counts are not put on the line (the test above can go red)" "$(grep -aqF 'write_dbfail=' "$R/out/job.log" && echo 1 || echo 0)"

# pagefeather#3646: the moment an arm ends, its counts and failing names reach the stream (COLLECT is an hour or more later)
abody() {  # abody <root> [script]: the real arm_result_note in a subshell, over a results-wp.json the test wrote
  { fn "${2:-$here/box-job.sh}" arm_result_note; } > "$1/arn.src"
  cat > "$1/body.sh" <<'EOT'
ADDED=""; ARMS=""
. "$BOX_ROOT/arn.src"
O=$BOX_ROOT/out; mkdir -p "$O"
printf '%s' "$RESJSON" > "$O/results-wp.json"
arm_result_note wp 118
job_verdict
EOT
}
resline() { grep -aF "arm wp result: " "$1/job.raw" | head -1; }
failline() { grep -aF "arm wp failed: " "$1/job.raw" | head -1; }
RES1=$(python3 -c 'import json; print(json.dumps([{"title": "t%d" % i, "status": "expected"} for i in range(100)] + [{"title": "a > p-b02 login: x", "status": "unexpected"}, {"title": "w-b02 <b>bad</b>", "status": "unexpected"}] + [{"title": "s", "status": "skipped"}] * 3))')
R=$T/arn1; mkroot "$R" "$here"; abody "$R"; run "$R" "$here/box-job.sh" "RESJSON=$RES1"
ok "pagefeather#3646: the arm result line carries pass/expected, fail and skip counts of the summarize rows, and passes line_ok" "$(l=$(resline "$R"); printf %s "$l" | grep -qF 'arm wp result: 100/118 pass, 2 fail, 3 skip' && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
ok "pagefeather#3646: the failing names are on their own line in the safe alphabet (p-b02 and w-b02 named, no angle bracket), and it passes line_ok" "$(l=$(failline "$R"); printf %s "$l" | grep -qF 'p-b02 login: x' && printf %s "$l" | grep -qF 'w-b02 _b_bad' && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
RES2=$(python3 -c 'import json; print(json.dumps([{"title": "check-%02d-with-a-long-name-here-%s" % (i, "x" * 45), "status": "unexpected"} for i in range(40)]))')
R=$T/arn2; mkroot "$R" "$here"; abody "$R"; run "$R" "$here/box-job.sh" "RESJSON=$RES2"
ok "pagefeather#3646: 40 long failing names give a capped line with a (+k more) count that passes line_ok" "$(l=$(failline "$R"); printf %s "$l" | grep -q 'more)$' && printf %s "$l" | line_ok_of && echo 0 || echo 1)"
R=$T/arn3; mkroot "$R" "$here"; abody "$R"; run "$R" "$here/box-job.sh" "RESJSON=not json"
ok "pagefeather#3646: an unreadable results file says so on the result line, never a guessed count" "$(resline "$R" | grep -qF 'result: results not read' && echo 0 || echo 1)"
R=$T/arn4; mkroot "$R" "$here"; abody "$R"; run "$R" "$here/box-job.sh" 'RESJSON=[{"title": "a", "status": "expected"}]'
ok "pagefeather#3646: an arm with no failing test logs no failed line" "$([ -z "$(failline "$R")" ] && resline "$R" | grep -qF '1/118 pass, 0 fail, 0 skip' && echo 0 || echo 1)"
R=$T/arn5; mkroot "$R" "$here"; abody "$R"; run "$R" "$here/box-job.sh" 'RESJSON=[1, 2]'
ok "pagefeather#3646: a rows list with no dict says results not read, never 0/118 pass" "$(resline "$R" | grep -qF 'result: results not read' && ! resline "$R" | grep -qF '0/118' && echo 0 || echo 1)"
ok "pagefeather#3646: wp, wc and wc-api all reach the note (the arm runner calls it once, after a clean summarize)" "$([ "$(grep -cF 'arm_result_note "$label" "$(expected_total "$label" "$SITE_KIND")"' "$here/box-job.sh")" = 1 ] && grep -qF '[ $sm != 0 ] || arm_result_note' "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/arn1.sh" '  [ $sm != 0 ] || arm_result_note "$label" "$(expected_total "$label" "$SITE_KIND")"
' ''
ok "MUTANT the arm runner no longer logs the result line (the structural test above can go red)" "$(grep -qF 'arm_result_note "$label"' "$T/m/arn1.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/arn2.sh" 'n("unexpected"), n("skipped")' 'n("skipped"), n("unexpected")'
R=$T/m-arn2; mkroot "$R" "$here"; abody "$R" "$T/m/arn2.sh"; run "$R" "$T/m/arn2.sh" "RESJSON=$RES1"
ok "MUTANT fail and skip counts swapped: the line shows a wrong count (the count test can go red)" "$(resline "$R" | grep -qF '100/118 pass, 2 fail, 3 skip' && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/arn3.sh" 'n("expected") + flaky' 'n("expected")'
R=$T/m-arn3; mkroot "$R" "$here"; abody "$R" "$T/m/arn3.sh"; run "$R" "$T/m/arn3.sh" 'RESJSON=[{"title": "a", "status": "expected"}, {"title": "b", "status": "flaky"}]'
ok "MUTANT flaky tests are not counted as passed: the line loses a pass (the flaky rule can go red)" "$(resline "$R" | grep -qF '2/118 pass, 0 fail, 0 skip, 1 flaky' && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/arn5.sh" '    if not any(isinstance(r, dict) for r in rows):
        raise ValueError("no row is a dict")
' ''
R=$T/m-arn5; mkroot "$R" "$here"; abody "$R" "$T/m/arn5.sh"; run "$R" "$T/m/arn5.sh" 'RESJSON=[1, 2]'
ok "MUTANT a rows list with no dict is not refused: the line shows 0/118 pass (the no-dict test can go red)" "$(resline "$R" | grep -qF '0/118 pass, 0 fail, 0 skip' && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/arn6.sh" '"_", t)[:60]' '"_", t)[:0]'
R=$T/m-arn6; mkroot "$R" "$here"; abody "$R" "$T/m/arn6.sh"; run "$R" "$T/m/arn6.sh" "RESJSON=$RES1"
ok "MUTANT the failing names are emptied: the failed line names no test (the names test can go red)" "$(failline "$R" | grep -qF 'p-b02 login: x' && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/arn4.sh" '([-A-Za-z0-9_]{24})' '([-A-Za-z0-9_]{44})'
R=$T/m-arn4; mkroot "$R" "$here"; abody "$R" "$T/m/arn4.sh"; run "$R" "$T/m/arn4.sh" "RESJSON=$RES2"
ok "MUTANT names are not split every 24 characters: the failed line is withheld by line_ok (the long-name test can go red)" "$(l=$(failline "$R"); [ -n "$l" ] && ! printf %s "$l" | line_ok_of && echo 0 || echo 1)"

echo "-- approach A wp arm on a store the lead preloaded (WP_STORE=preloaded; the default stays refused)"
R=$T/p-pre; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded
ok "approach-a with the wp arm and WP_STORE=preloaded passes the preflight (reaches apt-get) and logs its tier" "$([ "$(cat "$R/rc")" = 10 ] && [ -s "$R/apicalls" ] && grep -q 'tier approach-a, PF_TIER=Hyperdrive, arms: wp wc wc-api' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/p-pre-a; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "kind a with the wp arm and WP_STORE=preloaded passes the preflight (reaches apt-get) and logs its tier (D-K1)" "$([ "$(cat "$R/rc")" = 10 ] && [ -s "$R/apicalls" ] && grep -q 'tier a, PF_TIER=Hyperdrive, arms: wp wc wc-api' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/p-pre-b; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh" SITE_KIND=b-dosql WP_STORE=preloaded
ok "WP_STORE=preloaded on b-dosql is refused (b-dosql loads the store itself)" "$(refused "$R" && grep -q 'WP_STORE=preloaded is for the MySQL tiers' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/pre3.sh" '[ "$WP_STORE" != preloaded ] || mysql_tier ||' '[ "$WP_STORE" != preloaded ] || true ||'
R=$T/m-p-pre-b; mkroot "$R" "$here"; prerun "$R" "$T/m/pre3.sh" SITE_KIND=b-dosql WP_STORE=preloaded
ok "MUTANT the b-dosql refusal of WP_STORE=preloaded removed: it gets through" "$(wentOn "$R")"
R=$T/p-aka; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a
ok "kind a with the wp arm and no WP_STORE passes the preflight (the job loads the store itself through the mysql client, #1478 is fixed)" "$(wentOn "$R")"
R=$T/p-aka2; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a ARMS="wc wc-api"
ok "kind a without the wp arm needs no WP_STORE (reaches apt-get)" "$(wentOn "$R")"
R=$T/p-aka3; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a ARMS="wp latency"
ok "kind a with wp and a latency (the store site) and no WP_STORE passes the preflight (the job loads the store itself)" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/pre4.sh" 'if [ "$SITE_KIND" = approach-a ] && [ "$WP_STORE" != preloaded ] && store_needed; then echo' 'if [ "$WP_STORE" != preloaded ] && store_needed; then echo'
R=$T/m-p-aka; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/pre4.sh" $MYSITES SITE_KIND=a ARMS="wp latency"
ok "MUTANT the approach-a-only condition dropped: kind a with wp and no WP_STORE is refused again (the positive assertion above can go red)" "$(refused "$R" && echo 0 || echo 1)"
R=$T/p-pre-x; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=yes
ok "WP_STORE=yes (not preloaded) is refused" "$(refused "$R" && grep -q 'WP_STORE must be unset or preloaded' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/pre1.sh" 'if [ "$SITE_KIND" = approach-a ] && [ "$WP_STORE" != preloaded ] && store_needed; then echo' 'if [ "$SITE_KIND" = approach-a ] && [ "$WP_STORE" != preloaded ] && true; then echo'
R=$T/m-p-aawp2; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/pre1.sh" $MYSITES SITE_KIND=approach-a
ok "MUTANT the refusal ignores whether a store arm is named: the DEFAULT approach-a wp arm is refused again (the positive assertion above can go red)" "$(refused "$R" && echo 0 || echo 1)"
# ---- pagefeather#3512: the clean wp site (the wp suite, alone) and the store site (everything that needs the sample store) ----
echo "-- pagefeather#3512: the wp suite runs on a CLEAN WordPress (its own site, no store, no other arm); the store arms are a separate site and a separate verdict"
storebody() {  # storebody <root> <script>: the REAL wp_arm_run, store_arm_run, store_site_arms, store_stop, jobfail, store_verdict and job_verdict (extracted from <script>), the edges stubbed; every call lands in <root>/calls
  local r=$1 script=$2 f
  for f in wp_arm_run store_arm_run store_site_arms store_stop jobfail store_verdict job_verdict; do fn "$script" $f; done > "$r/store.src"
  cat > "$r/body.sh" <<'EOT'
ARMS="$ST_ARMS"; MODE="$ST_MODE"; ADDED=""; STORE_CTX=""; LATENCY_SITE_READY=""
. "$BOX_ROOT/store.src"
callrec() { echo "$*" >> "$BOX_ROOT/calls"; }
addsite() { callrec "addsite $1 $2 woo=${ADD_WOO:-unset}"; [ "$1" != "${ADD_FAIL:-}" ] || { jobfail "site $1: add failed"; return 1; }; return 0; }
preloaded_ready() { callrec "ready $1"; return "${READY_RC:-0}"; }
load_sample() { callrec "loader $1"; [ "${LOAD_RC:-0}" = 0 ] || { jobfail "sample store not loaded into $1 (exit $LOAD_RC)"; return 1; }; return 0; }
store_db_update() { callrec dbu; [ "${DBU_RC:-0}" = 0 ] || { jobfail "store db update exit $DBU_RC"; return 1; }; return 0; }
serial_arm_run() { callrec serial; [ -n "${SER_NOCSV:-}" ] || echo csv > "$O/serial.csv.txt"; [ "${SER_RC:-0}" = 0 ] || { jobfail "arm serial exit $SER_RC"; return 1; }; return 0; }
cache_arm_run() { callrec cache; echo log > "$O/cache-check.log.txt"; echo '{}' > "$O/oc-evidence.json"; [ "${CACHE_RC:-0}" = 0 ] || { jobfail "arm cache exit $CACHE_RC"; return 1; }; return 0; }
runarm() { callrec "runarm $1 $2 $3 ${4-}"; [ "${WP_RC:-0}" = 0 ] || { jobfail "arm $1 exit $WP_RC"; return 1; }; echo '{}' > "$O/report-$1.json"; : > "$BOX_ROOT/wp.reported"; }
latency_store_prep() { callrec latprep; [ "${PREP_RC:-0}" = 0 ] || { jobfail "latency prep: SETUP=1 exit $PREP_RC"; return 1; }; return 0; }
wp_arm_run
canary_gate
store_arm_run
echo "${LATENCY_SITE_READY:-0}" > "$BOX_ROOT/latready"
for a in wc wc-api; do case " $ARMS " in *" $a "*) echo "{}" > "$O/report-$a.json";; esac; done   # the wc suites are not under test here
job_verdict
EOT
}
st() {  # st <root> <arms> <mode> [VAR=val ...]: one job over the stubs; SC=<script> picks a mutant
  local R=$1 arms=$2 mode=$3; shift 3
  mkroot "$R" "$here"; mysql_creds "$R"; storebody "$R" "${SC:-$here/box-job.sh}"
  run "$R" "${SC:-$here/box-job.sh}" SITE_KIND=approach-a WP_STORE=preloaded SITE_WP=bl1203a SITE_STORE=bl1203d ST_ARMS="$arms" ST_MODE="$mode" "$@"
}
calls_of() { tr '\n' ' ' < "$1/calls"; }
WPC='addsite bl1203a wp woo=0 runarm wp bl1203a wp SEED_NO_WOO=1 '
STC='addsite bl1203d wp wc woo=unset ready bl1203d '
store_isolated() {  # rc 26, the failure only in storefail.txt, the wp suite ran and its row is intact
  [ "$(cat "$1/rc")" = 26 ] && [ ! -s "$1/jobfail.txt" ] && [ -s "$1/storefail.txt" ] && [ -e "$1/wp.reported" ] && grep -q 'runarm wp bl1203a' "$1/calls" && grep -q 'job STORE FAILED' "$1/out/job.log" && ! grep -q 'job FAILED' "$1/out/job.log"
}
R=$T/s-all; st "$R" "serial cache wp" round
ok "rule 1: the wp suite runs FIRST on its own site, added with no WooCommerce (ADD_WOO=0, SEED_NO_WOO=1): no loader, no readiness check, no db update, no serial, cache or latency on it" "$(c=$(calls_of "$R"); [ "${c:0:${#WPC}}" = "$WPC" ] && [ "$(grep -c bl1203a "$R/calls")" = 2 ] && echo 0 || echo 1)"
ok "the store site (its own database) runs LAST: its readiness check, ONE db update, serial, then cache; the job ends rc 0" "$([ "$(calls_of "$R")" = "${WPC}${STC}dbu serial cache " ] && [ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
ok "the wp window (UTC) is logged and recorded in conditions.txt, and conditions.txt says the STORE site (not the wp site) holds the preloaded store" "$(grep -q 'arm wp window start 20' "$R/out/job.log" && grep -Eq '^arm wp window: 20[0-9T:Z-]+ \.\. 20[0-9T:Z-]+ \(UTC' "$R/out/conditions.txt" && grep -q 'sample store (store site bl1203d; the wp site bl1203a is a clean WordPress with no store): store preloaded by the lead into bl1203d' "$R/out/conditions.txt" && echo 0 || echo 1)"
R=$T/s-wp; st "$R" "wp" round
ok "ARMS=wp alone: the clean wp suite runs and NO store site is added" "$([ "$(calls_of "$R")" = "$WPC" ] && [ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
R=$T/s-ser; st "$R" "serial" round
ok "ARMS=serial alone: the store site only (no wp suite), the db update, then serial" "$([ "$(calls_of "$R")" = "${STC}dbu serial " ] && echo 0 || echo 1)"
R=$T/s-cache; st "$R" "cache" round
ok "pagefeather#3447: ARMS=cache alone runs the DB update first, on the store site" "$([ "$(calls_of "$R")" = "${STC}dbu cache " ] && echo 0 || echo 1)"
R=$T/s-lat; st "$R" "wp latency" round
ok "ARMS=wp latency (no wc): the store site is added and its store checked (the latency arm measures it); no db update, no serial or cache" "$([ "$(calls_of "$R")" = "${WPC}${STC}" ] && echo 0 || echo 1)"
R=$T/s-latwc; st "$R" "wp wc wc-api latency" round
ok "pagefeather#3555: ARMS=wp wc wc-api latency (a wc job): the store site is added and its store checked too, because latency ALWAYS measures it" "$(grep -q 'addsite bl1203d' "$R/calls" && grep -q 'ready bl1203d' "$R/calls" && echo 0 || echo 1)"
LPC="${WPC}${STC}dbu latprep "
ok "pagefeather#3555: a wc job's latency arm gets the store prepared: the db update, then the load tool's SETUP=1 prep ONCE, and the arm is told the store is ready" "$([ "$(calls_of "$R")" = "$LPC" ] && [ "$(cat "$R/latready")" = 1 ] && [ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/pm1.sh" 'latency_store_prep && LATENCY_SITE_READY=1; }' 'LATENCY_SITE_READY=1; }'
SC=$T/m/pm1.sh st "$T/m-pm1" "wp wc wc-api latency" round
ok "MUTANT pagefeather#3555: the prep is skipped and the arm is still told the store is ready: no latprep call (the test above can go red)" "$(! grep -q latprep "$T/m-pm1/calls" && [ "$(cat "$T/m-pm1/latready")" = 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/pm3.sh" ' || [ $lw = 1 ]; then store_db_update' '; then store_db_update'
SC=$T/m/pm3.sh st "$T/m-pm3" "wp wc wc-api latency" round
ok "MUTANT pagefeather#3555: no db update for a latency-only wc job: the prep would log in to a store that sends wp-admin to upgrade.php (the test above can go red)" "$([ "$(calls_of "$T/m-pm3")" = "${WPC}${STC}latprep " ] && echo 0 || echo 1)"
R=$T/s-latwc-all; st "$R" "serial cache wc latency" round
ok "pagefeather#3555: the prep runs LAST, after serial and cache (serial needs a store no arm has touched)" "$([ "$(calls_of "$R")" = "${STC}dbu serial cache latprep " ] && echo 0 || echo 1)"
R=$T/s-lat-nowc-ready; st "$R" "wp latency" round
ok "pagefeather#3555: a latency job with no wc (plain pages) runs NO prep and the arm is ready" "$([ "$(cat "$R/latready")" = 1 ] && ! grep -q latprep "$R/calls" && echo 0 || echo 1)"
for md in round canary; do
  R=$T/s-latprep-$md; st "$R" "wp wc wc-api latency" $md PREP_RC=1
  ok "pagefeather#3555: a failed prep ($md) is a STORE failure (rc 26, storefail.txt only, the wp row stands) and the latency arm is NOT told the store is ready" "$(store_isolated "$R" && [ "$(cat "$R/latready")" = 0 ] && grep -q 'latency prep: SETUP=1 exit 1' "$R/storefail.txt" && echo 0 || echo 1)"
done
mutate "$here/box-job.sh" "$T/m/pm2.sh" 'latency_store_prep && LATENCY_SITE_READY=1; }' 'latency_store_prep; LATENCY_SITE_READY=1; }'
SC=$T/m/pm2.sh st "$T/m-pm2" "wp wc wc-api latency" round PREP_RC=1
ok "MUTANT pagefeather#3555: the arm is told the store is ready after a failed prep (the test above can go red)" "$([ "$(cat "$T/m-pm2/latready")" = 1 ] && echo 0 || echo 1)"
R=$T/s-a-load; st "$R" "serial cache wp" round SITE_KIND=a WP_STORE=
ok "kind a, no WP_STORE: the loader runs on the STORE site, after the clean wp suite; the wp site is never loaded and no preloaded check runs" "$([ "$(calls_of "$R")" = "${WPC}addsite bl1203d wp wc woo=unset loader bl1203d dbu serial cache " ] && echo 0 || echo 1)"
# rule 2: a store-site failure never marks the wp row failed and never blocks the wp suite
for sc in SER_RC=1 DBU_RC=1 CACHE_RC=1 SER_NOCSV=1 ADD_FAIL=bl1203d READY_RC=1; do
  R=$T/s-iso-${sc%%=*}; st "$R" "serial cache wp" round "$sc"
  ok "rule 2: a store-site failure ($sc) is exit 26 STORE FAILED: nothing in jobfail.txt, the wp suite ran first and its row stands" "$(store_isolated "$R" && echo 0 || echo 1)"
done
R=$T/s-iso-LOAD; st "$R" "serial cache wp" round LOAD_RC=1 SITE_KIND=a WP_STORE=
ok "rule 2: the sample store NOT LOADED (kind a loader failed) is exit 26 STORE FAILED, the wp row stands" "$(store_isolated "$R" && echo 0 || echo 1)"
R=$T/s-both; st "$R" "serial cache wp" round WP_RC=1 SER_RC=1
ok "rule 2, the other side: a failed wp suite AND a failed store arm is exit 22 (the wp failure is not masked), each failure stays in its own file, and the store failure is also named" "$([ "$(cat "$R/rc")" = 22 ] && grep -q 'arm wp exit 1' "$R/jobfail.txt" && ! grep -q serial "$R/jobfail.txt" && grep -q 'arm serial exit 1' "$R/storefail.txt" && grep -q 'store failures also' "$R/out/job.log" && grep -q 'job FAILED' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/s-wpfail; st "$R" "serial cache wp" round WP_RC=1
ok "rule 2, a failed wp suite does not stop the store arms in a round, and is its own exit 22" "$([ "$(cat "$R/rc")" = 22 ] && [ "$(calls_of "$R")" = "${WPC}${STC}dbu serial cache " ] && [ ! -s "$R/storefail.txt" ] && echo 0 || echo 1)"
# rule 3: the canary stays fail-fast, per site
R=$T/s-can-ser; st "$R" "serial cache wp" canary SER_RC=1
ok "rule 3: a canary whose serial arm fails ends the STORE arms (the cache arm does not run), exit 26, and the clean wp suite had already run and stands" "$(store_isolated "$R" && [ "$(calls_of "$R")" = "${WPC}${STC}dbu serial " ] && grep -qF 'canary fail-fast, the store arms end: arm serial exit 1' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/s-can-dbu; st "$R" "serial cache wp" canary DBU_RC=1
ok "pagefeather#3447, rule 3: a canary whose DB update fails ends the store arms before serial and cache start (exit 26)" "$(store_isolated "$R" && [ "$(calls_of "$R")" = "${WPC}${STC}dbu " ] && echo 0 || echo 1)"
R=$T/s-can-ok; st "$R" "serial cache wp" canary
ok "a clean canary runs the wp suite, then the db update, serial and cache (exit 0)" "$([ "$(calls_of "$R")" = "${WPC}${STC}dbu serial cache " ] && [ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
R=$T/s-can-wp; st "$R" "serial cache wp" canary WP_RC=1
ok "rule 3, the other side: a canary whose wp suite fails still ends the job at once (exit 22), before the store site is even added" "$([ "$(cat "$R/rc")" = 22 ] && [ "$(calls_of "$R")" = "$WPC" ] && grep -q 'arm wp exit 1' "$R/jobfail.txt" && echo 0 || echo 1)"
order_ok() { awk '/^wp_arm_run$/ {w=NR} /^store_arm_run$/ {s=NR} END {exit !(w > 0 && s > w)}' "$1"; }
ok "rule 1 (order): the job calls the clean wp suite before the store site" "$(order_ok "$here/box-job.sh" && echo 0 || echo 1)"
# the mutants: each one breaks one rule, and the matching test above goes red
mutate "$here/box-job.sh" "$T/m/s1.sh" 'jobfail() { if [ -n "${STORE_CTX:-}" ]; then' 'jobfail() { if false; then'
SC=$T/m/s1.sh st "$T/m-s1" "serial cache wp" round SER_RC=1
ok "MUTANT jobfail ignores the store context: a serial failure lands in jobfail.txt and the job ends exit 22 (rule 2 goes red)" "$([ "$(cat "$T/m-s1/rc")" = 22 ] && [ -s "$T/m-s1/jobfail.txt" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s2.sh" '  local STORE_CTX=1
  ! want_arm serial' '  ! want_arm serial'
SC=$T/m/s2.sh st "$T/m-s2" "serial cache wp" round SER_NOCSV=1
ok "MUTANT store_verdict runs outside the store context: a missing serial.csv is a wp-channel failure, exit 22 (rule 2 goes red)" "$([ "$(cat "$T/m-s2/rc")" = 22 ] && [ -s "$T/m-s2/jobfail.txt" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s3.sh" '  store_needed || return 0
  STORE_CTX=1
' '  store_needed || return 0
'
SC=$T/m/s3.sh st "$T/m-s3" "serial cache wp" round DBU_RC=1
ok "MUTANT the store site runs outside the store context: a failed db update is a wp-channel failure, exit 22 (rule 2 goes red)" "$([ "$(cat "$T/m-s3/rc")" = 22 ] && [ -s "$T/m-s3/jobfail.txt" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s4.sh" '  if [ -s "$ROOT/jobfail.txt" ]; then [ ! -s "$ROOT/storefail.txt" ]' '  if false; then [ ! -s "$ROOT/storefail.txt" ]'
SC=$T/m/s4.sh st "$T/m-s4" "serial cache wp" round WP_RC=1 SER_RC=1
ok "MUTANT the wp failure no longer decides the verdict: a store failure masks it as exit 26 (the wp-failure test goes red)" "$([ "$(cat "$T/m-s4/rc")" = 26 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s5.sh" '  canary_mode && [ -s "$ROOT/storefail.txt" ] || return 1' '  return 1'
SC=$T/m/s5.sh st "$T/m-s5" "serial cache wp" canary SER_RC=1
ok "MUTANT the store stop never stops: the cache arm runs after a serial failure in a canary (rule 3 goes red)" "$(grep -q '^cache$' "$T/m-s5/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s6.sh" 'store_db_update; store_stop && return 0; fi' 'store_db_update; fi'
SC=$T/m/s6.sh st "$T/m-s6" "serial cache wp" canary DBU_RC=1
ok "MUTANT no stop after the DB update: a failed update lets serial and cache run in a canary (the pagefeather#3447 test goes red)" "$(grep -q '^serial$' "$T/m-s6/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s7.sh" '  want_arm serial && serial_arm_run
  store_stop && return 0' '  want_arm serial && serial_arm_run'
SC=$T/m/s7.sh st "$T/m-s7" "serial cache wp" canary SER_RC=1
ok "MUTANT no stop after the serial arm: the cache arm runs after a serial failure in a canary (rule 3 goes red)" "$(grep -q '^cache$' "$T/m-s7/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s8.sh" '  want_arm serial && serial_arm_run
  store_stop' '  want_arm serial && serial_arm_run
  want_arm serial && store_db_update
  store_stop'
SC=$T/m/s8.sh st "$T/m-s8" "serial" round
ok "MUTANT a second DB update after serial: the run-once assertion goes red" "$([ "$(calls_of "$T/m-s8")" = "${STC}dbu serial dbu " ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s9.sh" '  if ADD_WOO=0 addsite "$SITE_WP" wp; then' '  if addsite "$SITE_WP" wp; then'
SC=$T/m/s9.sh st "$T/m-s9" "wp" round
ok "MUTANT the wp site is added with WooCommerce: the clean-wp assertion goes red" "$(grep -q 'woo=unset' "$T/m-s9/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s10.sh" 'runarm wp "$SITE_WP" wp "SEED_NO_WOO=1"' 'runarm wp "$SITE_WP" wp'
SC=$T/m/s10.sh st "$T/m-s10" "wp" round
ok "MUTANT the seed is not told to skip WooCommerce: the clean-wp assertion goes red" "$(grep -q 'runarm wp bl1203a wp $' "$T/m-s10/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s11.sh" '  want_arm wp || return 0
  if ADD_WOO=0' '  want_arm wp || return 0
  load_sample "$SITE_WP"
  if ADD_WOO=0'
SC=$T/m/s11.sh st "$T/m-s11" "wp" round
ok "MUTANT a store load runs on the wp site before the suite: the first-and-alone assertion goes red" "$(grep -q '^loader bl1203a$' "$T/m-s11/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s12a.sh" 'wp_arm_run
canary_gate
# ---- wc on' 'store_arm_run
canary_gate
# ---- wc on'
mutate "$T/m/s12a.sh" "$T/m/s12.sh" 'store_arm_run
fi
want_arm latency' 'wp_arm_run
fi
want_arm latency'
ok "MUTANT the store site is called before the wp suite: the order test goes red" "$(order_ok "$T/m/s12.sh" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/s13.sh" '  store_needed || return 0
  STORE_CTX=1' '  STORE_CTX=1'
SC=$T/m/s13.sh st "$T/m-s13" "wp" round
ok "MUTANT the store site is added whatever ARMS name: ARMS=wp alone adds it (the clean-wp-alone test goes red)" "$(grep -q 'addsite bl1203d' "$T/m-s13/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/s14.sh" '  store_needed || return 0' '  want_arm serial || return 0'
SC=$T/m/s14.sh st "$T/m-s14" "wp latency" round
ok "MUTANT the store site is not added for a latency with no wc: the latency arm has no site (the latency test goes red)" "$(grep -q 'addsite bl1203d' "$T/m-s14/calls" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/s15.sh" 'want_arm cache || want_arm latency; }' 'want_arm cache || { want_arm latency && ! want_arm wc; }; }'
SC=$T/m/s15.sh st "$T/m-s15" "wp wc wc-api latency" round
ok "MUTANT pagefeather#3555: the store site is not added for a latency on a wc job (the old rule): the wc-job test goes red" "$(grep -q 'addsite bl1203d' "$T/m-s15/calls" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/s16.sh" ' exit 26; fi' ' :; fi'
SC=$T/m/s16.sh st "$T/m-s16" "serial cache wp" round SER_RC=1
ok "MUTANT pagefeather#3554: job_verdict never exits 26: a failed store arm ends rc 0 (the rule 2 rc assertions go red)" "$([ "$(cat "$T/m-s16/rc")" = 0 ] && [ -s "$T/m-s16/storefail.txt" ] && echo 0 || echo 1)"

echo "-- pagefeather#3512: which database login each arm takes (arm_tags): the wp suite and the store site never share one"
armtags() { ( ARMS=$1; eval "$(fn "${2:-$here/box-job.sh}" want_arm)"; eval "$(fn "${2:-$here/box-job.sh}" arm_tags)"; arm_tags | tr '\n' ' ' ); }
ok "arm_tags: wp wc wc-api serial cache latency takes WP WC WCAPI and ONE store login" "$([ "$(armtags 'wp wc wc-api serial cache latency')" = 'WP WC WCAPI STORE ' ] && echo 0 || echo 1)"
ok "arm_tags: wp latency (no wc) takes WP and the store login (the latency arm measures the store site)" "$([ "$(armtags 'wp latency')" = 'WP STORE ' ] && echo 0 || echo 1)"
ok "arm_tags: wp wc latency takes WP, WC and the store login (pagefeather#3555: latency measures the store site on a wc job too)" "$([ "$(armtags 'wp wc latency')" = 'WP WC STORE ' ] && echo 0 || echo 1)"
ok "arm_tags: cache alone takes the store login, never the wp login" "$([ "$(armtags cache)" = 'STORE ' ] && echo 0 || echo 1)"
ok "arm_tags: serial cache takes the store login ONCE" "$([ "$(armtags 'serial cache')" = 'STORE ' ] && echo 0 || echo 1)"
ok "arm_tags: wp serial takes WP and STORE (two databases)" "$([ "$(armtags 'wp serial')" = 'WP STORE ' ] && echo 0 || echo 1)"
ok "arm_tags: import takes WP" "$([ "$(armtags import)" = 'WP ' ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/at1.sh" 'serial) echo STORE;;' 'serial) echo WP;;'
ok "MUTANT serial takes the wp login: the arm_tags test for serial goes red" "$([ "$(armtags 'serial cache' "$T/m/at1.sh")" = 'STORE ' ] && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/at2.sh" 'latency) case " $ARMS " in' 'latency) true || case " $ARMS " in'
ok "MUTANT latency takes no login: the arm_tags test for wp latency goes red" "$([ "$(armtags 'wp latency' "$T/m/at2.sh")" = 'WP STORE ' ] && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/at3.sh" 'latency) case " $ARMS " in' 'latency) want_arm wc || case " $ARMS " in'
ok "MUTANT pagefeather#3555: latency on a wc job takes no store login (the old rule): the arm_tags test for wp wc latency goes red" "$([ "$(armtags 'wp wc latency' "$T/m/at3.sh")" = 'WP WC STORE ' ] && echo 1 || echo 0)"


echo "-- preloaded_ready: the admin password and the product count (stub curl; the password goes by stdin, never argv)"
prl() {  # prl <root> <script> <admin reply> <product count>: runs the real function with the edges stubbed; rc in <root>/prc
  local r=$1 sc=$2
  mkroot "$r" "$here"
  { for f in log addval regname jobfail site_url site_secrets tf_out tmo; do fn "$sc" $f; done; fn "$sc" preloaded_ready; } > "$r/prl.src"
  cat > "$r/body.sh" <<'EOT'
ROOT=$BOX_ROOT; ADDED=""; ADDOK=""; SUB=skyphusion; SITE_KIND=a; PFD=$BOX_ROOT/pf; PRELOAD_RETRY_S=0
log() { echo "$*" >> "$BOX_ROOT/prl.log"; }
. "$BOX_ROOT/prl.src"
log() { echo "$*" >> "$BOX_ROOT/prl.log"; }
curl() {
  local a
  printf '%s\n' "$*" >> "$BOX_ROOT/curl.argv"
  for a in "$@"; do
    case "$a" in
      *_admin-password) cat > "$BOX_ROOT/curl.stdin"; echo "$ADMIN_REPLY"; return 0;;
      *rest_route*) printf 'HTTP/2 200\r\nx-wp-total: %s\r\n\r\n' "$PRODUCTS"; return 0;;
    esac
  done
  return 1
}
SAMPLE_STATUS="store preloaded by the lead into bl1203a"
preloaded_ready bl1203ka; echo $? > "$BOX_ROOT/prc"
EOT
  ( cd "$r" && env BOX_ROOT="$r" ADMIN_REPLY="$3" PRODUCTS="$4" bash "$r/body.sh" > "$r/box.log" 2>&1 )
}
R=$T/prl-ok; prl "$R" "$here/box-job.sh" '{"ok":true,"user":"admin"}' 2609
ok "preloaded_ready: password set and 2609 products read back: rc 0" "$([ "$(cat "$R/prc")" = 0 ] && grep -q 'Store API products 2609' "$R/prl.log" && echo 0 || echo 1)"
ok "preloaded_ready: the site's admin password and spike token went by stdin, not argv" "$(grep -q "x-admin-password: $APW" "$R/curl.stdin" && grep -q "x-spike-token: $SPK" "$R/curl.stdin" && ! grep -q "$APW\|$SPK" "$R/curl.argv" && echo 0 || echo 1)"
R=$T/prl-pw; prl "$R" "$here/box-job.sh" '{"ok":false,"error":"not-installed"}' 2609
ok "preloaded_ready: /_admin-password not ok: rc 1, a job failure, and the product count is not even read" "$([ "$(cat "$R/prc")" = 1 ] && grep -q 'admin password was not set' "$R/jobfail.txt" && ! grep -q rest_route "$R/curl.argv" && echo 0 || echo 1)"
R=$T/prl-n; prl "$R" "$here/box-job.sh" '{"ok":true,"user":"admin"}' 2600
ok "preloaded_ready: 2600 products, not 2609: rc 1 and a job failure that names both" "$([ "$(cat "$R/prc")" = 1 ] && grep -q 'products 2600, want 2609' "$R/jobfail.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/prl1.sh" '*'"'"'"ok":true'"'"'*) ;; *) log "preloaded store: /_admin-password' '*) ;; *) log "preloaded store: /_admin-password'
R=$T/m-prl-pw; prl "$R" "$T/m/prl1.sh" '{"ok":false,"error":"not-installed"}' 2609
ok "MUTANT a failed /_admin-password is accepted: rc 0 (the test can go red)" "$([ "$(cat "$R/prc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/prl2.sh" '  if [ "$n" != "$want" ]; then
    SAMPLE_STATUS="preloaded store NOT' '  if false; then
    SAMPLE_STATUS="preloaded store NOT'
R=$T/m-prl-n; prl "$R" "$T/m/prl2.sh" '{"ok":true,"user":"admin"}' 2600
ok "MUTANT the product count is not compared: 2600 passes (the test can go red)" "$([ "$(cat "$R/prc")" = 0 ] && echo 0 || echo 1)"

echo "-- MUST 15 (run names) and the lead items: see tools/box/tests/box-test.py (run name) and the PR body (MUST 2, 4, 5, 8, 9, 14 table, 13 laptop side)"
echo "== pagefeather#2069: test account only, sprint tag input, the stack names, PlanetScale"
setacct() { sed -i.bak "s/^CLOUDFLARE_ACCOUNT_ID=.*/CLOUDFLARE_ACCOUNT_ID=$2/" "$1/creds.env"; }
PRODACCT=fabcb25d9c7eb087110ec474a03e50d2
R=$T/a-prod; mkroot "$R" "$here"; setacct "$R" $PRODACCT; prerun "$R" "$here/box-job.sh"
ok "the PRODUCTION account in creds.env is refused: exit 19, no apt-get or curl call, STOP.txt names the refusal" "$(refused "$R" && grep -q 'is the PRODUCTION account' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/a-other; mkroot "$R" "$here"; setacct "$R" 0123456789abcdef0123456789abcdef; prerun "$R" "$here/box-job.sh"
ok "an account that is neither production nor a listed test account is refused" "$(refused "$R" && grep -q 'is not a listed test account' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/a-free; mkroot "$R" "$here"; setacct "$R" b7fc7545aaaaaaaaaaaaaaaaaaaaaaaa; prerun "$R" "$here/box-job.sh"
ok "positive control: the free test account (b7fc7545) passes the preflight and reaches apt-get" "$(wentOn "$R")"
R=$T/a-paid; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh"
ok "positive control: the paid test account (32ce15b8) passes the preflight and reaches apt-get" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/a1.sh" '[ "$a" != "$PROD_ACCOUNT" ] ||' 'true ||'
mutate "$T/m/a1.sh" "$T/m/a1w.sh" 'TEST_ACCOUNT_PREFIXES="32ce15b8 b7fc7545"' 'TEST_ACCOUNT_PREFIXES="32ce15b8 b7fc7545 fabcb25d"'
R=$T/m-a-prod; mkroot "$R" "$here"; setacct "$R" $PRODACCT; prerun "$R" "$T/m/a1w.sh"
ok "MUTANT the production check removed (the allowlist widened to the production prefix, so only this layer stands): the production account gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/a2.sh" '[ -n "$ok" ] ||' 'true ||'
R=$T/m-a-other; mkroot "$R" "$here"; setacct "$R" 0123456789abcdef0123456789abcdef; prerun "$R" "$T/m/a2.sh"
ok "MUTANT the test-account allowlist removed: an unlisted account gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/a3.sh" '[[ $a =~ ^[0-9a-f]{32}$ ]] ||' 'true ||'
R=$T/m-a-fmt; mkroot "$R" "$here"; setacct "$R" 32ce15b8; prerun "$R" "$T/m/a3.sh"
ok "MUTANT the account format check removed (the allowlist prefix still matches): the short id gets through" "$(wentOn "$R")"
R=$T/a-fmt; mkroot "$R" "$here"; setacct "$R" 32ce15b8; prerun "$R" "$here/box-job.sh"
ok "a short account id (32ce15b8, a prefix only) is refused as not an account id" "$(refused "$R" && grep -q 'not an account id' "$R/out/STOP.txt" && echo 0 || echo 1)"
ok "no job file other than a comment names deploy/wfp/reference.env (the job never sources the production reference)" "$(! grep -v '^[[:space:]]*#' "$here/box-job.sh" | sed 's/#.*//' | grep -q 'reference\.env' && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/a4.sh" 'stack_env || { log "stack_env refused the account: no API call was made"; exit 23; }' '. deploy/wfp/reference.env'
ok "MUTANT the job sources reference.env again: the no-reference assertion goes red" "$(! grep -v '^[[:space:]]*#' "$T/m/a4.sh" | sed 's/#.*//' | grep -q 'reference\.env' && echo 1 || echo 0)"

echo "-- RV-2072 B1: ONE account, proven before any API call (a doubled key, one check for the preflight and stack_env, the order)"
dblacct() { printf '%s\n' "$2" >> "$1/creds.env"; }   # dblacct <root> <line>: a second line in creds.env
for c in "CLOUDFLARE_ACCOUNT_ID=$PRODACCT" "CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef" "export CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef" "CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788" "CLOUDFLARE_API_TOKEN=tok2zz9"; do
  R=$T/dbl-${c//[^A-Za-z0-9]/_}; mkroot "$R" "$here"; dblacct "$R" "$c"; prerun "$R" "$here/box-job.sh"
  ok "a doubled creds.env key ($(printf %s "$c" | cut -c1-30)...) is refused: exit 19, no apt-get or curl call, the key NAME in STOP.txt, no id" "$(refused "$R" && grep -q 'appears more than once' "$R/out/STOP.txt" && ! grep -q "${c#*=}" "$R/out/STOP.txt" && echo 0 || echo 1)"
done
mutate "$here/box-job.sh" "$T/m/d1.sh" 'case " $seen " in *" $k "*) echo "creds.env key $k appears' 'case " $seen " in *" NOPE_x "*) echo "creds.env key $k appears'
for c in "CLOUDFLARE_ACCOUNT_ID=$PRODACCT" "CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788"; do
  R=$T/m-dbl-${c##*=}; mkroot "$R" "$here"; dblacct "$R" "$c"; prerun "$R" "$T/m/d1.sh"
  ok "MUTANT the doubled-key check removed: the doubled account (${c##*=}) is no longer refused by the preflight (the test can go red)" "$(wentOn "$R")"
done
denv() {  # denv <script> <root>: the REAL cred, load_creds, acct_check and stack_env on this creds.env (the last line wins in the environment); prints rc|ACCOUNT_ID
  ( ROOT=$2; PFD=$2/pf; unset CLOUDFLARE_ACCOUNT_ID ACCOUNT_ID; PROD_ACCOUNT=fabcb25d9c7eb087110ec474a03e50d2; TEST_ACCOUNT_PREFIXES=${DENV_TAP:-"32ce15b8 b7fc7545"}
    NAMESPACE=cf1209-wfp; SITEMAP_TITLE=cf1209-wfp-sites; OUTBOUND_NAME=cf1209-wfp-outbound; STATE_BUCKET_NAME=cf1209-tfstate
    eval "$(fn "$1" cred)"; eval "$(fn "$1" load_creds)"; eval "$(fn "$1" acct_check)"; eval "$(fn "$1" stack_env)"
    load_creds >/dev/null 2>&1; stack_env >/dev/null 2>&1; rc=$?; printf '%s|%s' "$rc" "${ACCOUNT_ID:-}" ) 2>/dev/null
}
R=$T/de-ok; mkroot "$R" "$here"
ok "control: one test account line: stack_env rc 0 and exports that account" "$([ "$(denv "$here/box-job.sh" "$R")" = "0|32ce15b8c0ffee001122334455667788" ] && echo 0 || echo 1)"
R=$T/de-prod; mkroot "$R" "$here"; dblacct "$R" "CLOUDFLARE_ACCOUNT_ID=$PRODACCT"
ok "test-then-production: after load_creds the LAST line is in the environment and stack_env refuses it (rc 64), no id exported" "$([ "$(denv "$here/box-job.sh" "$R")" = "64|" ] && echo 0 || echo 1)"
R=$T/de-unl; mkroot "$R" "$here"; dblacct "$R" "export CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef"
ok "test-then-unlisted (export form): stack_env refuses it (rc 64), no id exported" "$([ "$(denv "$here/box-job.sh" "$R")" = "64|" ] && echo 0 || echo 1)"
ok "MUTANT the allowlist removed from the shared check: stack_env lets the unlisted account through (rc 0, id exported)" "$([ "$(denv "$T/m/a2.sh" "$R" | cut -d'|' -f1)" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/de3.sh" 'm=$(acct_check "$a") || { echo "stack_env: $m"; return 64; }' ':'
ok "MUTANT stack_env does not call the shared check: test-then-unlisted gets through (rc 0)" "$([ "$(denv "$T/m/de3.sh" "$R" | cut -d'|' -f1)" = 0 ] && echo 0 || echo 1)"
ok "the preflight and stack_env call the SAME function (acct_check), once each" "$([ "$(grep -c 'acct_check "' "$here/box-job.sh")" = 2 ] && echo 0 || echo 1)"
acct_order() { awk '/^load_creds$/{a=NR} /^stack_env \|\| /{b=NR} /ver=\$\(cfapi tokens\/verify\)/{c=NR} /^printf %s "\$BROWSER_RUN_TOKEN"/{e=NR} END{exit !(a&&b&&c&&e&&a<b&&b<e&&e<c)}' "$1"; }
ok "stack_env runs right after load_creds, BEFORE the token file and cfapi tokens/verify (line order)" "$(acct_order "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/o1.sh" 'stack_env || { log "stack_env refused the account: no API call was made"; exit 23; }   # RV-2072 B1: the account is proven BEFORE any token, verify or API call' ':'
mutate "$T/m/o1.sh" "$T/m/o2.sh" 'ver=$(cfapi tokens/verify) || ver=""' 'ver=$(cfapi tokens/verify) || ver=""
stack_env || { log "stack_env refused"; exit 23; }'
ok "MUTANT stack_env moved back after tokens/verify: the order assertion goes red" "$(acct_order "$T/m/o2.sh" && echo 1 || echo 0)"

echo "-- the stack names (namespace, site map title, outbound Worker, state bucket) are the run's own, never production's"
for v in NAMESPACE=wp-wfp SITEMAP_TITLE=wp-wfp-sites OUTBOUND_NAME=wp-wfp-outbound NAMESPACE=wp-dispatch STATE_BUCKET_NAME=wp-on-cf-tfstate NAMESPACE= OUTBOUND_NAME= SITEMAP_TITLE=; do
  R=$T/n-$v; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh" "$v"
  ok "b-dosql with $v is refused before any API call" "$(refused "$R" && echo 0 || echo 1)"
done
R=$T/n-ok; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh"
ok "positive control: cf1209-wfp, cf1209-wfp-sites, cf1209-wfp-outbound and cf1209-tfstate pass the preflight" "$(wentOn "$R")"
R=$T/n-aa; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded NAMESPACE= SITEMAP_TITLE= OUTBOUND_NAME=
ok "approach-a has no WfP stack: it needs no namespace, site map or outbound name (positive control), still a state bucket of its own" "$(wentOn "$R")"
R=$T/n-aa-sb; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded STATE_BUCKET_NAME=wp-on-cf-tfstate
ok "approach-a with the production state bucket name is refused too" "$(refused "$R" && grep -q 'production state bucket' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/n1.sh" 'case " $PROD_NAMES wp-probe wp-cacheprobe " in' 'case " " in'
R=$T/m-n1; mkroot "$R" "$here"; prerun "$R" "$T/m/n1.sh" NAMESPACE=wp-wfp
ok "MUTANT the production-name list removed: NAMESPACE=wp-wfp gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/n2.sh" '[ -n "${n#*:}" ] ||' 'true ||'
mutate "$T/m/n2.sh" "$T/m/n2b.sh" '[[ ${n#*:} =~ $STACK_RE ]] ||' 'true ||'
R=$T/m-n2; mkroot "$R" "$here"; prerun "$R" "$T/m/n2b.sh" NAMESPACE=
ok "MUTANT the set-check and the name pattern removed: an empty NAMESPACE (lib.sh would default to wp-wfp) gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/n3.sh" '[ "$STATE_BUCKET_NAME" != "$PROD_STATE_BUCKET" ] ||' 'true ||'
R=$T/m-n3; mkroot "$R" "$here"; prerun "$R" "$T/m/n3.sh" STATE_BUCKET_NAME=wp-on-cf-tfstate
ok "MUTANT the state bucket check removed: the production state bucket name gets through" "$(wentOn "$R")"

echo "-- SITE_TAG is an input with a strict pattern (default bl1203); pc1202 stays forbidden; names carry the tag"
R=$T/t-ok; mkroot "$R" "$here"; mysql_creds "$R" cf1209a; sed -i.bak 's/bl1203b/cf1209b/; s/bl1203c/cf1209c/' "$R/creds.env"
prerun "$R" "$here/box-job.sh" SITE_TAG=cf1209 SITE_WP=cf1209a SITE_WC=cf1209b SITE_WCAPI=cf1209c SITE_KIND=a WP_STORE=preloaded
ok "SITE_TAG=cf1209 with cf1209 site and database names passes the preflight (reaches apt-get)" "$(wentOn "$R")"
for t in cq7k2mp cq7k2mw; do   # the automated round tag (#2761): accepted with its own site and database names
  R=$T/t-cq-$t; mkroot "$R" "$here"; mysql_creds "$R" "${t}a"; sed -i.bak "s/bl1203b/${t}b/; s/bl1203c/${t}c/" "$R/creds.env"
  prerun "$R" "$here/box-job.sh" SITE_TAG=$t SITE_WP=${t}a SITE_WC=${t}b SITE_WCAPI=${t}c SITE_KIND=a WP_STORE=preloaded
  ok "SITE_TAG=$t (the automated round form) passes the preflight (reaches apt-get)" "$(wentOn "$R")"
done
R=$T/t-def; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh"
ok "the default tag is unchanged: with no SITE_TAG the default site names (bl1203a, b, c) pass the preflight" "$([ -s "$R/apicalls" ] && grep -q 'tier b-dosql' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/t-dbold; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" SITE_TAG=cf1209 SITE_WP=cf1209a SITE_WC=cf1209b SITE_WCAPI=cf1209c SITE_KIND=a WP_STORE=preloaded
ok "SITE_TAG=cf1209 with bl1203 database names is refused (the tag is in the database-name guard)" "$(refused "$R" && grep -q 'MYSQL_DATABASE_WP' "$R/out/STOP.txt" && echo 0 || echo 1)"
for t in pc1202 BL1203 bl12033 b1203 'bl1203;x' cq7k2mpx CQ7K2MP cq7k-mp cq7 cq7k2m cq7k2ml ''; do
  R=$T/t-bad-$t; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh" SITE_TAG="$t"
  case "$t" in "") exp=0;; *) exp=1;; esac
  if [ -z "$t" ]; then ok "an empty SITE_TAG (the shell default) is the bl1203 default" "$(wentOn "$R")"; else ok "SITE_TAG=[$t] is refused before any API call" "$(refused "$R" && grep -q 'SITE_TAG' "$R/out/STOP.txt" && echo 0 || echo 1)"; fi
done
mutate "$here/box-job.sh" "$T/m/t1.sh" '[ "$SITE_TAG" != "$FORBID_TAG" ] ||' 'true ||'
mutate "$T/m/t1.sh" "$T/m/t1b.sh" 'site name $s contains $FORBID_TAG: refused"; bad=1;;' 'site name $s contains $FORBID_TAG: refused";;'
R=$T/m-t1; mkroot "$R" "$here"; prerun "$R" "$T/m/t1b.sh" SITE_TAG=pc1202
ok "MUTANT the pc1202 tag check removed (and the name layer too): SITE_TAG=pc1202 gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/t2.sh" '[[ $SITE_TAG =~ $TAG_RE ]] ||' 'true ||'
R=$T/m-t2; mkroot "$R" "$here"; prerun "$R" "$T/m/t2.sh" SITE_TAG=bl12033
ok "MUTANT the tag pattern removed: SITE_TAG=bl12033 gets through" "$(wentOn "$R")"

echo "-- PlanetScale: the host, the login, HYPERDRIVE_PROVIDER"
R=$T/h-az; mkroot "$R" "$here"; mysql_creds "$R"; sed -i.bak 's/^MYSQL_HOST=.*/MYSQL_HOST=wpref-mysql.example.test/' "$R/creds.env"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "a MYSQL_HOST that is not <region>.connect.psdb.cloud (the deleted Azure server) is refused" "$(refused "$R" && grep -q 'not a PlanetScale direct host' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/h-ev; mkroot "$R" "$here"; mysql_creds "$R"; sed -i.bak 's/^MYSQL_HOST=.*/MYSQL_HOST=evil.connect.psdb.cloud.example.test/' "$R/creds.env"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "a host that only CONTAINS .connect.psdb.cloud is refused (the pattern is anchored)" "$(refused "$R" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/h1.sh" '[[ $d =~ $HOST_RE ]] ||' 'true ||'
R=$T/m-h1; mkroot "$R" "$here"; mysql_creds "$R"; sed -i.bak 's/^MYSQL_HOST=.*/MYSQL_HOST=wpref-mysql.example.test/' "$R/creds.env"; prerun "$R" "$T/m/h1.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUTANT the host check removed: the Azure-style host gets through" "$(wentOn "$R")"
R=$T/u-gen; mkroot "$R" "$here"; mysql_creds "$R" bl1203a x7q2m9k4w8z1; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "positive control: a generated PlanetScale login name (no pfa_ prefix) passes" "$(wentOn "$R")"
R=$T/u-same; mkroot "$R" "$here"; mysql_creds "$R" bl1203awpdb bl1203awpdb; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "a login that equals the database name is refused" "$(refused "$R" && grep -q 'MYSQL_USER_WP is the database name' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/u1.sh" '[ "$u" != "$d" ] ||' 'true ||'
R=$T/m-u1; mkroot "$R" "$here"; mysql_creds "$R" bl1203awpdb bl1203awpdb; prerun "$R" "$T/m/u1.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUTANT the login-equals-database check removed: it gets through" "$(wentOn "$R")"
envcheck() {  # envcheck <script> <root>: the real mysql_env; prints provider|sql mode|password
  ( ROOT=$2; eval "$(fn "$1" cred)"; eval "$(fn "$1" mysql_pw)"; eval "$(fn "$1" mysql_env)"; mysql_env WP; printf '%s|%s|%s' "$HYPERDRIVE_PROVIDER" "${HYPERDRIVE_SQL_MODE:-unset}" "$MYSQL_PASSWORD" )
}
R=$T/pv; mkroot "$R" "$here"; mysql_creds "$R"
ok "mysql_env names HYPERDRIVE_PROVIDER=planetscale and sets NO sql mode (the provider table derives it; the old Azure default is gone)" "$([ "$(envcheck "$here/box-job.sh" "$R")" = "planetscale|unset|$MYPW1" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/pv1.sh" '  export HYPERDRIVE_PROVIDER=${MYSQL_PROVIDER:-planetscale}
' ''
ok "MUTANT HYPERDRIVE_PROVIDER not set: the provider assertion goes red (kind a site add does not derive it from the host)" "$([ "$(envcheck "$T/m/pv1.sh" "$R")" != "planetscale|unset|$MYPW1" ] && echo 0 || echo 1)"

echo "-- az1212 #2309: MYSQL_PROVIDER=azure (the Azure host rule, the user rule, HYPERDRIVE_PROVIDER)"
AZH=pfaz-test.mysql.database.azure.com
AZPW=AZADMINpwCANARY0123456789abcdefghijklmnopqrstuvwxyz   # a planted fake: 51 letters and digits (the broker holds the admin password to 40)
az_creds() {  # az_creds <root> [unused] [host]: creds.env of an azure box as the BROKER hands it (mr1214): the Azure triple and nothing else; the job makes and derives every MYSQL_* key
  printf 'AZ_MYSQL_HOST=%s\nAZ_MYSQL_ADMIN_USER=pfadmin\nAZ_MYSQL_ADMIN_PASSWORD=%s\n' "${3:-$AZH}" "$AZPW" >> "$1/creds.env"  # gitleaks:allow (a planted fake)
}
R=$T/az-ok; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
ok "AZ1: an Azure host with a short per-database user passes the preflight with MYSQL_PROVIDER=azure (the run reaches the first API call)" "$(wentOn "$R")"
ok "AZ2: the preflight prints the provider and that the versions cache is expected ON" "$(grep -q 'MYSQL_PROVIDER=azure: HYPERDRIVE_PROVIDER=azure, the object-cache versions cache is expected ON' "$R/preflight.out" 2>/dev/null && echo 0 || echo 1)"
R=$T/az-def; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "AZ3: the same Azure host is refused with the default provider (planetscale)" "$(refused "$R" && grep -q 'not a PlanetScale direct host' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/az-ps; mkroot "$R" "$here"; mysql_creds "$R" bl1203a wpusr; sed -i.bak -E '/^MYSQL_(DATABASE|USER|PASSWORD)/d' "$R/creds.env"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
ok "AZ4: a PlanetScale host is refused with MYSQL_PROVIDER=azure" "$(refused "$R" && grep -q 'not an Azure MySQL host' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/az-ev; mkroot "$R" "$here"; az_creds "$R" wpusr evil.mysql.database.azure.com.example.test; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
ok "AZ5: an Azure host rule is anchored (a host that only CONTAINS .mysql.database.azure.com is refused)" "$(refused "$R" && echo 0 || echo 1)"
R=$T/az-unk; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=vultr
ok "AZ6: an unknown provider is refused" "$(refused "$R" && grep -q 'MYSQL_PROVIDER must be planetscale or azure' "$R/out/STOP.txt" && echo 0 || echo 1)"
for k in AZ_MYSQL_HOST AZ_MYSQL_ADMIN_USER AZ_MYSQL_ADMIN_PASSWORD; do
  R=$T/az-no-$k; mkroot "$R" "$here"; az_creds "$R"; sed -i.bak "/^$k=/d" "$R/creds.env"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
  ok "AZ7: a box the broker gave no $k is refused before any API call, and no value is in STOP.txt" "$(refused "$R" && grep -q "$k is missing" "$R/out/STOP.txt" && ! grep -q "$AZPW" "$R/out/STOP.txt" && echo 0 || echo 1)"
done
R=$T/az-shortpw; mkroot "$R" "$here"; az_creds "$R"; sed -i.bak "s/^AZ_MYSQL_ADMIN_PASSWORD=.*/AZ_MYSQL_ADMIN_PASSWORD=shortpw0123456789/" "$R/creds.env"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure  # gitleaks:allow (a planted fake)
ok "AZ8: an admin password under 40 characters is refused, and its value is not in STOP.txt" "$(refused "$R" && grep -q 'AZ_MYSQL_ADMIN_PASSWORD is missing, shorter than 40' "$R/out/STOP.txt" && ! grep -q shortpw0123456789 "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/az-legacy; mkroot "$R" "$here"; az_creds "$R"; echo "MYSQL_USER_WP=wpusr12345" >> "$R/creds.env"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
ok "AZ9: a lead-made MYSQL_* key in creds.env is refused on azure (the job derives them; two sources would be two truths)" "$(refused "$R" && grep -q 'MYSQL_USER_WP: with MYSQL_PROVIDER=azure the job makes its own' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/az-pfm; mkroot "$R" "$here"; az_creds "$R" x pf-mysql-2.mysql.database.azure.com; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
ok "AZ9b: a pf-mysql* host passes the host shape and is still refused by name (the job-side twin of the broker deny)" "$(refused "$R" && grep -q 'names a pf-mysql server' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/az-onps; mkroot "$R" "$here"; mysql_creds "$R"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "AZ9c: the Azure triple on a planetscale box is refused" "$(refused "$R" && grep -q 'is for MYSQL_PROVIDER=azure on a MySQL tier only' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/az-ondos; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" SITE_WP=bl1203a SITE_WC=bl1203b SITE_WCAPI=bl1203c MYSQL_PROVIDER=azure
ok "AZ9d: the Azure triple on a b-dosql box is refused (no MySQL tier, no database)" "$(refused "$R" && grep -q 'is for MYSQL_PROVIDER=azure on a MySQL tier only' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/az-ps-short; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=planetscale
ok "AZ10: planetscale is unchanged: a short user on a PlanetScale host is still refused by the 8 to 64 rule" "$(refused "$R" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/az1.sh" "[[ \$h =~ \$AZ_HOST_RE ]] ||" "true ||"
R=$T/m-az1; mkroot "$R" "$here"; az_creds "$R" wpusr wpref-mysql.example.test; prerun "$R" "$T/m/az1.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
ok "MUTANT the Azure host check removed: a non-Azure host gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/az2.sh" '*pf-mysql*) echo "AZ_MYSQL_HOST names' '*pf-mysqlX*) echo "AZ_MYSQL_HOST names'
R=$T/m-az2; mkroot "$R" "$here"; az_creds "$R" x pf-mysql-2.mysql.database.azure.com; prerun "$R" "$T/m/az2.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
ok "MUTANT the pf-mysql refusal removed: a pf-mysql-2 host gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/az4.sh" '      azure) az_admin_check || bad=1' '      azure) :'
R=$T/m-az4; mkroot "$R" "$here"; az_creds "$R"; sed -i.bak "/^AZ_MYSQL_ADMIN_PASSWORD=/d" "$R/creds.env"; prerun "$R" "$T/m/az4.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
ok "MUTANT the triple check removed: a box with no admin password gets through (AZ7 can go red)" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/az5.sh" ';; *) ! az_box || { echo "creds.env key $k: with' ';; *) true || { echo "creds.env key $k: with'
R=$T/m-az5; mkroot "$R" "$here"; az_creds "$R"; echo "MYSQL_USER_WP=wpusr12345" >> "$R/creds.env"; prerun "$R" "$T/m/az5.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure
ok "MUTANT the legacy-key refusal removed: a lead-made MYSQL_USER_WP gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/az6.sh" 'az_box || { echo "creds.env key $k is for MYSQL_PROVIDER=azure on a MySQL tier only: refused"; bad=1; } ;;' ': ;;'
R=$T/m-az6; mkroot "$R" "$here"; mysql_creds "$R"; az_creds "$R"; prerun "$R" "$T/m/az6.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded
ok "MUTANT the Azure-key-on-planetscale refusal removed: the triple on a planetscale box gets through" "$(wentOn "$R")"
R=$T/pv-az; mkroot "$R" "$here"; mysql_creds "$R"
envcheck_az() { ( MYSQL_PROVIDER=azure; ROOT=$2; eval "$(fn "$1" cred)"; eval "$(fn "$1" mysql_pw)"; eval "$(fn "$1" mysql_env)"; mysql_env WP; printf '%s|%s' "$HYPERDRIVE_PROVIDER" "${HYPERDRIVE_SQL_MODE:-unset}" ); }
ok "AZ11: mysql_env exports HYPERDRIVE_PROVIDER=azure for MYSQL_PROVIDER=azure and sets no sql mode" "$([ "$(envcheck_az "$here/box-job.sh" "$R")" = "azure|unset" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/az3.sh" '  export HYPERDRIVE_PROVIDER=${MYSQL_PROVIDER:-planetscale}' '  export HYPERDRIVE_PROVIDER=planetscale'
ok "MUTANT mysql_env hardcodes planetscale again: the azure assertion goes red" "$([ "$(envcheck_az "$T/m/az3.sh" "$R")" != "azure|unset" ] && echo 0 || echo 1)"
A=$T/az-add; TEST_MP=azure addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
ok "AZ12: approach A deploys with HYPERDRIVE_PROVIDER=azure in the deploy subshell when MYSQL_PROVIDER=azure" "$(grep -q 'media=1 provider=azure sqlmode=unset' "$A/deploys" && echo 0 || echo 1)"
A=$T/m-az-add; TEST_MP=azure addrun "$T/m/az3.sh" "$A" approach-a "$GOODG" 200
ok "MUTANT the hardcode: the deploy subshell sees planetscale, so AZ12 goes red" "$(grep -q 'provider=azure' "$A/deploys" && echo 1 || echo 0)"
ok "AZ13: conditions.txt names the provider and the versions cache expectation (source check of the conditions function)" "$(fn "$here/box-job.sh" conditions | grep -q 'HYPERDRIVE_PROVIDER=\$MYSQL_PROVIDER, object-cache versions cache expected' && echo 0 || echo 1)"

echo "-- stack_env and the site map guard (read before any site is added; the production site map is refused BY ID)"
sgrun() {  # sgrun <root> <script> <kv id or ->: the real stack_env + sitemap_guard; the stub lib.sh answers tfr shared output from <root>/tfvals/kv_namespace_id
  local r=$1 sc=$2 kv=$3
  mkroot "$r" "$here"; [ "$kv" = - ] || printf %s "$kv" > "$r/tfvals/kv_namespace_id"
  { for f in cred acct_check stack_env sitemap_guard; do fn "$sc" $f; done; } > "$r/sg.src"
  cat > "$r/body.sh" <<'EOT'
ROOT=$BOX_ROOT; PFD=$BOX_ROOT/pf; CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788; PROD_ACCOUNT=fabcb25d9c7eb087110ec474a03e50d2; TEST_ACCOUNT_PREFIXES="32ce15b8 b7fc7545"; PROD_SITEMAP_PREFIX=6b50a17e; NAMESPACE=cf1209-wfp; STACK_SITEMAP=""
export WFP_ZONE_ID=zzz WFP_SAAS_ZONE_ID=yyy WFP_CUSTOM_DOMAIN=1
log() { echo "$*" >> "$BOX_ROOT/sg.log"; }
. "$BOX_ROOT/sg.src"
sitemap_guard; echo $? > "$BOX_ROOT/src"
EOT
  ( cd "$r" && env BOX_ROOT="$r" bash "$r/body.sh" > "$r/box.log" 2>&1 )
}
PRODKV=6b50a17e0123456789abcdef01234567; TESTKV=9d3c41aa0123456789abcdef01234567
R=$T/sg-prod; sgrun "$R" "$here/box-job.sh" $PRODKV
ok "the site map whose id starts 6b50a17e (the production one) is REFUSED: rc 1 and the log says PRODUCTION" "$([ "$(cat "$R/src")" = 1 ] && grep -q 'PRODUCTION one' "$R/sg.log" && echo 0 || echo 1)"
R=$T/sg-ok; sgrun "$R" "$here/box-job.sh" $TESTKV
ok "positive control: another site map id is accepted: rc 0, and the log shows its first 8 characters only" "$([ "$(cat "$R/src")" = 0 ] && grep -q '9d3c41aa\.\.\. is not the production one' "$R/sg.log" && ! grep -q "$TESTKV" "$R/sg.log" && echo 0 || echo 1)"
R=$T/sg-none; sgrun "$R" "$here/box-job.sh" -
ok "no readable site map (no shared pieces on this account): REFUSED, fail closed" "$([ "$(cat "$R/src")" = 1 ] && grep -q 'could not be read' "$R/sg.log" && echo 0 || echo 1)"
R=$T/sg-junk; sgrun "$R" "$here/box-job.sh" 'not-an-id'
ok "an answer that is not a 32-hex id is REFUSED" "$([ "$(cat "$R/src")" = 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sg1.sh" 'case $id in "$PROD_SITEMAP_PREFIX"*)' 'case $id in "NOPE_x"*)'
R=$T/m-sg1x; sgrun "$R" "$T/m/sg1.sh" $PRODKV
ok "MUTANT with the early prefix check removed, the shared harness guard (#2067) still refuses the production site map: two layers" "$([ "$(cat "$R/src")" = 1 ] && echo 0 || echo 1)"
mutate "$T/m/sg1.sh" "$T/m/sg1b.sh" '{ . "$PFD/tests/prod-guard.sh" && pg_check_sitemap "$id"; }' 'true'
R=$T/m-sg1; sgrun "$R" "$T/m/sg1b.sh" $PRODKV
ok "MUTANT the production site map prefix check removed: the production site map is accepted" "$([ "$(cat "$R/src")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sg2.sh" '[[ $id =~ ^[0-9a-f]{32}$ ]] ||' 'true ||'
R=$T/m-sg2x; sgrun "$R" "$T/m/sg2.sh" -
ok "MUTANT with the early id-was-read check removed, the shared guard (#2067) still refuses an unreadable site map: two layers" "$([ "$(cat "$R/src")" = 1 ] && echo 0 || echo 1)"
mutate "$T/m/sg2.sh" "$T/m/sg2b.sh" '{ . "$PFD/tests/prod-guard.sh" && pg_check_sitemap "$id"; }' 'true'
R=$T/m-sg2; sgrun "$R" "$T/m/sg2b.sh" -
ok "MUTANT the id-was-read check removed: an unreadable site map is accepted" "$([ "$(cat "$R/src")" = 0 ] && echo 0 || echo 1)"
sg_order() { awk '/^stack_env \|\| /{a=NR} /sitemap_guard \|\| exit 23/{b=NR} /^wp_arm_run$/{c=NR} /^bash \$C\/vps-run.sh install wp/{d=NR} END{exit !(a&&b&&c&&d&&a<b&&b<d&&d<c)}' "$1"; }
ok "the guard runs after stack_env and BEFORE the first install and the first site add (line order)" "$(sg_order "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/sg3.sh" 'if ! standalone; then sitemap_guard || exit 23; fi' ':'
ok "MUTANT the guard call removed: the order assertion goes red" "$(sg_order "$T/m/sg3.sh" && echo 1 || echo 0)"
senv() {  # senv <script> <root>: stack_env in a subshell with a stale production environment; prints rc|ACCOUNT_ID|WFP_ZONE_ID|WFP_SAAS_ZONE_ID|WFP_CUSTOM_DOMAIN|WFP_STATE|names
  ( ROOT=$2; PFD=$2/pf; CLOUDFLARE_ACCOUNT_ID=$3; PROD_ACCOUNT=fabcb25d9c7eb087110ec474a03e50d2; NAMESPACE=cf1209-wfp; SITEMAP_TITLE=cf1209-wfp-sites; OUTBOUND_NAME=cf1209-wfp-outbound; STATE_BUCKET_NAME=cf1209-tfstate
    export WFP_ZONE_ID=zzz WFP_SAAS_ZONE_ID=yyy WFP_CUSTOM_DOMAIN=1 ACCOUNT_ID=$PRODACCT
    TEST_ACCOUNT_PREFIXES="32ce15b8 b7fc7545"; eval "$(fn "$1" cred)"; eval "$(fn "$1" acct_check)"; eval "$(fn "$1" stack_env)"; stack_env >/dev/null; rc=$?
    printf '%s|%s|%s|%s|%s|%s|%s' "$rc" "${ACCOUNT_ID:-}" "${WFP_ZONE_ID:-}" "${WFP_SAAS_ZONE_ID:-}" "${WFP_CUSTOM_DOMAIN:-}" "${WFP_STATE:-}" "${NAMESPACE:-} ${WFP_OUTBOUND:-} ${WFP_SITEMAP_TITLE:-} ${WFP_STATE_BUCKET:-}" ) 2>/dev/null
}
R=$T/se; mkroot "$R" "$here"
ok "stack_env: the test account replaces a stale production ACCOUNT_ID, the zone, SaaS and custom-domain variables are gone, the stack names reach deploy/wfp as WFP_*" "$([ "$(senv "$here/box-job.sh" "$R" 32ce15b8c0ffee001122334455667788)" = "0|32ce15b8c0ffee001122334455667788||||r2|cf1209-wfp cf1209-wfp-outbound cf1209-wfp-sites cf1209-tfstate" ] && echo 0 || echo 1)"
ok "stack_env: the production account is refused (rc 64), so a remove can never run there either" "$([ "$(senv "$here/box-job.sh" "$R" $PRODACCT | cut -d'|' -f1)" = 64 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/se1.sh" '  unset WFP_ZONE_ID WFP_SUBDOMAIN WFP_SAAS_ZONE_ID WFP_SAAS_FALLBACK WFP_CUSTOM_DOMAIN' '  :'
ok "MUTANT the zone variables are not unset: a stale WFP_ZONE_ID survives into deploy/wfp" "$([ "$(senv "$T/m/se1.sh" "$R" 32ce15b8c0ffee001122334455667788 | cut -d'|' -f3)" = zzz ] && echo 0 || echo 1)"
mutate "$T/m/a1w.sh" "$T/m/se2.sh" 'm=$(acct_check "$a") || { echo "stack_env: $m"; return 64; }' ':'
ok "MUTANT stack_env with the early check removed: the shared harness guard (tests/prod-guard.sh, #2067) still refuses the production account (rc 64): two layers" "$([ "$(senv "$T/m/se2.sh" "$R" $PRODACCT | cut -d'|' -f1)" = 64 ] && echo 0 || echo 1)"
mutate "$T/m/se2.sh" "$T/m/se2b.sh" '  { . "$PFD/tests/prod-guard.sh" && pg_check_account "$a"; } || { echo "stack_env: the shared harness guard refused the account (or is not in the clone)"; return 64; }' '  :'
ok "MUTANT stack_env calls neither the early check nor the shared guard: the production account gets rc 0" "$([ "$(senv "$T/m/se2b.sh" "$R" $PRODACCT | cut -d'|' -f1)" = 0 ] && echo 0 || echo 1)"

echo "-- kind a loads the sample store itself through the mysql client (#1478); the password reaches that subshell only"
lsrun() {  # lsrun <root> <script> <kind>: the real load_sample with the loader stubbed; the stub lib.sh resets ROOT as the real one does
  local r=$1 sc=$2 kind=$3
  mkroot "$r" "$here"; mysql_creds "$r"
  cat > "$r/pf/tests/fixtures/load-sample-store.sh" <<'EOT'
#!/bin/bash
echo "pw=${MYSQL_PASSWORD:+SET} db=${MYSQL_DATABASE:-} provider=${HYPERDRIVE_PROVIDER:-} host=${MYSQL_HOST:-} site=$1" > "$BOX_ROOT/loader.env"
EOT
  chmod +x "$r/pf/tests/fixtures/load-sample-store.sh"
  { for f in cred mysql_pw mysql_env mysql_tier acct_check stack_env log jobfail load_sample; do fn "$sc" $f; done; } > "$r/ls.src"
  cat > "$r/body.sh" <<'EOT'
ROOT=$BOX_ROOT; PFD=$BOX_ROOT/pf; O=$BOX_ROOT/stage; SITE_KIND=$KIND; SAMPLE_STATUS=""; PROD_ACCOUNT=fabcb25d9c7eb087110ec474a03e50d2; TEST_ACCOUNT_PREFIXES="32ce15b8 b7fc7545"; CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788
. "$BOX_ROOT/ls.src"
log() { :; }
load_sample bl1203d; echo $? > "$BOX_ROOT/lrc"; echo "$SAMPLE_STATUS" > "$BOX_ROOT/lstatus"; env | cut -d= -f1 | grep -c '^MYSQL_PASSWORD' > "$BOX_ROOT/jobpw"
EOT
  ( cd "$r" && env BOX_ROOT="$r" KIND=$kind bash "$r/body.sh" > "$r/box.log" 2>&1 )
}
R=$T/ls-a; lsrun "$R" "$here/box-job.sh" a
ok "kind a: the loader got the site's login (password, database, provider, host) and loaded bl1203d, and the status names the mysql client" "$([ "$(cat "$R/lrc")" = 0 ] && grep -q 'pw=SET db=bl1203d provider=planetscale host=us-east.connect.psdb.cloud site=bl1203d' "$R/loader.env" && grep -q 'through the mysql client, kind a' "$R/lstatus" && echo 0 || echo 1)"
ok "kind a: no MYSQL_PASSWORD name is in the job env after the load (MUST 7)" "$([ "$(cat "$R/jobpw")" = 0 ] && echo 0 || echo 1)"
R=$T/ls-b; lsrun "$R" "$here/box-job.sh" b-dosql
ok "positive control, b-dosql: the loader gets no database login and no provider" "$([ "$(cat "$R/lrc")" = 0 ] && grep -q 'pw= db= provider= host= site=bl1203d' "$R/loader.env" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ls0.sh" '( if mysql_tier; then mysql_env STORE; fi' '( if false; then mysql_env STORE; fi'
mutate "$T/m/ls0.sh" "$T/m/ls1.sh" 'unset SITE_ORIGIN; fi && SAMPLE_STORE=$sample' 'unset SITE_ORIGIN; fi && if [ "$SITE_KIND" = a ]; then mysql_env STORE; fi && SAMPLE_STORE=$sample'
R=$T/m-ls; lsrun "$R" "$T/m/ls1.sh" a
ok "MUTANT mysql_env runs after lib.sh (which resets ROOT): the loader gets no password (the test can go red)" "$(grep -q 'pw=SET' "$R/loader.env" && echo 1 || echo 0)"

for pair in WP:wp WC:wc WCAPI:wc-api; do
  tag=${pair%:*}; arm=${pair#*:}
  R=$T/expected-db-$tag; mkroot "$R" "$here"; mysql_creds "$R"
  prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS="$arm" "EXPECT_DB_$tag=bl1203other"
  ok "EXPECT_DB_$tag refuses the wrong database before work starts" "$(refused "$R" && grep -Fq "EXPECT_DB_$tag does not match MYSQL_DATABASE_$tag" "$R/out/STOP.txt" && echo 0 || echo 1)"
done
R=$T/expected-db-match; mkroot "$R" "$here"; mysql_creds "$R"
prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=wp EXPECT_DB_WP=bl1203a
ok "a matching expected database reaches apt-get" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/expected-db.sh" 'if [ -n "${!expected:-}" ] && [ "$d" != "${!expected}" ]; then' 'if false; then'
R=$T/expected-db-mutant; mkroot "$R" "$here"; mysql_creds "$R"
prerun "$R" "$T/m/expected-db.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=wp EXPECT_DB_WP=bl1203other
ok "MUTANT a mismatched database reaches apt-get when the guard is removed" "$(wentOn "$R")"

echo "-- rc1212 (#2232): ARM_SECS is a bounded job input, and the token budget counts only the suite arms named"
for v in 1800 14400 36000; do
  R=$T/p-arms-$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARM_SECS=$v
  ok "ARM_SECS=$v passes the preflight (reaches apt-get)" "$(wentOn "$R")"
done
for v in 1799 36001 0 01800 abc "1800;x" armSecsFixture2232 ""; do
  R=$T/p-arms-bad-x$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARM_SECS="$v"
  [ -z "$v" ] && { ok "ARM_SECS set empty takes the default 36000 and passes the preflight" "$(wentOn "$R")"; continue; }
  ok "ARM_SECS=$v is refused before any API call and STOP.txt names the variable only" "$(refused "$R" && grep -Fq 'ARM_SECS must be a whole number' "$R/out/STOP.txt" && ! grep -Fq 'armSecsFixture2232' "$R/out/STOP.txt" && echo 0 || echo 1)"
done
echo "-- #3376: MODE is a bounded job input (canary or round); empty takes the default round"
for v in canary round ""; do
  R=$T/p-mode-x$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded MODE="$v"
  ok "MODE=$v passes the preflight (reaches apt-get)" "$(wentOn "$R")"
done
for v in soak Canary "canary;x" modeFixture3376; do
  R=$T/p-mode-bad-x$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded MODE="$v"
  ok "MODE=$v is refused before any API call and STOP.txt names the variable only" "$(refused "$R" && grep -Fq 'MODE must be canary or round' "$R/out/STOP.txt" && ! grep -Fq 'modeFixture3376' "$R/out/STOP.txt" && echo 0 || echo 1)"
done
budget_of() { ( ARMS=$1; ARM_SECS=$2; eval "$(grep -E '^FINAL_SECS=|^REPEAT_SECS=|^NSUITE=0; XTRA=0; for a in|^BUDGET=\$\(\(NSUITE' "$here/box-job.sh")"; echo "$BUDGET" ); }
ok "budget: serial wp wc wc-api at ARM_SECS=14400 is 73620 s (with the margin it fits a 24 h token)" "$([ "$(budget_of 'serial wp wc wc-api' 14400)" = 73620 ] && echo 0 || echo 1)"
ok "budget: the default three arms at 36000 is 136620 s" "$([ "$(budget_of 'wp wc wc-api' 36000)" = 136620 ] && echo 0 || echo 1)"
ok "budget: wp alone at 36000 is 51540 s" "$([ "$(budget_of 'wp' 36000)" = 51540 ] && echo 0 || echo 1)"
ok "budget: serial cache wp at ARM_SECS=1800 is 21840 s" "$([ "$(budget_of 'serial cache wp' 1800)" = 21840 ] && echo 0 || echo 1)"
ok "the job hands \$BUDGET itself to token-expiry.py (structural, ernst #2450 MUST 1)" "$(grep -Fq 'token-expiry.py" --budget "$BUDGET"' "$here/box-job.sh" && echo 0 || echo 1)"
ok "the suite arm timeout is ARM_SECS (structural)" "$(grep -Fq '"$ARM_SECS" bash $C/vps-run.sh run' "$here/box-job.sh" && echo 0 || echo 1)"
# ca1216 #3024: the cap must let Playwright write its report. Run the REAL runarm time-cap line against a stand-in run script that
# flushes report.json on INT and dies silently on TERM (what Playwright does, measured with 1.65.1). On TERM there is no report, a cut
# arm has no stats, and the round reads the cut as a defect.
capline=$(grep -F 'bash $C/vps-run.sh run $suite' "$here/box-job.sh" | head -1)
cap_run() {  # cap_run <box-job.sh line>: the line run as the job runs it (a foreground child chain: timeout, vps-run.sh, the suite), ARM_SECS=1; prints the exit code, then whether the report exists
  local d=$T/cap; rm -rf "$d"; mkdir -p "$d/run" "$d/o"
  cat > "$d/child.sh" <<'EOT'
#!/bin/bash
trap 'echo partial > "$1/run/report.json"; exit 130' INT
sleep 30 & wait $!
EOT
  cat > "$d/vps-run.sh" <<'EOT'
#!/bin/bash
bash "$(dirname "$0")/child.sh" "$(dirname "$0")"
EOT
  ( C=$d; O=$d/o; label=wp; suite=wp; W=$d/w; R=$d/run; arm_tier=WfP; ARM_SECS=1; RECORDING=on; eval "$1" ); echo "$?"; [ -s "$d/run/report.json" ] && echo report || echo noreport
}
capout=$(cap_run "$capline")
ok "the time cap has no --kill-after (uutils timeout sends KILL at once with it: rc 137, no report; measured on the Ubuntu 26.04 runner)" "$(case "$capline" in *kill-after*|*" -k "*) echo 1;; *) echo 0;; esac)"
ok "the time cap: the arm is cut with exit 124 and its report is written (INT flushes it)" "$([ "$(echo "$capout" | sed -n 1p)" = 124 ] && [ "$(echo "$capout" | sed -n 2p)" = report ] && echo 0 || echo 1)"
ok "MUTANT the cap sends TERM (timeout's default): no report, the control for the line above" "$(m=$(cap_run "$(echo "$capline" | sed 's/ --signal=INT//')"); [ "$(echo "$m" | sed -n 2p)" = noreport ] && echo 0 || echo 1)"

echo "-- pq1210 (#2101): DB_CLOCK_TICK and the serial arm, approach-a only; refused before any API call"
for v in on off; do
  R=$T/p-dct-$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded DB_CLOCK_TICK=$v
  ok "DB_CLOCK_TICK=$v on approach-a passes the preflight (reaches apt-get)" "$(wentOn "$R")"
done
dct_safe_stop() {
  grep -Fq 'DB_CLOCK_TICK must be unset, on or off: refused' "$1/out/STOP.txt" &&
    ! grep -Fq 'dctFixtureValue2106' "$1/out/STOP.txt"
}
for v in ON yes 1 "on;x" dctFixtureValue2106; do
  R=$T/p-dct-bad-$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded DB_CLOCK_TICK="$v"
  ok "invalid DB_CLOCK_TICK is refused before API calls and STOP.txt names the variable only" "$(refused "$R" && dct_safe_stop "$R" && echo 0 || echo 1)"
done
mutate "$here/box-job.sh" "$T/m/dct-echo.sh" 'echo "DB_CLOCK_TICK must be unset, on or off: refused"' 'echo "DB_CLOCK_TICK must be unset, on or off: refused [$DB_CLOCK_TICK]"'
R=$T/m-dct-echo; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/dct-echo.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded DB_CLOCK_TICK=dctFixtureValue2106
ok "MUTANT a refusal that echoes the value fails the STOP.txt check" "$(refused "$R" && grep -Fq dctFixtureValue2106 "$R/out/STOP.txt" && ! dct_safe_stop "$R" && echo 0 || echo 1)"
R=$T/p-dct-a; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded DB_CLOCK_TICK=on
ok "DB_CLOCK_TICK=on on kind a is refused (approach-a only)" "$(refused "$R" && grep -q 'DB_CLOCK_TICK is for tier approach-a only' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-dct-b; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh" SITE_KIND=b-dosql DB_CLOCK_TICK=off
ok "DB_CLOCK_TICK=off on b-dosql is refused (approach-a only)" "$(refused "$R" && grep -q 'DB_CLOCK_TICK is for tier approach-a only' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/dct1.sh" '  case $DB_CLOCK_TICK in ""|on|off) ;; *) echo "DB_CLOCK_TICK must be unset, on or off: refused"; bad=1;; esac' ':'
R=$T/m-dct1; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/dct1.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded DB_CLOCK_TICK=maybe
ok "MUTANT the value check removed: DB_CLOCK_TICK=maybe gets through (the test can go red)" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/dct2.sh" '  [ -z "$DB_CLOCK_TICK" ] || [ "$SITE_KIND" = approach-a ] || { echo "DB_CLOCK_TICK is for tier approach-a only: refused"; bad=1; }' ':'
R=$T/m-dct2; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/dct2.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded DB_CLOCK_TICK=on
ok "MUTANT the tier check removed: DB_CLOCK_TICK=on on kind a gets through" "$(wentOn "$R")"

R=$T/p-ser; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=serial
ok "ARMS=serial on approach-a with WP_STORE=preloaded passes the preflight and logs its arms" "$([ "$(cat "$R/rc")" = 10 ] && grep -q 'tier approach-a, PF_TIER=Hyperdrive, arms: serial' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/p-ser-wp; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS="serial wp"
ok "ARMS=serial wp passes (the wp database and login are read once, not flagged as used twice)" "$(wentOn "$R")"
R=$T/p-ser-np; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a ARMS=serial
ok "ARMS=serial without WP_STORE=preloaded is refused" "$(refused "$R" && grep -q 'ARMS names serial: it runs on the preloaded sample store' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-ser-a; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded ARMS=serial
ok "ARMS=serial on kind a is refused (approach-a only)" "$(refused "$R" && grep -q 'ARMS names serial: it is for tier approach-a only' "$R/out/STOP.txt" && echo 0 || echo 1)"
for n in 0 51 abc 5.5 "" 100; do
  R=$T/p-ser-r-$n; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=serial SERIAL_ROUNDS="$n"
  case "$n" in "") exp=ok;; *) exp=refused;; esac   # empty falls back to the default of 10
  if [ $exp = ok ]; then ok "SERIAL_ROUNDS empty falls back to 10 and passes" "$(wentOn "$R")"
  else ok "SERIAL_ROUNDS=$n is refused: exit 19, no API call" "$(refused "$R" && grep -q 'SERIAL_ROUNDS must be a whole number from 1 to 50' "$R/out/STOP.txt" && echo 0 || echo 1)"; fi
done
for n in 1 50; do
  R=$T/p-ser-ok-$n; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=serial SERIAL_ROUNDS=$n
  ok "SERIAL_ROUNDS=$n (the bounds) passes" "$(wentOn "$R")"
done
mutate "$here/box-job.sh" "$T/m/ser1.sh" '    [ "$WP_STORE" = preloaded ] || { echo "ARMS names serial: it runs on the preloaded sample store (the store site, never the clean wp site), so WP_STORE must be preloaded: refused"; bad=1; } ;; esac' '    : ;; esac'
mutate "$T/m/ser1.sh" "$T/m/ser1b.sh" '[ "$WP_STORE" != preloaded ] && store_needed; then echo' '[ "$WP_STORE" != preloaded ] && false; then echo'   # the approach-a loader rule also refuses; both go
R=$T/m-ser1; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/ser1b.sh" $MYSITES SITE_KIND=approach-a ARMS=serial
ok "MUTANT the WP_STORE condition of serial removed: it gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/ser2.sh" '    [ "$SITE_KIND" = approach-a ] || { echo "ARMS names serial: it is for tier approach-a only: refused"; bad=1; }' ':'
R=$T/m-ser2; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/ser2.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded ARMS=serial
ok "MUTANT the tier condition of serial removed: kind a gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/ser3.sh" '{ [[ $SERIAL_ROUNDS =~ ^[0-9]{1,2}$ ]] && [ "$SERIAL_ROUNDS" -ge 1 ] && [ "$SERIAL_ROUNDS" -le 50 ]; } ||' 'true ||'
R=$T/m-ser3; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/ser3.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=serial SERIAL_ROUNDS=51
ok "MUTANT the rounds bound removed: 51 gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/ser4.sh" 'serial) echo STORE;;' 'serial) echo WP;;'
R=$T/m-ser4; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/ser4.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS="serial wp"
ok "MUTANT serial always adds the WP tag: ARMS=serial wp is refused as a database used twice (the dedupe test can go red)" "$(refused "$R" && grep -q 'used twice' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ser5.sh" 'serial) echo STORE;;' 'serial) ;;'
R=$T/m-ser5; mkroot "$R" "$here"; mysql_creds "$R"; sed -i.bak '/MYSQL_PASSWORD_STORE/d' "$R/creds.env"; prerun "$R" "$T/m/ser5.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=serial
ok "MUTANT serial needs no store login: ARMS=serial with no store password gets through (the need-the-store-login test can go red)" "$(wentOn "$R")"
R=$T/p-ser-nopw; mkroot "$R" "$here"; mysql_creds "$R"; sed -i.bak '/MYSQL_PASSWORD_STORE/d' "$R/creds.env"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=serial
ok "ARMS=serial with no STORE database password is refused (the serial arm runs on the store site login, pagefeather#3512)" "$(refused "$R" && grep -q 'MYSQL_PASSWORD_STORE' "$R/out/STOP.txt" && echo 0 || echo 1)"

echo "-- pq1210 (#2101): DB_CLOCK_TICK reaches deploy.sh; the serial arm runs before the wp arm; the CSV and the windows ship"
A=$T/dct-def; addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
ok "DB_CLOCK_TICK unset: deploy.sh sees it unset, for both sites" "$([ "$(grep -c '^dbclock=unset$' "$A/dbclock")" = 2 ] && echo 0 || echo 1)"
for v in on off; do
  A=$T/dct-$v; TEST_DCT=$v addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
  ok "DB_CLOCK_TICK=$v: deploy.sh gets DB_CLOCK_TICK=$v as an env var, for both sites" "$([ "$(grep -c "^dbclock=$v\$" "$A/dbclock")" = 2 ] && echo 0 || echo 1)"
done
mutate "$here/box-job.sh" "$T/m/dct3.sh" '    [ -z "${DB_CLOCK_TICK:-}" ] || export DB_CLOCK_TICK   # pq1210' '    :   # pq1210'
A=$T/m-dct3; TEST_DCT=on addrun "$T/m/dct3.sh" "$A" approach-a "$GOODG" 200
ok "MUTANT the export removed: deploy.sh does not see DB_CLOCK_TICK=on (the pass-through test can go red)" "$(grep -q '^dbclock=on$' "$A/dbclock" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/dct4.sh" 'want_arm "$arm" || { [ "$arm" = wp ] && { want_arm import || want_arm upgrade; }; } ||' 'want_arm "$arm" ||'
A=$T/m-dct4; addrun "$T/m/dct4.sh" "$A" approach-a "$GOODG" 200
ok "MUTANT (control) the wp site add with ARMS wp is unchanged by the import and upgrade clause" "$([ "$(cat "$A/rc1")" = 0 ] && echo 0 || echo 1)"


serrun() {  # serrun <root> <pyrc> <csv 1|0> [script]: the real serial_arm_run (extracted), python3 stubbed (records argv, whether ADMIN_PASSWORD was set), then job_verdict with ARMS=serial
  local r=$1
  fn "${4:-$here/box-job.sh}" serial_arm_run > "$r/serarm.src"
  cat > "$r/body.sh" <<EOT
. "\$BOX_ROOT/serarm.src"
ADDED=""; ARMS="serial"; SUB=s; SERIAL_ROUNDS=3; SITE_STORE=bl1203d; SITE_KIND=approach-a
site_secrets() { APW=PWplanted99xyz; STOK=x; addval "\$APW"; }
tmo() { shift; "\$@"; }
python3() {
  printf '%s\n' "\$*" > "\$BOX_ROOT/py.argv"; echo "pwset=\${ADMIN_PASSWORD:+yes} b=\$B" > "\$BOX_ROOT/py.env"
  [ $3 = 1 ] && { out=""; while [ \$# -gt 0 ]; do [ "\$1" = --out ] && out=\$2; shift; done; printf 'round,step,method,path,status,wall_ms\n1,dashboard,GET,/wp-admin/,200,12.3\n' > "\$out"; }
  return $2
}
STORE_CTX=1; serial_arm_run; STORE_CTX=""
unset -f python3
job_verdict
EOT
}
R=$T/sr-ok; mkroot "$R" "$here"; mysql_creds "$R"; serrun "$R" 0 1; run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "serial_arm_run: the driver is called with --rounds 3 and --out <stage>/serial.csv.txt, python3 -I, and the password is NOT in argv" "$(grep -q -- '-I tests/conformance/serial-flow.py --rounds 3 --out .*/stage/serial.csv.txt' "$R/py.argv" && ! grep -q PWplanted99xyz "$R/py.argv" && echo 0 || echo 1)"
ok "serial_arm_run: the password reached the driver by its environment, with the site origin in B" "$(grep -q '^pwset=yes b=https://bl1203d.s.workers.dev$' "$R/py.env" && echo 0 || echo 1)"
ok "a clean serial arm ends rc 0 and serial.csv.txt SHIPS (the output allowlist takes it)" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/serial.csv.txt" ] && echo 0 || echo 1)"
ok "the serial arm creates no unused scratch directory" "$([ ! -e "$R/serial-run" ] && echo 0 || echo 1)"
ok "the serial window (start and end, UTC) is in the job log and in conditions.txt with the rounds" "$(grep -q 'arm serial window start 20' "$R/out/job.log" && grep -q 'arm serial_exit:0 window end 20' "$R/out/job.log" && grep -Eq '^arm serial: rounds=3 window 20[0-9T:Z-]+ \.\. 20[0-9T:Z-]+ \(UTC' "$R/out/conditions.txt" && echo 0 || echo 1)"
serial_password_clean() {
  grep -Fxq PWplanted99xyz "$1/vals.extra" && [ -s "$1/out/job.log" ] &&
    ! grep -Fq PWplanted99xyz "$1/job.raw" && ! grep -rFq PWplanted99xyz "$1/out"
}
serial_password_clean "$R"; ok "the serial password is registered and absent from the raw job log and shipped files" "$?"
mutate "$here/box-job.sh" "$T/m/ser-password.sh" '  SERIAL_WIN_START=$(date -u +%FT%TZ); log "arm serial window start' '  log "serial test canary $APW"
  SERIAL_WIN_START=$(date -u +%FT%TZ); log "arm serial window start'
R=$T/m-sr-password; mkroot "$R" "$here"; mysql_creds "$R"; serrun "$R" 0 1 "$T/m/ser-password.sh"; run "$R" "$T/m/ser-password.sh" SITE_KIND=approach-a
ok "MUTANT the raw serial log contains the password, which is still masked before shipping" "$(grep -Fq 'serial test canary PWplanted99xyz' "$R/job.raw" && grep -Fq 'serial test canary ***' "$R/out/job.log" && ! serial_password_clean "$R" && echo 0 || echo 1)"
R=$T/sr-fail; mkroot "$R" "$here"; mysql_creds "$R"; serrun "$R" 1 1; run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "a failing driver (exit 1) fails the job: rc 26, conditions.txt names it" "$([ "$(cat "$R/rc")" = 26 ] && grep -q 'arm serial exit 1' "$R/out/conditions.txt" && echo 0 || echo 1)"
R=$T/sr-nocsv; mkroot "$R" "$here"; mysql_creds "$R"; serrun "$R" 0 0; run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "a driver that exits 0 and wrote no CSV fails the job: rc 26" "$([ "$(cat "$R/rc")" = 26 ] && grep -q 'arm serial: no serial.csv' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ser9.sh" '    jobfail "arm serial exit $rc${why:+: $why}"' '    :'
R=$T/m-sr-fail; mkroot "$R" "$here"; mysql_creds "$R"; serrun "$R" 1 1 "$T/m/ser9.sh"; run "$R" "$T/m/ser9.sh" SITE_KIND=approach-a
ok "MUTANT a failed driver is not a failure: rc 0 (the test can go red)" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ser10.sh" '  ! want_arm serial || [ -s "$O/serial.csv.txt" ] || jobfail "arm serial: no serial.csv"' ':'
mutate "$T/m/ser10.sh" "$T/m/ser11.sh" '  [ -s "$O/serial.csv.txt" ] || jobfail "arm serial: no serial.csv"
  return $rc' '  return $rc'
R=$T/m-sr-nocsv; mkroot "$R" "$here"; mysql_creds "$R"; serrun "$R" 0 0 "$T/m/ser11.sh"; run "$R" "$T/m/ser11.sh" SITE_KIND=approach-a
ok "MUTANT neither CSV check: a serial arm with no CSV ends rc 0" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ser12.sh" '--out "$O/serial.csv.txt"' '--out "$O/serial.csv"'
R=$T/m-sr-ext; mkroot "$R" "$here"; mysql_creds "$R"; serrun "$R" 0 1 "$T/m/ser12.sh"; run "$R" "$T/m/ser12.sh" SITE_KIND=approach-a
ok "MUTANT the CSV named serial.csv: the output allowlist DROPS it (why it ships as serial.csv.txt)" "$([ ! -e "$R/out/serial.csv" ] && [ ! -e "$R/out/serial.csv.txt" ] && echo 0 || echo 1)"
# ---- #3164, canary cqtwl5 (2026-12-20), now per site (pagefeather#3512): the stop after serial and cache in store_site_arms; the serial reason line reaches the job log and the jobfail text ----
swrun() {  # swrun <root> <mode> <serial rc> <cache rc> [script]: the real wp_site_arms, serial_arm_run, serial_reason, with python3 and the wp and cache arms stubbed; markers: wp.ran, cache.ran, next.ran
  local r=$1 script=${5:-$here/box-job.sh}
  { for f in serial_arm_run serial_reason store_site_arms store_stop jobfail store_verdict job_verdict; do fn "$script" $f; done; } > "$r/swarm.src"
  cat > "$r/body.sh" <<EOT
. "\$BOX_ROOT/swarm.src"
ADDED=""; ARMS="serial cache"; SUB=s; SERIAL_ROUNDS=3; SITE_STORE=bl1203d; SITE_KIND=approach-a; MODE=$2; STORE_CTX=""
site_secrets() { APW=PWplanted99xyz; STOK=x; addval "\$APW"; }
tmo() { shift; "\$@"; }
store_db_update() { :; }
python3() {
  case "\$*" in *serial-flow.py*) ;; *) command python3 "\$@"; return;; esac
  out=""; while [ \$# -gt 0 ]; do [ "\$1" = --out ] && out=\$2; shift; done
  [ -z "\$out" ] || printf 'round,step,method,path,status,wall_ms\n0,login,POST,/wp-login.php,302,1.0\n' > "\$out"
  [ $3 = 0 ] || printf 'warn\nserial-flow: FAILED: old line\nserial-flow: FAILED: round 1 step dashboard: HTTP 500, expected 200 @x #3 \`y\`; ::z\nnot serial-flow: FAILED: ignored line\n' >&2
  return $3
}
cache_arm_run() { echo ran > "\$BOX_ROOT/cache.ran"; echo log > "\$O/cache-check.log.txt"; echo x > "\$O/oc-evidence.json"; [ $4 = 0 ] || jobfail "arm cache exit $4"; return $4; }
STORE_CTX=1; store_site_arms; STORE_CTX=""
echo ran > "\$BOX_ROOT/next.ran"
job_verdict
EOT
}
sw() { local R=$1; shift; mkroot "$R" "$here"; mysql_creds "$R"; swrun "$R" "$@"; run "$R" "${4:-$here/box-job.sh}" SITE_KIND=approach-a; }
R=$T/sw-canary; sw "$R" canary 1 0
ok "#3164, pagefeather#3512: a canary whose serial arm fails ends the STORE arms (the cache arm does not start), exit 26, the job goes on to its verdict" "$([ "$(cat "$R/rc")" = 26 ] && [ ! -e "$R/cache.ran" ] && [ -e "$R/next.ran" ] && grep -qF 'canary fail-fast, the store arms end' "$R/out/job.log" && echo 0 || echo 1)"
ok "#3164: the serial reason (last anchored line, safe characters only) is in the job log and in the job STORE FAILED line" "$(grep -qF 'arm serial reason: round 1 step dashboard: HTTP 500, expected 200 x 3 y :z' "$R/out/job.log" && grep -qF 'job STORE FAILED (wp and wc rows stand): arm serial exit 1: round 1 step dashboard: HTTP 500, expected 200 x 3 y :z' "$R/out/job.log" && ! grep -qF 'ignored line' "$R/out/job.log" && ! grep -qF 'old line' "$R/out/job.log" && echo 0 || echo 1)"
ok "#3164: the job log has the reason line, and no mention, issue reference, backtick, double colon or semicolon of the serial stderr is in it" "$(grep -qF 'arm serial reason: round 1 step dashboard' "$R/out/job.log" && ! grep -F 'serial reason:' "$R/out/job.log" | grep -qE '[@#`;]|::' && echo 0 || echo 1)"
R=$T/sw-cache; sw "$R" canary 0 1
ok "#3164, pagefeather#3512: a canary whose cache arm fails ends rc 26 (it is the last store arm; the job goes on to its verdict)" "$([ "$(cat "$R/rc")" = 26 ] && [ -e "$R/cache.ran" ] && [ -e "$R/next.ran" ] && echo 0 || echo 1)"
R=$T/sw-round; sw "$R" round 1 1
ok "#3164, pagefeather#3512: a round runs the cache arm after a serial failure (the verdict is exit 26)" "$([ "$(cat "$R/rc")" = 26 ] && [ -e "$R/cache.ran" ] && [ -e "$R/next.ran" ] && echo 0 || echo 1)"
R=$T/sw-good; sw "$R" canary 0 0
ok "#3164: a clean canary runs serial and cache (exit 0)" "$([ "$(cat "$R/rc")" = 0 ] && [ -e "$R/cache.ran" ] && [ -e "$R/next.ran" ] && ! grep -qF 'serial reason' "$R/out/job.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/swg1.sh" '  want_arm serial && serial_arm_run
  store_stop && return 0
  want_arm cache' '  want_arm serial && serial_arm_run
  want_arm cache'
R=$T/m-sw-g1; sw "$R" canary 1 0 "$T/m/swg1.sh"
ok "MUTANT no stop after the serial arm: the cache arm runs after a serial failure in a canary (the test can go red)" "$([ -e "$R/cache.ran" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/swr.sh" '    [ -z "$why" ] || log "arm serial reason: $why"' '    :'
R=$T/m-sw-reason; sw "$R" canary 1 0 "$T/m/swr.sh"
ok "MUTANT the reason is not logged: the canary ended the store arms (exit 26) and the job log has no serial reason line (the test can go red)" "$([ "$(cat "$R/rc")" = 26 ] && grep -qF 'canary fail-fast, the store arms end' "$R/out/job.log" && ! grep -qF 'arm serial reason:' "$R/out/job.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/swa.sh" "grep -a '^serial-flow: FAILED: '" "grep -a 'serial-flow: FAILED: '"
R=$T/m-sw-anchor; sw "$R" canary 1 0 "$T/m/swa.sh"
ok "MUTANT the grep is not anchored: a line that only contains the text is taken as the reason (the test can go red)" "$(grep -qF 'arm serial reason: not serial-flow: FAILED: ignored line' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/sw-long; mkroot "$R" "$here"; mysql_creds "$R"; swrun "$R" canary 1 0; sed -i.bak "s/round 1 step dashboard: HTTP 500, expected 200/$(printf 'W%.0s' $(seq 1 300))/" "$R/body.sh" && run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "#3164: a 300-character token in the reason is replaced by (long), not split: the job log line passes the stream line rule (at most 240 characters, no run of 32 or more)" "$(grep -F 'arm serial reason:' "$R/out/job.log" | awk '{ if (length($0) > 240 || $0 ~ /[A-Za-z0-9_-]{32}/) bad=1 } END { exit bad ? 1 : 0 }' && grep -qF 'arm serial reason: (long)' "$R/out/job.log" && ! grep -qF WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW "$R/out/job.log" && echo 0 || echo 1)"


# pagefeather#3447 (ernst): the job-log note of the DB update is short; the whole log line (timestamp, text, note) must pass the stream's line_ok, or the stream sends [withheld: long token]
mkdir -p "$T/dun"
PADX=$(printf 'word %.0s' $(seq 1 40))
{ echo "ok   wp-admin-load: wp-admin/ settled at /wp-admin/upgrade.php (HTTP 200); upgrade.php step 1 answered HTTP 200; $PADX"
  echo "ok   wp-admin-settled: HTTP 200 at /wp-admin/ $PADX"; echo "ok   db-version: stored 64486, expected 64486 $PADX"; echo "db-update: PASS"; } > "$T/dun/pass.log"
{ echo "FAIL wp-admin-load: AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd settled at (other host) (HTTP 302) $PADX"
  echo "FAIL wp-admin-settled: HTTP 302 at (other host) $PADX"
  echo "FAIL db-version: stored AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd, expected 64486 $PADX"; echo "db-update: FAIL"; } > "$T/dun/fail.log"
dun_line() {  # dun_line <log> [script]: the log line store_db_update writes, with its timestamp, from the real db_update_note
  ( eval "$(fn "${2:-$here/box-job.sh}" db_update_note)"; echo "$(date -u +%FT%TZ) store db update exit:0 (expected db_version 64486): $(db_update_note "$1")" )
}
LP=$(awk 'length > 240 {n++} END {print n+0}' "$T/dun/pass.log"); LF=$(awk 'length > 240 {n++} END {print n+0}' "$T/dun/fail.log")
ok "pagefeather#3447: the check's own outcome lines are over 240 characters (the fixture is the real shape: each would be withheld whole)" "$([ "$LP" -ge 2 ] && [ "$LF" -ge 2 ] && echo 0 || echo 1)"
ok "pagefeather#3447: a normal outcome logs a note whose whole log line passes line_ok, and names each check" "$(l=$(dun_line "$T/dun/pass.log"); printf %s "$l" | line_ok_of && printf %s "$l" | grep -q 'wp-admin-load=ok wp-admin-settled=ok db-version=ok db-update=PASS' && echo 0 || echo 1)"
ok "pagefeather#3447: a failing outcome (long details, a 40 character value) logs a note whose whole log line passes line_ok, and names the failure" "$(l=$(dun_line "$T/dun/fail.log"); printf %s "$l" | line_ok_of && printf %s "$l" | grep -q 'wp-admin-load=FAIL' && ! printf %s "$l" | grep -q AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/dun1.sh" "s/ +\$//' | cut -c1-120" "s/ +\$//'"
ok "MUTANT no cut on the note: the failing line is withheld by line_ok (the test can go red)" "$(l=$(dun_line "$T/dun/fail.log" "$T/m/dun1.sh"); printf %s "$l" | line_ok_of && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/dun2.sh" "sed -E 's/[A-Za-z0-9_-]{32,}/(long)/g; s/ +\$//'" "sed -E 's/ +\$//'"
ok "MUTANT no (long) mask on the note: a 40 character value ships (the test can go red)" "$(l=$(dun_line "$T/dun/fail.log" "$T/m/dun2.sh"); printf %s "$l" | grep -q AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 && echo 0 || echo 1)"



echo "-- ab1210 (#2154, #2152): OBJECT_CACHE_L2, PLACEMENT smart and the cache arm; OBJECT_CACHE_SEQLOCK was removed (#2307); refused before any API call"
for v in 0 1; do
  R=$T/p-l2-$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded OBJECT_CACHE_SEQLOCK=0 OBJECT_CACHE_L2=$v
  ok "OBJECT_CACHE_SEQLOCK=0 and OBJECT_CACHE_L2=$v on approach-a pass the preflight (reach apt-get)" "$(wentOn "$R")"
done
for v in 1 2 on "1;x" seqFixtureValue2154; do
  R=$T/p-seq-bad-$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded OBJECT_CACHE_SEQLOCK="$v"
  ok "OBJECT_CACHE_SEQLOCK [$v] is refused before API calls, the text says it was removed, STOP.txt names the input only" "$(refused "$R" && grep -Fq 'OBJECT_CACHE_SEQLOCK was removed (skyphusion-labs/pagefeather#2307)' "$R/out/STOP.txt" && ! grep -Fq seqFixtureValue2154 "$R/out/STOP.txt" && echo 0 || echo 1)"
done
for v in 2 on "1;x" seqFixtureValue2154; do
  R=$T/p-l2-bad-$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded OBJECT_CACHE_L2="$v"
  ok "invalid OBJECT_CACHE_L2 [$v] is refused before API calls, STOP.txt names the input only" "$(refused "$R" && grep -Fq 'OBJECT_CACHE_L2 must be unset, 0 or 1: refused' "$R/out/STOP.txt" && ! grep -Fq seqFixtureValue2154 "$R/out/STOP.txt" && echo 0 || echo 1)"
done
R=$T/p-seq-a; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded OBJECT_CACHE_SEQLOCK=1
ok "OBJECT_CACHE_SEQLOCK=1 on kind a is refused too (the removal is not tier-bound)" "$(refused "$R" && grep -q 'OBJECT_CACHE_SEQLOCK was removed' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-l2-b; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh" SITE_KIND=b-dosql OBJECT_CACHE_L2=1
ok "OBJECT_CACHE_L2=1 on b-dosql is refused (approach-a only)" "$(refused "$R" && grep -q 'OBJECT_CACHE_L2 is for tier approach-a only' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/seq1.sh" '  case ${OBJECT_CACHE_SEQLOCK:-} in ""|0) ;; *) echo "OBJECT_CACHE_SEQLOCK was removed (skyphusion-labs/pagefeather#2307): unset it: refused"; bad=1;; esac' ':'
R=$T/m-seq1; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/seq1.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded OBJECT_CACHE_SEQLOCK=1
ok "MUTANT the SEQLOCK removal check dropped: OBJECT_CACHE_SEQLOCK=1 gets through (the test can go red)" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/l21.sh" '  case ${OBJECT_CACHE_L2:-} in ""|0|1) ;; *) echo "OBJECT_CACHE_L2 must be unset, 0 or 1: refused"; bad=1;; esac' ':'
R=$T/m-l21; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/l21.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded OBJECT_CACHE_L2=maybe
ok "MUTANT the L2 value check removed: OBJECT_CACHE_L2=maybe gets through" "$(wentOn "$R")"

echo "-- ab1210 (#2152): PLACEMENT is held to render-conf.sh placement_check on approach-a; smart and host are accepted"
plrun() {  # plrun <dir> <PLACEMENT value> <script> [kind]
  mkroot "$1" "$here"; mysql_creds "$1"; sed -i.bak "s/^PLACEMENT=.*/PLACEMENT=$2/" "$1/creds.env"
  prerun "$1" "$3" $MYSITES SITE_KIND=${4:-approach-a} WP_STORE=preloaded
}
for v in smart host aws:us-east-1 azure:westus2 gcp:us-central1; do
  plrun "$T/p-pl-${v//:/-}" "$v" "$here/box-job.sh"
  ok "PLACEMENT=$v passes the approach-a preflight (reaches apt-get)" "$(wentOn "$T/p-pl-${v//:/-}")"
done
for v in mars aws: SMART "smart;x" plFixtureValue2152; do
  d=$T/p-plbad-${v//[:;]/-}; plrun "$d" "$v" "$here/box-job.sh"
  ok "PLACEMENT [$v] is refused before API calls, and its value is not printed" "$(refused "$d" && grep -Fq 'PLACEMENT must be host, smart or <aws|gcp|azure>:<region>' "$d/out/STOP.txt" && ! grep -Fq plFixtureValue2152 "$d/out/STOP.txt" && echo 0 || echo 1)"
done
plrun "$T/p-pl-kinda" mars "$here/box-job.sh" a
ok "(control) kind a keeps its old rule: PLACEMENT=mars is not judged here (deploy/wfp/kind-a.sh does)" "$(wentOn "$T/p-pl-kinda")"
PLRE="PLACEMENT_RE='^(host|smart|(aws|gcp|azure):[a-z0-9-]{2,40})\$';"
mutate "$here/box-job.sh" "$T/m/pl1.sh" "$PLRE" "PLACEMENT_RE='^.*\$';"
plrun "$T/m-pl1" mars "$T/m/pl1.sh"
ok "MUTANT the placement shape check is empty: PLACEMENT=mars gets through (the refusal test can go red)" "$(wentOn "$T/m-pl1")"
mutate "$here/box-job.sh" "$T/m/pl2.sh" "$PLRE" "PLACEMENT_RE='^((aws|gcp|azure):[a-z0-9-]{2,40})\$';"
plrun "$T/m-pl2" smart "$T/m/pl2.sh"
ok "MUTANT smart missing from the shape: PLACEMENT=smart is refused (the accepted-smart test can go red)" "$(refused "$T/m-pl2" && echo 0 || echo 1)"

echo "-- ab1210 (#2154): ARMS may name cache (approach-a, preloaded store, MYSQL_PROVIDER=azure); it shares the wp login with serial and wp"
R=$T/p-cache; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded MYSQL_PROVIDER=azure ARMS=cache
ok "ARMS=cache passes the preflight and logs its arms" "$([ "$(cat "$R/rc")" = 10 ] && grep -q 'tier approach-a, PF_TIER=Hyperdrive, arms: cache' "$R/out/job.log" && echo 0 || echo 1)"
for a in "serial cache" "cache wp" "serial cache wp"; do
  R=$T/p-cache-${a// /-}; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded MYSQL_PROVIDER=azure ARMS="$a"
  ok "ARMS=[$a] passes (the wp database and login are read once, not flagged as used twice)" "$(wentOn "$R")"
done
R=$T/p-cache-np; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a MYSQL_PROVIDER=azure ARMS=cache
ok "ARMS=cache without WP_STORE=preloaded is refused" "$(refused "$R" && grep -q 'ARMS names cache: it runs on the preloaded sample store' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-cache-ns; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=cache
ok "ARMS=cache on the default provider (planetscale, no triggers) is refused (a site with no cross-request cache fails the checks by design)" "$(refused "$R" && grep -q 'ARMS names cache: its checks need the cross-request cache' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-cache-s0; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded MYSQL_PROVIDER=planetscale ARMS=cache
ok "ARMS=cache with MYSQL_PROVIDER=planetscale named is refused" "$(refused "$R" && grep -q 'ARMS names cache: its checks need' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-cache-a; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded ARMS=cache
ok "ARMS=cache on kind a is refused (approach-a only)" "$(refused "$R" && grep -q 'ARMS names cache: it is for tier approach-a only' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cache1.sh" '[ "$MYSQL_PROVIDER" = azure ] || { echo "ARMS names cache: its checks need the cross-request cache, which is the versions cache (it needs triggers), so MYSQL_PROVIDER must be azure: refused"; bad=1; } ;; esac' ': ;; esac'
R=$T/m-cache1; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/cache1.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded ARMS=cache
ok "MUTANT the azure condition of cache removed: planetscale gets through" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/cache2.sh" 'cache) case " $ARMS " in *" serial "*) ;; *) echo STORE;; esac;;' 'cache) echo STORE;;'
R=$T/m-cache2; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$T/m/cache2.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded MYSQL_PROVIDER=azure ARMS="serial cache"
ok "MUTANT cache always adds the WP tag: ARMS=serial cache is refused as a database used twice (the dedupe test can go red)" "$(refused "$R" && grep -q 'used twice' "$R/out/STOP.txt" && echo 0 || echo 1)"

echo "-- ab1210 (#2153): OBJECT_CACHE_L2 reaches deploy.sh for every site, with THROWAWAY=1; the cache arm adds the wp site; the removed OBJECT_CACHE_SEQLOCK is never exported (#2307)"
A=$T/oc-def; addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
ok "unset: deploy.sh sees L2 and the removed seqlock flag unset, for both sites (THROWAWAY=1 is the job's own)" "$([ "$(grep -c '^seqlock=unset l2=unset throwaway=1$' "$A/ocenv")" = 2 ] && echo 0 || echo 1)"
for v in 0 1; do
  A=$T/oc-$v; TEST_L2=$v addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
  ok "OBJECT_CACHE_L2=$v: deploy.sh gets it as an env var, for both sites, with THROWAWAY=1, and no seqlock flag" "$([ "$(grep -c "^seqlock=unset l2=$v throwaway=1\$" "$A/ocenv")" = 2 ] && echo 0 || echo 1)"
done
mutate "$here/box-job.sh" "$T/m/oc4.sh" '    [ -z "${OBJECT_CACHE_L2:-}" ] || export OBJECT_CACHE_L2
' '    :
'
A=$T/m-oc4; TEST_L2=1 addrun "$T/m/oc4.sh" "$A" approach-a "$GOODG" 200
ok "MUTANT the L2 export removed: deploy.sh does not see OBJECT_CACHE_L2=1" "$(grep -q 'l2=1 ' "$A/ocenv" && echo 1 || echo 0)"
A=$T/oc-cache; TEST_ARMS=cache addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
ok "ARMS=cache alone: the STORE site is added (rc 0, deploy.sh ran once, on bl1203d), the clean wp site and the wc site are not (pagefeather#3512)" "$([ "$(cat "$A/rc3")" = 0 ] && [ "$(cat "$A/rc1")" != 0 ] && [ "$(cat "$A/rc2")" != 0 ] && [ "$(grep -c deploy.sh "$A/deploys")" = 1 ] && grep -q 'deploy.sh NAME=bl1203d ' "$A/deploys" && echo 0 || echo 1)"
ok "(control) the default ARMS (wp wc wc-api): the store site is NOT added, the wp site is" "$([ "$(cat "$T/oc-def/rc3")" != 0 ] && [ "$(cat "$T/oc-def/rc1")" = 0 ] && ! grep -q 'NAME=bl1203d ' "$T/oc-def/deploys" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/oc5.sh" 'want_arm "$arm" || { [ "$arm" = wp ] && { want_arm import || want_arm upgrade; }; } ||' 'want_arm "$arm" || { [ "$arm" = wp ] && { want_arm cache || want_arm import || want_arm upgrade; }; } ||'
A=$T/m-oc5; TEST_ARMS=cache addrun "$T/m/oc5.sh" "$A" approach-a "$GOODG" 200
ok "MUTANT the wp site gate lets cache add the clean wp site: it IS added (the clean-wp-site test can go red)" "$([ "$(cat "$A/rc1")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/oc6.sh" 'store_needed || { log "no arm needs the store site: site $s is not added"; return 1; }' ':'
A=$T/m-oc6; addrun "$T/m/oc6.sh" "$A" approach-a "$GOODG" 200
ok "MUTANT the store site gate removed: the default ARMS add the store site (the control above can go red)" "$([ "$(cat "$A/rc3")" = 0 ] && echo 0 || echo 1)"


cachrun() {  # cachrun <root> <check rc> <A part in the log 1|0> <evidence rc> <evidence file 1|0> [script] [cache_check_a.py present 1|0]: the real cache_arm_run (extracted), python3 stubbed (records argv and env), then job_verdict with ARMS=cache
  local r=$1
  mkdir -p "$r/pf/runtime/tests"; [ "${7:-1}" != 1 ] || : > "$r/pf/runtime/tests/cache_check_a.py"
  fn "${6:-$here/box-job.sh}" cache_arm_run > "$r/cacharm.src"
  cat > "$r/body.sh" <<EOT
. "\$BOX_ROOT/cacharm.src"
ADDED=""; ARMS="cache"; SUB=s; SITE_STORE=bl1203d; SITE_KIND=approach-a; PF_SHA=$P40
site_secrets() { APW=PWplanted99xyz; STOK=TOKplanted88abc; addval "\$APW"; addval "\$STOK"; }
tmo() { shift; "\$@"; }
python3() {
  case "\$*" in
    *cache_check.py*) printf '%s\n' "\$*" > "\$BOX_ROOT/py1.argv"; echo "pwset=\${ADMIN_PASSWORD:+yes} tok=\${SPIKE_TOKEN:+yes} b=\$B strict=\$STRICT_SKIPS only=\$CACHE_CHECK_ONLY_A l2=\$CACHE_ARM_L2" > "\$BOX_ROOT/py1.env"
      if [ $3 = 1 ]; then echo "A arm: L2=\$CACHE_ARM_L2 isolates>=3 writes=12 readers=6 burst=12"; echo "PASS A1 stand-in"; echo "11 of 11 passed, 4 skipped"; else echo "the older checks only"; fi
      return $2 ;;
    *oc-evidence.py*) printf '%s\n' "\$*" > "\$BOX_ROOT/py2.argv"; echo "pwset=\${ADMIN_PASSWORD:+yes} tok=\${SPIKE_TOKEN:+yes} b=\$B" > "\$BOX_ROOT/py2.env"
      [ $5 = 1 ] && printf '{"v": 1}\n' > "\${!#}"
      return $4 ;;
  esac
}
STORE_CTX=1; cache_arm_run; STORE_CTX=""
echo "after=\${SPIKE_TOKEN:+LEAKED}\${ADMIN_PASSWORD:+LEAKED}" > "\$BOX_ROOT/after.env"
unset -f python3
job_verdict
EOT
}
R=$T/cc-ok; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 1 0 1; run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "cache_arm_run: cache_check.py runs under python3 -I, with the A part alone, STRICT_SKIPS=1, the operator token and the site origin" "$(grep -q -- '-I runtime/tests/cache_check.py' "$R/py1.argv" && grep -q '^pwset=yes tok=yes b=https://bl1203d.s.workers.dev strict=1 only=1 l2=off$' "$R/py1.env" && echo 0 || echo 1)"
ok "cache_arm_run: neither the password nor the token is in any argv" "$(! grep -qe PWplanted99xyz -e TOKplanted88abc "$R/py1.argv" "$R/py2.argv" && echo 0 || echo 1)"
ok "cache_arm_run: oc-evidence.py gets the stage path oc-evidence.json and the same token by environment" "$(grep -q -- '-I tests/conformance/oc-evidence.py .*/stage/oc-evidence.json' "$R/py2.argv" && grep -q '^pwset=yes tok=yes b=https://bl1203d.s.workers.dev$' "$R/py2.env" && echo 0 || echo 1)"
ok "R22: the token and the password do not outlive the arm in the job shell (the browser suite gets no token)" "$([ "$(cat "$R/after.env")" = 'after=' ] && echo 0 || echo 1)"
ok "a clean cache arm ends rc 0 and cache-check.log.txt and oc-evidence.json SHIP (the output allowlist takes both)" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/cache-check.log.txt" ] && [ -s "$R/out/oc-evidence.json" ] && echo 0 || echo 1)"
ok "the cache window (UTC), the L2 label and the missing A11 red run are in conditions.txt" "$(grep -Eq '^arm cache: window 20[0-9T:Z-]+ \.\. 20[0-9T:Z-]+ \(UTC; cache-check.log.txt and oc-evidence.json; STRICT_SKIPS=1, CACHE_ARM_L2=off; the A11 red run was NOT made by this job\)' "$R/out/conditions.txt" && echo 0 || echo 1)"
ok "the cache-arm password and token are registered and absent from the raw job log and shipped files" "$(grep -Fxq PWplanted99xyz "$R/vals.extra" && grep -Fxq TOKplanted88abc "$R/vals.extra" && ! grep -rFqe PWplanted99xyz -e TOKplanted88abc "$R/out" && echo 0 || echo 1)"
R=$T/cc-l2; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 1 0 1; run "$R" "$here/box-job.sh" SITE_KIND=approach-a OBJECT_CACHE_L2=1
ok "OBJECT_CACHE_L2=1: the arm label is on, in the check environment and in conditions.txt" "$(grep -q 'l2=on$' "$R/py1.env" && grep -q 'CACHE_ARM_L2=on; the A11' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cc1.sh" '  [ "${OBJECT_CACHE_L2:-}" != 1 ] || l2=on' '  l2=on'
R=$T/m-cc1; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 1 0 1 "$T/m/cc1.sh"; run "$R" "$T/m/cc1.sh" SITE_KIND=approach-a
ok "MUTANT the label is always on: the site that deployed L2 off is labelled on (the off-label assertion can go red)" "$(grep -q 'l2=off$' "$R/py1.env" && echo 1 || echo 0)"
R=$T/cc-fail; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 1 1 0 1; run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "a failing cache_check (exit 1) fails the job: rc 26, conditions.txt names it, the log still ships" "$([ "$(cat "$R/rc")" = 26 ] && grep -q 'arm cache exit 1' "$R/out/conditions.txt" && [ -s "$R/out/cache-check.log.txt" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cc2.sh" '  [ $rc = 0 ] || jobfail "arm cache exit $rc"' '  :'
R=$T/m-cc2; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 1 1 0 1 "$T/m/cc2.sh"; run "$R" "$T/m/cc2.sh" SITE_KIND=approach-a
ok "MUTANT a failed cache_check is not a failure: rc 0 (the test can go red)" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
R=$T/cc-noa; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 0 0 1; run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "cache_check exits 0 but its log has no A part (an arm that never ran): rc 26, conditions.txt says so" "$([ "$(cat "$R/rc")" = 26 ] && grep -q 'arm cache: the log has no A part' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cc3.sh" '  grep -q '"'"'^A arm: L2='"'"' "$lg" && grep -Eq '"'"'^[0-9]+ of [0-9]+ passed'"'"' "$lg" || { jobfail "arm cache: the log has no A part (arm line or summary)"; rc=1; }' ':'
R=$T/m-cc3; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 0 0 1 "$T/m/cc3.sh"; run "$R" "$T/m/cc3.sh" SITE_KIND=approach-a
ok "MUTANT the A-part guard removed: an empty log with exit 0 ends rc 0" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
R=$T/cc-evfail; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 1 3 1; run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "oc-evidence exits 3 (an answer was not kept): rc 26, conditions.txt names it" "$([ "$(cat "$R/rc")" = 26 ] && grep -q 'arm cache: oc-evidence exit 3' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cc4.sh" '[ $ex = 0 ] || { jobfail "arm cache: oc-evidence exit $ex"; rc=1; }' ':'
R=$T/m-cc4; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 1 3 1 "$T/m/cc4.sh"; run "$R" "$T/m/cc4.sh" SITE_KIND=approach-a
ok "MUTANT a failed oc-evidence is not a failure: rc 0 (it still ships the file the stub wrote)" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
R=$T/cc-nofile; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 1 0 0; run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "oc-evidence exits 0 and wrote no file: rc 26 (job_verdict)" "$([ "$(cat "$R/rc")" = 26 ] && grep -q 'arm cache: no oc-evidence.json' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cc5.sh" '  ! want_arm cache || [ -s "$O/oc-evidence.json" ] || jobfail "arm cache: no oc-evidence.json"' ':'
R=$T/m-cc5; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 1 0 0 "$T/m/cc5.sh"; run "$R" "$T/m/cc5.sh" SITE_KIND=approach-a
ok "MUTANT no evidence check in job_verdict: a cache arm with no oc-evidence.json ends rc 0" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
R=$T/cc-nosha; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 1 0 1 "" 0; run "$R" "$here/box-job.sh" SITE_KIND=approach-a
ok "a PF_SHA with no cache_check_a.py (#2157 not in it): the checks do NOT run, rc 26, conditions.txt names it" "$([ "$(cat "$R/rc")" = 26 ] && [ ! -e "$R/py1.argv" ] && grep -q 'arm cache: no cache_check_a.py at this sha' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cc6.sh" '  [ -f "$PFD/runtime/tests/cache_check_a.py" ] ||' '  : ||'
R=$T/m-cc6; mkroot "$R" "$here"; mysql_creds "$R"; cachrun "$R" 0 1 0 1 "$T/m/cc6.sh" 0; run "$R" "$T/m/cc6.sh" SITE_KIND=approach-a
ok "MUTANT the sha guard removed: the checks run against a sha that has no cache_check_a.py" "$([ -e "$R/py1.argv" ] && echo 0 || echo 1)"
ok "R22: box-job.sh sets no PERF_HEADERS (no code line mentions it)" "$(grep -v '^[[:space:]]*#' "$here/box-job.sh" | grep -q PERF_HEADERS && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/r22.sh" 'start_clean   # RV-1629c N2' 'export PERF_HEADERS=on
start_clean   # RV-1629c N2'
ok "MUTANT a PERF_HEADERS export added: the R22 assertion goes red" "$(grep -v '^[[:space:]]*#' "$T/m/r22.sh" | grep -q PERF_HEADERS && echo 0 || echo 1)"

echo "-- #4939: the location probe is the third process that gets the operator token, on stdin"
wherebody() {  # wherebody <root> <probe rc> [script]: the real where_probe_first and where_probe_run (extracted), python3 stubbed
  local r=$1
  { fn "${3:-$here/box-job.sh}" where_probe_run; fn "${3:-$here/box-job.sh}" where_probe_first; } > "$r/where.src"
  cat > "$r/body.sh" <<EOT
. "\$BOX_ROOT/where.src"
SUB=s; SITE_WP=cq7k2mpw01d; SITE_KIND=a; C=tests/conformance
site_secrets() { APW=PWplanted99xyz; STOK=TOKplanted88abc; addval "\$APW"; addval "\$STOK"; }
tmo() { shift; "\$@"; }
python3() { local got=; IFS= read -r got; printf '%s\n' "\$*" >> "\$BOX_ROOT/where.argv"; echo "pwset=\${ADMIN_PASSWORD:+yes} stdin=\$got env=\$(env | grep -c TOKplanted88abc)" >> "\$BOX_ROOT/where.env"; return $2; }
exec < /dev/null
where_probe_first; where_probe_run after
{ for v in \$(compgen -v); do [ "\$v" = _ ] || case \${!v-} in *TOKplanted88abc*) echo "\$v";; esac; done; echo end; } > "\$BOX_ROOT/after.env"   # no variable of the job holds the token
unset -f python3
job_verdict
EOT
}
R=$T/wh-ok; mkroot "$R" "$here"; mysql_creds "$R"; wherebody "$R" 0; run "$R" "$here/box-job.sh" SITE_KIND=a
ok "where probe: both phases run python3 -I where_probe.py with the site of the job" "$([ "$(grep -c -- '-I tests/conformance/where_probe.py --kind a --site cq7k2mpw01d --sub s --phase' "$R/where.argv")" = 2 ] && echo 0 || echo 1)"
wheretok() { [ "$(grep -c '^pwset= stdin=TOKplanted88abc env=0$' "$1/where.env")" = 2 ] && ! grep -q TOKplanted88abc "$1/where.argv" && [ "$(cat "$1/after.env")" = end ]; }
ok "where probe: the token is on stdin, not in argv or the environment, with no admin password, and in no variable after the probe" "$(wheretok "$R" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/wh1.sh" 'local APW STOK; site_secrets "$SITE_WP"
  [ -n "$STOK" ]' 'local APW STOK; site_secrets "$SITE_WP"; export STOK
  [ -n "$STOK" ]'
R3=$T/wh-m1; mkroot "$R3" "$here"; mysql_creds "$R3"; wherebody "$R3" 0 "$T/m/wh1.sh"; run "$R3" "$T/m/wh1.sh" SITE_KIND=a
ok "MUTANT the token exported: the token check goes red" "$(wheretok "$R3" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/wh2.sh" 'local APW STOK; site_secrets "$SITE_WP"
  [ -n "$STOK" ]' 'local APW; site_secrets "$SITE_WP"
  [ -n "$STOK" ]'
R4=$T/wh-m2; mkroot "$R4" "$here"; mysql_creds "$R4"; wherebody "$R4" 0 "$T/m/wh2.sh"; run "$R4" "$T/m/wh2.sh" SITE_KIND=a
ok "MUTANT the token in a global: the token check goes red" "$(wheretok "$R4" && echo 1 || echo 0)"
R2=$T/wh-fail; mkroot "$R2" "$here"; mysql_creds "$R2"; wherebody "$R2" 124; run "$R2" "$here/box-job.sh" SITE_KIND=a
ok "where probe: a probe that fails or times out does not change the job verdict" "$(cmp -s "$R2/rc" "$R/rc" && cmp -s "$R2/jobfail.txt" "$R/jobfail.txt" && ! grep -q where "$R2/jobfail.txt" && grep -q 'where probe after: not measured' "$R2/out/job.log" && echo 0 || echo 1)"

echo "-- ab1210 (#2154): conditions.txt records the placement and the L2 input (approach-a finalize)"
R=$T/fa-oc; mkroot "$R" "$here"; mkaa "$R"; echo 404 > "$R/state.code"
run "$R" "$here/box-job.sh" SITE_KIND=approach-a PATH="$R/bin:$PATH" AWS_ACCESS_KEY_ID=kidFIXTURE0123 AWS_SECRET_ACCESS_KEY=secFIXTURE0123456789abcdef CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788 OBJECT_CACHE_L2=1  # gitleaks:allow (a planted fake)
ok "conditions.txt: placement aws:us-east-1 and object_cache_l2 1 are recorded" "$(grep -q '^placement: aws:us-east-1 (creds.env PLACEMENT' "$R/out/conditions.txt" && grep -q '^object_cache_l2: 1 ' "$R/out/conditions.txt" && echo 0 || echo 1)"
R=$T/fa-oc0; mkroot "$R" "$here"; mkaa "$R"; echo 404 > "$R/state.code"; aarun "$R"
ok "conditions.txt with the input unset says unset (not a guess), and an arm cache line says not requested" "$(! grep -q '^object_cache_seqlock' "$R/out/conditions.txt" && grep -q '^object_cache_l2: unset ' "$R/out/conditions.txt" && grep -q '^arm cache: not requested' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/cnd1.sh" '    if [ "$SITE_KIND" = approach-a ]; then pl=$(cred PLACEMENT); if [[ $pl =~ $PLACEMENT_RE ]]; then' '    if false; then pl=$(cred PLACEMENT); if [[ $pl =~ $PLACEMENT_RE ]]; then'
R=$T/m-cnd1; mkroot "$R" "$here"; mkaa "$R"; echo 404 > "$R/state.code"; aarun "$R" "$T/m/cnd1.sh"
ok "MUTANT the placement line is not written for approach-a: the placement assertion goes red" "$(grep -q '^placement: aws:us-east-1' "$R/out/conditions.txt" && echo 1 || echo 0)"
echo "-- bq1211 (#2201 item 3, #2246): BOOT_SQL_PREFETCH, unset, on or off, approach-a only; refused before any API call"
for v in on off; do
  R=$T/p-bsp-$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded BOOT_SQL_PREFETCH=$v
  ok "BOOT_SQL_PREFETCH=$v on approach-a passes the preflight (reaches apt-get)" "$(wentOn "$R")"
done
for v in 1 0 yes "on;x" bspFixtureValue2201; do
  R=$T/p-bsp-bad-$v; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded BOOT_SQL_PREFETCH="$v"
  ok "invalid BOOT_SQL_PREFETCH [$v] is refused before API calls, STOP.txt names the input only" "$(refused "$R" && grep -Fq 'BOOT_SQL_PREFETCH must be unset, on or off: refused' "$R/out/STOP.txt" && ! grep -Fq bspFixtureValue2201 "$R/out/STOP.txt" && echo 0 || echo 1)"
done
R=$T/p-bsp-a; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded BOOT_SQL_PREFETCH=on
ok "BOOT_SQL_PREFETCH=on on kind a is refused (approach-a only)" "$(refused "$R" && grep -q 'BOOT_SQL_PREFETCH is for tier approach-a only' "$R/out/STOP.txt" && echo 0 || echo 1)"
R=$T/p-bsp-b; mkroot "$R" "$here"; prerun "$R" "$here/box-job.sh" SITE_KIND=b-dosql BOOT_SQL_PREFETCH=off
ok "BOOT_SQL_PREFETCH=off on b-dosql is refused (approach-a only)" "$(refused "$R" && grep -q 'BOOT_SQL_PREFETCH is for tier approach-a only' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/bsp1.sh" '  case ${BOOT_SQL_PREFETCH:-} in ""|on|off) ;; *) echo "BOOT_SQL_PREFETCH must be unset, on or off: refused"; bad=1;; esac   # bq1211 #2201' ':'
R=$T/m-bsp1; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/bsp1.sh" $MYSITES SITE_KIND=approach-a WP_STORE=preloaded BOOT_SQL_PREFETCH=1
ok "MUTANT the BOOT_SQL_PREFETCH value check removed: BOOT_SQL_PREFETCH=1 gets through (the test can go red)" "$(wentOn "$R")"
mutate "$here/box-job.sh" "$T/m/bsp2.sh" '  [ -z "${BOOT_SQL_PREFETCH:-}" ] || [ "$SITE_KIND" = approach-a ] || { echo "BOOT_SQL_PREFETCH is for tier approach-a only: refused"; bad=1; }' ':'
R=$T/m-bsp2; mkroot "$R" "$here"; mysql_creds "$R"; prerun "$R" "$T/m/bsp2.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded BOOT_SQL_PREFETCH=on
ok "MUTANT the BOOT_SQL_PREFETCH tier check removed: kind a gets through" "$(wentOn "$R")"
A=$T/bsp-def; addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
ok "BOOT_SQL_PREFETCH unset: deploy.sh sees it unset, for both sites" "$([ "$(grep -c '^bsp=unset$' "$A/bspenv")" = 2 ] && echo 0 || echo 1)"
for v in on off; do
  A=$T/bsp-$v; TEST_BSP=$v addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200
  ok "BOOT_SQL_PREFETCH=$v: deploy.sh gets it as an env var, for both sites" "$([ "$(grep -c "^bsp=$v\$" "$A/bspenv")" = 2 ] && echo 0 || echo 1)"
done
mutate "$here/box-job.sh" "$T/m/bsp3.sh" '    [ -z "${BOOT_SQL_PREFETCH:-}" ] || export BOOT_SQL_PREFETCH   # bq1211 #2201: the flag runtime/boot-prefetch.mjs reads; deploy/ passes it on once #2246 lands' '    :'
A=$T/m-bsp3; TEST_BSP=on addrun "$T/m/bsp3.sh" "$A" approach-a "$GOODG" 200
ok "MUTANT the BOOT_SQL_PREFETCH export removed: deploy.sh does not see BOOT_SQL_PREFETCH=on (the pass-through test can go red)" "$(grep -q '^bsp=on$' "$A/bspenv" && echo 1 || echo 0)"
R=$T/fa-bsp; mkroot "$R" "$here"; mkaa "$R"; echo 404 > "$R/state.code"
run "$R" "$here/box-job.sh" SITE_KIND=approach-a PATH="$R/bin:$PATH" AWS_ACCESS_KEY_ID=kidFIXTURE0123 AWS_SECRET_ACCESS_KEY=secFIXTURE0123456789abcdef CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788 BOOT_SQL_PREFETCH=on  # gitleaks:allow (a planted fake)
ok "conditions.txt records boot_sql_prefetch on" "$(grep -q '^boot_sql_prefetch: on ' "$R/out/conditions.txt" && echo 0 || echo 1)"
R=$T/fa-bsp0; mkroot "$R" "$here"; mkaa "$R"; echo 404 > "$R/state.code"; aarun "$R"
ok "conditions.txt with BOOT_SQL_PREFETCH unset says unset (not a guess)" "$(grep -q '^boot_sql_prefetch: unset ' "$R/out/conditions.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/bsp4.sh" '    echo "boot_sql_prefetch: ${BOOT_SQL_PREFETCH:-unset} (approach-a only; exported to deploy.sh for every site this job adds; deploy/ reads it once #2246 lands)"
' ''
R=$T/m-bsp4; mkroot "$R" "$here"; mkaa "$R"; echo 404 > "$R/state.code"
run "$R" "$T/m/bsp4.sh" SITE_KIND=approach-a PATH="$R/bin:$PATH" AWS_ACCESS_KEY_ID=kidFIXTURE0123 AWS_SECRET_ACCESS_KEY=secFIXTURE0123456789abcdef CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788 BOOT_SQL_PREFETCH=on  # gitleaks:allow (a planted fake)
ok "MUTANT the boot_sql_prefetch line is not written: the conditions assertion goes red" "$(grep -q '^boot_sql_prefetch: on ' "$R/out/conditions.txt" && echo 1 || echo 0)"

echo "-- ab1210 (#2153 step 2): oc-evidence.py keeps one x-oc-stats header of a draft save and the /_ocversions answer, and can fail"
cat > "$T/oc-stub.py" <<'PYEOF'
# a stand-in site: login, REST nonce, a draft save that answers x-oc-stats only for the operator token, /_ocversions
import http.server, json, os, sys
MODE = os.environ.get("STUB_MODE", "ok"); LOG = os.environ["STUB_LOG"]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body=b"", headers=None):
        self.send_response(code)
        for k, v in (headers or {}).items(): self.send_header(k, v)
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def _rec(self): open(LOG, "a").write("%s %s tok=%s\n" % (self.command, self.path, "yes" if self.headers.get("x-spike-token") == "TOKoc2154" else "no"))
    def do_GET(self):
        self._rec()
        if self.path.startswith("/wp-login.php"): return self._send(200, b"login", {"Set-Cookie": "wordpress_test_cookie=x; Path=/"})
        if "action=rest-nonce" in self.path: return self._send(200, b"abcdef0123")
        if self.path.startswith("/_ocversions"):
            if MODE == "ocv404" or self.headers.get("x-spike-token") != "TOKoc2154": return self._send(404, b"{}")
            trigger = {"ok": True, "table": False, "complete": False, "triggers": [],
                       "objectCacheVersions": "off", "versions": None}
            trigger_rows = dict(trigger, table=True, complete=True, triggers=["wp_skyph_v_posts_ai"], versions={"posts": 3}, objectCacheVersions="on")
            answers = {"ocv-json": b"not-json", "ocv-type": b"[]", "ocv-shape": b"{}",
                       "trigger-list": json.dumps(dict(trigger_rows, triggers="wp_skyph_v_posts_ai")).encode(),
                       "trigger-name": json.dumps(dict(trigger_rows, triggers=[42])).encode(),
                       "trigger-version": json.dumps(dict(trigger_rows, versions={"posts": -1})).encode(),
                       "ocv-row": json.dumps(dict(trigger_rows, versions={"posts": True})).encode(),
                       "ocv-failed": json.dumps(dict(trigger_rows, ok=False)).encode()}
            body = answers.get(MODE, json.dumps(trigger if MODE == "trigger" else trigger_rows).encode())
            return self._send(200, body, {"Content-Type": "application/json"})
        self._send(404)
    def do_POST(self):
        self._rec(); n = int(self.headers.get("Content-Length") or 0); self.rfile.read(n)
        if self.path.startswith("/wp-login.php"): return self._send(302, b"", {"Location": "/wp-admin/"})
        if "rest_route=/wp/v2/posts" in self.path:
            h = {"Content-Type": "application/json"}
            if MODE != "nostats" and self.headers.get("x-spike-token") == "TOKoc2154":
                stats = {"dbN": 5, "dbMs": 2.5, "tables": {"posts": 1}, "groups": {"posts.miss": 1}, "ocKeys": 1, "ocKiB": 0}
                headers = {"stats-json": "not-json", "stats-type": "[]", "stats-missing": '{"dbN": 5}',
                           "stats-bool": json.dumps(dict(stats, dbN=True)),
                           "stats-map": json.dumps(dict(stats, groups=[]))}
                h["x-oc-stats"] = headers.get(MODE, json.dumps(stats))
            return self._send(201, json.dumps({"id": 42}).encode(), h)
        self._send(404)
    def do_DELETE(self):
        self._rec(); self._send(200, b"{}")
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(s.server_address[1])); s.serve_forever()
PYEOF
ocrun() {  # ocrun <name> <mode> <script> [VAR=val ...]: the helper against the stand-in; the exit code lands in <T>/<name>.rc, the file in <T>/<name>.json
  local n=$1 mode=$2 sc=$3; shift 3
  : > "$T/$n.port"; : > "$T/$n.log"
  STUB_MODE=$mode STUB_LOG="$T/$n.log" python3 -I "$T/oc-stub.py" "$T/$n.port" & local sp=$!
  local i=0; while [ ! -s "$T/$n.port" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
  ( env B="http://127.0.0.1:$(cat "$T/$n.port")" ADMIN_PASSWORD=ocPWplanted2154 "$@" python3 -I "$sc" "$T/$n.json" > "$T/$n.out" 2>&1 ); echo $? > "$T/$n.rc"  # gitleaks:allow (a planted fake)
  kill "$sp" 2>/dev/null; wait "$sp" 2>/dev/null
}
ocrun oc-ok ok "$here/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
ok "oc-evidence: exit 0, the draft save kept its x-oc-stats and the /_ocversions answer is in the file" "$([ "$(cat "$T/oc-ok.rc")" = 0 ] && python3 -I -c "
import json,sys
d=json.load(open(sys.argv[1]))
ok = d['draft_save']['x_oc_stats']['dbN']==5 and d['draft_save']['http']==201 and d['draft_save']['draft_deleted_http']==200 and d['ocversions']['answer']['versions']['posts']==3
sys.exit(0 if ok else 1)" "$T/oc-ok.json" && echo 0 || echo 1)"
ok "oc-evidence: the operator token was sent on every answer it kept, the draft was deleted, and no token or password is in the file or the output" "$(grep -q '^POST /?rest_route=/wp/v2/posts.* tok=yes$' "$T/oc-ok.log" && grep -q '^GET /_ocversions tok=yes$' "$T/oc-ok.log" && grep -q '^DELETE .*posts/42.* tok=yes$' "$T/oc-ok.log" && ! grep -qe TOKoc2154 -e ocPWplanted2154 "$T/oc-ok.json" "$T/oc-ok.out" && echo 0 || echo 1)"
ocrun oc-nostats nostats "$here/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
ok "oc-evidence: a draft save with NO x-oc-stats header exits 3 and the file says present false (an absent answer is not a kept one)" "$([ "$(cat "$T/oc-nostats.rc")" = 3 ] && grep -q '"x_oc_stats_present": false' "$T/oc-nostats.json" && echo 0 || echo 1)"
ocrun oc-ocv404 ocv404 "$here/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
ok "oc-evidence: /_ocversions answering 404 exits 3" "$([ "$(cat "$T/oc-ocv404.rc")" = 3 ] && echo 0 || echo 1)"
ocrun oc-trigger trigger "$here/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
ok "oc-evidence: a valid trigger status with no table exits 0" "$([ "$(cat "$T/oc-trigger.rc")" = 0 ] && echo 0 || echo 1)"
oc_rejects() {
  local n=$1
  [ "$(cat "$T/$n.rc")" = 3 ] && [ -s "$T/$n.json" ] && grep -q '^DELETE .*posts/42.* tok=yes$' "$T/$n.log"
}
for bad in stats-json stats-type stats-missing stats-bool stats-map ocv-json ocv-type ocv-shape ocv-row ocv-failed trigger-list trigger-name trigger-version; do
  ocrun "oc-$bad" "$bad" "$here/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
  ok "oc-evidence: $bad fails and the draft is deleted" "$(oc_rejects "oc-$bad" && echo 0 || echo 1)"
done
ocrun oc-notok ok "$here/oc-evidence.py"
ok "oc-evidence: no SPIKE_TOKEN exits 2 and makes no request" "$([ "$(cat "$T/oc-notok.rc")" = 2 ] && [ ! -s "$T/oc-notok.log" ] && echo 0 || echo 1)"
ocmut() {  # ocmut <name> <old> <new>: a copy of the helper under a tree that still reaches runtime/tests (the helper finds break_lib by its own path)
  mkdir -p "$T/ocm/$1/tests/conformance"; ln -sfn "$here/../../runtime" "$T/ocm/$1/runtime"
  mutate "$here/oc-evidence.py" "$T/ocm/$1/tests/conformance/oc-evidence.py" "$2" "$3"
}
ocmut m1 '    return 0 if ok else 3' '    return 0'
ocrun oc-m1 nostats "$T/ocm/m1/tests/conformance/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
ok "MUTANT the verdict always 0: a draft save with no x-oc-stats header exits 0 (the exit-3 test can go red)" "$([ "$(cat "$T/oc-m1.rc")" = 0 ] && echo 0 || echo 1)"
ocmut m2 '        if made:' '        if False:'
ocrun oc-m2 ok "$T/ocm/m2/tests/conformance/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
ok "MUTANT the draft is never deleted: the stand-in sees no DELETE (the cleanup assertion can go red)" "$(grep -q '^DELETE ' "$T/oc-m2.log" && echo 1 || echo 0)"
ocmut m3 '        raw = h.get("x-oc-stats") if hasattr(h, "get") else None' '        raw = None'
ocrun oc-m3 ok "$T/ocm/m3/tests/conformance/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
ok "MUTANT the header is never read: the file loses the x-oc-stats answer (the content assertion can go red)" "$(python3 -I -c "
import json,sys
d=json.load(open(sys.argv[1])); sys.exit(0 if d['draft_save']['x_oc_stats'] is None else 1)" "$T/oc-m3.json" && echo 0 || echo 1)"

ocmut stats '        stats_ok = valid_stats(stats)' '        stats_ok = bool(raw)'
for bad in stats-json stats-type stats-missing; do
  ocrun "oc-m-$bad" "$bad" "$T/ocm/stats/tests/conformance/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
  ok "MUTANT no statistics validation accepts $bad and fails the rejection assertion" "$([ "$(cat "$T/oc-m-$bad.rc")" = 0 ] && ! oc_rejects "oc-m-$bad" && echo 0 || echo 1)"
done
ocmut versions '    versions_ok = valid_versions(answer)' '    versions_ok = v["code"] == 200'
for bad in ocv-json ocv-type ocv-shape ocv-row ocv-failed; do
  ocrun "oc-m-$bad" "$bad" "$T/ocm/versions/tests/conformance/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
  ok "MUTANT no status validation accepts $bad and fails the rejection assertion" "$([ "$(cat "$T/oc-m-$bad.rc")" = 0 ] && ! oc_rejects "oc-m-$bad" && echo 0 || echo 1)"
done

ocmut triggers '    triggers = value.get("triggers")' '    return True'
for bad in trigger-list trigger-name trigger-version; do
  ocrun "oc-m-$bad" "$bad" "$T/ocm/triggers/tests/conformance/oc-evidence.py" SPIKE_TOKEN=TOKoc2154
  ok "MUTANT no trigger validation accepts $bad and fails the rejection assertion" "$([ "$(cat "$T/oc-m-$bad.rc")" = 0 ] && ! oc_rejects "oc-m-$bad" && echo 0 || echo 1)"
done

echo "-- mr1214 #2547: the upgrade redeploy of a standalone Worker (approach-a, paid-dosql) is deploy.sh, never deploy/wfp/site update"
redeploy() {  # redeploy <script> <dir> <kind>: the real upgrade_redeploy and deploy_site with the edges stubbed; <dir>/calls says which door ran
  local sc=$1 D=$2 kind=$3
  mkdir -p "$D/pf/deploy/wfp" "$D/stage"
  printf '#!/bin/bash\necho "wfp-site $*" >> "%s/calls"\nexit 0\n' "$D" > "$D/pf/deploy/wfp/site"
  printf '#!/bin/bash\necho "deploy.sh VARIANT=${VARIANT:-} NAME=${NAME:-}" >> "%s/calls"\ncat "%s/deploy.out" 2>/dev/null\nexit "$(cat "%s/deploy.rc" 2>/dev/null || echo 0)"\n' "$D" "$D" "$D" > "$D/pf/deploy/deploy.sh"
  chmod +x "$D/pf/deploy/wfp/site" "$D/pf/deploy/deploy.sh"
  ( ROOT=$D; PFD=$D/pf; O=$D/stage; C=tests/conformance; SITE_KIND=$kind; TS=""; PF_SHA=$P40; UPGRADE_FROM_SHA=1111111111111111111111111111111111111111
    STATE_BUCKET_NAME=x-tfstate; CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788; MYSQL_PROVIDER=planetscale
    for f in upgrade_redeploy upgrade_log_class add_log_class deploy_site cred mysql_pw mysql_env az_box; do eval "$(fn "$sc" $f)"; done
    log() { echo "$*" >> "$D/log"; }; bash() { echo IMPORT_CONTENT=/x; }
    cd "$D/pf" && upgrade_redeploy bl1203a WP; echo $? > "$D/rc"; echo "$UPG_CLASS" > "$D/class" ) > "$D/harness.out" 2>&1
}
for k in approach-a paid-dosql; do
  D=$T/upg-$k; redeploy "$here/box-job.sh" "$D" $k
  ok "UPG1: tier $k redeploys through deploy.sh (rc 0) and never through deploy/wfp/site update" "$([ "$(cat "$D/rc")" = 0 ] && grep -q '^deploy.sh ' "$D/calls" && ! grep -q '^wfp-site' "$D/calls" && echo 0 || echo 1)"
done
D=$T/upg-pd2; redeploy "$here/box-job.sh" "$D" paid-dosql
ok "UPG2: the paid-dosql redeploy is VARIANT=b-dosql on the site's own NAME" "$(grep -q '^deploy.sh VARIANT=b-dosql NAME=bl1203a$' "$D/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/upg1.sh" '      approach-a|paid-dosql) deploy_site' '      approach-a) deploy_site'
D=$T/m-upg; redeploy "$T/m/upg1.sh" "$D" paid-dosql
ok "MUTANT paid-dosql falls to the default arm again: UPG1 goes red (deploy/wfp/site update runs, deploy.sh does not)" "$(grep -q '^wfp-site update' "$D/calls" && ! grep -q '^deploy.sh ' "$D/calls" && echo 0 || echo 1)"
echo "-- pagefeather#4108: a failed upgrade deploy names a FIXED CLASS of its log"
ulc() {  # ulc <script> <printf format of one log>: the real upgrade_log_class
  printf "$2" > "$T/ulc.log"
  ( eval "$(fn "$1" add_log_class)"; eval "$(fn "$1" upgrade_log_class)"; upgrade_log_class "$T/ulc.log" )
}
UL_SEC=https://secret-host.example.net/SECRETcanary_q7Wm2
ulc_case() { ok "ULC $1: $2" "$([ "$(ulc "$here/box-job.sh" "$3")" = "$2" ] && echo 0 || echo 1)"; }
ulc_case wait-build build-not-live "the new build abc123 did not go live in 60 s (last: old)\nsite s: ROLLING BACK to old.\n"
ulc_case wait-worker build-not-live "the new worker build abc123 did not go live in 180 s (last: none)\n"
ulc_case home-code home-check "site s: the site did not answer 200 after the update\n"
ulc_case no-reach unreachable "could not reach $UL_SEC to read build (exit status 7 from curl)\n"
ulc_case no-reach-home unreachable "site s: could not reach $UL_SEC to read the home page (exit status 6 from curl)\n"
ulc_case no-answer unreachable "the site did not answer in 300 s; last: HTTP 000, body: \n"
ulc_case upload-wfp upload "site s: upload failed:\n X [ERROR] A request to the Cloudflare API failed.\n"
ulc_case upload-deploy upload " X [ERROR] wrangler\ndeploy: the upload failed; the deploy stops\n"
ulc_case import data-import "the new build abc did not go live in 60 s (last: old)\nsite s: the data restore FAILED; the snapshot is $UL_SEC\n"
ulc_case import-partial data-import "site s: DATA RESTORE FAILED: the database is PARTIAL.\n"
ulc_case build build-failed "build.sh failed:\nnpm ERR x\n"
ulc_case prepare build-failed "prepare.sh failed: the loader was not rebuilt\n"
ulc_case install install "install: status 503 is not installed yet; retrying\ndeploy: the WordPress install failed; the deploy stops\n"
ulc_case first-wins upload "site s: upload failed:\nthe new build abc did not go live in 60 s (last: old)\n"
ulc_case grants grants-404 "grants guard: GET /_sqlimport?grants=1 answered HTTP 404 after 10 tries (body: x)\ndeploy: the MySQL user is REFUSED (the grants guard, #2305)\n"
ulc_case unknown other "something new and odd at $UL_SEC\n"
ulc_case empty-log empty ""
# every pattern is a line its script really prints: a reworded stop line must fail here, not become "other" in a round
ulc_src() { ok "ULC source: $1 still prints: $2" "$(grep -qF -- "$2" "$here/../../$1" && echo 0 || echo 1)"; }
ulc_src deploy/wfp/lib.sh 'echo "the new $6 $3 did not go live in'
ulc_src deploy/wfp/lib.sh 'echo "could not reach $1 to read $6'
ulc_src deploy/wfp/lib.sh 'echo "the site did not answer in ${cap} s'
ulc_src deploy/wfp/site 'echo "site $s: the site did not answer 200 after the update"'
ulc_src deploy/wfp/site 'to read the home page'
ulc_src deploy/wfp/site 'echo "site $s: upload failed:"'
ulc_src deploy/wfp/site 'echo "site $s: the data restore FAILED;'
ulc_src deploy/wfp/site 'echo "site $s: DATA RESTORE FAILED:'
ulc_src deploy/wfp/site 'echo "site $s: the build failed;'
ulc_src deploy/deploy.sh 'echo "deploy: the upload failed; the deploy stops"'
ulc_src deploy/deploy.sh 'echo "deploy: the WordPress install failed; the deploy stops"'
ulc_src deploy/deploy.sh 'echo "build.sh failed:"'
ulc_src deploy/deploy.sh 'echo "prepare.sh failed:'
ulc_src deploy/deploy.sh 'echo "opcache.sh failed;'
D=$T/upg-cls; mkdir -p "$D"; echo 1 > "$D/deploy.rc"; echo "deploy: the upload failed; the deploy stops" > "$D/deploy.out"; redeploy "$here/box-job.sh" "$D" approach-a
ok "#4108: a failed redeploy returns non-zero, sets UPG_CLASS=upload and logs the class, the site as its own word" "$([ "$(cat "$D/rc")" = 1 ] && [ "$(cat "$D/class")" = upload ] && grep -qx 'upgrade_deploy_exit:1 site=bl1203a class=upload' "$D/log" && echo 0 || echo 1)"
ok "#4108: the public lines of a failed upgrade pass the box log filter; with the full sha the job line is withheld" "$(PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$here" python3 - <<'PYF' && echo 0 || echo 1
import sys, boxlog_ship as b
ok = lambda s: b.filter_line(s, [])[1] == "ok"
line = "2026-12-23T00:00:00Z job FAILED: arm upgrade: the deploy of %s over the site failed class=build-not-live;"
full = "a1b2c3d4" * 5
sys.exit(0 if ok(line % full[:12]) and not ok(line % full) and ok("2026-12-23T00:00:00Z upgrade_deploy_exit:1 site=cqdfh0pb03wp class=build-not-live") else 1)
PYF
)"
ok "#4108: the jobfail line carries the short sha and the class" "$(grep -qF 'jobfail "arm upgrade: the deploy of ${PF_SHA:0:12} over the site failed class=$UPG_CLASS"' "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ulc1.sh" '{ print "build-not-live"; exit }' '{ exit }'
ok "MUTANT the build stop line is not read: ULC wait-build goes red" "$([ "$(ulc "$T/m/ulc1.sh" "the new build a did not go live in 60 s\n")" = build-not-live ] && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/ulc2.sh" 'then echo data-import; return 0; fi' 'then :; fi'
ok "MUTANT a failed restore is not read first: ULC import goes red" "$([ "$(ulc "$T/m/ulc2.sh" "the new build a did not go live in 60 s\nsite s: the data restore FAILED;\n")" = data-import ] && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/ulc3.sh" 'else add_log_class "$f"; fi' 'else tail -n 1 "$f"; fi'
ok "MUTANT an unknown log echoes its text: ULC unknown goes red" "$([ "$(ulc "$T/m/ulc3.sh" "odd $UL_SEC\n")" = other ] && echo 1 || echo 0)"

echo "-- #4702: the Workers for Platforms upgrade runs ENGINE_UPGRADE=1 only when the two releases pin different engines"
EG=$T/eng; mkdir -p "$EG/repo/runtime"
eg() { git -C "$EG/repo" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "$@"; }
egc() {  # egc <wasm> <js>: a commit with that runtime/engine.lock; prints its sha
  printf '# fixture\nLEAN_WASM_SHA256=%s\nLEAN_JS_SHA256=%s\n' "$1" "$2" > "$EG/repo/runtime/engine.lock"
  eg add -A && eg commit -qm c --allow-empty && eg rev-parse HEAD
}
H1=$(printf '1%.0s' $(seq 64)); H2=$(printf '2%.0s' $(seq 64)); H3=$(printf '3%.0s' $(seq 64))
eg init -q
EOLD=$(egc "$H1" "$H2"); ESAME=$(egc "$H1" "$H2"); EWASM=$(egc "$H3" "$H2"); EJS=$(egc "$H1" "$H3"); EBAD=$(egc "${H1%1}" "$H2"); EUP=$(egc "$H1" ZZ)
eg rm -q runtime/engine.lock; eg commit -qm gone; EGONE=$(eg rev-parse HEAD)
wfpup() {  # wfpup <script> <dir> <kind> <from> <to> [ambient ENGINE_UPGRADE]: the real upgrade_redeploy; deploy/wfp/site records the variable it was given
  local sc=$1 D=$2 kind=$3 from=$4 to=$5 amb=${6:-}
  mkdir -p "$D/stage"; cp -R "$EG/repo" "$D/pf"; mkdir -p "$D/pf/deploy/wfp"
  printf '#!/bin/bash\necho "wfp-site $* engine=${ENGINE_UPGRADE-unset}" >> "%s/calls"\nexit 0\n' "$D" > "$D/pf/deploy/wfp/site"; chmod +x "$D/pf/deploy/wfp/site"
  : > "$D/calls"; : > "$D/log"; : > "$D/jobfail"
  ( ROOT=$D; PFD=$D/pf; O=$D/stage; C=tests/conformance; SITE_KIND=$kind; TS=""; PF_SHA=$to; UPGRADE_FROM_SHA=$from; MYSQL_PROVIDER=planetscale
    [ -z "$amb" ] || export ENGINE_UPGRADE=$amb
    for f in engine_pin upgrade_redeploy upgrade_log_class add_log_class deploy_site cred mysql_pw mysql_env az_box; do eval "$(fn "$sc" $f)"; done
    log() { echo "$*" >> "$D/log"; }; jobfail() { echo "$*" >> "$D/jobfail"; }; bash() { echo IMPORT_CONTENT=/x; }
    cd "$D/pf" && upgrade_redeploy bl4702a WP; echo $? > "$D/rc"; echo "$UPG_CLASS" > "$D/class" ) > "$D/harness.out" 2>&1
}
eng_ran() { [ "$(cat "$1/rc")" = 0 ] && grep -qx "wfp-site update bl4702a engine=$2" "$1/calls"; }
eng_refused() { [ "$(cat "$1/rc")" != 0 ] && [ ! -s "$1/calls" ] && [ "$(cat "$1/class")" = engine-pin-unreadable ] && grep -q 'engine pin is unreadable' "$1/jobfail"; }
for k in a b-dosql; do
  wfpup "$here/box-job.sh" "$T/e-$k-w" $k "$EOLD" "$EWASM"; ok "ENG $k: another wasm pin: ENGINE_UPGRADE=1, and the log says so" "$(eng_ran "$T/e-$k-w" 1 && grep -qx 'arm upgrade: the two releases pin different engines: the site update runs with ENGINE_UPGRADE=1' "$T/e-$k-w/log" && echo 0 || echo 1)"
  wfpup "$here/box-job.sh" "$T/e-$k-s" $k "$EOLD" "$ESAME" 1; ok "ENG $k: equal pins: ENGINE_UPGRADE is unset, even when the job environment had it" "$(eng_ran "$T/e-$k-s" unset && ! grep -q ENGINE_UPGRADE "$T/e-$k-s/log" && echo 0 || echo 1)"
done
wfpup "$here/box-job.sh" "$T/e-js" a "$EOLD" "$EJS"; ok "ENG: another js pin alone is another engine" "$(eng_ran "$T/e-js" 1 && echo 0 || echo 1)"
n=0; for pair in "$EGONE $EWASM" "$EOLD $EGONE" "$EBAD $EWASM" "$EOLD $EUP" "$H1 $EWASM"; do
  n=$((n+1)); read -r f to <<< "$pair"
  wfpup "$here/box-job.sh" "$T/e-r$n" b-dosql "$f" "$to"; ok "ENG refusal $n: an unreadable or non-hex pin runs no update and fails the job" "$(eng_refused "$T/e-r$n" && echo 0 || echo 1)"
done
EREF='this run would build another engine than the site runs; refused. Use the recorded engine (PHP_ENGINE=npm, or PF_ENGINE_JS and PF_ENGINE_WASM), or rerun with ENGINE_UPGRADE=1 to change the engine and keep the recorded content inputs.'
ulc_case engine engine-refused "  engine: x\n$EREF\nsite s: update refused; nothing was changed\n"
ulc_src deploy/wfp/lib.sh 'echo "this run would build another engine than the site runs; refused.'
ok "ENG: the two new public lines pass the box log filter" "$(PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$here" python3 - <<'PYF' && echo 0 || echo 1
import sys, boxlog_ship as b
lines = ("arm upgrade: the two releases pin different engines: the site update runs with ENGINE_UPGRADE=1",
         "upgrade_deploy_exit:2 site=cqaxnrwb04wp class=engine-refused",
         "arm upgrade: an engine pin (runtime/engine.lock at the old release or at PF_SHA) is unreadable or not 64 hex: refused, no update was run")
sys.exit(0 if all(b.filter_line("2026-12-25T00:00:00Z " + l, [])[1] == "ok" for l in lines) else 1)
PYF
)"
mutate "$here/box-job.sh" "$T/m/eng1.sh" '[ -z "$engine" ] || export ENGINE_UPGRADE=1' ':'
wfpup "$T/m/eng1.sh" "$T/m-eng1" a "$EOLD" "$EWASM"; ok "MUTANT ENGINE_UPGRADE is never exported: ENG different pins goes red" "$(eng_ran "$T/m-eng1" 1 && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/eng2.sh" '[ "$old" = "$new" ] || {' 'false || {'
wfpup "$T/m/eng2.sh" "$T/m-eng2" a "$EOLD" "$ESAME"; ok "MUTANT the pins are not compared: ENG equal pins goes red" "$(eng_ran "$T/m-eng2" unset && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/eng3.sh" '    unset ENGINE_UPGRADE; ' '    '
wfpup "$T/m/eng3.sh" "$T/m-eng3" a "$EOLD" "$ESAME" 1; ok "MUTANT an ambient ENGINE_UPGRADE is kept: ENG equal pins goes red" "$(eng_ran "$T/m-eng3" unset && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/eng4.sh" '[[ $w =~ ^[0-9a-f]{64}$ && $j =~ ^[0-9a-f]{64}$ ]] || return 1' ':'
wfpup "$T/m/eng4.sh" "$T/m-eng4" b-dosql "$EBAD" "$EWASM"; ok "MUTANT a short pin is accepted: ENG refusal goes red" "$(eng_refused "$T/m-eng4" && echo 1 || echo 0)"

echo "-- mr1214 import arm (c15, 2026-12-16): the updates carry CONFORMANCE=on, the Turnstile pair and WOO_ACTIVE=1, and the plain update the recorded secret"
imparm() {  # imparm <script> <dir>: the real import_arm_run; edges stubbed; deploy/wfp/site is a stand-in that applies the REAL deploy/conformance.sh check, a recorded-secret rule and a woocommerce-in-the-build rule
  local sc=$1 D=$2
  mkdir -p "$D/pf/deploy/wfp" "$D/stage" "$D/content/wp-content" "$D/state"
  printf 'SQL\n' | gzip > "$D/sample-store.sql.gz"
  cat > "$D/pf/deploy/wfp/site" <<'EOT'
#!/bin/bash
cmd=$1; name=$2; st=$BOX_D/state
echo "$cmd conf=${CONFORMANCE:-} throw=${THROWAWAY:-} secret=${TURNSTILE_SECRET:+SET} woo=${WOO_ACTIVE:-} repl=${REPLACE_INPUTS:-} mu=${IMPORT_MU_PLUGINS:+SET} pc=${POST_CHECK:-}" >> "$BOX_D/calls"
case $cmd in
  import)
    [ -z "${DRY_RUN:-}" ] || exit 1
    [ -e "$st/woo" ] || { echo "NOT IN THE BUILD (the site will not look or work the same): plugin woocommerce/woocommerce.php"; exit 1; }
    : > "$st/imported"; exit 0 ;;
  update)
    . "$BOX_REPO/deploy/conformance.sh"
    if [ -e "$st/conf" ] && [ -z "${IMPORT_MU_PLUGINS:-}" ]; then IMPORT_MU_PLUGINS=pf-conformance-throwaway.php; fi   # the recorded inputs
    ROOT=$BOX_REPO conformance_check "$name" || exit 2
    if [ -e "$st/secret" ] && [ -z "${TURNSTILE_SECRET:-}" ]; then echo "  settings: a required secret is missing from this run: export it, or drop it on purpose with DROP_SETTINGS" >&2; exit 2; fi
    [ -n "${IMPORT_MU_PLUGINS:-}" ] && : > "$st/conf"
    [ "${WOO_ACTIVE:-}" = 1 ] && : > "$st/woo"
    if [ "${POST_CHECK:-1}" = 0 ]; then echo "site $name: the post-install check is SKIPPED (POST_CHECK=0)"
    elif [ ! -e "$st/imported" ]; then echo "FAIL product page: GET /wp-json/wc/store/v1/products answered [404] (WooCommerce is on); no product page to check"; echo "site $name: UPDATED, but the post-install check FAILED" >&2; exit 1; fi
    exit 0 ;;
esac
EOT
  chmod +x "$D/pf/deploy/wfp/site"
  ( export BOX_D=$D BOX_REPO=$here/../..; ROOT=$D; PFD=$D/pf; O=$D/stage; C=tests/conformance; SITE_WP=bl1203a; SUB=s; TS="TURNSTILE_LOGIN=off TURNSTILE_LOSTPASSWORD=off TURNSTILE_SITEKEY=1x00000000000000000000AA TURNSTILE_SECRET=1x0000000000000000000000000000000AA"
    eval "$(fn "$sc" import_arm_run)"
    log() { :; }; jobfail() { echo "$*" >> "$D/jobfails"; }; mysql_env() { :; }; stack_env() { :; }; tmo() { shift; "$@"; }
    site_url() { echo https://bl1203a.s.workers.dev; }
    addsite() { : > "$D/state/secret"; return 0; }
    bash() { echo "IMPORT_CONTENT=$D/content/wp-content IMPORT_PLUGINS='wp-mail-logging' IMPORT_MU_PLUGINS='pf-conformance-throwaway.php pf-conformance-gaps.php'"; }
    curl() { case "$*" in *-w*) printf 200;; *) printf 'HTTP/1.1 200 OK\r\nX-WP-Total: 2609\r\n';; esac; }
    import_arm_run; echo $? > "$D/rc" ) > "$D/harness.out" 2>&1
}
D=$T/imp-ok; imparm "$here/box-job.sh" "$D"
ok "IMP1: with the fixes every step passes (add, update, import, plain update; no job failure)" "$([ "$(cat "$D/rc")" = 0 ] && [ ! -s "$D/jobfails" ] && grep -q '^update with IMPORT_\* and REPLACE_INPUTS=1: rc 0$' "$D/stage/import-result.txt" && grep -q '^site import: rc 0$' "$D/stage/import-result.txt" && grep -q '^plain update after the import: rc 0$' "$D/stage/import-result.txt" && echo 0 || echo 1)"
ok "IMP2: the content update carries CONFORMANCE=on, THROWAWAY=1, the Turnstile secret, WOO_ACTIVE=1 and REPLACE_INPUTS=1" "$(grep -q '^update conf=on throw=1 secret=SET woo=1 repl=1 mu=SET pc=0$' "$D/calls" && echo 0 || echo 1)"
ok "IMP3: the plain update carries CONFORMANCE=on, THROWAWAY=1 and the Turnstile secret, and NO WOO_ACTIVE and no REPLACE_INPUTS (the recorded inputs are used)" "$(grep -q '^update conf=on throw=1 secret=SET woo= repl= mu= pc=$' "$D/calls" && echo 0 || echo 1)"
ok "IMP4: the skip of the post-install check is recorded in import-result.txt, and the plain update after the import ran the check (no skip line in its log)" "$(grep -q '^update: post-install check SKIPPED on purpose' "$D/stage/import-result.txt" && ! grep -q SKIPPED "$D/stage/import-plain-update.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/imp1.sh" 'eval "export $line $TS"; export CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1 BUILD=1 WOO_ACTIVE=1 REPLACE_INPUTS=1 POST_CHECK=0;' 'eval "export $line"; export REPLACE_INPUTS=1;'
D=$T/m-imp1; imparm "$T/m/imp1.sh" "$D"
ok "MUTANT the update as it was (c15): refused (rc 2), 'needs CONFORMANCE=on', then the import fails too" "$([ -s "$D/jobfails" ] && grep -q '^update with IMPORT_\* and REPLACE_INPUTS=1: rc 2$' "$D/stage/import-result.txt" && grep -q 'needs CONFORMANCE=on' "$D/stage/import-update.log" && grep -q '^site import: rc 1$' "$D/stage/import-result.txt"; echo $?)"
mutate "$here/box-job.sh" "$T/m/imp4.sh" ' REPLACE_INPUTS=1 POST_CHECK=0;' ' REPLACE_INPUTS=1;'
D=$T/m-imp4; imparm "$T/m/imp4.sh" "$D"
ok "MUTANT no POST_CHECK=0 on the content update (c16): its post-install check fails (rc 1, 404), the skip line is missing and the arm fails" "$(grep -q '^update with IMPORT_\* and REPLACE_INPUTS=1: rc 1$' "$D/stage/import-result.txt" && grep -q 'post-install check FAILED' "$D/stage/import-update.log" && grep -q 'skip line was not printed' "$D/jobfails"; echo $?)"
mutate "$here/box-job.sh" "$T/m/imp2.sh" 'eval "export $TS"; export CONFORMANCE=on THROWAWAY=1; stack_env' 'stack_env'
D=$T/m-imp2; imparm "$T/m/imp2.sh" "$D"
ok "MUTANT the plain update as it was (c15): refused (rc 2), the arm fails with the plain-update line" "$(grep -q '^plain update after the import: rc 2$' "$D/stage/import-result.txt" && grep -q 'the plain update after the import exit 2' "$D/jobfails"; echo $?)"
mutate "$here/box-job.sh" "$T/m/imp3.sh" 'THROWAWAY=1 OBSERVABILITY=1 BUILD=1 WOO_ACTIVE=1 REPLACE_INPUTS=1 POST_CHECK=0;' 'THROWAWAY=1 OBSERVABILITY=1 BUILD=1 REPLACE_INPUTS=1 POST_CHECK=0;'
D=$T/m-imp3; imparm "$T/m/imp3.sh" "$D"
ok "MUTANT no WOO_ACTIVE=1 on the update: woocommerce is not in the build, the import is refused (rc 1)" "$(grep -q '^site import: rc 1$' "$D/stage/import-result.txt" && grep -q 'NOT IN THE BUILD' "$D/stage/import-run.log"; echo $?)"
echo "== mr1214 azdb: the box makes its own databases and users (MYSQL_PROVIDER=azure), and finalize drops them"
AZMADE=MADEpwCANARY0123456789abcdefghijklmnop   # the password the stand-in site_db.py hands back
azroot() {  # azroot <root> [host]: a box root whose creds.env is the broker's key set, with a stand-in deploy/azure-mysql/site_db.py that logs every call and writes the credential file
  local r=$1; mkroot "$r" "$here"; az_creds "$r" x "${2:-$AZH}"
  mkdir -p "$r/pf/deploy/azure-mysql"
  cat > "$r/pf/deploy/azure-mysql/site_db.py" <<'EOT'
import json, os, sys
def vendored_ca_pem():
    return "-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n"
def main(a):
    r = os.environ["BOX_ROOT"]
    def opt(n):
        return a[a.index(n) + 1] if n in a else ""
    open(r + "/sitedb.order", "a").write("%s keep=%s creates=%s adminpwinargv=%s\n" % (a[0], opt("--keep-tag"), opt("--creates"), "yes" if any("pwCANARY" in x or "AdminPw" in x for x in a) else "no"))
    open(r + "/sitedb.calls", "a").write("%s db=%s user=%s adminpw=%s host=%s argvhaspw=%s\n" % (a[0], opt("--database"), opt("--user"), "SET" if os.environ.get("AZ_MYSQL_ADMIN_PASSWORD") else "none", os.environ.get("AZ_MYSQL_HOST", ""), "yes" if any("pwCANARY" in x for x in a) else "no"))
    if a[0] == "create":
        if os.path.exists(r + "/sitedb.fail"):
            print("site_db: REFUSED: a rule said no")
            return 1
        if os.path.exists(r + "/sitedb.kill"):
            return 137
        db = "wrongdb" if os.path.exists(r + "/sitedb.wrongdb") else opt("--database")
        fd = os.open(opt("--out"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump({"host": os.environ["AZ_MYSQL_HOST"], "port": 3306, "database": db, "user": opt("--user"), "password": os.environ["AZMADE"]}, f)
        print("created database %s" % opt("--database"))
    elif a[0] == "sweep":
        if os.path.exists(r + "/sweep.fail"):
            print("site_db: could not finish: az sweep: LEFT BEHIND, 1 of 1 db and 0 users from other rounds read back still there")
            return 2
        print("az sweep: dropped 1 db, 2 users from other rounds tags=cq254b")
    elif a[0] == "room":
        if os.path.exists(r + "/room.full"):
            print("site_db: REFUSED: az room: 630/800, need 210")
            return 1
        print("az room: 0/800, need 210, fits")
    elif a[0] == "drop":
        if os.path.exists(r + "/drop.fail"):
            print("site_db: could not finish: mysql exited 1")
            return 2
        print("dropped")
    return 0
if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
EOT
  cat > "$r/body.sh" <<'EOT'
az_provision; echo $? > "$BOX_ROOT/prov.rc"
echo "the job logged: $AZMADE and $(cred AZ_MYSQL_ADMIN_PASSWORD)"
EOT
}
azrun() { local r=$1 sc=$2; shift 2; run "$r" "$sc" SITE_KIND=approach-a MYSQL_PROVIDER=azure AZMADE=$AZMADE "$@"; }
azcalls() { grep -c "^$2 " "$1/sitedb.calls" 2>/dev/null || true; }
R=$T/azd; azroot "$R"; azrun "$R" "$here/box-job.sh"; mkdir "$R/x"; tar -xzf "$R/out/out.tgz" -C "$R/x" 2>/dev/null
ok "AZD1: provisioning exits 0 and finalize ships (exit 0, out.tgz)" "$([ "$(cat "$R/prov.rc")" = 0 ] && [ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
ok "AZD2: one create for each of the three arms, on the arm's site name, with the admin password in the child environment (positive control) and never in argv" "$([ "$(azcalls "$R" create)" = 3 ] && grep -q '^create db=bl1203a user=bl1203au[0-9a-f]\{6\} adminpw=SET host=pfaz-test.mysql.database.azure.com argvhaspw=no$' "$R/sitedb.calls" && grep -q '^create db=bl1203b ' "$R/sitedb.calls" && grep -q '^create db=bl1203c ' "$R/sitedb.calls" && echo 0 || echo 1)"
ok "AZD3: creds.env now holds the derived keys: host, PLACEMENT azure:eastus2, and per arm the database, user and the password site_db made" "$(grep -qx 'MYSQL_HOST=pfaz-test.mysql.database.azure.com' "$R/creds.env" && grep -qx 'PLACEMENT=azure:eastus2' "$R/creds.env" && grep -qx 'MYSQL_DATABASE_WP=bl1203a' "$R/creds.env" && grep -qE '^MYSQL_USER_WCAPI=bl1203cu[0-9a-f]{6}$' "$R/creds.env" && grep -qx "MYSQL_PASSWORD_WC=$AZMADE" "$R/creds.env" && echo 0 || echo 1)"
ok "AZD4: finalize dropped every database and user it made, the same pairs, and read each back gone (exit 0 in job.log)" "$([ "$(azcalls "$R" drop)" = 3 ] && [ "$(grep '^create' "$R/sitedb.calls" | awk '{print $2,$3}' | sort)" = "$(grep '^drop' "$R/sitedb.calls" | awk '{print $2,$3}' | sort)" ] && grep -q 'az_drop_bl1203a_exit:0' "$R/out/job.log" && grep -q 'az_drop_bl1203c_exit:0' "$R/out/job.log" && echo 0 || echo 1)"
ok "AZD5: the job logged both secrets (positive control, in the raw job log) and neither is in out.tgz, /root/out or the box.log" "$(grep -q "$AZMADE" "$R/job.raw" && grep -q "$AZPW" "$R/job.raw" && ! grep -rqa "$AZMADE\\|$AZPW" "$R/x" "$R/out" "$R/box.log" && echo 0 || echo 1)"
ok "AZD6: resources.txt names the made databases and users before the sites, with no password" "$(grep -q '^azure-mysql-database bl1203a user bl1203au' "$R/x/resources.txt" && ! grep -q "$AZMADE" "$R/x/resources.txt" && echo 0 || echo 1)"
R=$T/azd-arms; azroot "$R"; azrun "$R" "$here/box-job.sh" ARMS=wc
ok "AZD7: ARMS=wc makes only the wc database (the arm tags decide), and the wp keys are not derived" "$([ "$(azcalls "$R" create)" = 1 ] && grep -q '^create db=bl1203b ' "$R/sitedb.calls" && ! grep -q '^MYSQL_.*_WP=' "$R/creds.env" && echo 0 || echo 1)"
R=$T/azd-cache; azroot "$R"; azrun "$R" "$here/box-job.sh" ARMS=cache WP_STORE=preloaded
ok "AZD8: ARMS=cache alone makes the STORE database only (the arm runs on the store login, never the clean wp database; pagefeather#3512)" "$([ "$(azcalls "$R" create)" = 1 ] && grep -q '^create db=bl1203d ' "$R/sitedb.calls" && grep -q '^MYSQL_PASSWORD_STORE=' "$R/creds.env" && ! grep -q '^MYSQL_PASSWORD_WP=' "$R/creds.env" && echo 0 || echo 1)"
# the failure paths
R=$T/azd-dropfail; azroot "$R"; : > "$R/drop.fail"; azrun "$R" "$here/box-job.sh"
ok "AZD9: a drop that does not read back gone is exit 21, named in job.log, and the run still ships (fail closed, not silent)" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'AZURE DATABASE bl1203a AND USER bl1203au[0-9a-f]* STILL THERE' "$R/out/job.log" && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
R=$T/azd-createfail; azroot "$R"; : > "$R/sitedb.fail"; azrun "$R" "$here/box-job.sh"
ok "AZD10: a create that fails stops the tier (provision exit 1, tier.stop), derives no key, and finalize drops nothing (nothing was made)" "$([ "$(cat "$R/prov.rc")" = 1 ] && [ -e "$R/tier.stop" ] && ! grep -q '^MYSQL_PASSWORD_WP=' "$R/creds.env" && [ "$(azcalls "$R" drop)" = 0 ] && echo 0 || echo 1)"
R=$T/azd-wrongdb; azroot "$R"; : > "$R/sitedb.wrongdb"; azrun "$R" "$here/box-job.sh"
ok "AZD11: a credential file that is not for the requested database is refused (provision exit 1, no key derived, no credential file left), and what was made is still dropped" "$([ "$(cat "$R/prov.rc")" = 1 ] && ! grep -q '^MYSQL_PASSWORD_WP=' "$R/creds.env" && [ ! -e "$R/az/cred-WP.json" ] && [ "$(azcalls "$R" drop)" = 1 ] && echo 0 || echo 1)"
R=$T/azd-pfm; azroot "$R" pf-mysql-2.mysql.database.azure.com; azrun "$R" "$here/box-job.sh"
ok "AZD12: a pf-mysql* host is refused at the point of use too (the preflight is not the only guard): provision exit 1, site_db.py never called" "$([ "$(cat "$R/prov.rc")" = 1 ] && [ ! -e "$R/sitedb.calls" ] && echo 0 || echo 1)"
ld=$T/azd-load; mkroot "$ld" "$here"; az_creds "$ld"
loadaz() { ( ROOT=$2; eval "$(fn "$1" cred)"; eval "$(fn "$1" load_creds)"; load_creds; printf '%s|%s' "$(env | grep -c '^AZ_MYSQL_ADMIN_PASSWORD=')" "${AZ_MYSQL_HOST:-}" ); }
ok "AZD13: after load_creds the admin password is in NO job-level env (0 names); the public host did load" "$([ "$(loadaz "$here/box-job.sh" "$ld")" = "0|$AZH" ] && echo 0 || echo 1)"
# ---- pagefeather#3457: the sweep of other rounds and the room check, before the first create
azord() { cut -d" " -f1 "$1/sitedb.order" 2>/dev/null | tr "\n" ","; }
R=$T/azs1; azroot "$R"; azrun "$R" "$here/box-job.sh" SITE_TAG=cqzzzzw
ok "AZS1: a round box sweeps first, then reads the room, then makes its three databases (order: sweep, room, create x3), the keep-tag is its own round tag cqzzzz" "$([ "$(azord "$R")" = "sweep,room,create,create,create,drop,drop,drop," ] && grep -q '^sweep keep=cqzzzz ' "$R/sitedb.order" && grep -q '^room keep= creates=3 ' "$R/sitedb.order" && echo 0 || echo 1)"
ok "AZS1b: the sweep line is in job.log and is a fine streamed line (counts and tags, under 240, no long token)" "$(l=$(grep -a 'az sweep: dropped' "$R/out/job.log" | head -1); [ -n "$l" ] && [ "${#l}" -lt 240 ] && ! printf %s "$l" | grep -qE '[A-Za-z0-9_-]{32,}|[@#`]|::' && echo 0 || echo 1)"
ok "AZS1c: the admin password is in no argv of the sweep or the room (the stand-in saw argvs) and not in out.tgz" "$(! grep -q 'adminpwinargv=yes' "$R/sitedb.order" && echo 0 || echo 1)"
R=$T/azs2; azroot "$R"; azrun "$R" "$here/box-job.sh"
ok "AZS2: control, a SITE_TAG that is not a round box (bl1203) never sweeps; the room is still read" "$([ "$(azord "$R")" = "room,create,create,create,drop,drop,drop," ] && echo 0 || echo 1)"
R=$T/azs3; azroot "$R"; : > "$R/sweep.fail"; azrun "$R" "$here/box-job.sh" SITE_TAG=cqzzzzw
ok "AZS3: a sweep whose drop did not read back gone is a named jobfail, the tier stops, and not one database is made" "$([ "$(cat "$R/prov.rc")" = 1 ] && [ -e "$R/tier.stop" ] && grep -q '^az sweep: dropping the other rounds databases did not read back gone (exit 2)$' "$R/jobfail.txt" && [ "$(azcalls "$R" create)" = 0 ] && echo 0 || echo 1)"
R=$T/azs4; azroot "$R"; : > "$R/room.full"; azrun "$R" "$here/box-job.sh" SITE_TAG=cqzzzzw
ok "AZS4: a full server is a jobfail that names used, max and need, and no database is made" "$([ "$(cat "$R/prov.rc")" = 1 ] && [ -e "$R/tier.stop" ] && grep -qx 'az room: 630/800, need 210' "$R/jobfail.txt" && [ "$(azcalls "$R" create)" = 0 ] && echo 0 || echo 1)"
R=$T/azs5; azroot "$R"; azrun "$R" "$here/box-job.sh" ARMS=wc SITE_TAG=cqzzzzw
ok "AZS5: the room asks for one create per arm tag (ARMS=wc: creates=1)" "$(grep -q '^room keep= creates=1 ' "$R/sitedb.order" && echo 0 || echo 1)"
R=$T/azs6; azroot "$R"; azrun "$R" "$here/box-job.sh" ARMS="wp wc wc-api serial cache latency" WP_STORE=preloaded SITE_TAG=cqzzzzw
ok "AZS6, pagefeather#3512: a job that needs the store site asks the room for FOUR creates (the clean wp, wc, wc-api and the store database), and makes four" "$(grep -q '^room keep= creates=4 ' "$R/sitedb.order" && [ "$(azcalls "$R" create)" = 4 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azs6.sh" 'serial) echo STORE;;' 'serial) echo WP;;'
R=$T/m-azs6; azroot "$R"; azrun "$R" "$T/m/azs6.sh" ARMS="serial wc" WP_STORE=preloaded SITE_TAG=cqzzzzw
ok "MUTANT serial takes the wp database: the store database is not made (AZD8 and AZS6 go red)" "$(grep -q '^create db=cqzzzzwd ' "$R/sitedb.calls" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/azs-a.sh" '  az_sweep || { : > "$ROOT/tier.stop"; return 1; }' '  true'
R=$T/m-azs-a; azroot "$R"; azrun "$R" "$T/m/azs-a.sh" SITE_TAG=cqzzzzw
ok "MUTANT no sweep: AZS1 goes red (the sweep is never called)" "$(grep -q '^sweep' "$R/sitedb.order" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/azs-b.sh" '  az_sweep || { : > "$ROOT/tier.stop"; return 1; }' '  az_sweep || true'
R=$T/m-azs-b; azroot "$R"; : > "$R/sweep.fail"; azrun "$R" "$T/m/azs-b.sh" SITE_TAG=cqzzzzw
ok "MUTANT a failed sweep is ignored: AZS3 goes red (databases are made after a refused drop)" "$([ "$(azcalls "$R" create)" -gt 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azs-c.sh" '  az_room || { : > "$ROOT/tier.stop"; return 1; }' '  az_room || true'
R=$T/m-azs-c; azroot "$R"; : > "$R/room.full"; azrun "$R" "$T/m/azs-c.sh" SITE_TAG=cqzzzzw
ok "MUTANT a full server is ignored: AZS4 goes red (databases are made on a full server)" "$([ "$(azcalls "$R" create)" -gt 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azs-d.sh" '"${SITE_TAG:0:6}"' 'x'
R=$T/m-azs-d; azroot "$R"; azrun "$R" "$T/m/azs-d.sh" SITE_TAG=cqzzzzw
ok "MUTANT the box passes the wrong keep-tag: AZS1 goes red (keep is not cqzzzz)" "$(grep -q '^sweep keep=cqzzzz ' "$R/sitedb.order" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/m/azs-e.sh" '  [[ ${SITE_TAG:-} =~ ^cq[a-z0-9]{4}[pw]$ ]] || return 0' '  true'
R=$T/m-azs-e; azroot "$R"; azrun "$R" "$T/m/azs-e.sh"
ok "MUTANT the round-box guard removed: AZS2 goes red (a non-round SITE_TAG sweeps)" "$(grep -q '^sweep' "$R/sitedb.order" && echo 0 || echo 1)"
# mutants: each removes ONE guard and the matching assertion must go red
mutate "$here/box-job.sh" "$T/m/azm1.sh" '  az_drop_all || { azl=1; rc=21; }' '  true || { azl=1; rc=21; }'
R=$T/m-azm1; azroot "$R"; azrun "$R" "$T/m/azm1.sh"
ok "MUTANT finalize does not drop: AZD4 goes red (0 drops after 3 creates)" "$([ "$(azcalls "$R" drop)" = 0 ] && [ "$(azcalls "$R" create)" = 3 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azm2.sh" '  az_drop_all || { azl=1; rc=21; }' '  az_drop_all || { azl=1; }'
R=$T/m-azm2; azroot "$R"; : > "$R/drop.fail"; azrun "$R" "$T/m/azm2.sh"
ok "MUTANT a failed drop no longer sets exit 21: AZD9 goes red (the run exits 0 with a database left)" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azm3.sh" '    ! az_box || pwenv+=("AZ_MYSQL_ADMIN_PASSWORD=$(cred AZ_MYSQL_ADMIN_PASSWORD)")' ''
R=$T/m-azm3; azroot "$R"; azrun "$R" "$T/m/azm3.sh"
ok "MUTANT the admin password is not given to the scan gather: finalize STOPs (nothing ships but STOP.txt), so the mask list needs it" "$([ "$(ls "$R/out")" = STOP.txt ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azm4.sh" 'if c.get("host") != host or c.get("database") != d or c.get("user") != u:' 'if False:'
R=$T/m-azm4; azroot "$R"; : > "$R/sitedb.wrongdb"; azrun "$R" "$T/m/azm4.sh"
ok "MUTANT the credential file is not matched to the request: AZD11 goes red (a key for the wrong database is derived)" "$([ "$(cat "$R/prov.rc")" = 0 ] && grep -q '^MYSQL_PASSWORD_WP=' "$R/creds.env" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azm5.sh" '|| { jobfail "azure database for arm tag $t was not made"; : > "$ROOT/tier.stop"; return 1; }' '|| { :; }'
R=$T/m-azm5; azroot "$R"; : > "$R/sitedb.fail"; azrun "$R" "$T/m/azm5.sh"
ok "MUTANT a failed create does not stop the provision: AZD10 goes red (exit 0, no tier stop)" "$([ "$(cat "$R/prov.rc")" = 0 ] && [ ! -e "$R/tier.stop" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azm6.sh" '  az_admin_check || return 1   # the pf-mysql* deny and the shape rules at THIS point of use (create and drop); 1 = a refusal, nothing was run' ''
R=$T/m-azm6; azroot "$R" pf-mysql-2.mysql.database.azure.com; azrun "$R" "$T/m/azm6.sh"
ok "MUTANT the guard at the point of use removed: AZD12 goes red (site_db.py is called against a pf-mysql* host)" "$([ -s "$R/sitedb.calls" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azm7.sh" "(MYSQL_PASSWORD|AZ_MYSQL_ADMIN_PASSWORD|BOXLOG_)" "(MYSQL_PASSWORD|BOXLOG_)"
ok "MUTANT load_creds loads the admin password again: AZD13 goes red (it is in the job env)" "$([ "$(loadaz "$T/m/azm7.sh" "$ld")" != "0|$AZH" ] && echo 0 || echo 1)"

echo "-- mr1214 azdb: the box waits (bounded) for the firewall rule the lead adds for its IP, before it makes anything"
waitroot() {  # waitroot <root> [host]: an azroot whose mysql client and timeout are stand-ins in <root>/bin (a counter, the failure knobs, no password in argv)
  azroot "$1" "${2:-}"; mkdir -p "$1/bin"
  cat > "$1/bin/mysql" <<'EOT'
#!/bin/bash
echo "probe pwset=${MYSQL_PWD:+yes} argv=$*" >> "$BOX_ROOT/mysql.probes"
cat > /dev/null
n=$(wc -l < "$BOX_ROOT/mysql.probes")
[ ! -e "$BOX_ROOT/mysql.denied" ] || { echo "ERROR 1045 (28000): Access denied for user" >&2; exit 1; }
[ ! -e "$BOX_ROOT/mysql.refusedtext" ] || { echo "ERROR 2003 (HY000): Can't connect: refused" >&2; echo ": refused" >&2; exit 1; }
[ ! -e "$BOX_ROOT/mysql.tls" ] || { echo "ERROR 2026 (HY000): SSL connection error: certificate verify failed" >&2; exit 1; }
[ ! -e "$BOX_ROOT/mysql.down" ] || { echo "ERROR 2002 (HY000): Can't connect to MySQL server" >&2; exit 1; }
[ "$n" -gt "$(cat "$BOX_ROOT/mysql.failfirst" 2>/dev/null || echo 0)" ] || { echo "ERROR 9000 (HY000): Client with IP address is not allowed" >&2; exit 1; }
echo 171
EOT
  fake_timeout "$1/bin/timeout"; chmod +x "$1/bin/mysql"
  cat > "$1/body.sh" <<'EOT'
az_ca_file; az_wait_host; echo $? > "$BOX_ROOT/wait.rc"; echo "$AZ_WAIT_WHY" > "$BOX_ROOT/wait.why"
EOT
}
waitrun() { local r=$1 sc=$2; shift 2; azrun "$r" "$sc" PATH="$r/bin:$PATH" AZ_WAIT_S=5 AZ_WAIT_STEP_S=1 AZ_WAIT_TICK_S=1 "$@"; }
probes() { wc -l < "$1/mysql.probes" 2>/dev/null | tr -d ' '; }
R=$T/w-ok; waitroot "$R"; echo 2 > "$R/mysql.failfirst"; waitrun "$R" "$here/box-job.sh"
ok "WAIT1: the rule arrives after 2 refused logins: the third probe answers, wait exits 0, a progress line was logged, the admin password was in the client env (positive control) and in no argv" "$([ "$(cat "$R/wait.rc")" = 0 ] && [ "$(probes "$R")" = 3 ] && grep -q 'waiting for the firewall rule of this box on pfaz-test' "$R/out/job.log" && grep -q 'admits this box' "$R/out/job.log" && ! grep -q "$AZPW" "$R/mysql.probes" && [ "$(grep -c 'pwset=yes' "$R/mysql.probes")" = 3 ] && grep -q -- '--ssl-mode=VERIFY_IDENTITY' "$R/mysql.probes" && echo 0 || echo 1)"
R=$T/w-down; waitroot "$R"; : > "$R/mysql.down"; t0=$(date +%s); waitrun "$R" "$here/box-job.sh"; t1=$(date +%s)
ok "WAIT2: a host that never answers ends the wait after AZ_WAIT_S (5 s, not forever), exit 1, and the reason names the host: no firewall rule for this box" "$([ "$(cat "$R/wait.rc")" = 1 ] && grep -q 'no firewall rule for this box on pfaz-test.mysql.database.azure.com' "$R/wait.why" && [ $((t1 - t0)) -ge 5 ] && [ $((t1 - t0)) -le 25 ] && [ "$(probes "$R")" -ge 3 ] && echo 0 || echo 1)"
R=$T/w-denied; waitroot "$R"; : > "$R/mysql.denied"; waitrun "$R" "$here/box-job.sh"
ok "WAIT3: an answered but refused admin login ends the wait at once (one probe), and says the login is wrong, not that a rule is missing" "$([ "$(cat "$R/wait.rc")" = 1 ] && [ "$(probes "$R")" = 1 ] && grep -q 'refused the admin login' "$R/wait.why" && echo 0 || echo 1)"
ok "WAIT4: the wait runs before the first Cloudflare call and its failure exits 24 (source order in the job)" "$(awk '/^if ! \{ az_ca_file && az_wait_host; \}; then .*exit 24/{a=NR} /^ver=\$\(cfapi tokens\/verify\)/{b=NR} /^load_creds$/{c=NR} END{exit !(c && a && b && c<a && a<b)}' "$here/box-job.sh" && echo 0 || echo 1)"
ok "WAIT5: AZ_WAIT_S outside 1 to 1800 is refused in the preflight" "$(R=$T/w-bad; mkroot "$R" "$here"; az_creds "$R"; prerun "$R" "$here/box-job.sh" $MYSITES SITE_KIND=a WP_STORE=preloaded MYSQL_PROVIDER=azure AZ_WAIT_S=99999; refused "$R" && grep -q 'AZ_WAIT_S must be' "$R/out/STOP.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/w1.sh" '*"Access denied"*) AZ_WAIT_WHY=' '*"Access dxnied"*) AZ_WAIT_WHY='
R=$T/m-w-denied; waitroot "$R"; : > "$R/mysql.denied"; waitrun "$R" "$T/m/w1.sh"
ok "MUTANT the access-denied answer is not told from a closed firewall: WAIT3 goes red (it keeps probing)" "$([ "$(probes "$R")" -gt 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/w2.sh" "after the box exists)\"; return 1; }" "after the box exists)\"; return 0; }"
R=$T/m-w-down; waitroot "$R"; : > "$R/mysql.down"; waitrun "$R" "$T/m/w2.sh"
ok "MUTANT the timeout returns success: WAIT2 goes red (a box with no rule goes on to make databases)" "$([ "$(cat "$R/wait.rc")" = 0 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/w3.sh" '--ssl-mode=VERIFY_IDENTITY --ssl-ca="$ROOT/azure-ca.pem" -h' '--ssl-mode=PREFERRED --ssl-ca="$ROOT/azure-ca.pem" -h'
R=$T/m-w-ok; waitroot "$R"; waitrun "$R" "$T/m/w3.sh"
ok "MUTANT the probe weakens the TLS mode: the VERIFY_IDENTITY assertion of WAIT1 goes red" "$(grep -q -- '--ssl-mode=VERIFY_IDENTITY' "$R/mysql.probes" && echo 1 || echo 0)"

echo "-- mr1214 azdb: ernst SHOULDs (deny at every point of use, a killed create is recorded, a TLS error is named, no core dump)"
R=$T/azd-kill; azroot "$R"; : > "$R/sitedb.kill"; azrun "$R" "$here/box-job.sh"
ok "AZD14: a create that dies without a word (exit 137) is recorded and dropped: provision exit 1, one create, finalize drops that pair (a clean refusal, exit 1, is not recorded: AZD10)" "$([ "$(cat "$R/prov.rc")" = 1 ] && [ "$(azcalls "$R" create)" = 1 ] && [ "$(azcalls "$R" drop)" = 1 ] && grep -q '^drop db=bl1203a ' "$R/sitedb.calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azm8.sh" 'if [ $rc != 1 ] || grep -aq' 'if [ $rc = 0 ] || grep -aq'
R=$T/m-azm8; azroot "$R"; : > "$R/sitedb.kill"; azrun "$R" "$T/m/azm8.sh"
ok "MUTANT only exit 0 is recorded: AZD14 goes red (the killed create leaves a user and finalize drops nothing)" "$([ "$(azcalls "$R" create)" = 1 ] && [ "$(azcalls "$R" drop)" = 0 ] && echo 0 || echo 1)"
R=$T/w-pfm; waitroot "$R" pf-mysql-2.mysql.database.azure.com; waitrun "$R" "$here/box-job.sh"
ok "AZD15: the firewall wait on a pf-mysql* host is refused at once: exit 1, no probe was made (the first use of the admin password), the reason says refused" "$([ "$(cat "$R/wait.rc")" = 1 ] && [ ! -e "$R/mysql.probes" ] && grep -q 'was refused before any login' "$R/wait.why" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/azm9.sh" '  az_admin_check || return 97   # the first use of the admin password: the pf-mysql* deny here too; 97 is the refusal code (a client exit is never 97), az_wait_host tells it by the code, never by text' ''
R=$T/m-w-pfm; waitroot "$R" pf-mysql-2.mysql.database.azure.com; waitrun "$R" "$T/m/azm9.sh"
ok "MUTANT az_probe has no deny: AZD15 goes red (the admin password is sent to a pf-mysql* host)" "$([ -s "$R/mysql.probes" ] && echo 0 || echo 1)"
R=$T/azd-pfm-drop; azroot "$R" pf-mysql-2.mysql.database.azure.com; printf 'echo "bl1203a bl1203auabc123" > "$BOX_ROOT/az-made.txt"\n' > "$R/body.sh"; azrun "$R" "$here/box-job.sh"
ok "AZD16: a drop against a pf-mysql* host is refused at the point of use: finalize exit 21, STILL THERE named, site_db.py never called" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'AZURE DATABASE bl1203a AND USER bl1203auabc123 STILL THERE' "$R/out/job.log" && [ ! -e "$R/sitedb.calls" ] && echo 0 || echo 1)"
R=$T/m-azd-pfm-drop; azroot "$R" pf-mysql-2.mysql.database.azure.com; printf 'echo "bl1203a bl1203auabc123" > "$BOX_ROOT/az-made.txt"\n' > "$R/body.sh"; azrun "$R" "$T/m/azm6.sh"
ok "MUTANT az_admin_run has no deny: AZD16 goes red (site_db.py drop runs against a pf-mysql* host)" "$([ "$(azcalls "$R" drop)" = 1 ] && echo 0 || echo 1)"
R=$T/w-tls; waitroot "$R"; : > "$R/mysql.tls"; waitrun "$R" "$here/box-job.sh"
ok "WAIT6: a TLS or certificate error ends the wait at once (one probe) and is named as TLS, not as a missing firewall rule" "$([ "$(cat "$R/wait.rc")" = 1 ] && [ "$(probes "$R")" = 1 ] && grep -q 'TLS login' "$R/wait.why" && ! grep -q 'no firewall rule' "$R/wait.why" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/w4.sh" 'case $o in *SSL*|*certificate*|*TLS*)' 'case $o in *SSLx*|*certificatex*|*TLSx*)'
R=$T/m-w-tls; waitroot "$R"; : > "$R/mysql.tls"; waitrun "$R" "$T/m/w4.sh"
ok "MUTANT the TLS answer is not told apart: WAIT6 goes red (it keeps probing and ends as no firewall rule)" "$([ "$(probes "$R")" -gt 1 ] && grep -q 'no firewall rule' "$R/wait.why" && echo 0 || echo 1)"
R=$T/w-rtext; waitroot "$R"; : > "$R/mysql.refusedtext"; waitrun "$R" "$here/box-job.sh"
ok "WAIT7: a client line that holds the text : refused is NOT the check refusal: the wait goes on to the timeout (3 or more probes) and ends as no firewall rule (the check is told by its return code)" "$([ "$(cat "$R/wait.rc")" = 1 ] && [ "$(probes "$R")" -ge 3 ] && grep -q 'no firewall rule' "$R/wait.why" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/w5.sh" 'if [ $prc = 97 ]; then' 'if [ $prc = 97 ] || case $o in *": refused"*) true;; *) false;; esac; then'
R=$T/m-w-rtext; waitroot "$R"; : > "$R/mysql.refusedtext"; waitrun "$R" "$T/m/w5.sh"
ok "MUTANT the refusal is told by its text: WAIT7 goes red (one probe, the wrong reason)" "$([ "$(probes "$R")" = 1 ] && grep -q 'was refused before any login' "$R/wait.why" && echo 0 || echo 1)"
ulim() { awk '/^ulimit -c 0/{a=NR} /^exec >> "\$RAW"/{b=NR} END{exit !(a && b && a<b)}' "$1"; }
ok "AZD17: the job sets ulimit -c 0 before its first output redirect (no core file with the admin password in it)" "$(ulim "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/ul.sh" 'ulimit -c 0   # no core dump' ': # no core dump'
ok "MUTANT ulimit -c 0 removed: AZD17 goes red" "$(ulim "$T/m/ul.sh" && echo 1 || echo 0)"

echo "== mr1214 boxstack (#2548): a broker-named box makes its own state bucket and shared pieces, in order, and removes them after its sites"
BRK="$here/broker"
bsnames() {  # bsnames <stem>: the creds.env name lines of the REAL producer, parallel.box_env(stem) (the broker's own key set, never an invented one)
  python3 -I - "$BRK" "$1" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import parallel
for k, v in sorted(parallel.box_env(sys.argv[2]).items()):
    print("%s=%s" % (k, v))
PY
}
bsroot() {  # bsroot <root> <budget answer> [stem]: a box root with the broker's creds, a fake curl for the Cloudflare API, and stand-ins with the REAL call shape of state-bucket.sh, up.sh, down.sh, r2_temp.py, r2-empty.sh; every call lands in <root>/order.log
  local r=$1 ans=$2 stem=${3:-cq7k2mw-b02}
  mkroot "$r" "$here"; mkdir -p "$r/bin" "$r/api" "$r/pf/deploy/variants"
  bsnames "$stem" >> "$r/creds.env"; printf '%s\n' "$ans" > "$r/budget.answer"; : > "$r/order.log"
  fake_timeout "$r/bin/timeout"
  cat > "$r/bin/curl" <<'EOT'
#!/usr/bin/env python3
import json, os, re, sys
r = os.environ["BOX_ROOT"]; api = r + "/api"
argv = sys.argv[1:]
open(r + "/argv.log", "a").write(" ".join(argv) + "\n")
method, body, cfg, url, i = "GET", "", "", "", 0
while i < len(argv):
    a = argv[i]
    if a in ("-X", "-d", "-K", "-m", "-w", "-H"):
        v = argv[i + 1]
        if a == "-X": method = v
        if a == "-d": body = v
        if a == "-K": cfg = v
        i += 2; continue
    if a.startswith("http"): url = a
    i += 1
auth = ""
if cfg:
    try: auth = open(cfg).read()
    except OSError: pass
m = re.match(r"https://api\.cloudflare\.com/client/v4/accounts/[0-9a-f]{32}/(.*)$", url)
def out(code, ok=True):
    sys.stdout.write(json.dumps({"success": ok}) + "\n%d" % code)
    sys.exit(0)
if not m:
    open(r + "/order.log", "a").write("curl unmodelled %s\n" % url); out(404, False)
p = m.group(1)
open(r + "/order.log", "a").write("api %s %s auth=%s\n" % (method, p, "ok" if "Bearer " + os.environ.get("CLOUDFLARE_API_TOKEN", "?") in auth else "BAD"))
b = re.match(r"r2/buckets/([a-z0-9-]+)$", p)
if p == "r2/buckets" and method == "POST":
    if os.path.exists(api + "/create.fail"): out(500, False)
    n = json.loads(body)["name"]
    if os.path.exists(api + "/bucket." + n): out(409, False)
    open(api + "/bucket." + n, "w").close(); out(200)
if b and method == "GET": out(200 if os.path.exists(api + "/bucket." + b.group(1)) else 404, os.path.exists(api + "/bucket." + b.group(1)))
if b and method == "DELETE":
    if not os.path.exists(api + "/bucket.nodelete") and os.path.exists(api + "/bucket." + b.group(1)): os.remove(api + "/bucket." + b.group(1))
    out(200)
km = re.match(r"storage/kv/namespaces\?per_page=100&page=([0-9]+)$", p)
if km and method == "GET":   # the KV namespace list: one namespace titled by the file api/kvns (the title is its content) when the test left one; api/kvlist.fail makes it fail
    if os.path.exists(api + "/kvlist.fail"): out(500, False)
    res = [{"id": "9d3c41aa0123456789abcdef01234567", "title": open(api + "/kvns").read()}] if os.path.exists(api + "/kvns") else []
    sys.stdout.write(json.dumps({"success": True, "result": res, "result_info": {"page": 1, "total_pages": 1}}) + "\n200"); sys.exit(0)
lm = re.match(r"workers/dispatch/namespaces/[a-z0-9-]+/scripts\?per_page=1000$", p)
if lm and method == "GET":   # the namespace script list: the user Workers the test made (api/up.site-<name>); api/read.fail makes it fail
    if os.path.exists(api + "/read.fail"): out(500, False)
    sys.stdout.write(json.dumps({"success": True, "result": [{"id": f[3:]} for f in sorted(os.listdir(api)) if f.startswith("up.site-")]}) + "\n200"); sys.exit(0)
sm = re.match(r"workers/(scripts/wp-|dispatch/namespaces/[a-z0-9-]+/scripts/site-)([a-z0-9]+)$", p)
if sm and method == "GET":   # one site's dispatcher and user Worker: there only when the test made api/up.<name>; api/read.fail makes the read fail
    if os.path.exists(api + "/read.fail"): out(500, False)
    if sm.group(1) != "scripts/wp-" and os.path.exists(api + "/ghost") and not os.path.exists(api + "/up.site-" + sm.group(2)):   # canary c11: the API answers 200 with an EMPTY record for a script that is not there
        sys.stdout.write(json.dumps({"success": True, "result": {}}) + "\n200"); sys.exit(0)
    nm = ("wp-" if sm.group(1) == "scripts/wp-" else "site-") + sm.group(2)
    out(200 if os.path.exists(api + "/up." + nm) else 404, os.path.exists(api + "/up." + nm))
if re.match(r"(workers/dispatch/namespaces/[a-z0-9-]+|workers/scripts/[a-z0-9-]+|storage/kv/namespaces/[0-9a-f]+)$", p) and method == "GET":
    out(200 if os.path.exists(api + "/shared") else 404, os.path.exists(api + "/shared"))
open(r + "/order.log", "a").write("curl unmodelled %s %s\n" % (method, p)); out(404, False)
EOT
  chmod +x "$r/bin/curl"
  printf 'purge_budget_present() { cat "$BOX_ROOT/budget.answer" 2>/dev/null || echo unknown; }\n' >> "$r/pf/deploy/wfp/lib.sh"
  cat > "$r/pf/deploy/wfp/state-bucket.sh" <<'EOT'
#!/bin/bash
echo "state-bucket $1 bucket=${STATE_BUCKET:-${WFP_STATE_BUCKET:-}} token=${CLOUDFLARE_API_TOKEN:+SET}" >> "$BOX_ROOT/order.log"
[ "$1" != check ] || exit "$(cat "$BOX_ROOT/sb.check.rc" 2>/dev/null || echo 0)"
exit 0
EOT
  cat > "$r/pf/deploy/wfp/up.sh" <<'EOT'
#!/bin/bash
# the REAL call shape: SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0, the stack names from stack_env, the AWS key for WFP_STATE=r2, the resident flag
echo "up SITES=$SITES BUILD=$BUILD CHECK=$CHECK CACHE_PROBE=$CACHE_PROBE WFP_STATE=$WFP_STATE RESIDENT=${PURGE_BUDGET_RESIDENT:-} NAMESPACE=$NAMESPACE WFP_OUTBOUND=$WFP_OUTBOUND WFP_SITEMAP_TITLE=$WFP_SITEMAP_TITLE WFP_PROBE=$WFP_PROBE WFP_STATE_BUCKET=$WFP_STATE_BUCKET AWS=${AWS_ACCESS_KEY_ID:+SET}${AWS_SECRET_ACCESS_KEY:+SET} ZONE=${WFP_ZONE_ID:-none} cwd=$(basename "$PWD")" >> "$BOX_ROOT/order.log"
[ ! -e "$BOX_ROOT/up.kvleft" ] || printf %s "$WFP_SITEMAP_TITLE" > "$BOX_ROOT/api/kvns"
[ ! -e "$BOX_ROOT/up.fail" ] || exit 1
: > "$BOX_ROOT/api/shared"; printf %s 9d3c41aa0123456789abcdef01234567 > "$BOX_ROOT/tfvals/kv_namespace_id"
EOT
  cat > "$r/pf/deploy/wfp/down.sh" <<'EOT'
#!/bin/bash
echo "down SITES=[${SITES-unset}] CACHE_PROBE=${CACHE_PROBE:-} RESIDENT=${PURGE_BUDGET_RESIDENT:-} NAMESPACE=$NAMESPACE WFP_STATE_BUCKET=$WFP_STATE_BUCKET" >> "$BOX_ROOT/order.log"
[ ! -e "$BOX_ROOT/down.eatbudget" ] || echo no > "$BOX_ROOT/budget.answer"
[ ! -e "$BOX_ROOT/down.fail" ] || exit 1
rm -f "$BOX_ROOT/api/shared"
EOT
  cat > "$r/pf/deploy/wfp/site" <<'EOT'
#!/bin/bash
[ "$1" = remove ] || exit 2
echo "site remove $2 KIND=${KIND:-unset}" >> "$BOX_ROOT/order.log"
[ ! -e "$BOX_ROOT/site.nosite" ] || echo "no site $2: nothing to remove" >&2
[ ! -e "$BOX_ROOT/site.rc" ] || exit "$(cat "$BOX_ROOT/site.rc")"
EOT
  printf '#!/usr/bin/env python3\nimport os, sys\nopen(os.environ["BOX_ROOT"] + "/order.log", "a").write("r2_temp %%s\\n" %% " ".join(sys.argv[1:3]))\nopen(sys.argv[4], "w").write("R2_KEY_ID=k\\nR2_SECRET=s\\nR2_SESSION_TOKEN=t\\n")\n' > "$r/pf/deploy/wfp/r2_temp.py"
  printf '#!/bin/bash\necho "empty $1 $2 cred=$([ -s "${R2_CRED_FILE:-}" ] && echo yes || echo no)" >> "$BOX_ROOT/order.log"\n' > "$r/pf/deploy/variants/r2-empty.sh"
  chmod +x "$r/pf/deploy/wfp/state-bucket.sh" "$r/pf/deploy/wfp/up.sh" "$r/pf/deploy/wfp/down.sh" "$r/pf/deploy/wfp/site" "$r/pf/deploy/wfp/r2_temp.py" "$r/pf/deploy/variants/r2-empty.sh"
  cat > "$r/body.sh" <<'EOT'
broker_names; load_creds; export AWS_ACCESS_KEY_ID=tidAWSkeyid0123 AWS_SECRET_ACCESS_KEY=sekAWSsecretCANARY0123456789  # gitleaks:allow (a planted fake)
box_stack_make; echo $? > "$BOX_ROOT/make.rc"
if [ "$(cat "$BOX_ROOT/make.rc")" = 0 ] && ! standalone; then sitemap_guard; echo $? > "$BOX_ROOT/guard.rc"; fi
[ -z "${BS_SITES:-}" ] || ADDED=" $BS_SITES"
EOT
}
bsrun() { local r=$1 sc=$2; shift 2; run "$r" "$sc" PATH="$r/bin:$PATH" BOX_GONE_WAIT_S=0 "$@"; }
ordered() {  # ordered <file> <pattern>...: each pattern matches a line AFTER the line the previous one matched (fixed strings)
  local f=$1 prev=0 p n; shift
  for p in "$@"; do n=$(tail -n +$((prev + 1)) "$f" 2>/dev/null | grep -nF -m1 -- "$p" | cut -d: -f1); [ -n "$n" ] || return 1; prev=$((prev + n)); done
}
nlog() { grep -cF -- "$2" "$1/order.log" 2>/dev/null || true; }
BSN=cq7k2mw-b02; BSB=$BSN-state
# --- (a) and (c): the WfP tier b-dosql, one site: bucket, then shared, then the guard; and finalize the other way round after the site
R=$T/bs-a; bsroot "$R" yes; BS_SITES=cq7k2mwb02a bsrun "$R" "$here/box-job.sh" SITE_KIND=b-dosql BS_SITES=cq7k2mwb02a
ok "BS1: the broker's key set is the REAL one (parallel.box_env gives NAMESPACE, WFP_OUTBOUND, WFP_SITEMAP_TITLE, WFP_PROBE, WFP_STATE_BUCKET) and creds.env carries all five" "$([ "$(grep -cE '^(NAMESPACE|WFP_OUTBOUND|WFP_SITEMAP_TITLE|WFP_PROBE|WFP_STATE_BUCKET)=' "$R/creds.env")" = 5 ] && grep -qx "WFP_STATE_BUCKET=$BSB" "$R/creds.env" && echo 0 || echo 1)"
ok "BS2 (a): the bucket is read (404), created, hardened and checked, THEN the shared pieces are made by up.sh, and the site map guard then read the new id (guard exit 0)" "$(ordered "$R/order.log" "api GET r2/buckets/$BSB" "api POST r2/buckets" "state-bucket harden" "state-bucket check" "up SITES=none" && [ "$(cat "$R/make.rc")" = 0 ] && [ "$(cat "$R/guard.rc")" = 0 ] && grep -q 'site map id 9d3c41aa\.\.\. is not the production one' "$R/job.raw" "$R/out/job.log" 2>/dev/null && echo 0 || echo 1)"
ok "BS3: up.sh runs with the product's call shape: SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0 WFP_STATE=r2, the broker's five names, the AWS key pair, no SaaS zone, the resident flag, in the clone" "$(grep -qF "up SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0 WFP_STATE=r2 RESIDENT=1 NAMESPACE=$BSN WFP_OUTBOUND=wp-wfp-$BSN WFP_SITEMAP_TITLE=$BSN WFP_PROBE=wp-wfp-probe-$BSN WFP_STATE_BUCKET=$BSB AWS=SETSET ZONE=none cwd=pf" "$R/order.log" && echo 0 || echo 1)"
ok "BS4: state-bucket.sh named THIS box's bucket and had the token (positive control); the API token reached curl only by the config pipe: the canary is in no argv, and the fake saw it in the config (auth=ok)" "$(grep -qF "state-bucket harden bucket=$BSB token=SET" "$R/order.log" && ! grep -q "$CF" "$R/argv.log" && grep -q 'auth=ok' "$R/order.log" && ! grep -q 'auth=BAD' "$R/order.log" && echo 0 || echo 1)"
ok "BS5 (c): finalize removes the site FIRST, then the shared pieces (down.sh scoped to the box: no site, no cache probe, the purge budget kept), then empties the bucket (temporary credential, then r2-empty) and deletes it" "$(ordered "$R/order.log" "site remove cq7k2mwb02a" "down SITES=[] CACHE_PROBE=0 RESIDENT=1 NAMESPACE=$BSN" "r2_temp mint $BSB" "empty https://32ce15b8c0ffee001122334455667788.r2.cloudflarestorage.com $BSB cred=yes" "api DELETE r2/buckets/$BSB" && echo 0 || echo 1)"
ok "BS6 (c): every removal read back gone (namespace, outbound, probe, site map: HTTP 404; the bucket: 404), the resident purge budget still reads present, nothing is left, finalize exit 0, and no call names pf-purge-budget" "$([ "$(cat "$R/rc")" = 0 ] && [ ! -e "$R/api/shared" ] && [ ! -e "$R/api/bucket.$BSB" ] && grep -q "read-back: state bucket $BSB is gone" "$R/out/job.log" && grep -q "read-back: namespace $BSN is gone" "$R/out/job.log" && ! grep -q 'pf-purge-budget' "$R/order.log" && echo 0 || echo 1)"
ok "BS7: resources.txt names the bucket and the shared pieces before any create (names only)" "$(mkdir -p "$R/x" && tar -xzf "$R/out/out.tgz" -C "$R/x" && grep -qF "r2-bucket $BSB" "$R/x/resources.txt" && grep -qF "dispatch-namespace $BSN" "$R/x/resources.txt" && echo 0 || echo 1)"
# --- (b): the resident is absent or unreadable: refused before ANY create
for ans in no unknown; do
  R=$T/bs-b-$ans; bsroot "$R" $ans; bsrun "$R" "$here/box-job.sh" SITE_KIND=b-dosql
  ok "BS8 (b): pf-purge-budget reads $ans: the make is refused (rc 1) BEFORE any create (no POST, no state-bucket, no up.sh), nothing is recorded, and finalize removes nothing" "$([ "$(cat "$R/make.rc")" = 1 ] && [ "$(nlog "$R" 'api POST')" = 0 ] && [ "$(nlog "$R" 'state-bucket')" = 0 ] && [ "$(nlog "$R" 'up SITES')" = 0 ] && [ ! -e "$R/box-stack.txt" ] && [ "$(nlog "$R" 'api DELETE')" = 0 ] && [ "$(nlog "$R" 'down SITES')" = 0 ] && [ "$(cat "$R/rc")" = 0 ] && grep -q 'pf-purge-budget does not read as present' "$R/box.log" "$R/job.raw" 2>/dev/null && echo 0 || echo 1)"
done
# a tier with no shared pieces (paid-dosql) makes the bucket only; the resident is not its business
R=$T/bs-sa; bsroot "$R" no; bsrun "$R" "$here/box-job.sh" SITE_KIND=paid-dosql
ok "BS9: paid-dosql (no WfP stack): the bucket is made and removed, up.sh and down.sh never run, and the resident check is not asked" "$([ "$(cat "$R/make.rc")" = 0 ] && ordered "$R/order.log" "api POST r2/buckets" "state-bucket harden" "state-bucket check" "api DELETE r2/buckets/$BSB" && [ "$(nlog "$R" 'up SITES')" = 0 ] && [ "$(nlog "$R" 'down SITES')" = 0 ] && [ ! -e "$R/api/bucket.$BSB" ] && [ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
# a job the broker did not name makes nothing and removes nothing
R=$T/bs-nb; bsroot "$R" yes; sed -i.bak -E '/^(NAMESPACE|WFP_OUTBOUND|WFP_SITEMAP_TITLE|WFP_PROBE|WFP_STATE_BUCKET)=/d' "$R/creds.env"; bsrun "$R" "$here/box-job.sh" SITE_KIND=b-dosql
ok "BS10: a job with no broker names (no WFP_STATE_BUCKET) makes nothing and removes nothing: no API call, no stand-in call" "$([ "$(cat "$R/make.rc")" = 0 ] && [ ! -s "$R/order.log" ] && [ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
# --- (d): a name this box does not own is refused, and finalize removes nothing
bsd() {  # bsd <label> <sed edit of creds.env> [pre-existing bucket]: one refused name
  local R=$T/bs-d-$1; bsroot "$R" yes; sed -i.bak -E "$2" "$R/creds.env"; [ -z "${3:-}" ] || : > "$R/api/bucket.$3"
  bsrun "$R" "${BS_SC:-$here/box-job.sh}" SITE_KIND=b-dosql
  BSD_R=$R
}
bsd_ok() { [ "$(cat "$BSD_R/make.rc")" = 1 ] && [ "$(nlog "$BSD_R" 'api POST')" = 0 ] && [ "$(nlog "$BSD_R" 'state-bucket')" = 0 ] && [ "$(nlog "$BSD_R" 'up SITES')" = 0 ] && [ "$(nlog "$BSD_R" 'api DELETE')" = 0 ] && [ ! -e "$BSD_R/box-stack.txt" ]; }
bsd prod 's/^WFP_STATE_BUCKET=.*/WFP_STATE_BUCKET=wp-on-cf-tfstate/'
ok "BS11 (d): the PRODUCTION bucket name wp-on-cf-tfstate is refused: no create, no harden, no up, no delete" "$(bsd_ok && grep -q 'production one (wp-on-cf-tfstate)' "$BSD_R/box.log" "$BSD_R/job.raw" 2>/dev/null && echo 0 || echo 1)"
bsd other 's/^WFP_STATE_BUCKET=.*/WFP_STATE_BUCKET=cq7k2mw-b03-state/'
ok "BS12 (d): another box's bucket (cq7k2mw-b03-state under NAMESPACE $BSN) is refused" "$(bsd_ok && grep -q "is not $BSN-state" "$BSD_R/box.log" "$BSD_R/job.raw" 2>/dev/null && echo 0 || echo 1)"
bsd nostem 's/^NAMESPACE=.*/NAMESPACE=cf1209-wfp/; s/^WFP_STATE_BUCKET=.*/WFP_STATE_BUCKET=cf1209-wfp-state/'
ok "BS13 (d): a name that is not stem-shaped (cf1209-wfp-state under NAMESPACE cf1209-wfp) is refused" "$(bsd_ok && grep -q 'is not a box stem' "$BSD_R/box.log" "$BSD_R/job.raw" 2>/dev/null && echo 0 || echo 1)"
for st in cq7k2mx-b02 cq7k2mpp-b02 CQ7K2MW-b02 cq7k2m-b02 cq7k-mw-b02; do   # stems of the automated form that are not (#2761): wrong lane, one char too long, upper case, no lane, a dash
  bsd "badcq-$st" "s/^NAMESPACE=.*/NAMESPACE=$st/; s/^WFP_STATE_BUCKET=.*/WFP_STATE_BUCKET=$st-state/"
  ok "BS13b: the stem $st is refused (not a box stem)" "$(bsd_ok && grep -q 'is not a box stem' "$BSD_R/box.log" "$BSD_R/job.raw" 2>/dev/null && echo 0 || echo 1)"
done
R=$T/bs-old; bsroot "$R" yes; sed -i.bak -E "s/cq7k2mw-b02/mr1214w-b02/g" "$R/creds.env"; bsrun "$R" "$here/box-job.sh" SITE_KIND=b-dosql
ok "BS13c: the stem of the closed sprint, mr1214w-b02, is refused (not a box stem): no create, no harden, no up, no delete" "$([ "$(cat "$R/make.rc")" = 1 ] && [ "$(nlog "$R" 'api POST')" = 0 ] && [ "$(nlog "$R" 'state-bucket')" = 0 ] && [ "$(nlog "$R" 'up SITES')" = 0 ] && [ "$(nlog "$R" 'api DELETE')" = 0 ] && [ ! -e "$R/box-stack.txt" ] && grep -q 'is not a box stem' "$R/box.log" "$R/job.raw" 2>/dev/null && echo 0 || echo 1)"
bsd exists 's/^X=Y//' "$BSB"
ok "BS14 (d): a bucket that is THERE already is refused (404 expected), never touched, and finalize leaves it alone" "$([ "$(cat "$BSD_R/make.rc")" = 1 ] && [ "$(nlog "$BSD_R" 'api POST')" = 0 ] && [ "$(nlog "$BSD_R" 'api DELETE')" = 0 ] && [ -e "$BSD_R/api/bucket.$BSB" ] && echo 0 || echo 1)"
# --- failures the finalize must name, not hide
R=$T/bs-f1; bsroot "$R" yes; : > "$R/down.fail"; bsrun "$R" "$here/box-job.sh" SITE_KIND=b-dosql
ok "BS15: a down.sh that fails and leaves the namespace is exit 21 and named (NOT SHOWN GONE), and the state bucket is KEPT (its state is how a retry finds the pieces): no empty, no bucket delete" "$([ "$(cat "$R/rc")" = 21 ] && grep -q "SHARED PIECES OF $BSN NOT SHOWN GONE" "$R/out/job.log" && grep -q "state bucket $BSB KEPT" "$R/out/job.log" && [ "$(nlog "$R" 'empty ')" = 0 ] && [ "$(nlog "$R" 'api DELETE')" = 0 ] && echo 0 || echo 1)"
R=$T/bs-f2; bsroot "$R" yes; : > "$R/api/bucket.nodelete"; bsrun "$R" "$here/box-job.sh" SITE_KIND=b-dosql
ok "BS16: a bucket delete that answers 200 and does not remove it is exit 21 and named (STILL THERE), after the read-backs" "$([ "$(cat "$R/rc")" = 21 ] && grep -q "STATE BUCKET $BSB STILL THERE" "$R/out/job.log" && [ -e "$R/api/bucket.$BSB" ] && echo 0 || echo 1)"
R=$T/bs-f3; bsroot "$R" yes; : > "$R/down.eatbudget"; bsrun "$R" "$here/box-job.sh" SITE_KIND=b-dosql
ok "BS17: if the resident purge budget no longer reads present after the box's down, finalize says so and exits 21 (the instrument that would catch a box removing it)" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'pf-purge-budget no longer reads as present' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/bs-f4; bsroot "$R" yes; : > "$R/up.fail"; bsrun "$R" "$here/box-job.sh" SITE_KIND=b-dosql
ok "BS18: an up.sh that fails stops the make (rc 1), and finalize still removes the bucket this box made (and runs down.sh, which finds nothing to remove)" "$([ "$(cat "$R/make.rc")" = 1 ] && ordered "$R/order.log" "up SITES=none" "down SITES=[]" "api DELETE r2/buckets/$BSB" && [ ! -e "$R/api/bucket.$BSB" ] && echo 0 || echo 1)"
bsorder() { awk '/^box_stack_make \|\| \{ log .* exit 25; \}/{a=NR} /sitemap_guard \|\| exit 23/ && !b{b=NR} /^stack_env \|\| /{c=NR} /^export AWS_ACCESS_KEY_ID=\$tid/{d=NR} END{exit !(a&&b&&c&&d&&c<d&&d<a&&a<b)}' "$1"; }
ok "BS19: in the job, the make runs after the AWS key is derived and BEFORE the site map guard, and its failure is exit 25" "$(bsorder "$here/box-job.sh" && echo 0 || echo 1)"
# --- mutants: each removes ONE rule; the matching case must go red
BM=$T/m; mkdir -p "$BM"
mutate "$here/box-job.sh" "$BM/bs1.sh" '    [ "$p" = yes ] || { log "pf-purge-budget does not read as present' '    true || { log "pf-purge-budget does not read as present'
R=$T/m-bs1; bsroot "$R" no; bsrun "$R" "$BM/bs1.sh" SITE_KIND=b-dosql
ok "MUTANT the resident check removed: BS8 goes red (a box makes the bucket and the shared pieces with no pf-purge-budget on the account)" "$([ "$(nlog "$R" 'api POST')" = 1 ] && [ "$(nlog "$R" 'up SITES')" = 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/bs2.sh" '  [ $rc = 0 ] || { log "state bucket $b: state-bucket.sh check exit' '  true || { log "state bucket $b: state-bucket.sh check exit'
R=$T/m-bs2; bsroot "$R" yes; echo 1 > "$R/sb.check.rc"; bsrun "$R" "$BM/bs2.sh" SITE_KIND=b-dosql
R2=$T/bs-chk; bsroot "$R2" yes; echo 1 > "$R2/sb.check.rc"; bsrun "$R2" "$here/box-job.sh" SITE_KIND=b-dosql
ok "BS20: a state-bucket.sh check that exits 1 stops the make (rc 1, no up.sh)" "$([ "$(cat "$R2/make.rc")" = 1 ] && [ "$(nlog "$R2" 'up SITES')" = 0 ] && echo 0 || echo 1)"
ok "MUTANT the check exit is not required: BS20 goes red (the shared pieces are made on an unhardened bucket)" "$([ "$(nlog "$R" 'up SITES')" = 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/bs3.sh" $'  box_shared_make\n}\nbox_gone()' $'  :\n}\nbox_gone()'
R=$T/m-bs3; bsroot "$R" yes; bsrun "$R" "$BM/bs3.sh" SITE_KIND=b-dosql
ok "MUTANT the shared pieces are not made: BS2 goes red (the site map guard cannot read an id: guard exit 1)" "$([ "$(cat "$R/guard.rc")" = 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/bs4.sh" $'  box_bucket_make || return 1\n  ! standalone || return 0\n  box_shared_make\n' $'  box_shared_make || return 1\n  box_bucket_make || return 1\n'
R=$T/m-bs4; bsroot "$R" yes; bsrun "$R" "$BM/bs4.sh" SITE_KIND=b-dosql
ok "MUTANT the shared pieces first: BS2 goes red (up.sh runs before the bucket exists)" "$(ordered "$R/order.log" "api POST r2/buckets" "up SITES=none" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$BM/bs5.sh" '  box_stack_drop "$live" || { bsl=1; rc=21; }' '  :'
R=$T/m-bs5; bsroot "$R" yes; bsrun "$R" "$BM/bs5.sh" SITE_KIND=b-dosql
ok "MUTANT finalize does not remove the box stack: BS5 and BS6 go red (the bucket and the shared pieces are left behind)" "$([ -e "$R/api/shared" ] && [ -e "$R/api/bucket.$BSB" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/bs6.sh" "export SITES='' CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1 && tmo \"\${BOX_SHARED_TIMEOUT:-2400}\" deploy/wfp/down.sh" "export SITES='' CACHE_PROBE=0 && tmo \"\${BOX_SHARED_TIMEOUT:-2400}\" deploy/wfp/down.sh"
R=$T/m-bs6; bsroot "$R" yes; bsrun "$R" "$BM/bs6.sh" SITE_KIND=b-dosql
ok "MUTANT down.sh runs without the resident flag: BS5 goes red (down.sh would remove pf-purge-budget when nothing binds it)" "$(grep -q 'down SITES=\[\] CACHE_PROBE=0 RESIDENT= ' "$R/order.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/bs7.sh" '  for _ in 1 2 3 4 5; do box_gone "state bucket $b" "r2/buckets/$b" && return 0;' '  for _ in 1 2 3 4 5; do true && return 0;'
R=$T/m-bs7; bsroot "$R" yes; : > "$R/api/bucket.nodelete"; bsrun "$R" "$BM/bs7.sh" SITE_KIND=b-dosql
ok "MUTANT the bucket read-back is not read: BS16 goes red (a bucket that is still there passes: rc 0)" "$([ "$(cat "$R/rc")" = 0 ] && [ -e "$R/api/bucket.$BSB" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/bs8.sh" $'remove them by hand with deploy/wfp/down.sh"\n  [ $bad = 0 ]' $'remove them by hand with deploy/wfp/down.sh"\n  true'
R=$T/m-bs8; bsroot "$R" yes; : > "$R/down.fail"; bsrun "$R" "$BM/bs8.sh" SITE_KIND=b-dosql
ok "MUTANT the shared read-back does not decide: BS15 goes red (a failed down.sh with the namespace still there passes: rc 0)" "$([ "$(cat "$R/rc")" = 0 ] && [ -e "$R/api/shared" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/bs9.sh" 'box_owned_ok() {  # prints the refusal' 'box_owned_ok() { return 0; }; box_owned_ok_unused() {  # prints the refusal'
for c in "prod|s/^WFP_STATE_BUCKET=.*/WFP_STATE_BUCKET=wp-on-cf-tfstate/" "other|s/^WFP_STATE_BUCKET=.*/WFP_STATE_BUCKET=cq7k2mw-b03-state/" "nostem|s/^NAMESPACE=.*/NAMESPACE=cf1209-wfp/; s/^WFP_STATE_BUCKET=.*/WFP_STATE_BUCKET=cf1209-wfp-state/"; do
  BS_SC=$BM/bs9.sh bsd "m-${c%%|*}" "${c#*|}"
  ok "MUTANT the owned-name rule removed: BS11 to BS13 go red for the ${c%%|*} case (a bucket is created under a name this box does not own)" "$([ "$(nlog "$BSD_R" 'api POST')" = 1 ] && echo 0 || echo 1)"
done
mutate "$here/box-job.sh" "$BM/bs10.sh" '  [ "$c" = 404 ] || { log "state bucket $b: the read before the create' '  true || { log "state bucket $b: the read before the create'
BS_SC=$BM/bs10.sh bsd m-exists 's/^X=Y//' "$BSB"
ok "MUTANT the read before the create removed: BS14 goes red (a POST goes out for a bucket that is there already)" "$([ "$(nlog "$BSD_R" 'api POST')" = 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/bs11.sh" $'box_stack_make || { log "the box stack' $'if ! standalone; then sitemap_guard || exit 23; fi\nbox_stack_make || { log "the box stack'
ok "MUTANT the make moved after the guard: BS19 goes red" "$(bsorder "$BM/bs11.sh" && echo 1 || echo 0)"

echo "== red path: no scan.py at the tested sha"
R3=$T/nosc; mkroot "$R3" "$T/empty"; mkdir -p "$T/empty"; run "$R3"
ok "fails closed: exit >= 20 and only STOP.txt" "$([ "$(cat "$R3/rc")" -ge 20 ] && [ "$(ls "$R3/out")" = STOP.txt ] && echo 0 || echo 1)"
echo "== D1 (canary c8): a site remove that exits non-zero is live only when a read-back shows the site"
d1() {  # d1 <root> <script> [file made under api/ before the run]: one site added, its remove exits 2
  local r=$1; bsroot "$r" yes; echo 2 > "$r/site.rc"; [ -z "${3:-}" ] || : > "$r/api/$3"; [ "${4:-yes}" = no ] || : > "$r/site.nosite"
  bsrun "$r" "$2" SITE_KIND=b-dosql BS_SITES=cq7k2mwb02a
}
R=$T/d1-gone; d1 "$R" "$here/box-job.sh"
ok "D1: remove exit 2 and both reads 404: the site is not live, the stack IS removed (rc 0, shared pieces and bucket gone, down.sh ran)" "$([ "$(cat "$R/rc")" = 0 ] && [ ! -e "$R/api/shared" ] && [ ! -e "$R/api/bucket.$BSB" ] && [ "$(nlog "$R" 'down SITES')" = 1 ] && ! grep -q 'STILL UP\|BOX STACK KEPT' "$R/out/job.log" && grep -q 'reads gone: not live' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/d1-disp; d1 "$R" "$here/box-job.sh" up.wp-cq7k2mwb02a
ok "D1: remove exit 2 and the dispatcher still reads 200: STILL UP, the stack is KEPT, rc 21 (positive control)" "$([ "$(cat "$R/rc")" = 21 ] && [ -e "$R/api/shared" ] && grep -q 'SITE cq7k2mwb02a STILL UP' "$R/out/job.log" && grep -q 'BOX STACK KEPT' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/d1-user; d1 "$R" "$here/box-job.sh" up.site-cq7k2mwb02a
ok "D1: remove exit 2 and the user Worker still reads 200: STILL UP, KEPT, rc 21" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'BOX STACK KEPT' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/d1-fail; d1 "$R" "$here/box-job.sh" read.fail
ok "D1: remove exit 2 and the reads FAIL (HTTP 500): counted live (STILL UP, KEPT, rc 21)" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'SITE cq7k2mwb02a STILL UP' "$R/out/job.log" && grep -q 'BOX STACK KEPT' "$R/out/job.log" && echo 0 || echo 1)"
R=$T/d1-ghost; d1 "$R" "$here/box-job.sh" ghost
ok "D4 (canary c11): the dispatcher reads 404 and the user Worker GET answers 200 with an EMPTY record (not in the list): gone, not live; the stack IS removed (rc 0, no STILL UP, no KEPT)" "$([ "$(cat "$R/rc")" = 0 ] && [ ! -e "$R/api/shared" ] && ! grep -q 'STILL UP\|BOX STACK KEPT' "$R/out/job.log" && grep -q 'reads gone: not live' "$R/out/job.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/d4.sh" 'elif oc == "200" and isinstance(o, dict) and isinstance(o.get("result"), dict): print("present" if name in ids(o["result"]) else "gone")' 'elif oc == "200": print("present")'
R=$T/d4-mut; d1 "$R" "$BM/d4.sh" ghost
ok "MUTANT a 200 single GET counts as present: the D4 case goes red (STILL UP, KEPT, rc 21)" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'BOX STACK KEPT' "$R/out/job.log" && echo 0 || echo 1)"
ok "D5 (canary c11): a b-dosql box tells site remove its tier (KIND=b-dosql), so a no-workspace remove does not need Hyperdrive Read" "$(grep -qF 'site remove cq7k2mwb02a KIND=b-dosql' "$T/d1-gone/order.log" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/d5.sh" '{ [ "$SITE_KIND" != b-dosql ] || export KIND=b-dosql; } && ' ''
R=$T/d5-mut; d1 "$R" "$BM/d5.sh"
ok "MUTANT the tier is not passed: the D5 case goes red (KIND=unset)" "$(grep -qF 'site remove cq7k2mwb02a KIND=unset' "$R/order.log" && ! grep -qF 'KIND=b-dosql' "$R/order.log" && echo 0 || echo 1)"
echo "== ernst on #2715 (B1, B2, S1) and D7"
R=$T/b2-part; d1 "$R" "$here/box-job.sh" "" no
ok "B2: a remove that fails, with the dispatcher and user Worker gone but NO 'no site <s>: nothing to remove' line (a part such as the media bucket may be left): STILL UP, the stack KEPT, rc 21" "$([ "$(cat "$R/rc")" = 21 ] && [ -e "$R/api/bucket.$BSB" ] && grep -q 'SITE cq7k2mwb02a STILL UP' "$R/out/job.log" && grep -q 'BOX STACK KEPT' "$R/out/job.log" && [ "$(nlog "$R" 'api DELETE')" = 0 ] && echo 0 || echo 1)"
ok "B2 (positive control): the same failure WITH the exact line is clean (D1: rc 0, bucket removed)" "$([ "$(cat "$T/d1-gone/rc")" = 0 ] && [ ! -e "$T/d1-gone/api/bucket.$BSB" ] && grep -qx 'no site cq7k2mwb02a: nothing to remove' "$T/d1-gone/out/remove-cq7k2mwb02a.log" 2>/dev/null; echo $?)"
mutate "$here/box-job.sh" "$BM/b2.sh" ' || ! grep -qxF "no site $s: nothing to remove" "$O/remove-$s.log" 2>/dev/null' ''
R=$T/b2-mut; d1 "$R" "$BM/b2.sh" "" no
ok "MUTANT the 'nothing to remove' line is not required: the B2 case goes red (the stack is removed, rc 0)" "$([ "$(cat "$R/rc")" = 0 ] && [ ! -e "$R/api/bucket.$BSB" ] && echo 0 || echo 1)"
b1() {  # b1 <root> <script> [file made before the run]: up.sh made the KV namespace (titled by the stem) and then FAILED, so no site map id was ever read
  local r=$1; bsroot "$r" yes; : > "$r/up.fail"; : > "$r/up.kvleft"; [ -z "${3:-}" ] || : > "$r/api/$3"
  bsrun "$r" "$2" SITE_KIND=b-dosql
}
R=$T/b1-left; b1 "$R" "$here/box-job.sh"
ok "B1: up.sh made the site map KV namespace and failed: finalize finds it by title, exits 21 (not 25), names it, and KEEPS the state bucket (no empty, no bucket delete)" "$([ "$(cat "$R/rc")" = 21 ] && grep -q "the site map KV namespace $BSN is STILL THERE" "$R/out/job.log" && grep -q "state bucket $BSB KEPT" "$R/out/job.log" && [ -e "$R/api/bucket.$BSB" ] && [ "$(nlog "$R" 'empty ')" = 0 ] && [ "$(nlog "$R" 'api DELETE r2')" = 0 ] && echo 0 || echo 1)"
R=$T/b1-list; b1 "$R" "$here/box-job.sh" kvlist.fail
ok "B1: the KV list cannot be read (HTTP 500): NOT shown gone, the bucket is KEPT, exit 21" "$([ "$(cat "$R/rc")" = 21 ] && grep -q 'KV namespace list page 1 answered HTTP 500' "$R/out/job.log" && [ -e "$R/api/bucket.$BSB" ] && echo 0 || echo 1)"
ok "B1 (positive control): no leftover namespace (BS18, up.sh failed and made nothing): the list reads 200 with none, the site map is gone, the bucket is removed" "$(grep -q "no KV namespace titled $BSN" "$T/bs-f4/out/job.log" && [ ! -e "$T/bs-f4/api/bucket.$BSB" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/b1.sh" 'else box_kv_title_gone "$SITEMAP_TITLE" || bad=1; fi' 'fi'
R=$T/b1-mut; b1 "$R" "$BM/b1.sh"
ok "MUTANT with no id the site map read-back is skipped: the B1 case goes red (the bucket is deleted with the namespace left)" "$([ ! -e "$R/api/bucket.$BSB" ] && [ "$(cat "$R/rc")" != 21 -o -e "$R/api/kvns" ] && echo 0 || echo 1)"
bsd noprobe '/^WFP_PROBE=/d'
ok "S1: no WFP_PROBE in creds.env (the box would fall back to the account-wide wp-probe): refused, nothing created, nothing removed" "$(bsd_ok && grep -q 'WFP_PROBE in creds.env is absent or is not' "$BSD_R/box.log" "$BSD_R/job.raw" 2>/dev/null && echo 0 || echo 1)"
bsd badprobe 's/^WFP_PROBE=.*/WFP_PROBE=wp-probe/'
ok "S1: WFP_PROBE=wp-probe (the account-wide one) is refused the same way" "$(bsd_ok && grep -q 'WFP_PROBE in creds.env is absent or is not wp-wfp-probe-' "$BSD_R/box.log" "$BSD_R/job.raw" 2>/dev/null && echo 0 || echo 1)"
bsd badout 's/^WFP_OUTBOUND=.*/WFP_OUTBOUND=wp-outbound/'
ok "S1: a WFP_OUTBOUND the stem does not own is refused" "$(bsd_ok && grep -q 'WFP_OUTBOUND in creds.env is absent or is not' "$BSD_R/box.log" "$BSD_R/job.raw" 2>/dev/null && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/s1.sh" '    [ "$(cred "$k")" = "$want" ] ||' '    true ||'
BS_SC=$BM/s1.sh bsd mutprobe '/^WFP_PROBE=/d'
ok "MUTANT the five-name check is removed: the S1 case goes red (the make goes on with no probe name)" "$(bsd_ok && echo 1 || echo 0)"
unset BS_SC
node_fn=$T/node_install.fn; python3 -I - "$here/box-job.sh" "$node_fn" <<'PY'
import sys
s = open(sys.argv[1]).read(); i = s.index("node_install() {"); j = s.index("\n}\n", i) + 3
open(sys.argv[2], "w").write(s[i:j])
PY
nodecase() {  # nodecase <name> <curl rc> <node version or none> <npm: yes|no> [fn file] [updates before the candidate turns 24.x: 0 default, never]: the D7 function with stand-ins for curl, bash, apt-get, apt-cache, sleep, node, npm; prints rc and the calls
  local d=$T/node-$1 fn=${5:-$node_fn} need=${6:-0}; mkdir -p "$d/bin"; : > "$d/calls"
  printf '#!/bin/bash\necho curl >> %s/calls\nfor a; do [ "$a" = -o ] && o=$2; shift; done\n[ %s = 0 ] && cp %s/setup.sh "$o"\nexit %s\n' "$d" "$2" "$d" "$2" > "$d/bin/curl"
  printf '#!/bin/bash\necho "apt-get $*" >> %s/calls\n' "$d" > "$d/bin/apt-get"
  printf '#!/bin/bash\nexit 0\n' > "$d/bin/sleep"
  printf '#!/bin/bash\necho setup >> %s/calls\n[ "$(grep -c "^setup$" %s/calls)" -gt %s ] && { mkdir -p %s/src; touch %s/src/nodesource.list; }\nexit 0\n' "$d" "$d" "${7:-0}" "$d" "$d" > "$d/setup.sh"   # the fake nodesource setup: its first ${7:-0} runs exit 0 and write NO source file (canary c18)
  printf '#!/bin/bash\necho fuser >> %s/calls\n[ "$(grep -c "^fuser$" %s/calls)" -le %s ]\n' "$d" "$d" "${8:-0}" > "$d/bin/fuser"   # a dpkg lock holder for the first ${8:-0} asks
  printf '#!/bin/bash\nn=$(grep -c "apt-get .*update" %s/calls)\nif [ %s != never ] && [ "$n" -ge %s ]; then c=24.1.0-1nodesource1; h=deb.nodesource.com/node_24.x; else c=18.19.1+dfsg-6ubuntu5; h=archive.ubuntu.com/ubuntu; fi\nprintf "nodejs:\\n  Installed: (none)\\n  Candidate: %%s\\n  Version table:\\n *** %%s 500\\n        500 https://%%s noble/main amd64 Packages\\n" "$c" "$c" "$h"\n' "$d" "$need" "$need" > "$d/bin/apt-cache"
  if [ "$3" = none ]; then printf '#!/bin/bash\nexit 127\n' > "$d/bin/node"; else printf '#!/bin/bash\necho %s\n' "$3" > "$d/bin/node"; fi
  [ "$4" = no ] || printf '#!/bin/bash\necho npm >> %s/calls\n' "$d" > "$d/bin/npm"
  chmod +x "$d"/bin/*
  ( log() { echo "LOG $*" >> "$d/log"; }; PATH="$d/bin:/usr/bin:/bin"; NODESOURCE_SRC_DIR=$d/src; . "$fn"; node_install; echo $? > "$d/rc" )
}
nodecase ok 0 v24.1.0 yes
ok "D7: curl ok, node v24, npm there: node_install returns 0 and runs apt-get and npm" "$([ "$(cat "$T/node-ok/rc")" = 0 ] && grep -q apt-get "$T/node-ok/calls" && grep -q npm "$T/node-ok/calls" && echo 0 || echo 1)"
nodecase curlfail 22 v24.1.0 yes
ok "D7: the setup script cannot be fetched (fetch exit 22): node_install returns 11, names the fetch, and apt-get never runs (the old piped fetch let bash exit 0 and installed Ubuntu's nodejs)" "$([ "$(cat "$T/node-curlfail/rc")" = 11 ] && grep -q 'could not be fetched' "$T/node-curlfail/log" && ! grep -q apt-get "$T/node-curlfail/calls" && echo 0 || echo 1)"
nodecase old 0 v18.19.1 yes
ok "D7: node reads v18 after the install: returns 11 and names the version" "$([ "$(cat "$T/node-old/rc")" = 11 ] && grep -q 'reads \[v18.19.1\], not v24.x' "$T/node-old/log" && echo 0 || echo 1)"
nodecase nonpm 0 v24.1.0 no
ok "D7: node v24 but no npm: returns 11 and names npm" "$([ "$(cat "$T/node-nonpm/rc")" = 11 ] && grep -q 'npm is not installed' "$T/node-nonpm/log" && echo 0 || echo 1)"
nodecase upd1 0 v24.1.0 yes "$node_fn" 1
ok "D7 (c15): the candidate is 18.x on the first read and 24.x after one apt-get update: node_install returns 0, updates once and installs nodejs once" "$([ "$(cat "$T/node-upd1/rc")" = 0 ] && [ "$(grep -c 'apt-get .*update' "$T/node-upd1/calls")" = 1 ] && [ "$(grep -c 'apt-get .*install' "$T/node-upd1/calls")" = 1 ] && echo 0 || echo 1)"
nodecase stuck 0 v24.1.0 yes "$node_fn" never
ok "D7 (c15): the candidate stays 18.x through every try: returns 11, names the candidate and the update result, runs the setup script a second time, and never installs nodejs" "$([ "$(cat "$T/node-stuck/rc")" = 11 ] && grep -q 'candidate for nodejs is \[18.19.1+dfsg-6ubuntu5\]' "$T/node-stuck/log" && grep -q 'last rc 0' "$T/node-stuck/log" && grep -q 'evidence: setup script exit 0; nodesource source files' "$T/node-stuck/log" && [ "$(grep -c 'apt-get .*update' "$T/node-stuck/calls")" = 4 ] && [ "$(grep -c '^setup$' "$T/node-stuck/calls")" = 2 ] && ! grep -q 'apt-get .*install' "$T/node-stuck/calls" && echo 0 || echo 1)"
nodecase nosrc1 0 v24.1.0 yes "$node_fn" 0 1
ok "D7 (c18): the setup script exits 0 but writes no nodesource source file once: it is run again AT ONCE (2 runs), no index update is spent, node_install returns 0" "$([ "$(cat "$T/node-nosrc1/rc")" = 0 ] && [ "$(grep -c '^setup$' "$T/node-nosrc1/calls")" = 2 ] && ! grep -q 'apt-get .*update' "$T/node-nosrc1/calls" && grep -q 'wrote no nodesource source file' "$T/node-nosrc1/log" && echo 0 || echo 1)"
nodecase nosrc9 0 v24.1.0 yes "$node_fn" 0 9
ok "D7 (c18): the setup script never writes a source file: 3 runs, returns 11 naming the missing source file, nodejs is never installed" "$([ "$(cat "$T/node-nosrc9/rc")" = 11 ] && [ "$(grep -c '^setup$' "$T/node-nosrc9/calls")" = 3 ] && grep -q 'no nodesource source file' "$T/node-nosrc9/log" && ! grep -q 'apt-get .*install' "$T/node-nosrc9/calls" && echo 0 || echo 1)"
nodecase held 0 v24.1.0 yes "$node_fn" 0 0 2
ok "D7 (c18): a process holds the dpkg lock for 2 asks: the job asks until it is free (3 asks) and only then runs the setup script" "$([ "$(cat "$T/node-held/rc")" = 0 ] && [ "$(grep -c '^fuser$' "$T/node-held/calls")" = 3 ] && [ "$(grep -n '^fuser$' "$T/node-held/calls" | tail -1 | cut -d: -f1)" -lt "$(grep -n '^setup$' "$T/node-held/calls" | head -1 | cut -d: -f1)" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/d7c.sh" '    if ls "$nc_sd"/nodesource.* >/dev/null 2>&1; then nc_f=1; break; fi' '    if true; then nc_f=1; break; fi'
python3 -I - "$BM/d7c.sh" "$T/node_install.mutc" <<'PY'
import sys
s = open(sys.argv[1]).read(); i = s.index("node_install() {"); j = s.index("\n}\n", i) + 3
open(sys.argv[2], "w").write(s[i:j])
PY
nodecase mutc 0 v24.1.0 yes "$T/node_install.mutc" 1 1
ok "MUTANT the missing source file is not checked: the D7 c18 nosrc1 case goes red (one setup run, then the index updates are spent)" "$([ "$(grep -c '^setup$' "$T/node-mutc/calls")" = 1 ] && grep -q 'apt-get .*update' "$T/node-mutc/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/d7d.sh" 'fuser /var/lib/dpkg/lock-frontend' 'true /var/lib/dpkg/lock-frontend'
python3 -I - "$BM/d7d.sh" "$T/node_install.mutd" <<'PY'
import sys
s = open(sys.argv[1]).read(); i = s.index("node_install() {"); j = s.index("\n}\n", i) + 3
open(sys.argv[2], "w").write(s[i:j])
PY
nodecase mutd 0 v24.1.0 yes "$T/node_install.mutd" 0 0 2
ok "MUTANT the lock wait never asks: the D7 c18 held case goes red (no fuser ask before the setup script)" "$([ "$(grep -c '^fuser$' "$T/node-mutd/calls")" = 0 ] && echo 0 || echo 1)"
ok "D7: the job calls node_install and exits 11 on its failure" "$(grep -q '^node_install || exit 11$' "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/d7.sh" '-o "$s" https://deb.nodesource.com/setup_24.x ||' 'https://deb.nodesource.com/setup_24.x | bash - >/dev/null ||'
python3 -I - "$BM/d7.sh" "$T/node_install.mut" <<'PY'
import sys
s = open(sys.argv[1]).read(); i = s.index("node_install() {"); j = s.index("\n}\n", i) + 3
open(sys.argv[2], "w").write(s[i:j])
PY
mkdir -p "$T/node-mut/src"; touch "$T/node-mut/src/nodesource.list"   # a source file already there: only the fetch gate is under test
nodecase mut 22 v24.1.0 yes "$T/node_install.mut"
ok "MUTANT the pipe form is back: the D7 curl-failure case goes red (apt-get runs after a failed fetch)" "$(grep -q apt-get "$T/node-mut/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/d7a.sh" '    apt-get -o DPkg::Lock::Timeout=600 update -q >/dev/null 2>&1; nc_rc=$?' '    nc_rc=0'
python3 -I - "$BM/d7a.sh" "$T/node_install.muta" <<'PY'
import sys
s = open(sys.argv[1]).read(); i = s.index("node_install() {"); j = s.index("\n}\n", i) + 3
open(sys.argv[2], "w").write(s[i:j])
PY
nodecase muta 0 v24.1.0 yes "$T/node_install.muta" 1
ok "MUTANT the apt index update is never re-run: the D7 c15 recover case goes red (the candidate never turns 24.x, rc 11)" "$([ "$(cat "$T/node-muta/rc")" = 11 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/d7b.sh" '[ "$nc_ok" = 1 ] || { log "node FAILED: the apt candidate' 'true || { log "node FAILED: the apt candidate'
python3 -I - "$BM/d7b.sh" "$T/node_install.mutb" <<'PY'
import sys
s = open(sys.argv[1]).read(); i = s.index("node_install() {"); j = s.index("\n}\n", i) + 3
open(sys.argv[2], "w").write(s[i:j])
PY
nodecase mutb 0 v24.1.0 yes "$T/node_install.mutb" never
ok "MUTANT the candidate gate does not stop the run: the D7 c15 stuck case goes red (nodejs is installed from Ubuntu's 18.x candidate)" "$(grep -q 'apt-get .*install' "$T/node-mutb/calls" && echo 0 || echo 1)"
echo "-- c15 (p-upgrade-a): the old-release add is retried once, and only on the grants guard 404"
uoa() {  # uoa <name> <script> <attempt1 log line> <attempt2 rc>: the real upgrade_old_add with addsite, sleep and log stubbed; <dir>/calls records each add and sleep
  local d=$T/uoa-$1 sc=$2; mkdir -p "$d/o"; : > "$d/calls"
  ( O=$d/o; ROOT=$d; SITE_WP=s1; PFD_OLD=/old; ADDED=" s1"; L1=$3; R2=$4; mysql_tier() { return 1; }
    eval "$(fn "$sc" upgrade_old_add)"
    eval "$(fn "$sc" add_log_class)"
    log() { echo "LOG $*" >> "$d/log"; }; sleep() { echo "sleep $1" >> "$d/calls"; }
    addsite() { local n; n=$(grep -c '^add' "$d/calls"); echo "add $n" >> "$d/calls"
      if [ "$n" = 0 ]; then printf '%s\n' "$L1" > "$O/add-s1.log"; return 1; fi; return "$R2"; }
    upgrade_old_add; echo $? > "$d/rc" )
}
G404='grants guard: GET /_sqlimport?grants=1 answered HTTP 404 after 1 tries ... REFUSED (fail closed)'
uoa pass "$here/box-job.sh" "$G404" 0
ok "UOA1: the add fails on the grants guard 404, the second add passes: rc 0, one 30 s wait, two adds, both attempts logged and the first log kept" "$([ "$(cat "$T/uoa-pass/rc")" = 0 ] && [ "$(grep -c '^add' "$T/uoa-pass/calls")" = 2 ] && grep -q '^sleep 30$' "$T/uoa-pass/calls" && grep -q 'attempt 1) exited 1' "$T/uoa-pass/log" && grep -q 'attempt 2) exited 0' "$T/uoa-pass/log" && [ -s "$T/uoa-pass/o/add-s1.log.attempt1" ] && echo 0 || echo 1)"
uoa stop "$here/box-job.sh" "$G404" 7
ok "UOA2: the second add fails too: rc 7 (the STOP stands), exactly two adds" "$([ "$(cat "$T/uoa-stop/rc")" = 7 ] && [ "$(grep -c '^add' "$T/uoa-stop/calls")" = 2 ] && grep -q 'attempt 2) exited 7' "$T/uoa-stop/log" && echo 0 || echo 1)"
uoa other "$here/box-job.sh" 'terraform apply FAILED' 0
ok "UOA3: any other add failure is not retried: rc 1, one add, no wait" "$([ "$(cat "$T/uoa-other/rc")" = 1 ] && [ "$(grep -c '^add' "$T/uoa-other/calls")" = 1 ] && ! grep -q '^sleep' "$T/uoa-other/calls" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/uoa2.sh" "if grep -qF 'grants guard: GET /_sqlimport?grants=1 answered HTTP 404 after' \"\$la\" 2>/dev/null; then" "if true; then"
uoa mutany "$BM/uoa2.sh" 'terraform apply FAILED' 0
ok "MUTANT the retry fires on any failure: UOA3 goes red (a second add runs after a non-404 failure)" "$([ "$(grep -c '^add' "$T/uoa-mutany/calls")" = 2 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/uoa3.sh" "  if grep -qF 'grants guard: GET /_sqlimport?grants=1 answered HTTP 404 after' \"\$la\" 2>/dev/null; then" "  if false; then"
uoa mutnone "$BM/uoa3.sh" "$G404" 0
ok "MUTANT the retry is removed: UOA1 goes red (the 404 failure ends rc 1 with one add)" "$([ "$(cat "$T/uoa-mutnone/rc")" = 1 ] && [ "$(grep -c '^add' "$T/uoa-mutnone/calls")" = 1 ] && echo 0 || echo 1)"
echo "-- c15 (ernst review 6379340184 F1, F2): the REAL addsite and failed_site_remove under the retry; only deploy.sh, the network and site_remove are stubbed"
uoar() {  # uoar <dir> <script> <kind> <modes: one per deploy, 404|ok|fail> <remove rc>: upgrade_old_add, addsite, failed_site_remove, deploy_site real
  local sc=$2 AR=$1 kind=$3 modes=$4 rmrc=${5:-0}
  mkdir -p "$AR/pf/deploy/wfp" "$AR/stage"; echo "$modes" > "$AR/modes"; : > "$AR/seq"
  printf 'ACCOUNT_ID=32ce15b8c0ffee001122334455667788\n' > "$AR/pf/deploy/wfp/reference.env"
  ln -sf "$here/../../deploy/wfp/grants_check.py" "$AR/pf/deploy/wfp/grants_check.py"
  cat > "$AR/pf/deploy/deploy.sh" <<'STUB'
#!/bin/bash
echo x >> "$AR/seq"; n=$(wc -l < "$AR/seq" | tr -d ' ')
echo "deploy $n" >> "$AR/deploys"
m=$(awk -v n="$n" '{print $n}' "$AR/modes")
case $m in
  404) echo "grants guard: GET /_sqlimport?grants=1 answered HTTP 404 after 1 tries ... REFUSED (fail closed)"; exit 1;;
  fail) echo "terraform apply FAILED"; exit 1;;
  *) exit 0;;
esac
STUB
  chmod +x "$AR/pf/deploy/deploy.sh"
  printf 'CLOUDFLARE_API_TOKEN=x\n' > "$AR/creds.env"; mysql_creds "$AR"; printf '%s' "$GOODG" > "$AR/grants.json"
  ( ROOT=$AR; export ROOT AR; PFD=$AR/pf; PFD_OLD=$AR/pf; O=$AR/stage; C=tests/conformance; SUB=sub; MYSQL_PROVIDER=planetscale; SITE_KIND=$kind; ARMS="wp wc wc-api upgrade"; TS=""; ADDED=""; ADDOK=""; DB_CLOCK_TICK=; OBJECT_CACHE_L2=; BOOT_SQL_PREFETCH=
    SITE_WP=bl1203a; SITE_WC=bl1203b; SITE_WCAPI=bl1203c; STATE_BUCKET_NAME=wp-on-cf-tfstate; CLOUDFLARE_ACCOUNT_ID=32ce15b8c0ffee001122334455667788; GRANTS_CODE=200; STATE_CODE=200; GRANTS_RETRY_S=0; REMOVE_RC=$rmrc
    . "$here/../../deploy/lib/grants-guard.sh"
    for f in standalone mysql_tier cred mysql_pw mysql_env resources_add deploy_site grants_guard site_url want_arm jobfail failed_site_remove addsite add_log_class add_log_cause upgrade_old_add; do eval "$(fn "$sc" $f)"; done
    log() { echo "LOG $*" >> "$AR/log"; }; sleep() { echo "sleep $1" >> "$AR/calls"; }; bash() { echo IMPORT_CONTENT=/x; }; register_site_values() { :; }; tf_out() { echo tok; }
    state_code() { echo "$STATE_CODE"; }; site_remove() { echo "$1" >> "$AR/removes"; return "$REMOVE_RC"; }
    curl() { local o="" u=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && o=$2; u=$1; shift; done; if [ -n "$o" ]; then cat "$AR/grants.json" > "$o"; fi; printf %s "$GRANTS_CODE"; }
    upgrade_old_add; echo $? > "$AR/rc"; echo "$ADDED" > "$AR/added"; echo "${ADD_CLASS1-unset}" > "$AR/cls1" ) > "$AR/harness.out" 2>&1
}
uoar_ok() {  # the dir holds: rc, number of deploys, the site once or never in ADDED
  local d=$1; echo "$(cat "$d/rc") $(grep -c '^deploy' "$d/deploys" 2>/dev/null || true) $(tr ' ' '\n' < "$d/added" | grep -cx bl1203a || true) $([ -e "$d/tier.stop" ] && echo stop || echo free) $(grep -c 'site add bl1203a failed' "$d/jobfail.txt" 2>/dev/null || true)"
}
A=$T/uoar-pass; uoar "$A" "$here/box-job.sh" approach-a "404 ok" 0
ok "UOB1: MySQL tier, a 404 line then success: two deploys, rc 0, the site in ADDED once, tier.stop cleared, the failed-add line dropped from jobfail" "$([ "$(uoar_ok "$A")" = "0 2 1 free 0" ] && grep -q bl1203a "$A/removes" && echo 0 || echo 1)"
A=$T/uoar-twice; uoar "$A" "$here/box-job.sh" approach-a "404 404" 0
ok "UOB2: a 404 line twice: rc nonzero, two deploys, tier.stop present, jobfail names the site, and the site is out of ADDED only because both removes finished (two removes)" "$([ "$(cat "$A/rc")" != 0 ] && [ "$(grep -c '^deploy' "$A/deploys")" = 2 ] && [ -e "$A/tier.stop" ] && [ "$(grep -c bl1203a "$A/removes")" = 2 ] && ! grep -qw bl1203a "$A/added" && grep -q 'site add bl1203a failed' "$A/jobfail.txt" && echo 0 || echo 1)"
A=$T/uoar-keep; uoar "$A" "$here/box-job.sh" approach-a "404 ok" 1
ok "UOB3: the remove after the failed add did not finish: NO second add (one deploy), rc nonzero, tier.stop kept, the site stays in ADDED once for finalize" "$([ "$(cat "$A/rc")" != 0 ] && [ "$(grep -c '^deploy' "$A/deploys")" = 1 ] && [ -e "$A/tier.stop" ] && [ "$(tr ' ' '\n' < "$A/added" | grep -cx bl1203a)" = 1 ] && echo 0 || echo 1)"
A=$T/uoar-nomysql; uoar "$A" "$here/box-job.sh" paid-dosql "404 ok" 0
ok "UOB4: a tier with no MySQL (no remove, no tier.stop): the retry deploys again and ADDED still holds the site once" "$([ "$(uoar_ok "$A")" = "0 2 1 free 0" ] && echo 0 || echo 1)"
A=$T/uoar-other; uoar "$A" "$here/box-job.sh" approach-a "fail ok" 0
ok "UOB5: a failure that is not the 404: no second add (one deploy), rc nonzero" "$([ "$(cat "$A/rc")" != 0 ] && [ "$(grep -c '^deploy' "$A/deploys")" = 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/uoar0.sh" '      rm -f "$ROOT/tier.stop"; log "arm upgrade: cleared' '      log "arm upgrade: cleared'
A=$T/uoar-oldpass; uoar "$A" "$BM/uoar0.sh" approach-a "404 ok" 0
ok "MUTANT the tier.stop is not cleared (F1 as first pushed): UOB1 goes red (the second add is refused at tier.stop: one deploy, rc nonzero)" "$([ "$(cat "$A/rc")" != 0 ] && [ "$(grep -c '^deploy' "$A/deploys")" = 1 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/uoar0b.sh" '      if mysql_tier; then log "arm upgrade: the site $SITE_WP is still in the added list (its remove after the failed add did not finish): no second add; finalize removes it"; return "$rc"; fi ;;' '      if mysql_tier; then ADDED=${ADDED% "$SITE_WP"}; return "$rc"; fi ;;'
A=$T/uoar-oldkeep; uoar "$A" "$BM/uoar0b.sh" approach-a "404 ok" 1
ok "MUTANT the site is hand-dropped from ADDED while its remove did not finish (F2 as first pushed): UOB3 goes red (the site fell off the finalize list)" "$(grep -qw bl1203a "$A/added" && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$BM/uoar1.sh" '      if mysql_tier; then log "arm upgrade: the site $SITE_WP is still in the added list' '      if false; then log "arm upgrade: the site $SITE_WP is still in the added list'
A=$T/uoar-m1; uoar "$A" "$BM/uoar1.sh" approach-a "404 ok" 1
ok "MUTANT the remove read-back gate is removed: UOB3 goes red (a second add runs over a site whose remove did not finish)" "$([ "$(grep -c '^deploy' "$A/deploys")" = 2 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/uoar2.sh" '  case " $ADDED " in *" $s "*) ;; *) ADDED="$ADDED $s";; esac' '  ADDED="$ADDED $s"'
A=$T/uoar-m2; uoar "$A" "$BM/uoar2.sh" paid-dosql "404 ok" 0
ok "MUTANT addsite lists the site again on a retry: UOB4 goes red (the site is in ADDED twice)" "$([ "$(tr ' ' '\n' < "$A/added" | grep -cx bl1203a)" = 2 ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/d1.sh" 'if site_still_up "$s" || ! grep -qxF "no site $s: nothing to remove" "$O/remove-$s.log" 2>/dev/null; then' 'if true; then'
R=$T/d1-mut; d1 "$R" "$BM/d1.sh"
ok "MUTANT a non-zero remove is live without a read-back: the D1 case goes red (the stack is KEPT, rc 21, shared pieces left)" "$([ "$(cat "$R/rc")" = 21 ] && [ -e "$R/api/shared" ] && echo 0 || echo 1)"

echo "== D3 (canaries c9, c10): register_site_values reads a standalone kind from deploy/terraform, not the WfP branch"
d3() {  # d3 <root> <script>: approach-a; the WfP tfvals are removed, a fake terraform answers ONLY in deploy/terraform
  local r=$1; mkroot "$r" "$here"; mkdir -p "$r/bin" "$r/pf/deploy/terraform"; rm -f "$r"/tfvals/*
  fake_timeout "$r/bin/timeout"
  printf '#!/bin/bash\ncase "$PWD" in */deploy/terraform) printf "STANDALONE-%%s-VALUE" "$3";; *) exit 1;; esac\n' > "$r/bin/terraform"
  chmod +x "$r/bin/terraform"
  printf 'site_state() { :; }\n' > "$r/pf/deploy/tf-backend.sh"
  printf '%s\n' 'ADDED=""' 'load_creds' 'register_site_values hbsite > "$BOX_ROOT/rsv.out" 2>&1' > "$r/body.sh"
  run "$r" "$2" SITE_KIND=approach-a PATH="$r/bin:$PATH"
}
R=$T/d3-ok; d3 "$R" "$here/box-job.sh"
ok "D3: approach-a: all sensitive outputs read through tf_out in the standalone branch (none missing)" "$(grep -q '4 sensitive output(s) registered' "$R/rsv.out" && grep -q 'none missing' "$R/rsv.out" && grep -q 'STANDALONE-admin_password-VALUE' "$R/vals.extra" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/d3.sh" 'declare -f tf_out standalone)' 'declare -f tf_out)'
R=$T/d3-mut; d3 "$R" "$BM/d3.sh"
ok "MUTANT standalone dropped from declare -f: the D3 case goes red (0 outputs read, all missing)" "$(grep -q '0 sensitive output(s) registered' "$R/rsv.out" && ! grep -q 'STANDALONE' "$R/vals.extra" && echo 0 || echo 1)"

echo "== a job that dies BEFORE the clone ships its own reason (canary 2026-12-16: STOP.txt said only no scan.py)"
mkdir -p "$T/empty2"
NB=$T/nc-pre; mkroot "$NB" "$T/empty2"; printf '%s\n' 'ADDED=""' 'log "apt FAILED"' 'exit 10' > "$NB/body.sh"; run "$NB"
ok "pre-clone death: exit >= 20, only STOP.txt" "$([ "$(cat "$NB/rc")" -ge 20 ] && [ "$(ls "$NB/out")" = STOP.txt ] && echo 0 || echo 1)"
ok "pre-clone death: STOP.txt carries the real reason (apt FAILED) and the job exit code 10" "$(grep -q 'apt FAILED' "$NB/out/STOP.txt" && grep -q 'job exit code 10' "$NB/out/STOP.txt" && echo 0 || echo 1)"
ok "pre-clone death: STOP.txt is one printable line cluster (no control bytes)" "$([ -z "$(LC_ALL=C tr -d '[:print:]\n' < "$NB/out/STOP.txt")" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/nc1.sh" '[ ! -f "$S/scan.py" ] && [ -z "$CREDS_LOADED" ]' 'false'
NM=$T/nc-m1; mkroot "$NM" "$T/empty2"; cp "$NB/body.sh" "$NM/body.sh"; run "$NM" "$BM/nc1.sh"
ok "MUTANT the log tail removed: the pre-clone test goes red (STOP.txt no longer names apt FAILED)" "$(grep -q 'apt FAILED' "$NM/out/STOP.txt" && echo 1 || echo 0)"
NA=$T/nc-post; mkroot "$NA" "$T/empty2"
printf '%s\n' 'ADDED=""' 'load_creds' 'echo "tok $CLOUDFLARE_API_TOKEN and $BROWSER_RUN_TOKEN"' 'log "after load_creds"' 'exit 10' > "$NA/body.sh"; run "$NA"
ok "post-load_creds death: STOP, only STOP.txt, no log tail and 0 canaries (the raw log holds the tokens)" "$([ "$(cat "$NA/rc")" -ge 20 ] && [ "$(ls "$NA/out")" = STOP.txt ] && ! grep -q 'last log lines' "$NA/out/STOP.txt" && ! leak "$NA/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/nc2.sh" '[ ! -f "$S/scan.py" ] && [ -z "$CREDS_LOADED" ]' '[ ! -f "$S/scan.py" ]'
NN=$T/nc-m2; mkroot "$NN" "$T/empty2"; cp "$NA/body.sh" "$NN/body.sh"; run "$NN" "$BM/nc2.sh"
ok "MUTANT the CREDS_LOADED guard removed: the post-load_creds test goes red (the tokens LEAK into STOP.txt)" "$(leak "$NN/out" && echo 0 || echo 1)"
ok "every apt-get in the pre-clone path waits for the dpkg lock (DPkg::Lock::Timeout)" "$([ -z "$(grep -v '^[[:space:]]*#' "$here/box-job.sh" | grep -o 'apt-get [^|&;]*' | grep -v Lock::Timeout)" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/nc3.sh" 'apt-get -o DPkg::Lock::Timeout=600 install -yq nodejs' 'apt-get install -yq nodejs'
ok "MUTANT the nodesource apt-get loses the lock wait: the apt check goes red" "$([ -z "$(grep -v '^[[:space:]]*#' "$BM/nc3.sh" | grep -o 'apt-get [^|&;]*' | grep -v Lock::Timeout)" ] && echo 1 || echo 0)"

echo "-- pagefeather#3026: the jobfail line names a FIXED CLASS of the add log (the box log line is the only channel the lead reads)"
alc() {  # alc <script> <printf format with \\n escapes, or - for a missing file>: the real add_log_class on a one-off log
  local f=$T/alc.log; rm -f "$f"; [ "$2" = - ] || printf "$2" > "$f"
  ( eval "$(fn "$1" add_log_class)"; add_log_class "$f" )
}
GG="grants guard: GET /_sqlimport?grants=1 answered HTTP"
ok "ALC1: HTTP 404 on the grants guard (the v0.5.0 form, no body) is grants-404" "$([ "$(alc "$here/box-job.sh" "$GG 404 after 3 tries; the grants could not be read, so the site is REFUSED (fail closed)\n")" = grants-404 ] && echo 0 || echo 1)"
ok "ALC2: the main form (body: ...) with a 404 is grants-404, and the deploy.sh REFUSED line after it does not hide it" "$([ "$(alc "$here/box-job.sh" "$GG 404 after 6 tries (body: nope); the grants could not be read, so the site is REFUSED (fail closed)\ndeploy: the MySQL user is REFUSED (the grants guard, #2305); nothing was installed.\n\n")" = grants-404 ] && echo 0 || echo 1)"
ok "ALC3: HTTP 503 and HTTP 000 (no answer) on the grants guard are grants-5xx only for 5xx; 000 is grants-other" "$([ "$(alc "$here/box-job.sh" "$GG 503 after 3 tries\n")" = grants-5xx ] && [ "$(alc "$here/box-job.sh" "$GG 000 after 3 tries\n")" = grants-other ] && echo 0 || echo 1)"
ok "ALC4: any other grants guard line is grants-other (HTTP 403; the grants_check.py form; the deploy.sh REFUSED line alone)" "$([ "$(alc "$here/box-job.sh" "$GG 403 after 1 tries\n")" = grants-other ] && [ "$(alc "$here/box-job.sh" "grants guard: the grants name a second schema\n")" = grants-other ] && [ "$(alc "$here/box-job.sh" "deploy: the MySQL user is REFUSED (the grants guard, #2305); nothing was installed.\n")" = grants-other ] && echo 0 || echo 1)"
ok "ALC5: a success line of the guard ('  grants guard: the MySQL user reaches ...') followed by a later failure is NOT a grants class" "$([ "$(alc "$here/box-job.sh" "  grants guard: the MySQL user reaches wpdb only (read back)\nterraform apply FAILED\n")" = other ] && echo 0 || echo 1)"
ok "ALC6: a wrangler error line is wrangler" "$([ "$(alc "$here/box-job.sh" "site s: upload failed:\n X [ERROR] A request to the Cloudflare API (/accounts/x) failed.\n")" = wrangler ] && [ "$(alc "$here/box-job.sh" "wrangler exited with 1\n")" = wrangler ] && echo 0 || echo 1)"
ok "ALC7: a mysql client error is mysql" "$([ "$(alc "$here/box-job.sh" "ERROR 1045 (28000): Access denied for user\n")" = mysql ] && [ "$(alc "$here/box-job.sh" "mysql: connect failed\n")" = mysql ] && echo 0 || echo 1)"
ok "ALC8: a timeout line is timeout" "$([ "$(alc "$here/box-job.sh" "curl: (28) Operation timed out after 90000 milliseconds\n")" = timeout ] && [ "$(alc "$here/box-job.sh" "connect ETIMEDOUT\n")" = timeout ] && echo 0 || echo 1)"
ok "ALC9: an empty log, a whitespace-only log and a missing log are empty" "$([ "$(alc "$here/box-job.sh" "")" = empty ] && [ "$(alc "$here/box-job.sh" "  \n\n\t\n")" = empty ] && [ "$(alc "$here/box-job.sh" -)" = empty ] && echo 0 || echo 1)"
ok "ALC10: anything else is other (the LAST non-empty line decides; trailing blank lines are skipped)" "$([ "$(alc "$here/box-job.sh" "mysql ok\nterraform apply FAILED\n\n\n")" = other ] && echo 0 || echo 1)"
SEC=https://secret-host.example.net/p?tok=SECRETcanary_q7Wm2
for body in "$GG 404 after 6 tries (body: $SEC)" "x $SEC SECRETcanary_q7Wm2" "wrangler failed at $SEC" "ERROR 1045 using SECRETcanary_q7Wm2"; do
  r=$(alc "$here/box-job.sh" "$body\n"); echo "$r" | grep -Eqx 'grants-404|grants-5xx|grants-other|ocv-status|ocv-install|ocv-readback|upload|redact|unreachable|install|build-failed|post-check|incomplete|refused|terraform|wrangler|mysql|timeout|empty|other' && ! echo "$r" | grep -q 'SECRET\|secret-host\|http' || r=BAD
  [ "$r" != BAD ] || break
done
ok "ALC11: a line holding a fake URL and secret (in each class) yields ONLY a class word, never the text" "$([ "$r" != BAD ] && echo 0 || echo 1)"
GEN="site s: WordPress install or WooCommerce activation failed at $SEC (deploy/install.sh); stopping"
ocv_cls() {  # ocv_cls <script>: the class of each a_ocv_install stop line, with site.sh's general line after it
  echo "$(alc "$1" "versions table: the status read failed; x\n$GEN\n") $(alc "$1" "versions table: the install failed; x\n$GEN\n") $(alc "$1" "versions table: installed, but the read-back is not complete\n$GEN\n")"
}
ok "ALC12 (pagefeather#4070): each stop line of the versions table step has its own class, also with site.sh's general line after it" "$([ "$(ocv_cls "$here/box-job.sh")" = 'ocv-status ocv-install ocv-readback' ] && echo 0 || echo 1)"
ok "ALC13 (pagefeather#4070): a retried versions table call that then passed is NOT an ocv class" "$([ "$(alc "$here/box-job.sh" "versions table: status answered HTTP 404, not 200\nversions table: status: trying again in 5s\n  versions table: installed, complete\nterraform apply FAILED\n")" = other ] && echo 0 || echo 1)"
for m in 'the status ' 'the install failed' 'installed, but the read-back'; do
  mutate "$here/box-job.sh" "$BM/alc12.sh" "'^versions table: $m'" "'^no such line'"
  ok "MUTANT the stop line '$m' is not read: ALC12 goes red" "$([ "$(ocv_cls "$BM/alc12.sh")" = 'ocv-status ocv-install ocv-readback' ] && echo 1 || echo 0)"
done
mutate "$here/box-job.sh" "$BM/alc1.sh" "    case \${BASH_REMATCH[1]} in 404) echo grants-404;;" "    case \${BASH_REMATCH[1]} in 404) echo grants-other;;"
ok "MUTANT the 404 branch answers grants-other: ALC1 goes red" "$([ "$(alc "$BM/alc1.sh" "$GG 404 after 3 tries\n")" = grants-404 ] && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$BM/alc2.sh" "[ -n \"\$l\" ] || { echo empty; return 0; }" "[ -n \"\$l\" ] || { echo \"\$l\"; return 0; }"
ok "MUTANT the empty branch echoes the line: ALC9 goes red" "$([ "$(alc "$BM/alc2.sh" "")" = empty ] && echo 1 || echo 0)"
A=$T/uoar-twice
ok "UOB2b: the two 404 failures name their class: attempt 1 'class=grants-404', attempt 2 'class=grants-404 ... class1=grants-404'" "$([ "$(grep -c 'site add bl1203a failed (exit 1) class=grants-404 step=[a-z-]* secs=[0-9]*$' "$A/jobfail.txt")" = 1 ] && [ "$(grep -c 'site add bl1203a failed (exit 1) class=grants-404 step=[a-z-]* secs=[0-9]* class1=grants-404$' "$A/jobfail.txt")" = 1 ] && echo 0 || echo 1)"
A=$T/uoar-other
ok "UOB5b: a plain failure names class=other and no class1" "$(grep -q 'site add bl1203a failed (exit 1) class=other step=none secs=[0-9]*$' "$A/jobfail.txt" && echo 0 || echo 1)"
A=$T/uoar-pass
ok "UOB1b: the retry that passes leaves no jobfail line (jl matches the line the real addsite wrote, class included)" "$([ ! -s "$A/jobfail.txt" ] && echo 0 || echo 1)"

echo "-- ernst review of pagefeather#3050: pagefeather#3054 (class1 held to the list, the local held), #3055 (exit 42 has its own class), #3056 (first match wins)"
A=$T/c3054-env; ADD_CLASS1='INJECTED https://h.example/?t=S' addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 200 200 1
ok "#3054: ADD_CLASS1 set in the environment, a plain failed add: the line is 'class=empty step=none secs=N', no class1=, and nothing of the value is in jobfail.txt" "$(head -1 "$A/jobfail.txt" | grep -qx 'site add bl1203a failed (exit 1) class=empty step=none secs=[0-9]*' && ! grep -q 'INJECTED\|h.example\|class1' "$A/jobfail.txt" && echo 0 || echo 1)"
A=$T/c3054-local; uoar "$A" "$here/box-job.sh" approach-a "404 404" 0
ok "#3054: the retry leaves no ADD_CLASS1 behind (local held): the name is unset after upgrade_old_add, so a later add carries no class1=" "$([ "$(cat "$A/cls1")" = unset ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/c3054a.sh" ' pre_stop=0 jl ADD_CLASS1 ' ' pre_stop=0 jl '
A=$T/c3054-mut; uoar "$A" "$BM/c3054a.sh" approach-a "404 404" 0
ok "MUTANT local ADD_CLASS1 removed: the local test goes red (the first attempt's class stays set for every later add)" "$([ "$(cat "$A/cls1")" = unset ] && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$BM/c3054b.sh" 'case ${ADD_CLASS1:-} in grants-404|grants-5xx|grants-other|ocv-status|ocv-install|ocv-readback|upload|redact|unreachable|install|build-failed|post-check|incomplete|refused|terraform|wrangler|mysql|timeout|empty|other) c1=" class1=$ADD_CLASS1";; esac' 'c1=${ADD_CLASS1:+ class1=$ADD_CLASS1}'
A=$T/c3054-mutb; ADD_CLASS1='INJECTED https://h.example/?t=S' addrun "$BM/c3054b.sh" "$A" approach-a "$GOODG" 200 200 1
ok "MUTANT the class1 case replaced by the raw value: the environment test goes red (the value reaches the line)" "$(grep -q 'INJECTED' "$A/jobfail.txt" && echo 0 || echo 1)"
A=$T/c3055; addrun "$here/box-job.sh" "$A" approach-a "$GOODG" 404
ok "#3055: the job's own grants guard refuses (exit 42) after a deploy that passed: the line is 'class=grants-job', not a word read from the passed deploy's log" "$(grep -qx 'site add bl1203a failed (exit 42) class=grants-job step=grants-guard secs=[0-9]*' "$A/jobfail.txt" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/c3055.sh" 'if [ $rc = 42 ]; then cls=grants-job; else cls=$(add_log_class "$O/add-$s.log"); fi' 'cls=$(add_log_class "$O/add-$s.log")'
A=$T/c3055-mut; addrun "$BM/c3055.sh" "$A" approach-a "$GOODG" 404
ok "MUTANT the exit 42 branch removed: the #3055 case goes red (the line takes its class from the passed deploy's log)" "$(grep -qx 'site add bl1203a failed (exit 42) class=grants-job step=grants-guard secs=[0-9]*' "$A/jobfail.txt" && echo 1 || echo 0)"
ok "#3056: a body that repeats the guard phrase with another code cannot change the class (first match wins): 503 with body 404 is grants-5xx, 403 with body 404 is grants-other" "$([ "$(alc "$here/box-job.sh" "$GG 503 after 3 tries (body: answered HTTP 404 after)\n")" = grants-5xx ] && [ "$(alc "$here/box-job.sh" "$GG 403 after 1 tries (body: answered HTTP 404 after)\n")" = grants-other ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$BM/c3056.sh" '    case ${BASH_REMATCH[1]} in 404) echo grants-404;;' '    case $(printf %s "$g" | sed -n "s/.*answered HTTP \([0-9][0-9][0-9]\) after.*/\1/p") in 404) echo grants-404;;'
ok "MUTANT the LAST match is read (greedy sed): the #3056 case goes red (a body turns a 5xx into grants-404)" "$([ "$(alc "$BM/c3056.sh" "$GG 503 after 3 tries (body: answered HTTP 404 after)\n")" = grants-5xx ] && echo 1 || echo 0)"

echo "-- pagefeather#3165, #3166: the upgrade arm's old release is the newest stable tag below PF_SHA, and the expected db_version follows the WordPress PF_SHA builds"
UG=$T/upg-repo; mkdir -p "$UG"
( cd "$UG" && git init -q . && git config user.email t@example.org && git config user.name t && git config commit.gpgsign false && git config tag.gpgsign false
  mkdir -p runtime tests/conformance && cp "$here/wp-db-versions.txt" tests/conformance/wp-db-versions.txt
  mk() { printf '#!/bin/bash\nWP_VERSION=%s\n' "$1" > runtime/build.sh; echo "$2" > mark; git add -A; git commit -q -m "$2"; }
  mk 7.1.5 c1; git tag v0.5.0; git tag at-c1
  mk 7.2 c2; git tag v0.6.0-rc.1; git tag at-c2
  mk 7.2 c3; git tag v0.6.0-rc.2; git tag at-c3
  mk 7.2 c4; git tag v0.6.0; git tag at-c4
  mk 7.2 c5; git tag at-c5
  mk 9.9 c6; git tag at-c6 )
sha() { case $1 in c[0-9]) git -C "$UG" rev-parse "at-$1^{commit}";; *) git -C "$UG" rev-parse "$1^{commit}";; esac; }
upg() {  # upg <script> <PF ref> [UPGRADE_FROM_SHA] [UPGRADE_DB_VERSION]: the real upgrade_resolve on the fixture repo; prints "rc from db tag mode | message"
  local sc=$1 pf; pf=$(sha "$2")
  ( PFD=$UG; PF_SHA=$pf; UPGRADE_FROM_SHA=${3:-}; UPGRADE_DB_VERSION=${4:-}; UPGRADE_FROM_TAG=""; UPGRADE_DB_MODE=""
    eval "$(fn "$sc" upgrade_resolve)"
    upgrade_resolve > "$T/upg.out" 2>&1; rc=$?   # not in $( ): the variables it sets must survive
    echo "$rc $UPGRADE_FROM_SHA $UPGRADE_DB_VERSION ${UPGRADE_FROM_TAG:-none} ${UPGRADE_DB_MODE:-nomode} | $(cat "$T/upg.out")" )
}
r=$(upg "$here/box-job.sh" c4)
ok "UPR1: PF_SHA is the v0.6.0 commit: the old release is v0.5.0 (the stable tag below it), expected db_version 64486" "$([ "$r" = "0 $(sha v0.5.0) 64486 v0.5.0 moved | " ] && echo 0 || echo 1)"
r=$(upg "$here/box-job.sh" c3)
ok "UPR2: only an -rc tag lies between: the old release is still v0.5.0, never v0.6.0-rc.1 or -rc.2" "$([ "$r" = "0 $(sha v0.5.0) 64486 v0.5.0 moved | " ] && echo 0 || echo 1)"
r=$(upg "$here/box-job.sh" c5)
ok "UPR3: PF_SHA after v0.6.0 on the same WordPress: the old release is v0.6.0 and the expectation is SAME (db_version stays 64486)" "$([ "$r" = "0 $(sha v0.6.0) 64486 v0.6.0 same | " ] && echo 0 || echo 1)"
r=$(upg "$here/box-job.sh" c5 "$(sha v0.5.0)")
ok "UPR4: an explicit UPGRADE_FROM_SHA is kept (no tag read) and the db_version still follows PF_SHA" "$([ "$r" = "0 $(sha v0.5.0) 64486 none moved | " ] && echo 0 || echo 1)"
r=$(upg "$here/box-job.sh" c5 "$(sha c5)")
ok "UPR5: UPGRADE_FROM_SHA equal to PF_SHA is refused" "$([[ $r == "1 "*"is PF_SHA"* ]] && echo 0 || echo 1)"
r=$(upg "$here/box-job.sh" c6)
ok "UPR6: PF_SHA builds a WordPress that wp-db-versions.txt does not list: refused, never a guess" "$([[ $r == "1 "*"wp-db-versions.txt"* ]] && echo 0 || echo 1)"
r=$(upg "$here/box-job.sh" c6 "" 70000)
ok "UPR7: an explicit UPGRADE_DB_VERSION is kept even when the table has no row" "$([ "$r" = "0 $(sha v0.6.0) 70000 v0.6.0 moved | " ] && echo 0 || echo 1)"
r=$(upg "$here/box-job.sh" c1)
ok "UPR8: PF_SHA with no parent (no tag below it) is refused" "$([[ $r == "1 "*"no stable v* tag"* ]] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/upg-m1.sh" "--match 'v[0-9]*.[0-9]*.[0-9]*' --exclude '*-*'" "--match 'v[0-9]*.[0-9]*.[0-9]*'"
r=$(upg "$T/upg-m1.sh" c3)
ok "MUTANT the -rc exclude removed: UPR2 goes red (v0.6.0-rc.2 is picked as the old release)" "$([ "$r" != "0 $(sha v0.5.0) 64486 v0.5.0 moved | " ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/upg-m2.sh" '"$PF_SHA^" 2>/dev/null) || tag=""' '"$PF_SHA" 2>/dev/null) || tag=""'
r=$(upg "$T/upg-m2.sh" c4)
ok "MUTANT describe from PF_SHA, not its parent: UPR1 goes red (a PF_SHA that is a release tag upgrades from itself)" "$([ "$r" != "0 $(sha v0.5.0) 64486 v0.5.0 moved | " ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/upg-m3.sh" 'if [ "$do_" = "$UPGRADE_DB_VERSION" ]; then UPGRADE_DB_MODE=same;' 'if false; then UPGRADE_DB_MODE=same;'
r=$(upg "$T/upg-m3.sh" c5)
ok "MUTANT the same-WordPress branch removed (always moved): UPR3 goes red" "$([[ $r == "0 "*" moved |"* ]] && echo 0 || echo 1)"
ok "the default is not a hand-set sha any more: box-job.sh holds no d0b44f8e (v0.5.0) default" "$(grep -q 'UPGRADE_FROM_SHA:-d0b44f8e' "$here/box-job.sh" && echo 1 || echo 0)"

echo "-- pf#3324 (ernst TM-BS1219 N6, N8): the log stream. log() fills a mode 600 spool, boxlog_ship.py filters and POSTs it, a failed stream changes nothing"
BLTOK=$(printf 'cd%.0s' $(seq 1 32))   # a 64 hex bearer
BLSTEM=cq7k2mp-b01
cat > "$T/boxlog-fake.py" <<'PY'
import http.server, sys
out, portf, status = sys.argv[1], sys.argv[2], int(sys.argv[3])
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        b = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        with open(out, "ab") as f: f.write(self.path.encode() + b"\t" + self.headers.get("Authorization", "").encode() + b"\t" + b + b"\n")
        self.send_response(status); self.send_header("Content-Length", "0"); self.end_headers()
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
open(portf, "w").write(str(s.server_address[1]))
s.serve_forever()
PY
BLPIDS=""
bl_serve() {  # bl_serve <name> [status]: a fake endpoint on a free loopback port; sets BLPORT and BLWIRE
  BLWIRE=$T/$1.wire; : > "$BLWIRE"; rm -f "$T/$1.port"
  python3 -I "$T/boxlog-fake.py" "$BLWIRE" "$T/$1.port" "${2:-204}" >/dev/null 2>&1 &
  BLPIDS="$BLPIDS $!"; local i=0; while [ ! -s "$T/$1.port" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done; BLPORT=$(cat "$T/$1.port")
}
cat > "$T/boxlog-lines.py" <<'PY'
import json, sys
for row in open(sys.argv[1], "rb").read().splitlines():
    try: print("\n".join(json.loads(row.split(b"\t", 2)[2])["lines"]))
    except Exception: pass
PY
bl_lines() { python3 -I "$T/boxlog-lines.py" "$1"; }   # the log lines of every POST body in a wire file, in order
bl_root() {  # bl_root <dir> <port> [no]: a root whose creds.env names the box stem and the stream
  mkroot "$1" "$here"
  printf 'NAMESPACE=%s\n' "$BLSTEM" >> "$1/creds.env"
  printf '%s\n' "$SEED" >> "$1/vals.extra"   # a value the job learned at run time (vals.extra), masked by value like creds.env
  [ "${3:-}" = no ] || printf 'BOXLOG_TOKEN=%s\nBOXLOG_URL=http://127.0.0.1:%s\n' "$BLTOK" "$2" >> "$1/creds.env"
}
BLSHA=0123456789abcdef0123456789abcdef01234567
BLSHA2=89abcdef0123456789abcdef0123456789abcdef
bl_body() {  # bl_body <root>: start the shipper, log, raw output, STOP lines, the four sha lines, a curl basic-auth line
  cat > "$1/body.sh" <<EOT
load_creds
boxlog_start
log "arm wp run start"
log "cred in a log line: $CF and $SEED"
echo "RAWSTEP-OUTPUT-NOT-A-LOG-LINE"
printf 'STOP: sample store not loaded\nSTOP: second reason\nSTOP: third reason\nSTOP: fourth must not ship\nplain summarize line\n' > "\$O/summarize-wp.log"
boxlog_stop_lines wp
log "job start, pagefeather $BLSHA"
log "pagefeather HEAD $BLSHA"
log "upgrade deploy cq7k2mp-wp start ($BLSHA over $BLSHA2, tier paid-dosql)"
log "local build id: $BLSHA"
log "curl -""u admin:""pw https://h.example/x"
EOT
}
bl_serve live; R=$T/bl-live; bl_root "$R" "$BLPORT"; bl_body "$R"; run "$R" "$here/box-job.sh" "BOXLOG_TEST_BASE=http://127.0.0.1:$BLPORT"; BLRC_LIVE=$(cat "$R/rc"); BLW=$BLWIRE
bl_lines "$BLW" > "$T/bl-live.lines"
ok "BL1: log() fills the spool (mode 600) with the job's own log lines" "$(grep -q 'arm wp run start' "$R/stream.spool" && grep -q 'finalize start' "$R/stream.spool" && [ "$(stat -c %a "$R/stream.spool" 2>/dev/null || stat -f %Lp "$R/stream.spool")" = 600 ] && echo 0 || echo 1)"
ok "BL2: raw step output never reaches the spool or the wire" "$(grep -q RAWSTEP "$R/stream.spool" || grep -q RAWSTEP "$T/bl-live.lines" && echo 1 || echo 0)"
ok "BL3: the lines reach the fake endpoint with the bearer, on /v1/lines/<stem>" "$(grep -q 'arm wp run start' "$T/bl-live.lines" && head -1 "$BLW" | grep -q "^/v1/lines/$BLSTEM.Bearer $BLTOK." && echo 0 || echo 1)"
ok "BL4: a creds.env value in a log line never reaches the wire (masked by value)" "$(grep -q 'cred in a log line' "$T/bl-live.lines" && ! grep -qF "$CF" "$BLW" && ! grep -qF "$SEED" "$BLW" && echo 0 || echo 1)"
ok "BL5: a curl basic-auth shape line is withheld whole" "$(grep -q 'admin:pw' "$BLW" && echo 1 || { grep -qF '[withheld: scan hit]' "$T/bl-live.lines" && echo 0 || echo 1; })"
ok "BL6: the first 3 STOP lines of summarize-wp.log ship as 'arm wp summarize: STOP: ...'; the 4th and the plain line do not" "$(grep -q 'arm wp summarize: STOP: sample store not loaded' "$T/bl-live.lines" && grep -q 'STOP: third reason' "$T/bl-live.lines" && ! grep -q 'fourth must not ship' "$T/bl-live.lines" && ! grep -q 'plain summarize line' "$T/bl-live.lines" && echo 0 || echo 1)"
ok "BL7: each of the four sha lines reaches the wire cut to 12 characters, none withheld, no 40 hex run on the wire; job.raw keeps the full sha" "$(n=0; for w in "job start, pagefeather ${BLSHA:0:12}" "pagefeather HEAD ${BLSHA:0:12}" "upgrade deploy cq7k2mp-wp start (${BLSHA:0:12} over ${BLSHA2:0:12}, tier paid-dosql)" "local build id: ${BLSHA:0:12}"; do grep -qF "$w" "$T/bl-live.lines" || n=1; done; grep -qE '[0-9a-f]{40}' "$T/bl-live.lines" && n=1; grep -qF "$BLSHA" "$R/job.raw" || n=1; echo $n)"
ok "BL8: the exit flush is done before the job exits: finalize's first line and the counters line are on the wire" "$(grep -q 'finalize start' "$T/bl-live.lines" && grep -q '^boxlog: sent=' "$T/bl-live.lines" && echo 0 || echo 1)"
ok "BL9: the bearer is in no job output: box.log, the spool, the shipped files" "$(grep -rqF "$BLTOK" "$R/box.log" "$R/job.raw" "$R/stream.spool" "$R/out" 2>/dev/null && echo 1 || echo 0)"
R=$T/bl-dead; bl_root "$R" 9; bl_body "$R"; run "$R" "$here/box-job.sh" "BOXLOG_TEST_BASE=http://127.0.0.1:9"
ok "BL10: a dead endpoint: the job rc and the shipped file names are those of the live run (the stream never changes a verdict)" "$([ "$(cat "$R/rc")" = "$BLRC_LIVE" ] && [ "$(ls "$R/out" | sort | tr '\n' ' ')" = "$(ls "$T/bl-live/out" | sort | tr '\n' ' ')" ] && echo 0 || echo 1)"
R=$T/bl-off; bl_serve off; bl_root "$R" "$BLPORT" no; bl_body "$R"; run "$R" "$here/box-job.sh" "BOXLOG_TEST_BASE=http://127.0.0.1:$BLPORT"
ok "BL11: no BOXLOG_TOKEN: no shipper, one log line saying so, nothing on the wire, the same rc" "$([ ! -s "$BLWIRE" ] && grep -q 'boxlog: BOXLOG_TOKEN and BOXLOG_URL are not both in creds.env: the log stream is off' "$R/stream.spool" && [ "$(cat "$R/rc")" = "$BLRC_LIVE" ] && echo 0 || echo 1)"
mkdir -p "$T/dr"; printf 'specs/a.spec.js\nspecs/b.spec.js :: D > t\n' > "$T/dr/dead-rows.txt"
drout() { ( eval "$(fn "$here/box-job.sh" boxlog_dead_rows)"; log() { echo "$*"; }; boxlog_dead_rows gb "$1" ); }
ok "#5140: each dead exclude row is one log line with its arm and name; no file is no line" "$([ "$(drout "$T/dr")" = "$(printf 'arm gb dead exclude row: specs/a.spec.js\narm gb dead exclude row: specs/b.spec.js :: D > t')" ] && [ -z "$(drout "$T/nodr")" ] && echo 0 || echo 1)"
ok "#5140: the arm runner logs the dead rows after a run that stopped with 3" "$(grep -qF '[ $rx != 3 ] || boxlog_dead_rows "$label" "$R"' "$here/box-job.sh" && echo 0 || echo 1)"
mkdir -p "$T/bl-key"; printf 'BOXLOG_TOKEN=%s\nBOXLOG_URL=https://x.example\n' "$BLTOK" > "$T/bl-key/creds.env"
ok "BL12: creds_keys_check allows BOXLOG_TOKEN and BOXLOG_URL, and still refuses another key" "$( ( ROOT=$T/bl-key; eval "$(fn "$here/box-job.sh" creds_keys_check)"; creds_keys_check >/dev/null 2>&1 || exit 1; echo 'EVIL_KEY=1' >> "$ROOT/creds.env"; creds_keys_check >/dev/null 2>&1 && exit 1; exit 0 ) && echo 0 || echo 1)"
ok "BL13: load_creds never sources BOXLOG_*: the bearer is not in any child process environment" "$(grep -qF 'MYSQL_PASSWORD|AZ_MYSQL_ADMIN_PASSWORD|BOXLOG_)' "$here/box-job.sh" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/bl-nospool.sh" 'printf '"'"'%s\n'"'"' "$l" >> "$SPOOL" 2>/dev/null; return 0; }' 'return 0; }'
R=$T/bl-mut1; bl_serve mut1; bl_root "$R" "$BLPORT"; bl_body "$R"; run "$R" "$T/bl-nospool.sh" "BOXLOG_TEST_BASE=http://127.0.0.1:$BLPORT"
ok "MUTANT log() does not fill the spool: BL3 goes red (nothing on the wire)" "$(bl_lines "$BLWIRE" | grep -q 'arm wp run start' && echo 1 || echo 0)"
# pf#3392: a read of the wire after the job exits races the orphan shipper (no boxlog_stop: it sees its parent gone and posts its own final flush about
# 1.5 s later). So the job itself copies the wire to wire.at-exit while it is still alive, just before it exits, and the check reads that copy. The
# key is the counters line "boxlog: sent=", which only final() writes. Control: boxlog_stop kept, the copy holds it. Mutant: boxlog_stop removed, the
# copy must not. The copy is taken before the parent dies, so nothing can race it.
bl_exitcopy() {  # bl_exitcopy <name> <keep|drop> <wire>: a box-job.sh that copies <wire> to $ROOT/wire.at-exit right before exit, with boxlog_stop kept or dropped
  local keep=''
  [ "$2" = keep ] && keep='  boxlog_stop
'
  local MU=$MU; [ "$2" != keep ] || MU=1
  mutate "$here/box-job.sh" "$T/$1.sh" '  boxlog_stop
  exit "$rc"' "${keep}  cp \"$3\" \"\$ROOT/wire.at-exit\"
  exit \"\$rc\""
}
bl_killorphan() { pkill -9 -f "boxlog_ship.py --root $1" 2>/dev/null; sleep 0.3; }   # the orphan, by the exact root of this check
R=$T/bl-ctl; bl_serve ctl; bl_exitcopy bl-withstop keep "$BLWIRE"; bl_root "$R" "$BLPORT"; bl_body "$R"; run "$R" "$T/bl-withstop.sh" "BOXLOG_TEST_BASE=http://127.0.0.1:$BLPORT"
BLCTL=$(bl_lines "$R/wire.at-exit" 2>/dev/null | grep -q '^boxlog: sent=' && echo 0 || echo 1); bl_killorphan "$R"
ok "BL8 control: with boxlog_stop kept, the wire copied at exit holds the counters line (the check can see an exit flush)" "$BLCTL"
R=$T/bl-mut2; bl_serve mut2; bl_exitcopy bl-nostop drop "$BLWIRE"; bl_root "$R" "$BLPORT"; bl_body "$R"; run "$R" "$T/bl-nostop.sh" "BOXLOG_TEST_BASE=http://127.0.0.1:$BLPORT"
BLMUT2=$([ -f "$R/wire.at-exit" ] && ! bl_lines "$R/wire.at-exit" | grep -q '^boxlog: sent=' && echo 0 || echo 1); bl_killorphan "$R"
ok "MUTANT finalize does not flush at exit: BL8 goes red (the counters line is not on the wire copied at exit)" "$BLMUT2"
ok "MUTANT finalize does not flush at exit: no shipper for the mutant root outlives the check" "$(pgrep -f "boxlog_ship.py --root $R" >/dev/null 2>&1 && echo 1 || echo 0)"
mutate "$here/box-job.sh" "$T/bl-nomask.sh" "grep -vE '^(export )?(MYSQL_PASSWORD|AZ_MYSQL_ADMIN_PASSWORD|BOXLOG_)'" "grep -vE '^(export )?(MYSQL_PASSWORD|AZ_MYSQL_ADMIN_PASSWORD)'"
ok "MUTANT load_creds sources BOXLOG_*: BL13 goes red" "$(grep -qF 'MYSQL_PASSWORD|AZ_MYSQL_ADMIN_PASSWORD|BOXLOG_)' "$T/bl-nomask.sh" && echo 1 || echo 0)"
# ernst B2: a shipper that ignores stream.stop (a hung socket) must not hold the job: boxlog_stop waits its 10 s, kills it, and the job exits with its real rc
mkdir -p "$T/bl-stubconf"; for f in "$here"/*; do [ "$(basename "$f")" = boxlog_ship.py ] || ln -s "$f" "$T/bl-stubconf/$(basename "$f")"; done
printf 'import time\ntime.sleep(25)\n' > "$T/bl-stubconf/boxlog_ship.py"   # ignores stream.stop: only kill -9 ends it early
bl_timed() {  # bl_timed <name> <script>: run the stub-shipper job; prints elapsed seconds
  local R=$T/$1 t0; bl_serve "$1"; mkroot "$R" "$T/bl-stubconf"; printf 'NAMESPACE=%s\n' "$BLSTEM" >> "$R/creds.env"
  printf 'BOXLOG_TOKEN=%s\nBOXLOG_URL=http://127.0.0.1:%s\n' "$BLTOK" "$BLPORT" >> "$R/creds.env"; bl_body "$R"
  t0=$(date +%s); run "$R" "$2" "BOXLOG_TEST_BASE=http://127.0.0.1:$BLPORT"; echo $(( $(date +%s) - t0 )); kill "${BLPIDS##* }" 2>/dev/null   # this runs in $( ), so the loop below never sees the pid
}
BLT=$(bl_timed bl-hung "$here/box-job.sh")
ok "BL14: a shipper that ignores stream.stop: the job still exits with its real rc in under 15 s (took ${BLT} s)" "$([ "$BLT" -lt 15 ] && [ "$(cat "$T/bl-hung/rc")" = "$BLRC_LIVE" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/bl-nobound.sh" ' && [ "$i" -lt 50 ]; do sleep 0.2' '; do sleep 0.2'
BLT=$(bl_timed bl-hung2 "$T/bl-nobound.sh")
ok "MUTANT boxlog_stop without the loop bound: BL14 goes red (the job waits for the shipper, took ${BLT} s)" "$([ "$BLT" -lt 15 ] && echo 1 || echo 0)"
for p in $BLPIDS; do kill "$p" 2>/dev/null; done

echo "== #5200: a secret with a character the mask does not cover stops the job, early and again at the release"
R=$T/vet-plain; VET=1 mkroot "$R" "$here"; : > "$R/vals.extra"; run "$R"
ok "#5200: plain values pass the gather: exit 0 and out.tgz" "$([ "$(cat "$R/rc")" = 0 ] && [ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
R=$T/vet-gather; VET=1 mkroot "$R" "$here"; run "$R"
ok "#5200: the release: only STOP.txt, it names the line of vals.extra, 0 canaries in out and in the log" "$([ "$(cat "$R/rc")" -ge 20 ] && [ "$(ls "$R/out")" = STOP.txt ] && grep -q 'line 1 of vals.extra has another character: make a new password with only A-Za-z0-9_-\.' "$R/out/STOP.txt" && ! leak "$R/out" "$R/box.log" && echo 0 || echo 1)"
startline=$(grep -n '^vet_stop --env CLOUDFLARE_API_TOKEN' "$here/box-job.sh")
ok "#5200: the start check stands after load_creds and before the first use of the account" "$([ "$(grep -n '^load_creds$' "$here/box-job.sh" | cut -d: -f1)" -lt "${startline%%:*}" ] && [ "${startline%%:*}" -lt "$(grep -n '^stack_env || ' "$here/box-job.sh" | cut -d: -f1)" ] && echo 0 || echo 1)"
vetrun() {  # vetrun <root> <creds.env line>: the job's own start check line, in the job
  VET=1 mkroot "$1" "$here"; : > "$1/vals.extra"; printf '%s\n' "$2" >> "$1/creds.env"
  printf '%s\n' 'ADDED=""' 'load_creds' "${startline#*:}" 'echo "went on" > "$BOX_ROOT/wenton"' > "$1/body.sh"; run "$1" "${3:-$here/box-job.sh}"
}
R=$T/vet-start; vetrun "$R" 'MYSQL_PASSWORD_WP=zz@FIXTUREvalue'  # gitleaks:allow (a planted fake)
ok "#5200: the start: exit 27 before the next step, STOP.txt names the variable, the value is in no log" "$([ "$(cat "$R/rc")" = 27 ] && [ ! -e "$R/wenton" ] && grep -q 'MYSQL_PASSWORD_WP has another character' "$R/out/STOP.txt" && grep -q 'the value check stopped the job' "$R/job.raw" && ! grep -rq 'zz@FIXTURE' "$R/out" "$R/job.raw" "$R/box.log" "$R/stream.spool" && echo 0 || echo 1)"
R=$T/vet-start-ok; vetrun "$R" 'MYSQL_PASSWORD_WP=zz.FIXTURE_value-1'  # gitleaks:allow (a planted fake)
ok "#5200: the start: a plain password goes on" "$([ -e "$R/wenton" ] && [ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
R=$T/vet-made; VET=1 mkroot "$R" "$here"; : > "$R/vals.extra"; printf %s 'zz@FIXTUREmade' > "$R/tfvals/admin_password"  # gitleaks:allow (a planted fake)
printf '%s\n' 'ADDED=""' 'register_site_values hbsite > "$BOX_ROOT/rsv.out" 2>&1 || vet_fail' 'echo "went on" > "$BOX_ROOT/wenton"' > "$R/body.sh"; run "$R"
ok "#5200: a made site value: exit 27, STOP.txt names the output, not the value" "$([ "$(cat "$R/rc")" = 27 ] && [ ! -e "$R/wenton" ] && grep -q 'admin_password has another character' "$R/out/STOP.txt" && ! grep -rq 'zz@FIXTURE' "$R/out" && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/vet1.sh" '2>&1 || vet_fail; }' '2>&1 || true; }'
R=$T/m-vet-start; vetrun "$R" 'MYSQL_PASSWORD_WP=zz@FIXTUREvalue' "$T/m/vet1.sh"  # gitleaks:allow (a planted fake)
ok "MUTANT the early check does not stop the job: the next step runs (the test can go red)" "$([ -e "$R/wenton" ] && echo 0 || echo 1)"
mutate "$here/box-job.sh" "$T/m/vet2.sh" 'if [ -s "$ROOT/vet.stop" ]; then' 'if false; then'
R=$T/m-vet-made; VET=1 mkroot "$R" "$here"; : > "$R/vals.extra"; printf %s 'zz@FIXTUREmade' > "$R/tfvals/admin_password"  # gitleaks:allow (a planted fake)
cp "$T/vet-made/body.sh" "$R/body.sh"; run "$R" "$T/m/vet2.sh"
ok "MUTANT the reason of the early check is not kept: STOP.txt names no output (the test can go red)" "$([ -s "$R/out/STOP.txt" ] && ! grep -q admin_password "$R/out/STOP.txt" && echo 0 || echo 1)"
ok "#5200: the add path ends the job on that answer" "$(grep -qF 'register_site_values "$s" >> "$O/finalize-values.txt" 2>&1 || vet_fail; fi' "$here/box-job.sh" && echo 0 || echo 1)"

if [ "$MU" = 1 ]; then echo "mutants: ran $ran of $ran in the list"; else echo "mutants: left out $left (run with --mutants)"; fi
echo "$fails failing case(s)"; [ "$fails" = 0 ]
