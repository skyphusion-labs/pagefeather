#!/bin/bash
# The sample-store loader finds the site from each install path (psi1205, pagefeather#1772). Offline: a fake terraform
# and a fake curl on PATH, and tests/fixtures/tests/fake-registry.py standing in for the Cloudflare API and one
# site's operator gate. No account, no live site.
#   tests/fixtures/tests/sample-store-sources-test.sh
# Proves, per source: the deploy.sh workspace is read (never made), its outputs become the token and password files;
# a registry entry gives the kind and script, the loader sets ONE new SPIKE_TOKEN secret, reads back that the site
# accepts it before anything is loaded, keeps it in a mode-600 file, never puts it in argv or output, reuses it on
# the next run, and stops (token file kept) when the site never accepts it. Does NOT prove: that a real namespace
# script takes a secret change without a redeploy (the read-back loop is the measurement; #1724 runs it live), the
# real terraform, or the rest of the load (import.sh, the R2 clear and the read-backs have their own tests).
# SAMPLE_STORE_SOURCE_SH points the test at another copy of sample-store-source.sh (the mutation runner does this).
set -u
HERE=$(cd "$(dirname "$0")" && pwd); FX=$(cd "$HERE/.." && pwd); ROOT=$(cd "$FX/../.." && pwd)
SRC=${SAMPLE_STORE_SOURCE_SH:-$FX/sample-store-source.sh}
LOADER=$FX/load-sample-store.sh
echo "source under test: $SRC"
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); [ -z "${SAMPLE_STORE_FAILFAST:-}" ] || exit 1; fi; }  # SAMPLE_STORE_FAILFAST: a mutant run (#1847) is red at its first failing check (its waits on a red path are 20 s each)

T=$(mktemp -d "${TMPDIR:-/tmp}/sample-store-sources.XXXXXX")
S=$T/state; mkdir -p "$T/bin" "$S"
SRV=""
trap '[ -z "$SRV" ] || { kill "$SRV"; wait "$SRV"; } 2>/dev/null; rm -rf "$T"' EXIT
python3 -I "$HERE/fake-registry.py" "$S" > "$T/port" & SRV=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -s "$T/port" ] && break; sleep 0.2; done
PORT=$(cat "$T/port")
[ -n "$PORT" ] || { echo "FAIL the fake API did not start"; exit 1; }

cat > "$T/bin/curl" <<'FAKE'
#!/bin/bash
to="http://127.0.0.1:$FAKE_PORT"
args=()
for a in "$@"; do for h in $FAKE_SITE_HOSTS; do from="https://$h"; a=${a//"$from"/$to}; done; args+=("$a"); done
printf '%s\n' "${args[@]}" >> "$FAKE_OUT/curl.argv"
exec /usr/bin/curl -q "${args[@]}"
FAKE
cat > "$T/bin/terraform" <<'FAKE'
#!/bin/bash
echo "$*" >> "$FAKE_OUT/tf.log"
case "$1" in
  init) exit 0 ;;
  workspace) [ "$2" = select ] && [ "$3" = "${FAKE_TF_WS:-}" ] && exit 0; exit 1 ;;
  output) v=FAKE_TF_$(printf '%s' "$3" | tr a-z A-Z); [ -n "${!v+x}" ] || exit 1; printf '%s' "${!v}"; exit 0 ;;
esac
exit 1
FAKE
chmod +x "$T/bin/curl" "$T/bin/terraform"
export PATH="$T/bin:$PATH" FAKE_OUT=$T FAKE_PORT=$PORT FAKE_SITE_HOSTS='wp-alpha.acme.workers.dev wp-beta.acme.workers.dev alpha.acme.workers.dev'
export ACCOUNT_ID=acct1 CLOUDFLARE_API_TOKEN=cf-test-token WFP_API="http://127.0.0.1:$PORT/client/v4/accounts/acct1"
export WFP_KV_ID=11111111111111111111111111111111 SRC_TOKEN_POLL_S=0.2 SRC_TOKEN_WAIT_S=20
unset SITE_HOSTNAME WP_HOSTNAME WFP_SUBDOMAIN WFP_NAMESPACE SITE_ORIGIN DEPLOY_STATE SITE_CRED_DIR

