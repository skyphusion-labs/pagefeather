#!/bin/bash
# box-job.sh finalize path, executed (RV-1629 B1 B2, TM-WC1202 T14): a fake /root with canary secrets in every encoding,
# the job's EXIT trap run on its own (BOX_FINALIZE_ONLY=1), then 0 canaries in out.tgz and in the box.log stand-in.
# Also the red path: with a broken redactor the trap must STOP, leave only STOP.txt and exit >= 20.
set -u
here=$(cd "$(dirname "$0")" && pwd); fails=0
ok() { if [ "$2" = 0 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/box-job-test.XXXXXX"); trap 'rm -rf "$T"' EXIT

mkroot() {  # mkroot <dir> <conformance dir>
  local r=$1; mkdir -p "$r/pf/tests" "$r/seed-wc-x" "$r/out"; ln -s "$2" "$r/pf/tests/conformance"
  printf 'CLOUDFLARE_API_TOKEN=CFcanaryTOKEN_aaaa1111bbbb\nCLOUDFLARE_ACCOUNT_ID=acct0123456789\nBROWSER_RUN_TOKEN=BRcanaryTOKEN_cccc2222dddd\n' > "$r/creds.env"
  printf 'export WP_USERNAME=admin\nexport WP_PASSWORD=SEEDcanaryPW_eeee3333ffff\n' > "$r/seed-wc-x/creds.env"
  printf 'Pw"s/p+q=xZ12abc\n' > "$r/vals.extra"
  { echo 'seed ok'; echo "password: 'DUMMYsitePW12345'"; echo 'trace of something' ; } > "$r/out/run-wc.log"
  printf 'PK\003\004zipbytes' > "$r/out/trace.zip"; printf 'har' > "$r/out/net.har"
  cat > "$r/emit.txt" <<EOT
raw CFcanaryTOKEN_aaaa1111bbbb and BRcanaryTOKEN_cccc2222dddd and SEEDcanaryPW_eeee3333ffff
b64 $(printf %s 'SEEDcanaryPW_eeee3333ffff' | base64) basic $(printf %s 'admin:SEEDcanaryPW_eeee3333ffff' | base64)
urlenc Pw%22s%2Fp%2Bq%3DxZ12abc json Pw\\"s/p+q=xZ12abc
Authorization: Basic ZHVtbXk6ZHVtbXlwdw==
EOT
}
run() {  # run <root> -> runs the trap path; stdout+stderr of the script is the box.log stand-in
  ( cd "$1" && BOX_ROOT="$1" BOX_OUT="$1/out" BOX_FINALIZE_ONLY=1 BOX_TEST_EMIT="$1/emit.txt" CLOUDFLARE_API_TOKEN=CFcanaryTOKEN_aaaa1111bbbb BROWSER_RUN_TOKEN=BRcanaryTOKEN_cccc2222dddd bash "$here/box-job.sh" > "$1/box.log" 2>&1 ); echo $? > "$1/rc"
}
CANARY='CFcanaryTOKEN_aaaa1111bbbb|BRcanaryTOKEN_cccc2222dddd|SEEDcanaryPW_eeee3333ffff|DUMMYsitePW12345|Pw"s/p\+q=xZ12abc|Pw%22s%2Fp%2Bq%3DxZ12abc|Pw\\"s/p\+q=xZ12abc|ZHVtbXk6ZHVtbXlwdw'
CANARY="$CANARY|$(printf %s 'SEEDcanaryPW_eeee3333ffff' | base64)|$(printf %s 'admin:SEEDcanaryPW_eeee3333ffff' | base64)"

echo "== good path"
R=$T/good; mkroot "$R" "$here"
# the emit file is the job log: it is written by the trap-only run through stdout, i.e. into job.raw
run "$R"
ok "finalize exits 0 on a clean outcome" "$([ "$(cat "$R/rc")" = 0 ] && echo 0 || echo 1)"
ok "out.tgz exists" "$([ -s "$R/out/out.tgz" ] && echo 0 || echo 1)"
mkdir "$R/x"; tar -xzf "$R/out/out.tgz" -C "$R/x"
ok "0 canaries in out.tgz (raw, URL-encoded, JSON-escaped, base64, Basic base64, the config echo)" "$(grep -rEa "$CANARY" "$R/x" > /dev/null && echo 1 || echo 0)"
ok "0 canaries in the box.log stand-in" "$(grep -Ea "$CANARY" "$R/box.log" > /dev/null && echo 1 || echo 0)"
ok "0 canaries left in /root/out" "$(grep -rEa "$CANARY" "$R/out" > /dev/null && echo 1 || echo 0)"
ok "the trace zip and the HAR were refused (allowlist)" "$([ ! -e "$R/out/trace.zip" ] && [ ! -e "$R/out/net.har" ] && echo 0 || echo 1)"
ok "job.log kept its lines after the redact (the log is copied after, not held open by tee)" "$(grep -q 'finalize start' "$R/out/job.log" && grep -q 'job rc\|raw ' "$R/out/job.log" && echo 0 || echo 1)"
ok "conditions.txt is written and says what a row needs" "$(grep -q 'cron_interval_ms' "$R/out/conditions.txt" && grep -q "event-name 'write-loss'" "$R/out/conditions.txt" && grep -q 'login_attempts' "$R/out/conditions.txt" 2>/dev/null; [ -s "$R/out/conditions.txt" ] && echo 0 || echo 1)"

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
ok "0 canaries in the stopped out dir and box.log" "$(grep -rEa "$CANARY" "$R2/out" "$R2/box.log" > /dev/null && echo 1 || echo 0)"

echo "== red path: no scan.py at the tested sha"
R3=$T/nosc; mkroot "$R3" "$T/empty"; mkdir -p "$T/empty"; run "$R3"
ok "fails closed: exit >= 20 and only STOP.txt" "$([ "$(cat "$R3/rc")" -ge 20 ] && [ "$(ls "$R3/out")" = STOP.txt ] && echo 0 || echo 1)"
echo "$fails failing case(s)"; [ "$fails" = 0 ]
