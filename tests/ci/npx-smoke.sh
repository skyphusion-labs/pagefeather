#!/bin/bash
# The package works as a stranger gets it (pagefeather#2003): `npm pack`, then, from an EMPTY folder outside the repository and
# with an empty npm cache, `npx --yes <tarball> ...`. Checks: --help, --version equal to VERSION, `site` (usage, exit 1, not
# silence), `site --help`, `onboard --help`, `onboard azure` refused, an onboard dry run (no network), and that the npx copy of
# the package holds exactly the golden file list after all that ran (nothing was written inside the package folder).
set -u
if [ "$#" -gt 1 ]; then echo 'usage: npx-smoke.sh [tarball]' >&2; exit 2; fi
artifact=${1:-}
if [ -n "$artifact" ]; then
  [ -f "$artifact" ] || { echo 'FAIL smoke input tarball does not exist' >&2; exit 1; }
  artifact=$(cd "$(dirname "$artifact")" && pwd -P)/$(basename "$artifact")
fi
cd "$(dirname "$0")/../.." || exit 1
root=$PWD
work=$(mktemp -d "${TMPDIR:-/tmp}/npx-smoke.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (wanted '$2', got '$3')"; fail=1; fi; }

if [ -n "$artifact" ]; then
  tgz=$artifact
else
  name=$(npm pack --silent --ignore-scripts --pack-destination "$work" | tail -n 1) || { echo "FAIL npm pack"; exit 1; }
  tgz="$work/$name"
fi
spec="file:$tgz"
empty="$work/empty dir"; mkdir "$empty"
export npm_config_cache="$work/npm-cache" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
cd "$empty" || exit 1
empty=$(pwd -P)
want=$(cat "$root/VERSION")

out=$(npx --yes "$spec" --version 2>"$work/err"); rc=$?
check "npx file:<tarball> --version exits 0" 0 "$rc"
check "npx file:<tarball> --version prints VERSION" "$want" "$out"
out=$(npx --yes "$spec" --help 2>"$work/err"); rc=$?
check "npx file:<tarball> --help exits 0" 0 "$rc"
case "$out" in *"site"*"onboard"*) echo "PASS --help lists site and onboard";; *) echo "FAIL --help lists site and onboard: $out"; fail=1;; esac
out=$(npx --yes "$spec" wfp site 2>&1 >/dev/null); rc=$?
check "npx file:<tarball> wfp site exits 1 (the usage, never silence with exit 0)" 1 "$rc"
case "$out" in *"usage: site add"*) echo "PASS site prints its usage";; *) echo "FAIL site prints its usage: $out"; fail=1;; esac
out=$(npx --yes "$spec" wfp site --help 2>&1); rc=$?
check "npx file:<tarball> wfp site --help exits 0" 0 "$rc"
case "$out" in *"site add"*) echo "PASS site --help prints the usage";; *) echo "FAIL site --help: $out"; fail=1;; esac
if node -e 'const [major,minor] = process.argv[1].split(".").map(Number); process.exit(major > 0 || minor >= 6 ? 0 : 1)' "$want"; then
  for legacy in site setup teardown; do
    out=$(npx --yes "$spec" "$legacy" --help 2>&1); rc=$?
    check "compiled release refuses bare $legacy" 1 "$rc"
    case "$out" in *"pagefeather wfp $legacy"*) echo "PASS bare $legacy gives its replacement";; *) echo "FAIL bare $legacy missed its replacement"; fail=1;; esac
  done