n=0
# run <function and args>: a fresh subshell with lib.sh and the source file, a fresh mode-700 WORK; prints the
# variables the loader would read, one per line, then rc=<status>.
run() {
  n=$((n + 1)); W=$T/w$n; mkdir -m 700 "$W"
  # shellcheck disable=SC1090,SC2034 # SRC is the file under test; WORK is read by the sourced functions
  ( . "$ROOT/deploy/wfp/lib.sh"; . "$SRC"; WORK=$W
    "$@" > "$W/out" 2>&1; rc=$?
    printf 'rc=%s\nHOST=%s\nKIND=%s\nB=%s\nEP=%s\nSCRIPT=%s\n' "$rc" "${HOST:-}" "${KIND:-}" "${B:-}" "${EP:-}" "${SRC_SCRIPT:-}" > "$W/vars" )
}
var() { sed -n "s/^$1=//p" "$W/vars"; }
mode() { python3 -I -c 'import os, stat, sys; print(oct(stat.S_IMODE(os.stat(sys.argv[1]).st_mode)))' "$1"; }
cnt() { if [ -e "$1" ]; then wc -l < "$1" | tr -d ' '; else echo 0; fi; }

# ---------- deploy.sh ----------
export ROOT FAKE_TF_ACCOUNT_ID=acct1 FAKE_TF_WS=alpha FAKE_TF_VARIANT=a FAKE_TF_SPIKE_TOKEN=tok-D1-secret FAKE_TF_ADMIN_PASSWORD=pw-D1-secret FAKE_TF_MEDIA_BUCKET=alpha-media
SITE_ORIGIN=https://alpha.acme.workers.dev run src_deploy_resolve alpha
check "deploy: resolves, rc 0" "$(var rc)" 0
check "deploy: host from SITE_ORIGIN, kind from the variant output, bucket and endpoint" "$(var HOST) $(var KIND) $(var B) $(var EP)" "alpha.acme.workers.dev a alpha-media https://acct1.r2.cloudflarestorage.com"
check "deploy: the token is the spike_token output" "$(cat "$W/tok")" tok-D1-secret
check "deploy: the password is the admin_password output" "$(cat "$W/pw")" pw-D1-secret
check "deploy: token and password files are mode 600" "$(mode "$W/tok") $(mode "$W/pw")" "0o600 0o600"
check "deploy: the workspace is selected, never made" "$(grep -c '^workspace select alpha$' "$T/tf.log"):$(grep -c -e 'new' -e 'or-create' "$T/tf.log")" "1:0"
check "deploy: neither secret is in the output" "$(grep -c -e tok-D1-secret -e pw-D1-secret "$W/out")" 0
for state_account in other ""; do
  : > "$T/tf.log"
  FAKE_TF_ACCOUNT_ID=$state_account SITE_ORIGIN=https://shop.example.com run src_deploy_resolve alpha
  check "deploy: different or empty state account stops before credentials ($state_account)" \
    "$(var rc):$(grep -Ec 'output -raw (spike_token|admin_password)' "$T/tf.log")" "1:0"
