#!/bin/bash
# PHP source is never sent, and each of the two layers holds ALONE (php-source-guard.mjs):
#   the filter   index.js answers 404 before the request handler for a path that names a PHP file without ending .php
#   the wrap     php.isFile is strictIsFile, so the handler has no file to send for a spelling the file system forgives
# The deploy-flow test sees only "404", which one layer is enough for. This test takes each layer out in turn, on the
# real built site in wrangler dev, and asks for wp-runtime.php (the site's keys) in six spellings:
#   arm none          both lines removed: the source MUST come back (200, octet-stream), or this probe sees nothing
#   arm wrap-only     the filter removed: no spelling may answer 200
#   arm filter-only   the wrap removed:   no spelling may answer 200
#   arm both          the file as shipped: no spelling may answer 200, and the site still answers its pages
# It edits index.js in place for an arm and puts the shipped file back on exit, whatever happens.
#   tests/php-source-layers-e2e.sh   (in spikes/b2-wordpress, after prepare.sh and build.sh)
set -u
cd "$(dirname "$0")/.." || exit 1
export DEV_ENV=${DEV_ENV:-dosql-local}
KEEP=$(mktemp "${TMPDIR:-/tmp}/php-source-index.XXXXXX"); cp index.js "$KEEP"
STATE=""
cleanup() { ./run.sh --stop > /dev/null 2>&1; cp "$KEEP" index.js; rm -rf "$KEEP" ${STATE:+"$STATE"}; }
trap cleanup EXIT
FILTER="if (phpSourcePath(url.pathname)) return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } });"
WRAP="php.isFile = strictIsFile(php[__private__dont__use].FS, php.isFile.bind(php));"
SPELLINGS=('/wp-runtime.php/' '/wp-runtime.php%2F' '/wp-runtime.php%252F' '/wp-runtime.php/%00' '/wp-runtime.php%5C' '/x/..%2Fwp-runtime.php%2F')
FAIL=0
arm() { # arm <name> <expect: source|none> [line to remove ...]
	local name=$1 expect=$2; shift 2
	cp "$KEEP" index.js
	local del
	for del in "$@"; do
		DEL="$del" python3 -I -c 'import os, sys; s = open("index.js").read(); a = os.environ["DEL"]; sys.exit(1) if s.count(a) != 1 else open("index.js", "w").write(s.replace(a, "", 1))' \
			|| { echo "php-source-layers: FAIL: arm $name: the line to remove is not in index.js exactly once"; FAIL=1; return; }
	done
	if [ $# -gt 0 ] && cmp -s index.js "$KEEP"; then echo "php-source-layers: FAIL: arm $name: index.js did not change"; FAIL=1; return; fi
	STATE=$(mktemp -d "${TMPDIR:-/tmp}/php-source-state.XXXXXX"); export PERSIST_TO=$STATE
	unset PORT
	DEV_LOCAL=1 DEV_VARS="WP_SALT:local-test-salt-not-a-secret" ./run.sh _ping > /dev/null || { echo "php-source-layers: FAIL: arm $name: wrangler dev did not start"; tail -20 dev.log; FAIL=1; return; }
	# shellcheck source=../port.sh
	. ./port.sh; server_port || { echo "php-source-layers: FAIL: arm $name: no port recorded"; FAIL=1; return; }
	local B=http://localhost:$PORT u out served=0
	for u in "${SPELLINGS[@]}"; do
		out=$(curl -q -s --path-as-is -o /dev/null -w '%{http_code} %{content_type}' --max-time 120 "$B$u")
		case "$out" in "200 application/octet-stream"*) served=$((served + 1)); [ "$expect" = source ] || { echo "php-source-layers: FAIL: arm $name: GET $u sent a file ($out)"; FAIL=1; } ;; 200*) echo "php-source-layers: FAIL: arm $name: GET $u answered $out"; FAIL=1 ;; esac
	done
	if [ "$expect" = source ] && [ "$served" != "${#SPELLINGS[@]}" ]; then echo "php-source-layers: FAIL: arm $name (the control): only $served of ${#SPELLINGS[@]} spellings sent the file; the probe cannot see the weakness"; FAIL=1; fi
	for u in /license.txt /wp-runtime.php; do
		out=$(curl -q -s -o /dev/null -w '%{http_code}' --max-time 120 "$B$u")
		[ "$out" = 200 ] || { echo "php-source-layers: FAIL: arm $name: control GET $u answered $out, not 200"; FAIL=1; }
	done
	echo "php-source-layers: arm $name: $served of ${#SPELLINGS[@]} spellings sent the file (expected: $([ "$expect" = source ] && echo all || echo 0))"
	./run.sh --stop > /dev/null 2>&1; rm -rf "$STATE"; STATE=""
}
arm none source "$FILTER" "$WRAP"
arm wrap-only none "$FILTER"
arm filter-only none "$WRAP"
arm both none
[ "$FAIL" = 0 ] || { echo "php-source-layers: FAILED"; exit 1; }
echo "php-source-layers: ok: each layer alone sends no PHP source, and with neither the probe sees it"