fi
out=$(npx --yes "$spec" onboard --help 2>&1); rc=$?
check "npx file:<tarball> onboard --help exits 0" 0 "$rc"
# Azure onboarding from npm needs an explicit server and its admin login.
out=$(env -u AZ_MYSQL_HOST npx --yes "$spec" onboard azure --name smokedb --dry-run 2>&1); rc=$?
check "npx file:<tarball> onboard azure with no host exits 1" 1 "$rc"
case "$out" in *"no default server"*) echo "PASS onboard azure with no host says there is no default server";; *) echo "FAIL onboard azure with no host says there is no default server: $out"; fail=1;; esac
out=$(env -u AZ_MYSQL_HOST npx --yes "$spec" onboard azure --name smokedb --host smoke.mysql.database.azure.com --placement azure:eastus --dry-run 2>&1); rc=$?
check "npx file:<tarball> onboard azure --host --dry-run exits 0" 0 "$rc"
out=$(env -u AZ_MYSQL_HOST -u AZ_MYSQL_ADMIN_USER -u AZ_MYSQL_ADMIN_PASSWORD -u HYPERDRIVE_ID npx --yes "$spec" onboard azure --name smokedb --host smoke.mysql.database.azure.com --placement azure:eastus 2>&1); rc=$?
check "npx file:<tarball> a real onboard azure run from the package exits 1" 1 "$rc"
case "$out" in *"AZ_MYSQL_ADMIN_USER"*) echo "PASS npm Azure refuses a missing admin login";; *) echo "FAIL npm Azure missing admin login: $out"; fail=1;; esac
out=$(npx --yes "$spec" onboard 2>&1); rc=$?
check "npx file:<tarball> onboard with no provider is refused (exit 2, #2301)" 2 "$rc"
case "$out" in *"no default"*) echo "PASS onboard with no provider says there is no default";; *) echo "FAIL onboard with no provider says there is no default: $out"; fail=1;; esac
out=$(npx --yes "$spec" onboard planetscale --name smoke-db --dry-run 2>&1); rc=$?
check "npx file:<tarball> onboard planetscale --dry-run works with no network" 0 "$rc"

out=$(npx --yes "$spec" wasmer --help 2>&1); rc=$?
check "npx wasmer --help exits 0" 0 "$rc"
case "$out" in *'wasmer add'*'wasmer check'*) echo "PASS Wasmer help lists add and check";; *) echo "FAIL Wasmer help: $out"; fail=1;; esac
out=$(env -u WASMER_TOKEN npx --yes "$spec" wasmer add wasmer-run --owner smoke --name wasmer-smoke --admin-email smoke@example.com 2>&1); rc=$?
check "npx wasmer add requires an explicit database choice" 2 "$rc"
case "$out" in *'--managed-mysql'*) echo "PASS Wasmer refusal names the opt-in";; *) echo "FAIL Wasmer database refusal: $out"; fail=1;; esac
check "npx wasmer refusal creates no run directory" no "$(if [ -e wasmer-run ]; then echo yes; else echo no; fi)"

out=$(npx --yes "$spec" bunny --help 2>&1); rc=$?
check "npx bunny --help exits 0" 0 "$rc"
case "$out" in *'bunny add --kind mysql|sqlite'*'bunny remove'*) echo "PASS bunny help lists both backends and remove";; *) echo "FAIL bunny help: $out"; fail=1;; esac

# A fake checkout records exactly what the installed CLI passes to the installer.
# The surrounding commands use no cloud account or credentials.
source_dir="$work/fixture source"
mkdir -p "$source_dir/research/bunny-edge"
cat > "$source_dir/research/bunny-edge/deploy-example.py" <<'PYTHON'
import os
import sys
assert sys.flags.ignore_environment == 1, 'Python must ignore PYTHON* variables'
assert sys.dont_write_bytecode, 'Python must leave the checkout unchanged'
assert sys.flags.no_user_site == 1, 'Python must skip user site-packages'
allowed = {
    'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CACHE_HOME', 'DENO_DIR',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
    'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
    'LC_CTYPE',  # Python can set this when it coerces the C locale.
}
if sys.platform == 'darwin':
    # macOS adds this locale setting even to a process started with an empty environment.
    allowed.add('__CF_USER_TEXT_ENCODING')
assert set(os.environ) <= allowed, 'Unexpected child environment keys: ' + str(sorted(set(os.environ) - allowed))
if os.path.exists('stop-installer'):
    print('installer failed', file=sys.stderr)
    sys.exit(7)
