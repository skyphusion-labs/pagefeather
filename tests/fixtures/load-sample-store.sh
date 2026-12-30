#!/bin/bash
# Load the WooCommerce sample store into one site (Conrad's rule: every WordPress test
# loads it, never an empty site). REPLACES the site's whole database.
#
#   ACCOUNT_ID=<the TEST account id> WFP_STATE=r2 SAMPLE_STORE=<file.sql.gz> \
#     tests/fixtures/load-sample-store.sh <site>
#   The production account and site map are refused (tests/prod-guard.sh, #2067): a loader REPLACES a site's whole database.
#
# WHERE THE SITE COMES FROM (SITE_SOURCE, psi1205, pagefeather#1772). The default, wfp, is the only source that
# existed and is unchanged. The other two read the site's address, kind, bucket and secrets from where that install
# path keeps them (tests/fixtures/sample-store-source.sh has the detail):
#   wfp       (default) a site made by deploy/wfp/site add: the deploy/wfp/terraform/site workspace <site>.
#   deploy    a site made by deploy/deploy.sh (VARIANT=a or b-dosql), NAME=<site>: the deploy/terraform workspace of
#             that name (DEPLOY_STATE=r2 with STATE_BUCKET and STATE_ENDPOINT for the R2 state). The origin is
#             SITE_ORIGIN (what deploy.sh printed as "site origin"; it must be THIS site's origin: a workers.dev one is checked, a
#             custom domain is not; unset a stale one, the provisioner reads it too), else https://<site>.<subdomain>.workers.dev.
#             Needs ACCOUNT_ID and CLOUDFLARE_API_TOKEN (the R2 clear). The token and password are Terraform outputs.
#   registry  a namespace site from the KV registry: deploy/provision/cli.mjs add, the provisioning Worker Path A, or
#             the one-click site manager. Needs ACCOUNT_ID, CLOUDFLARE_API_TOKEN and WFP_KV_ID (and WFP_NAMESPACE if
#             not wp-wfp). The hostname is SITE_HOSTNAME (the site's registry key), else
#             wp-<site>.<account workers.dev subdomain>.workers.dev.
#             Such a site has no Terraform state and its operator token was never given to anyone, so the loader
#             sets a NEW random SPIKE_TOKEN on the site's namespace script (Workers secrets API) and reads back that
#             the site accepts it; the old token stops working. The new token and a new admin password are written
#             to mode-600 files in <dir>/<host>/ (dir = SITE_CRED_DIR, default ~/.local/state/pagefeather/sites; the host is always
#             added, so two sites never share a file; an existing <dir>/<host> must be a mode-700 directory of yours) and the paths are printed, never the values. A second load reuses a token file the
#             site still accepts. After the load, as the operator:
#               SPIKE_TOKEN=$(cat <spike_token file>) deploy/doctor --check https://<host>
#             (for a deploy source the token is `terraform output -raw spike_token` in deploy/terraform, workspace <site>).
#             A refusal before the import leaves the database alone; the token step is the one change that can come
#             before it, and it is run only after every other refusal.
#
# THE BUILD GATE (#1824, sample-store-build.sh). The sample store is a WooCommerce store, so the site must run a build
# primed with WooCommerce (this gate reads the -wooprimed suffix of the live build id: WOO_ACTIVE=1 at site add or deploy). Otherwise nearly every
# request compiles WooCommerce and boots a new PHP runtime (33 to 36 boots in 36 admin loads, measured on #1824). The
# loader reads the live build (kind a /_cron-build, b-dosql /_build, with the operator token) before the import and
# refuses anything else, exit 2, nothing loaded. For a registry site this runs after the token step.
#
# SAMPLE_STORE is the fixture file (from R2 wp-test-fixtures, key SAMPLE_STORE_KEY in
# sample-store.env). Its sha256 must equal the pin, or nothing is loaded.
# The pin is 2,609 published products and 900 orders (SAMPLE_STORE_PRODUCTS /
# SAMPLE_STORE_ORDERS). That is the full catalog seed for prealpha Type A testing
# (ggc.sh as the approach A example).
#
# KIND A (#1478): /_sqlimport refuses replace=1 and any DROP body on kind a (409), so the bulk dump is loaded with
# the `mysql` client against the provider database (deploy/import/mysql-prepare.py makes the statements, then
# `mysql`; the path the pc1202 and ggc loads proved). The login comes from the ENVIRONMENT ONLY, never argv:
#   MYSQL_HOST MYSQL_USER MYSQL_PASSWORD MYSQL_DATABASE   (optional MYSQL_PORT, MYSQL_SSL_MODE; default VERIFY_IDENTITY)
# It is written to a client option file, mode 600, in a private temp dir that is removed when the client ends
# (deploy/import/mysql-login.sh). On PlanetScale the login is a short-lived password, made for this load and
# deleted after it:
#   pscale password create <db> main <name> --role admin --ttl 2h      (host, username, password: shown once)
#   export MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... MYSQL_DATABASE=<db>
#   tests/fixtures/load-sample-store.sh <site>
#   pscale password delete <db> main --name <name> --force
# /_sqlimport is used on kind a only for append-only steps: info, counts, the object-cache versions reinstall
# (#1659) and the one admin-password UPDATE. The mysql client must be on PATH; the source IP must be allowed.
#
# Steps: check the pin -> gunzip into a mode-700 work dir -> disable the dump admin password and reset key
# -> deploy/wfp/site import
# (b-dosql: dump to SQLite; kind a / VARIANT=a: the mysql client, above) -> clear this
# site's uploads (the fixture is the dump only, so the bucket must not keep the
# previous store's files) -> replace the admin password with this site's own
# Terraform admin_password (WordPress's $wp bcrypt form; the password and the
# token never go in argv; b-dosql: /_dbimport; kind a: one narrow /_sqlimport
# UPDATE on the site users table) -> read back: upload objects are 0, a real
# admin login, the published products through the Store API (?rest_route=, which
# works under any permalink structure), the orders and users (b-dosql:
# /_dbcounts; kind a: /_sqlimport?counts=1). A short load always fails. On
# kind a, six fixture tables may gain rows from cron while the import runs.
# A failed password replace stops the load with the imported admin password disabled.
# The clear lists uploads/ in this site's own bucket (wp-wfp-<site>-media), prints the count,
# deletes each key, and reads the count back. It does not touch _snapshots/ or _build/, and it
# does not run unless the pin matched and the import replaced the database.
# An operator then uploads image-01.jpg (the WooCommerce conformance image, or any file of
# that name). WordPress must store it as image-01.jpg. A stored name image-01-1.jpg means an
# object of the original name was still in the bucket.
# The site must be built with WooCommerce primed in its OPcache (WOO_ACTIVE=1, #313), or the
# store exceeds the isolate memory on every request.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
s=${1:?usage: load-sample-store.sh <site>}
SOURCE=${SITE_SOURCE:-wfp}
case "$SOURCE" in wfp|deploy|registry) ;; *) echo "sample store: SITE_SOURCE must be wfp, deploy or registry, not '$SOURCE'; nothing loaded" >&2; exit 2 ;; esac
# shellcheck disable=SC1091
. "$HERE/sample-store.env"
: "${SAMPLE_STORE:?set SAMPLE_STORE to the fixture file (R2 $SAMPLE_STORE_BUCKET/$SAMPLE_STORE_KEY)}"
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d" " -f1; }
got=$(sha "$SAMPLE_STORE")
[ "$got" = "$SAMPLE_STORE_SHA256" ] || { echo "sample store: sha256 $got is not the pin $SAMPLE_STORE_SHA256; nothing loaded" >&2; exit 1; }
echo "sample store: sha256 matches the pin ($SAMPLE_STORE_BYTES bytes expected, $(wc -c < "$SAMPLE_STORE" | tr -d " ") read)"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/sample-store.XXXXXX"); chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT
trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
# Kind a (#1478): the password leaves the ENVIRONMENT now, so the terraform, curl, php and python steps below never
# inherit it; it is held in a shell variable (not exported) until the kind is known. Only a kind a load stages it into a
# mode-600 option file (mysql_login_stage, below); a b-dosql load never looks at the login.
# shellcheck disable=SC1091
. "$ROOT/deploy/import/mysql-login.sh"
LOGIN_PW=${MYSQL_PASSWORD:-}; unset MYSQL_PASSWORD
gzip -dc "$SAMPLE_STORE" > "$WORK/store.sql"
tail -c 200 "$WORK/store.sql" | grep -q "Dump completed" || { echo "sample store: the dump has no Dump completed footer; nothing loaded" >&2; exit 1; }
# Strip the fixture's admin credentials before the import can reach the site.
LOGIN=$(python3 -I "$HERE/sample-store-admin.py" "$WORK/store.sql" "$WORK/store-import.sql")
mv "$WORK/store-import.sql" "$WORK/store.sql"