done
run src_deploy_resolve alpha
check "deploy: no SITE_ORIGIN reads the account subdomain from the API" "$(var rc) $(var HOST)" "0 alpha.acme.workers.dev"
FAKE_TF_VARIANT=c1 SITE_ORIGIN=https://alpha.acme.workers.dev run src_deploy_resolve alpha
check "deploy: a variant the loader does not load (c1) is refused" "$(var rc):$(grep -c 'loads variant a and b-dosql only' "$W/out")" "1:1"
FAKE_TF_VARIANT=b-dosql SITE_ORIGIN=https://alpha.acme.workers.dev run src_deploy_resolve alpha
check "deploy: b-dosql is kind b-dosql" "$(var rc) $(var KIND)" "0 b-dosql"
FAKE_TF_WS=other SITE_ORIGIN=https://alpha.acme.workers.dev run src_deploy_resolve alpha
check "deploy: a site with no workspace is refused, nothing written" "$(var rc):$([ -e "$W/tok" ] && echo wrote || echo none)" "1:none"
SITE_ORIGIN=https://alpha.acme.workers.dev:8443/x run src_deploy_resolve alpha
check "deploy: SITE_ORIGIN with a port or a path is refused" "$(var rc)" 1
SITE_ORIGIN=http://alpha.acme.workers.dev run src_deploy_resolve alpha
check "deploy: an http:// origin is refused (the token must not go in clear)" "$(var rc)" 1
FAKE_TF_MEDIA_BUCKET='' SITE_ORIGIN=https://alpha.acme.workers.dev run src_deploy_resolve alpha
check "deploy: a site with no media bucket reads B empty" "$(var rc):[$(var B)]" "0:[]"
CLEAR=$FX/uploads-prefix.py
CLEAR_BUCKET_NAMING=deploy python3 -I "$CLEAR" check alpha alpha-media uploads/ 2>/dev/null; a=$?
python3 -I "$CLEAR" check alpha alpha-media uploads/ 2>/dev/null; b=$?
CLEAR_BUCKET_NAMING=deploy python3 -I "$CLEAR" check alpha beta-media uploads/ 2>/dev/null; c=$?
CLEAR_BUCKET_NAMING=deploy python3 -I "$CLEAR" check alpha wp-wfp-alpha-media uploads/ 2>/dev/null; d=$?
CLEAR_BUCKET_NAMING=deploy python3 -I "$CLEAR" check alpha alpha-media "" 2>/dev/null; e=$?
python3 -I "$CLEAR" check alpha wp-wfp-alpha-media uploads/ 2>/dev/null; f=$?
CLEAR_BUCKET_NAMING=deploy python3 -I "$CLEAR" check wp-wfp-foo wp-wfp-foo-media uploads/ 2>/dev/null; g=$?
check "clear guard: <site>-media passes only with the deploy naming; another site's bucket, an empty prefix and the wfp name under the deploy naming (also for a site named wp-wfp-foo) are refused; the wfp default is unchanged" "$a $b $c $d $e $f $g" "0 2 2 2 2 0 2"

SITE_ORIGIN=https://beta.acme.workers.dev run src_deploy_resolve alpha
check "deploy: a workers.dev SITE_ORIGIN of another site is refused, nothing written" "$(var rc):$([ -e "$W/tok" ] && echo wrote || echo none)" "1:none"
SITE_ORIGIN=https://alpha.other.workers.dev run src_deploy_resolve alpha
check "deploy: a workers.dev SITE_ORIGIN on another account subdomain is refused" "$(var rc)" 1
SITE_ORIGIN=https://shop.example.com run src_deploy_resolve alpha
check "deploy: a custom-domain SITE_ORIGIN is accepted (it cannot be derived)" "$(var rc) $(var HOST)" "0 shop.example.com"

# ---------- the registry ----------
export SITE_HOSTNAME=wp-alpha.acme.workers.dev
ENTRY='{"script":"site-alpha","kind":"a","outbound":true}'
printf '%s' "$ENTRY" > "$S/entry.$SITE_HOSTNAME"
printf '%s' ok > "$S/scenario"
run src_registry_resolve alpha
check "registry: the entry gives kind a, the script, the bucket and the endpoint" "$(var rc) $(var KIND) $(var SCRIPT) $(var B) $(var EP)" "0 a site-alpha wp-wfp-alpha-media https://acct1.r2.cloudflarestorage.com"
check "registry: the host is the one named" "$(var HOST)" wp-alpha.acme.workers.dev
hold=$SITE_HOSTNAME; unset SITE_HOSTNAME; run src_registry_resolve alpha; export SITE_HOSTNAME=$hold
check "registry: no host given: wp-<site>.<account subdomain>.workers.dev from the API" "$(var rc) $(var HOST)" "0 wp-alpha.acme.workers.dev"
printf '%s' '{"script":"site-alpha","kind":"wp"}' > "$S/entry.$SITE_HOSTNAME"
run src_registry_resolve alpha
check "registry: kind wp is b-dosql" "$(var rc) $(var KIND)" "0 b-dosql"
printf '%s' '{"script":"site-alpha","kind":"shop"}' > "$S/entry.$SITE_HOSTNAME"
run src_registry_resolve alpha
check "registry: another kind is refused" "$(var rc)" 1
printf '%s' '{"script":"../x","kind":"a"}' > "$S/entry.$SITE_HOSTNAME"
run src_registry_resolve alpha
check "registry: a script name that is not a plain name is refused (it goes in a URL path)" "$(var rc)" 1
rm -f "$S/entry.$SITE_HOSTNAME"
run src_registry_resolve alpha
check "registry: no entry is refused" "$(var rc):$(grep -c 'no registry entry' "$W/out")" "1:1"
printf '%s' "$ENTRY" > "$S/entry.$SITE_HOSTNAME"