print('|'.join(sys.argv[1:]))
PYTHON
export CLOUDFLARE_API_TOKEN=not-for-the-bunny-child BUNNYNET_API_KEY=also-not-for-the-bunny-child
out=$(npx --yes "$spec" bunny add --kind sqlite run --source "$source_dir" --bunny-key-file keyfile --assets 'build assets'); rc=$?
check "npx bunny SQLite add exits 0" 0 "$rc"
check "npx bunny SQLite add maps to the existing installer" "up|$empty/run|--bunny-key-file|$empty/keyfile|--assets|$empty/build assets|--sqlite|--wordpress-only" "$out"
out=$(npx --yes "$spec" bunny add --kind sqlite run --source "$source_dir" --bunny-key-file keyfile --assets assets --terraform-upstash 'upstash state' --qstash-token-file qstash-token --qstash-region eu-central-1 --qstash-external-schedules --snapshot); rc=$?
check "npx bunny add accepts Terraform Upstash options" 0 "$rc"
check "npx bunny passes the Upstash root and QStash credential path to the installer" "up|$empty/run|--bunny-key-file|$empty/keyfile|--qstash-token-file|$empty/qstash-token|--assets|$empty/assets|--sqlite|--terraform-upstash|$empty/upstash state|--qstash-region|eu-central-1|--qstash-external-schedules|--snapshot|--wordpress-only" "$out"
out=$(npx --yes "$spec" bunny add --kind mysql run --source "$source_dir" --bunny-key-file keyfile --assets 'build assets' --mysql-config mysql.json --mysql-ca ca.pem --public-assets public --woocommerce); rc=$?
check "npx bunny MySQL add exits 0" 0 "$rc"
check "npx bunny MySQL add maps to the existing installer" "up|$empty/run|--bunny-key-file|$empty/keyfile|--assets|$empty/build assets|--mysql-config|$empty/mysql.json|--mysql-ca|$empty/ca.pem|--public-assets|$empty/public" "$out"
out=$(npx --yes "$spec" bunny add --kind sqlite run --source "$source_dir" --bunny-key-file keyfile --assets assets --public --public-assets public); rc=$?
check "npx bunny public add exits 0" 0 "$rc"
check "npx bunny public add forwards the public opt-in" "up|$empty/run|--bunny-key-file|$empty/keyfile|--assets|$empty/assets|--sqlite|--public-assets|$empty/public|--public|--wordpress-only" "$out"
out=$(npx --yes "$spec" bunny check run --source "$source_dir" --bunny-key-file keyfile --qstash-token-file qstash-token); rc=$?
check "npx bunny check exits 0" 0 "$rc"
check "npx bunny check reads the existing run" "check|$empty/run|--bunny-key-file|$empty/keyfile|--qstash-token-file|$empty/qstash-token" "$out"
out=$(npx --yes "$spec" bunny check run --source "$source_dir" --bunny-key-file keyfile --bunny-network 192.0.2.0/24 --bunny-network '' 2>&1); rc=$?
check "npx bunny refuses an empty repeated network" 2 "$rc"
case "$out" in *'takes one non-empty setting'*) echo "PASS empty network stops before the installer";; *) echo "FAIL empty network refusal: $out"; fail=1;; esac
out=$(npx --yes "$spec" bunny update run --source "$source_dir" --bunny-key-file keyfile --assets 'new assets' --public-assets public); rc=$?
check "npx bunny update exits 0" 0 "$rc"
check "npx bunny update forwards the new artifacts" "update|$empty/run|--bunny-key-file|$empty/keyfile|--assets|$empty/new assets|--public-assets|$empty/public" "$out"
out=$(npx --yes "$spec" bunny rollback run --source "$source_dir" --bunny-key-file keyfile); rc=$?
check "npx bunny rollback exits 0" 0 "$rc"
check "npx bunny rollback reads the existing run" "rollback|$empty/run|--bunny-key-file|$empty/keyfile" "$out"
out=$(npx --yes "$spec" bunny backup run --source "$source_dir" --bunny-key-file keyfile --out 'private backup.tar.gz'); rc=$?
check "npx bunny backup exits 0" 0 "$rc"
check "npx bunny backup forwards the output archive path" "backup|$empty/run|--bunny-key-file|$empty/keyfile|--out|$empty/private backup.tar.gz" "$out"
out=$(npx --yes "$spec" bunny add --kind sqlite run --source "$source_dir" --bunny-key-file keyfile --assets assets --restore-bundle 'private backup.tar.gz'); rc=$?
check "npx bunny restore install exits 0" 0 "$rc"
check "npx bunny restore forwards the archive to the fresh installer" "up|$empty/run|--bunny-key-file|$empty/keyfile|--assets|$empty/assets|--sqlite|--restore-bundle|$empty/private backup.tar.gz|--wordpress-only" "$out"
out=$(npx --yes "$spec" bunny add --kind mysql run --source "$source_dir" --bunny-key-file keyfile --assets assets --mysql-config mysql.json 2>&1); rc=$?
check "npx bunny refuses MySQL without a CA" 2 "$rc"
case "$out" in *'requires both --mysql-config and --mysql-ca'*) echo "PASS missing MySQL CA stops before the installer";; *) echo "FAIL missing MySQL CA: $out"; fail=1;; esac
bunny_refuses() {
  local label=$1 expected=$2 output status
  shift 2
  output=$(npx --yes "$spec" bunny add run --source "$source_dir" --bunny-key-file keyfile "$@" 2>&1); status=$?
  check "$label exit" 2 "$status"
  case "$output" in *"$expected"*) echo "PASS $label message";; *) echo "FAIL $label message: $output"; fail=1;; esac
}
bunny_refuses "npx bunny rejects an unknown kind" "usage:" --kind foo --assets assets
bunny_refuses "npx bunny rejects MySQL options on SQLite" "without MySQL options" --kind sqlite --assets assets --mysql-config mysql.json
bunny_refuses "npx bunny rejects duplicate options" "one non-empty setting" --kind sqlite --assets assets --assets other
bunny_refuses "npx bunny rejects an empty option" "one non-empty setting" --kind sqlite --assets assets --public-assets ""
out=$(npx --yes "$spec" bunny add --kind sqlite run --bunny-key-file keyfile --assets assets 2>&1); rc=$?
check "npx bunny without a checkout exits 2" 2 "$rc"
case "$out" in *'--source'*'checkout'*) echo "PASS the package explains the checkout requirement";; *) echo "FAIL missing checkout: $out"; fail=1;; esac
out=$(npx --yes "$spec" bunny remove run --source "$source_dir" --bunny-key-file keyfile 2>&1); rc=$?
check "npx bunny remove requires a data retention choice" 2 "$rc"
case "$out" in *'requires exactly one of --keep-data or --delete-data'*) echo "PASS remove refuses before the installer without the deletion flag";; *) echo "FAIL remove refusal: $out"; fail=1;; esac
out=$(npx --yes "$spec" bunny remove run --source "$source_dir" --bunny-key-file keyfile --keep-data); rc=$?
check "npx bunny remove can retain data" 0 "$rc"
check "npx bunny retain does not pass the deletion mode" "down|$empty/run|--bunny-key-file|$empty/keyfile|--keep-data" "$out"
out=$(npx --yes "$spec" bunny remove run --source "$source_dir" --bunny-key-file keyfile --qstash-token-file qstash-token --delete-data); rc=$?
check "npx bunny remove exits 0" 0 "$rc"
check "npx bunny remove forwards the run directory and QStash credential path" "down|$empty/run|--bunny-key-file|$empty/keyfile|--qstash-token-file|$empty/qstash-token" "$out"
touch "$source_dir/stop-installer"
out=$(npx --yes "$spec" bunny remove run --source "$source_dir" --bunny-key-file keyfile --delete-data 2>&1); rc=$?
check "npx bunny propagates a failed installer exit" 7 "$rc"
check "npx bunny shows the installer error" "installer failed" "$out"
unset CLOUDFLARE_API_TOKEN BUNNYNET_API_KEY