# #2067: the checks above are local (the pin, the dump). The first read of an account is below, so the guard is here: it refuses the
# production account or site map before anything is read or written (it reads the effective values).
# shellcheck disable=SC1091
. "$HERE/../prod-guard.sh"
case "$SOURCE" in
  wfp) pg_guard_wfp || exit 23 ;;
  registry) { pg_guard_account && pg_check_sitemap "${WFP_KV_ID-}"; } || exit 23 ;;
  deploy) pg_guard_account || exit 23 ;;
esac
# shellcheck disable=SC1091
. "$ROOT/deploy/wfp/lib.sh"
# shellcheck disable=SC1091
. "$HERE/sample-store-source.sh"
# shellcheck disable=SC1091
. "$HERE/sample-store-build.sh"
case "$SOURCE" in
wfp)
  tfr site init -input=false >/dev/null; tfr site workspace select "$s" >/dev/null
  SITE_TF_WORKSPACE=$s  # #5089: every data read below names the workspace
  HOST=$(tfr site output -raw hostname); O="https://$HOST"
  KIND=$(tfr site output -raw kind 2>/dev/null || echo b-dosql)
  case "$KIND" in a|b-dosql) ;; *) KIND=b-dosql ;; esac
  ;;
deploy) src_deploy_resolve "$s" || exit 1; O="https://$HOST" ;;
registry) src_registry_resolve "$s" || exit 1; O="https://$HOST" ;;
esac
# Kind a (#1478): the bulk dump goes through the mysql client against the provider database, because /_sqlimport
# refuses replace=1 and any DROP body there (409). The login is staged and checked HERE, before anything is touched; it is read
# from the environment by deploy/import/mysql.sh and never goes in argv.
if [ "$KIND" = a ]; then
  [ -n "$LOGIN_PW" ] || { echo "sample store: kind a site $s: no database login in the environment (MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE); nothing loaded" >&2; exit 1; }
  command -v mysql >/dev/null 2>&1 || { echo "sample store: kind a site $s needs the mysql client on PATH; nothing loaded" >&2; exit 1; }
  MYSQL_PASSWORD=$LOGIN_PW; LOGIN_PW=""
  mysql_login_stage "$WORK" || { echo "sample store: kind a site $s: the database login is unusable; nothing loaded" >&2; exit 1; }
  export A_LOAD_VIA=mysql
  export SAMPLE_STORE_ALLOW_CRON_ROWS=1