# creds: a site with no token of ours. The site accepts "old-token" (nobody holds it).
CRED=$T/cred1/$SITE_HOSTNAME
export SITE_CRED_DIR=$T/cred1
printf '%s' old-token > "$S/current"; : > "$S/put.log"; : > "$S/probe.log"; : > "$T/curl.argv"
creds() { src_registry_resolve alpha && src_registry_creds; }
run creds
TOK=$(cat "$CRED/spike_token" 2>/dev/null)
check "registry creds: rc 0" "$(var rc)" 0
check "registry creds: exactly one secret was set, named SPIKE_TOKEN, on the entry's script" "$(cat "$S/put.log")" "put site-alpha SPIKE_TOKEN secret_text"
check "registry creds: the file holds the token the API received" "$([ -n "$TOK" ] && [ "$TOK" = "$(cat "$S/put.body")" ] && echo same || echo differ)" same
check "registry creds: the site accepts it (read back), the old token is dead" "$(tail -1 "$S/probe.log" | cut -d' ' -f2):$([ "$(cat "$S/current")" = "$TOK" ] && echo new || echo old)" "ok:new"
check "registry creds: modes: dir 700, token 600, password 600" "$(mode "$CRED") $(mode "$CRED/spike_token") $(mode "$CRED/admin_password")" "0o700 0o600 0o600"
check "registry creds: WORK/tok and WORK/pw are the files' values, mode 600" "$([ "$(cat "$W/tok")" = "$TOK" ] && [ "$(cat "$W/pw")" = "$(cat "$CRED/admin_password")" ] && echo same || echo differ) $(mode "$W/tok")" "same 0o600"
check "registry creds: the admin password is not empty" "$([ -s "$CRED/admin_password" ] && echo yes || echo no)" yes
check "registry creds: neither the token nor the password is on any curl argv" "$(grep -c -e "$TOK" -e "$(cat "$CRED/admin_password")" "$T/curl.argv")" 0
check "registry creds: neither is in the output" "$(grep -c -e "$TOK" -e "$(cat "$CRED/admin_password")" "$W/out")" 0
check "registry creds: the cloudflare token is not on any curl argv" "$(grep -c cf-test-token "$T/curl.argv")" 0
check "registry creds: no temp file with the secret is left in WORK" "$(find "$W" -name "secret.json" -o -name "probe.*" | wc -l | tr -d " ")" 0
# a second run: the site accepts the file, nothing is set
run creds
check "registry creds: a second load reuses the accepted token and sets no secret" "$(var rc) $(cnt "$S/put.log") $(grep -c 'reused' "$W/out") $([ "$(cat "$CRED/spike_token")" = "$TOK" ] && echo same || echo changed)" "0 1 1 same"
# the site rotated elsewhere: 403 on the old file, a new one is set
printf '%s' someone-else > "$S/current"
run creds
check "registry creds: a token the site refuses (403) is replaced, once" "$(var rc) $(cnt "$S/put.log") $([ "$(cat "$CRED/spike_token")" != "$TOK" ] && echo new || echo same)" "0 2 new"
# the file is group-readable: refused, nothing set
chmod 640 "$CRED/spike_token"; before=$(cnt "$S/put.log")
run creds
check "registry creds: a token file that is not mode 600 is refused, no secret set" "$(var rc) $(( $(cnt "$S/put.log") - before ))" "1 0"
chmod 600 "$CRED/spike_token"
# a version that is not live yet: the loader waits for the read-back
export SITE_CRED_DIR=$T/cred2; printf '%s' slow > "$S/scenario"; printf '%s' old-token > "$S/current"; : > "$S/probe.log"
run creds
check "registry creds: a secret that goes live late is waited for (bad answers, then ok)" "$(var rc) $(grep -c ' bad$' "$S/probe.log" | awk '{print ($1>=2)?"waited":"no"}') $(tail -1 "$S/probe.log" | cut -d' ' -f2)" "0 waited ok"
# a secret that never goes live: stop, keep the token, say so
export SITE_CRED_DIR=$T/cred3; printf '%s' never > "$S/scenario"; printf '%s' old-token > "$S/current"
SRC_TOKEN_WAIT_S=1 run creds
check "registry creds: a secret that never takes effect fails the load, before anything is loaded" "$(var rc):$(grep -c 'does not accept the new token' "$W/out")" "1:1"
check "registry creds: the new token is kept in its file for the next run" "$([ -s "$T/cred3/$SITE_HOSTNAME/spike_token" ] && echo kept || echo lost)" kept
# the API refuses the secret: the site is unchanged, no file
export SITE_CRED_DIR=$T/cred4; printf '%s' put-refused > "$S/scenario"; printf '%s' old-token > "$S/current"
run creds
check "registry creds: a refused secret PUT fails the load and leaves no token file" "$(var rc):$(grep -c 'was refused (HTTP 403)' "$W/out"):$(find "$T/cred4/$SITE_HOSTNAME" -name spike_token 2>/dev/null | wc -l | tr -d " ")" "1:1:0"
# kind wp probes /_dbcounts
export SITE_CRED_DIR=$T/cred5; printf '%s' ok > "$S/scenario"; printf '%s' old-token > "$S/current"; : > "$S/probe.log"
printf '%s' '{"script":"site-alpha","kind":"wp"}' > "$S/entry.$SITE_HOSTNAME"
run creds
check "registry creds: a b-dosql site is read back on /_dbcounts" "$(var rc) $(cut -d' ' -f1 "$S/probe.log" | sort -u | tr '\n' ,)" "0 /_dbcounts,"