# WfP site listing goes through the installed bin and a deterministic KV API fixture.
cat > "$work/wfp-list-fetch.mjs" <<'JS'
import assert from 'node:assert/strict';

const kv = '/client/v4/accounts/' + '1'.repeat(32) + '/storage/kv/namespaces/';
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  assert.equal(url.origin, 'https://api.cloudflare.com');
  assert.equal(init.method, 'GET');
  assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-token');
  const mode = process.env.PF_WFP_LIST_FIXTURE;
  const map = '2'.repeat(32);
  if (url.pathname === kv.slice(0, -1)) {
    assert.equal(mode, 'discover');
    return Response.json({ success: true, result: [{ title: 'wp-wfp-sites', id: map }] });
  }
  assert.equal(url.pathname, kv + map + '/keys');
  const cursor = url.searchParams.get('cursor');
  if (mode === 'empty') return Response.json({ success: true, result: [] });
  if (!cursor) {
    return Response.json({
      success: true, result: [{ name: 'shop.example.com' }], result_info: { cursor: 'next+/=' },
    });
  }
  assert.equal(cursor, 'next+/=');
  if (mode === 'refused') {
    return Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 });
  }
  if (mode === 'repeat') {
    return Response.json({ success: true, result: [], result_info: { cursor } });
  }
  return Response.json({ success: true, result: [{ name: 'blog.example.com' }] });
};
JS
wfp_fixture=$(node -p "require('node:url').pathToFileURL(process.argv[1]).href" "$work/wfp-list-fetch.mjs") || exit 1
wfp_list() {
  local mode=$1 kv_id=$2
  shift 2
  env NODE_OPTIONS="--import=$wfp_fixture" PF_WFP_LIST_FIXTURE="$mode" \
    CLOUDFLARE_API_TOKEN=fixture-token CLOUDFLARE_ACCOUNT_ID=11111111111111111111111111111111 \
    WFP_SAAS_ZONE_ID=33333333333333333333333333333333 WFP_KV_ID="$kv_id" \
    npx --yes "$spec" "$@" 2>"$work/err"
}
kv_id=22222222222222222222222222222222
out=$(wfp_list populated "$kv_id" wfp site list); rc=$?
check "npx WfP list with an explicit KV id exits 0" 0 "$rc"
check "npx WfP list prints sorted hostnames from both pages" '["blog.example.com","shop.example.com"]' "$out"
out=$(wfp_list discover '' wfp site list); rc=$?
check "npx WfP list uses the discovered KV map" 0 "$rc"
check "npx WfP list preserves JSON output" '["blog.example.com","shop.example.com"]' "$out"
out=$(wfp_list empty "$kv_id" wfp site list); rc=$?
check "npx WfP list accepts an empty map" 0 "$rc"
check "npx WfP empty list prints a JSON array" '[]' "$out"
out=$(wfp_list refused "$kv_id" wfp site list); rc=$?
check "npx WfP list reports a failed later page" 1 "$rc"
check "npx WfP list never prints partial results" '' "$out"
case "$(cat "$work/err")" in *listSites*10000*) echo "PASS WfP list names the refused read";; *) echo "FAIL WfP list refusal message"; fail=1;; esac
out=$(wfp_list repeat "$kv_id" wfp site list); rc=$?
check "npx WfP list rejects a repeated cursor" 1 "$rc"
check "npx WfP list keeps stdout empty on a repeated cursor" '' "$out"
case "$(cat "$work/err")" in *'repeated cursor'*) echo "PASS WfP list names the pagination error";; *) echo "FAIL WfP list pagination message"; fail=1;; esac

# Nothing was written inside the package folder: the npx copy holds exactly the golden list (plus what npm itself adds).
pkgdir=$(find "$work/npm-cache/_npx" -type d -path '*/node_modules/pagefeather' | head -n 1)
if [ -z "$pkgdir" ]; then echo "FAIL could not find the npx copy of the package"; fail=1; else
  (cd "$pkgdir" && find . -type f | sed 's|^\./||' | sort) > "$work/found.txt"
  sort "$root/tests/package/golden-files.txt" > "$work/golden.txt"
  if diff "$work/golden.txt" "$work/found.txt" > "$work/diff.txt"; then echo "PASS the npx copy of the package is exactly the golden list after the commands ran"; else echo "FAIL the npx copy differs from the golden list:"; cat "$work/diff.txt"; fail=1; fi
fi
exit "$fail"