else
  LOGIN_PW=""
fi

# import.sh work files (the site data) go inside WORK, so the trap removes them too.
mkdir -m 700 "$WORK/import"
CLEAR_NAMING=wfp
case "$SOURCE" in
wfp)
  # #1824: the build gate reads the live build with the operator token, before the import.
  ( umask 077; tfr site output -raw spike_token > "$WORK/tok" ) || { echo "sample store: no spike_token in the workspace of $s; nothing loaded" >&2; exit 1; }
  sample_store_build_gate "$s" "$KIND" "$O" "$WORK/tok" || exit 2
  DUMP="$WORK/store.sql" WORK="$WORK/import" "$ROOT/deploy/wfp/site" import "$s"
  tfr site workspace select "$s" >/dev/null
  tfr site output -raw spike_token > "$WORK/tok"; tfr site output -raw admin_password > "$WORK/pw"
  EP=$(tfr site output -raw r2_endpoint)
  B=$(media_bucket "$s")
  ;;
deploy)
  # deploy.sh names its bucket <name>-media (deploy/terraform/main.tf), not wp-wfp-<name>-media.
  CLEAR_NAMING=deploy
  sample_store_build_gate "$s" "$KIND" "$O" "$WORK/tok" || exit 2   # #1824; src_deploy_resolve wrote the token
  src_import_direct
  ;;