# F1: the argument, the host and the entry's script are one site
export SITE_CRED_DIR=$T/cred6; printf '%s' ok > "$S/scenario"; printf '%s' old-token > "$S/current"
printf '%s' '{"script":"site-alpha","kind":"a"}' > "$S/entry.wp-alpha.acme.workers.dev"
printf '%s' '{"script":"site-beta","kind":"a"}' > "$S/entry.wp-beta.acme.workers.dev"
before=$(cnt "$S/put.log")
SITE_HOSTNAME=wp-beta.acme.workers.dev run creds
check "registry: the host of site beta with the argument alpha is refused, zero secret PUTs, no token file" "$(var rc) $(( $(cnt "$S/put.log") - before )) $(find "$T/cred6" -name 'spike_token*' 2>/dev/null | wc -l | tr -d ' ')" "1 0 0"
SITE_HOSTNAME=wp-alpha.acme.workers.dev WP_HOSTNAME=wp-beta.acme.workers.dev run src_registry_resolve alpha
check "registry: a stale WP_HOSTNAME is not read" "$(var rc) $(var HOST) $(var SCRIPT)" "0 wp-alpha.acme.workers.dev site-alpha"
hold=$SITE_HOSTNAME; unset SITE_HOSTNAME; WP_HOSTNAME=wp-beta.acme.workers.dev run src_registry_resolve alpha; export SITE_HOSTNAME=$hold
check "registry: with no SITE_HOSTNAME a stale WP_HOSTNAME still gives the site's own name" "$(var rc) $(var HOST)" "0 wp-alpha.acme.workers.dev"
printf '%s' '{"script":"site-alphax","kind":"a"}' > "$S/entry.wp-alpha.acme.workers.dev"
SITE_HOSTNAME=wp-alpha.acme.workers.dev run src_registry_resolve alpha
check "registry: an entry whose script is another name is refused" "$(var rc)" 1
printf '%s' '{"script":"site-alpha","kind":"a"}' > "$S/entry.wp-alpha.acme.workers.dev"

# F2: two sites, one SITE_CRED_DIR: separate files, the first site's token is never sent to the second host
export SITE_CRED_DIR=$T/shared; printf '%s' old-token > "$S/current"; before=$(cnt "$S/put.log")
SITE_HOSTNAME=wp-alpha.acme.workers.dev run creds
atok=$(cat "$T/shared/wp-alpha.acme.workers.dev/spike_token" 2>/dev/null)
credsb() { src_registry_resolve beta && src_registry_creds; }
SITE_HOSTNAME=wp-beta.acme.workers.dev run credsb
btok=$(cat "$T/shared/wp-beta.acme.workers.dev/spike_token" 2>/dev/null)
check "registry creds: two sites in one SITE_CRED_DIR get two token files, two passwords, two secrets" "$(var rc) $(( $(cnt "$S/put.log") - before )) $([ -n "$atok" ] && [ -n "$btok" ] && [ "$atok" != "$btok" ] && echo apart || echo shared) $([ "$(cat "$T/shared/wp-alpha.acme.workers.dev/admin_password")" != "$(cat "$T/shared/wp-beta.acme.workers.dev/admin_password")" ] && echo pw-apart || echo pw-shared)" "0 2 apart pw-apart"
check "registry creds: the first site's token file is still there and unchanged" "$([ "$(cat "$T/shared/wp-alpha.acme.workers.dev/spike_token")" = "$atok" ] && echo same || echo changed)" same