registry)
  # The one step that changes the site before the import: its operator token (see the header).
  src_registry_creds || exit 1
  sample_store_build_gate "$s" "$KIND" "$O" "$WORK/tok" || exit 2   # #1824; after the token step (the gate needs it)
  src_import_direct
  ;;
esac
# The pin matched and the import replaced the database. The fixture ships no media
# files, so drop uploads/ in this site's own bucket. A wrong prefix is refused
# before any request (clear-uploads.sh). EP and B came from the source (wfp: above).
if [ -z "$B" ]; then
  echo "sample store: $s has no media bucket (deploy.sh MEDIA is off); there are no uploads to clear"
else
  ttl=${R2_TEMP_TTL:-21600}
  cf=$WORK/r2.cred
  r2_temp_mint "$B" "$ttl" "$cf" || { rm -f "$cf"; echo "sample store: no temporary credential for $B; uploads were not cleared" >&2; exit 1; }
  CLEAR_BUCKET_NAMING=$CLEAR_NAMING R2_CRED_FILE=$cf R2_CRED_REFRESH="$(r2_temp_refresh_cmd "$B" "$ttl" "$cf")" \
    "${CLEAR_UPLOADS:-$HERE/clear-uploads.sh}" "$s" "$EP" "$B" "uploads/" \
    || { rm -f "$cf" "$cf.flock" "$cf.minted"; echo "sample store: uploads were not cleared on $s; the database was already replaced" >&2; exit 1; }
  rm -f "$cf" "$cf.flock" "$cf.minted"
fi
natt=$(python3 -I "$HERE/attachment-count.py" "$WORK/store.sql")
echo "sample store: dump attachment rows: $natt; the fixture ships no media files, so the upload object count must be 0"
if [ "$SOURCE" = wfp ]; then tfr site workspace select default >/dev/null; fi
hdr() { printf 'header = "x-spike-token: %s"\n' "$(cat "$WORK/tok")"; }

fails=0; skipped=0
want() { if [ "$2" = "$3" ]; then echo "  ok   $1: $2"; else echo "  FAIL $1: got $2, want $3" >&2; fails=$((fails + 1)); fi; }

# The admin password: this site's own, in WordPress's native form (wp_check_password: "$wp" +
# bcrypt of base64(HMAC-SHA384(password, "wp-sha384"))). Password on stdin, hash in a file.
php -r '$p = rtrim(stream_get_contents(STDIN), "\n"); echo "\$wp" . password_hash(base64_encode(hash_hmac("sha384", $p, "wp-sha384", true)), PASSWORD_BCRYPT);' < "$WORK/pw" > "$WORK/hash"
if [ "$KIND" = a ]; then
  PREFIX=$(curl -q -s -m 60 -K <(hdr) "$O/_sqlimport?info=1" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("prefix") or "")')
  [ -n "$PREFIX" ] || { echo "sample store: kind a site did not report its table prefix (/_sqlimport?info=1); admin password remains disabled; stopping" >&2; exit 1; }
  python3 -I -c "
import json, re, sys
prefix, path = sys.argv[1], sys.argv[2]
if not re.fullmatch(r'[A-Za-z0-9_]{1,40}', prefix):
    raise SystemExit('sample store: bad table prefix from /_sqlimport?info=1; admin password remains disabled; stopping')
h = open(path).read()
if '\\\\' in h or '\\x00' in h:
    raise SystemExit('sample store: password hash has a backslash or NUL; admin password remains disabled; stopping')
lit = h.replace(chr(39), chr(39) * 2)
sql = 'UPDATE \`%susers\` SET \`user_pass\` = \'%s\', \`user_activation_key\` = \'\' WHERE \`ID\` = 1' % (prefix, lit)
print(json.dumps({'sql': sql}))
" "$PREFIX" "$WORK/hash" > "$WORK/pw.ndjson"
  r=$(curl -q -s -m 120 -X POST -K <(hdr) -H 'content-type: application/x-ndjson' --data-binary "@$WORK/pw.ndjson" "$O/_sqlimport")
  case "$r" in *'"ok":true'*'"statements":1'*) echo "sample store: admin password replaced (kind a /_sqlimport, user ID 1, $LOGIN)" ;; *) echo "sample store: kind a password update failed (admin password remains disabled): ${r:0:200}" >&2; exit 1 ;; esac
else
  python3 -I -c 'import json, sys; print(json.dumps({"sql": "UPDATE wp_users SET user_pass = ?, user_activation_key = ? WHERE ID = 1", "params": [open(sys.argv[1]).read(), ""]}))' "$WORK/hash" > "$WORK/pw.ndjson"
  r=$(curl -q -s -m 120 -X POST -K <(hdr) -H 'content-type: application/x-ndjson' --data-binary "@$WORK/pw.ndjson" "$O/_dbimport?append=1")
  case "$r" in *'"ok":true'*'"statements":1'*) echo "sample store: admin password replaced (user ID 1, $LOGIN)" ;; *) echo "sample store: the password update failed: ${r:0:200}" >&2; exit 1 ;; esac
fi
# shellcheck disable=SC1091
. "$HERE/sample-store-login.sh"
admin_login_check "$O" "$LOGIN" "$WORK/pw" "$WORK"

products=$(curl -q -s -o /dev/null -D - -m 120 "$O/?rest_route=/wc/store/v1/products&per_page=1&nocache=$RANDOM" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-wp-total"{print $2}')
want "published products (Store API x-wp-total)" "${products:-none}" "$SAMPLE_STORE_PRODUCTS"

if [ "$KIND" = a ]; then
  curl -q -s -m 120 -K <(hdr) "$O/_sqlimport?counts=1" > "$WORK/counts.json"
  : "${PREFIX:?}"
  c() { python3 -I -c 'import json, sys; t=json.load(open(sys.argv[1])).get("tables") or {}; print((t.get(sys.argv[2]) or {}).get("rows", "none"))' "$WORK/counts.json" "$1"; }
  want "orders (${PREFIX}wc_orders)" "$(c "${PREFIX}wc_orders")" "$SAMPLE_STORE_ORDERS"
  want "users (${PREFIX}users)" "$(c "${PREFIX}users")" "$SAMPLE_STORE_USERS"
else
  curl -q -s -m 120 -K <(hdr) "$O/_dbcounts" > "$WORK/counts.json"
  c() { python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["rows"].get(sys.argv[2], "none"))' "$WORK/counts.json" "$1"; }
  want "orders (wp_wc_orders)" "$(c wp_wc_orders)" "$SAMPLE_STORE_ORDERS"
  want "users (wp_users)" "$(c wp_users)" "$SAMPLE_STORE_USERS"
fi
[ "$fails" = 0 ] || { echo "sample store: $fails check(s) failed on $s" >&2; exit 1; }
if [ "$skipped" = 0 ]; then echo "sample store: loaded into $s ($O), every check passed"
else echo "sample store: loaded into $s ($O), every check that ran passed; $skipped not checked (see skip lines above)"; fi
if [ "$SOURCE" = registry ]; then
  echo "sample store: operator token file: $SRC_TOKEN_FILE (mode 600); admin password file: $SRC_PW_FILE (mode 600); neither value was printed"
  echo "sample store: check the site as the operator: SPIKE_TOKEN=\$(cat $SRC_TOKEN_FILE) deploy/doctor --check $O"
fi