# F3: a stale group-readable file does not pass its mode to the token
export SITE_CRED_DIR=$T/cred7; mkdir -p -m 700 "$T/cred7/$SITE_HOSTNAME"; printf 'junk' > "$T/cred7/$SITE_HOSTNAME/spike_token.new"; chmod 644 "$T/cred7/$SITE_HOSTNAME/spike_token.new"
printf '%s' old-token > "$S/current"
run creds
check "registry creds: a stale mode-644 spike_token.new does not make the token mode 644" "$(var rc) $(mode "$T/cred7/$SITE_HOSTNAME/spike_token")" "0 0o600"

# F5: an existing credentials directory is not chmodded; one that is not private is refused, no secret set
export SITE_CRED_DIR=$T/cred8; mkdir -p "$T/cred8"; mkdir -m 755 "$T/cred8/$SITE_HOSTNAME"; before=$(cnt "$S/put.log")
run creds
check "registry creds: an existing mode-755 directory is refused, left at 755, zero secret PUTs" "$(var rc) $(mode "$T/cred8/$SITE_HOSTNAME") $(( $(cnt "$S/put.log") - before ))" "1 0o755 0"

# the stand-in itself never turns a request path into a path outside its state dir
printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" > "$T/auth.cfg"
code=$(/usr/bin/curl -q -s -o /dev/null -w '%{http_code}' -K "$T/auth.cfg" --path-as-is "http://127.0.0.1:$PORT/client/v4/accounts/acct1/storage/kv/namespaces/$WFP_KV_ID/values/..%2F..%2Fx")
check "fake API: a host with a slash or dots is a 404, never a file name" "$code" 404

# ---------- the loader ----------
SAMPLE_STORE=/nonexistent SITE_SOURCE=nope "$LOADER" alpha > "$T/l1.out" 2>&1; rc=$?
check "loader: an unknown SITE_SOURCE is refused (exit 2)" "$rc:$(grep -c 'SITE_SOURCE must be' "$T/l1.out")" "2:1"
printf 'not the fixture' | gzip -c > "$T/bad.sql.gz"
: > "$S/put.log"
for src in wfp deploy registry; do
  SAMPLE_STORE=$T/bad.sql.gz SITE_SOURCE=$src "$LOADER" alpha > "$T/l2.out" 2>&1; rc=$?
  check "loader: SITE_SOURCE=$src with a bad pin exits 1 before any site is touched" "$rc:$(grep -c 'nothing loaded' "$T/l2.out"):$(cnt "$S/put.log")" "1:1:0"
done
check "loader: the default source is wfp" "$(grep -c 'SOURCE=\${SITE_SOURCE:-wfp}' "$LOADER")" 1
check "loader: the wfp path still selects its Terraform workspace and imports through deploy/wfp/site" "$(grep -c 'tfr site workspace select "\$s"' "$LOADER" | awk '{print ($1>=2)?1:0}'):$(grep -c 'deploy/wfp/site" import "\$s"' "$LOADER")" "1:1"
rg=$(grep -n '^  src_registry_creds' "$LOADER" | head -1 | cut -d: -f1); lg=$(grep -n '^  mysql_login_stage' "$LOADER" | head -1 | cut -d: -f1)
imp=$(grep -n 'src_import_direct$' "$LOADER" | tail -1 | cut -d: -f1); ex=$(grep -n 'export A_LOAD_VIA=mysql' "$LOADER" | head -1 | cut -d: -f1)
check "loader: the token is set only AFTER the database login check, and before the import" "$([ -n "$rg" ] && [ -n "$lg" ] && [ -n "$imp" ] && [ "$lg" -lt "$rg" ] && [ "$ex" -lt "$rg" ] && [ "$rg" -lt "$imp" ] && echo ordered || echo not)" ordered
check "loader: no token or password on a command line it builds (only cat into WORK, and the env of import.sh)" "$(grep -v '^ *#' "$ROOT/tests/fixtures/sample-store-source.sh" | grep -c -e '--data-binary "\$' -e 'SPIKE_TOKEN=\$' -e 'x-spike-token: \$')" 0

echo "sample-store-sources-test: $fails failing"
exit $((fails > 0))
