#!/bin/bash
# #798: the deploy flow must not stack PHP runtimes. With PHP_MEMORY_REUSE off (the default on every live site), a
# dropped runtime's WebAssembly memory stays resident until V8 collects it, so a drop followed by a boot runs two
# memories in one isolate. /_install and /_activate used to drop at their START (the #185 fresh boot) and /_activate at
# its END too ("a fresh runtime loads the plugin cleanly"): 3 live memories after the deploy flow (#798).
#   tests/deploy-flow-e2e.sh   (in runtime, after prepare.sh and build.sh)
# dosql-local, PHP_RECYCLE off, PHP_MEMORY_REUSE off, BOOT_GATE off: /_install, a page, /_runcron, /_activate
# (WooCommerce), a page. It must hold: ONE live memory after the flow, NO boot after the first page's runtime, and
# /_activate after /_runcron answers its OWN result (active true; install may be nested, #661), never the cron's output (#185's symptom).
# Caveat: wrangler dev does not enforce the 128 MiB isolate limit, so this checks the invariant, not the death.
set -u
cd "$(dirname "$0")/.." || exit 1
export PORT=${PORT:-8797} DEV_ENV=${DEV_ENV:-dosql-local}
B=http://localhost:$PORT; ST=(-H "x-spike-token: ${SPIKE_TOKEN:-local-spike-token}"); PW=${ADMIN_PASSWORD:-local-spike-password}
STATE=$(mktemp -d "${TMPDIR:-/tmp}/deploy-flow.XXXXXX"); export PERSIST_TO=$STATE
H=$(mktemp "${TMPDIR:-/tmp}/deploy-flow-h.XXXXXX"); A=$(mktemp "${TMPDIR:-/tmp}/deploy-flow-a.XXXXXX")
trap './run.sh --stop > /dev/null 2>&1; rm -rf "$STATE" "$H" "$A"' EXIT
DEV_LOCAL=1 DEV_VARS="PHP_RECYCLE:off PHP_MEMORY_REUSE:off BOOT_GATE:off" ./run.sh _ping > /dev/null || { echo "deploy-flow: wrangler dev did not start"; tail -20 dev.log; exit 1; }
# The browser installer is refused on the built site while its database is empty, with no token. A step 2 POST with
# complete fields would have made an admin. The canonical spellings reach the install guard in php/wp-config.php: 403.
G=0
for u in '/wp-admin/install.php' '/wp-admin/install.php?step=1'; do
  c=$(curl -q -s --path-as-is -o /dev/null -w '%{http_code}' --max-time 120 "$B$u")
  [ "$c" = 403 ] || { echo "deploy-flow: FAIL: GET $u answered $c on an empty database, not 403"; G=1; }
done
# #1700: the non-canonical spellings of the installer path (an encoded letter or dot, an encoded slash, a trailing
# segment, a NUL after the name, a doubled slash) are refused by the path layer in index.js (access-gate.mjs
# adminPathRefusal) BEFORE the install guard and before PHP, with exactly 400. They used to reach the guard (403) or the
# source guard (404); both are refusals, and the path layer now answers first. None may ever answer 2xx or show the
# installer: the body is read as well as the status.
NC_GET=('/wp-admin/%69nstall.php' '/wp-admin/install%2Ephp' '/wp-admin%2Finstall.php' '/wp-admin/install.php/x' '/wp-admin/install.php%00')
for u in "${NC_GET[@]}"; do
  c=$(curl -q -s --path-as-is -o "$A" -w '%{http_code}' --max-time 120 "$B$u")
  [ "$c" = 400 ] || { echo "deploy-flow: FAIL: GET $u answered $c on an empty database, not 400 (the path layer, #1700)"; G=1; }
  case "$c" in 2??) echo "deploy-flow: FAIL: GET $u answered $c, a 2xx"; G=1 ;; esac
  grep -qiE 'WordPress.{0,12}Installation|setup-config|install\.php\?step' "$A" && { echo "deploy-flow: FAIL: GET $u shows the installer"; G=1; }
done
c=$(curl -q -s --path-as-is -o /dev/null -w '%{http_code}' --max-time 120 -X POST --data 'weblog_title=t&user_name=stranger&admin_password=a-long-test-password-1&admin_password2=a-long-test-password-1&admin_email=stranger%40example.com&blog_public=0' "$B/wp-admin/install.php?step=2")
[ "$c" = 403 ] || { echo "deploy-flow: FAIL: POST /wp-admin/install.php?step=2 answered $c on an empty database, not 403"; G=1; }
u='/wp-admin//install.php?step=2'
c=$(curl -q -s --path-as-is -o "$A" -w '%{http_code}' --max-time 120 -X POST --data 'weblog_title=t&user_name=stranger&admin_password=a-long-test-password-1&admin_password2=a-long-test-password-1&admin_email=stranger%40example.com&blog_public=0' "$B$u")
[ "$c" = 400 ] || { echo "deploy-flow: FAIL: POST $u answered $c on an empty database, not 400 (the path layer, #1700)"; G=1; }
case "$c" in 2??) echo "deploy-flow: FAIL: POST $u answered $c, a 2xx"; G=1 ;; esac
grep -qiE 'WordPress.{0,12}Installation|already installed|Success' "$A" && { echo "deploy-flow: FAIL: POST $u shows the installer"; G=1; }
[ "$G" = 0 ] || exit 1
# #4488: what a site answers before its install, with no token. "add settle --evidence site_answers" of the management
# command takes only a login (verifyAdminLogin of the CLI). The answers are printed. The login POST must answer 302 to
# the installer with no login cookie, and verifyAdminLogin must refuse.
# A change of deploy/provision/standalone.mjs alone does not run this job (the paths filter of opcache-build.yml).
ask() { # <label> <path> [curl arguments]
  local label=$1 u=$2 c; shift 2
  c=$(curl -q -s --path-as-is -o /dev/null -D "$H" -w '%{http_code}' --max-time 120 "$@" "$B$u")
  echo "deploy-flow: empty database: $label answered $c, Location: $(sed -n 's/^[Ll]ocation: *//p' "$H" | tr -d '\r')"
  case "$c" in 000|5??) echo "deploy-flow: FAIL: empty database: $label answered $c, so nothing was measured"; exit 1 ;; esac
}
saved_login() { # prints what the check of the CLI says about the operator login
  PW="$PW" ORIGIN="$B" node --input-type=module -e "import { verifyAdminLogin } from '../deploy/provision/standalone.mjs';
    const login = await verifyAdminLogin({ origin: process.env.ORIGIN, password: process.env.PW });
    console.log(login.ok ? 'accepted' : 'refused: ' + login.reason);"
}
ask 'GET /' /
ask 'GET /wp-login.php' /wp-login.php
ask 'the login POST' /wp-login.php -X POST -H 'Cookie: wordpress_test_cookie=WP%20Cookie%20check' -A pagefeather-site-check/1 \
  --data-urlencode 'log=admin' --data-urlencode "pwd=$PW" --data-urlencode "redirect_to=$B/wp-admin/" --data 'wp-submit=Log+In&testcookie=1'
# The login POST goes to the installer. A check that takes each status from 200 to 399 would accept this answer.
c=$(awk '/^HTTP\//{s=$2} END{print s}' "$H")
l=$(sed -n 's/^[Ll]ocation: *//p' "$H" | tr -d '\r'); l=${l%%\?*}
case "$l" in http://*|https://*) l=${l#*://}; l=/${l#*/} ;; esac
[ "$c $l" = '302 /wp-admin/install.php' ] || { echo "deploy-flow: FAIL: the login POST on an empty database answered $c, Location path $l, not 302 /wp-admin/install.php"; exit 1; }
# A cookie that is cleared has a space or nothing as its value, or Max-Age=0.
grep -iE '^set-cookie:[[:space:]]*wordpress_logged_in_[^=;]*=[^;[:space:]]' "$H" \
  | grep -qivE 'wordpress_logged_in_[^=;]*=(%20|\+|deleted)(;|[[:space:]]|$)|max-age=0' \
  && { echo "deploy-flow: FAIL: the login POST on an empty database sets a login cookie"; exit 1; }
v=$(saved_login) || { echo "deploy-flow: FAIL: verifyAdminLogin did not run"; exit 1; }
echo "deploy-flow: empty database: verifyAdminLogin $v"
case "$v" in *'no answer'*) echo "deploy-flow: FAIL: verifyAdminLogin got no answer on the empty database"; exit 1 ;; esac
case "$v" in refused:*) ;; *) echo "deploy-flow: FAIL: verifyAdminLogin accepts a login on an empty database"; exit 1 ;; esac
# The operator's install, right after those refusals, must be the FIRST install: "already" here means a stranger got in.
curl -q -sf "${ST[@]}" -X POST -H "x-admin-password: $PW" "$B/_install" -o "$A" || { echo "deploy-flow: /_install failed"; exit 1; }
python3 -I -c 'import json, sys; out = json.load(open(sys.argv[1])).get("out") or ""; sys.exit(0 if out.rstrip().endswith("}") and json.loads(out[out.rindex("{\"installed\""):]).get("installed") is True else 1)' "$A" \
  || { echo "deploy-flow: FAIL: /_install did not answer installed true after the refused installer requests"; exit 1; }
c=$(curl -q -s -o /dev/null -w '%{http_code}' --max-time 120 -X POST -H 'Cookie: wordpress_test_cookie=WP%20Cookie%20check' --data 'log=stranger&pwd=a-long-test-password-1&wp-submit=Log+In&testcookie=1' "$B/wp-login.php")
[ "$c" = 200 ] || { echo "deploy-flow: FAIL: the stranger account can log in (wp-login answered $c, not 200)"; exit 1; }
c=$(curl -q -s -o /dev/null -w '%{http_code}' --max-time 120 -X POST -H 'Cookie: wordpress_test_cookie=WP%20Cookie%20check' --data-urlencode 'log=admin' --data-urlencode "pwd=$PW" --data 'wp-submit=Log+In&testcookie=1' "$B/wp-login.php")
[ "$c" = 302 ] || { echo "deploy-flow: FAIL: the operator admin cannot log in after /_install (wp-login answered $c, not 302)"; exit 1; }
v=$(saved_login) || { echo "deploy-flow: FAIL: verifyAdminLogin did not run"; exit 1; }
[ "$v" = accepted ] || { echo "deploy-flow: FAIL: verifyAdminLogin does not accept the login after /_install: $v"; exit 1; }
echo "deploy-flow: the browser installer is refused on an empty database; /_install installed; the operator admin logs in"
ledger() { # prints: <status> <booted> <memLive> <retiredMemMiB>
  local c; c=$(curl -q -s "${ST[@]}" -H 'x-mem-ledger: 1' -o /dev/null -D "$H" -w '%{http_code}' "$B/wp-login.php")
  grep -i '^x-perf:' "$H" | cut -d' ' -f2- | python3 -I -c 'import json,sys; r=(json.loads(sys.stdin.read() or "{}").get("mem") or {}).get("runtimes") or {}; print(sys.argv[1], r.get("booted"), r.get("memLive"), r.get("retiredMemMiB"))' "$c"
}
read -r c0 booted0 live0 _ < <(ledger)
echo "deploy-flow: after /_install and a page: status $c0, booted $booted0, memLive $live0"
[ "$c0" = 200 ] && [ "$live0" = 1 ] || { echo "deploy-flow: FAIL: the first page: status $c0, memLive $live0"; exit 1; }
# PHP source is never sent (php-source-guard.mjs): a path that names a PHP file without ending in .php answered 200
# with the file's bytes, wp-runtime.php (the site's keys) included. No token. Two controls show the probe can see a
# 200: a real static file from PHP's files, and a PHP page.
S=0
for u in '/wp-runtime.php/' '/wp-runtime.php%2F' '/wp-runtime.php%252F' '/wp-runtime.php/%2e' '/wp-runtime.php/%00' '/wp-runtime.php%5C' '/x/..%2Fwp-runtime.php%2F' '/wp-config.php/' '/wp-includes/version.php/' '/index.php/'; do
  c=$(curl -q -s --path-as-is -o /dev/null -w '%{http_code}' --max-time 120 "$B$u")
  [ "$c" = 404 ] || { echo "deploy-flow: FAIL: GET $u answered $c, not 404 (PHP source may be served)"; S=1; }
done
for u in '/license.txt' '/wp-login.php' '/index.php/2026/'; do
  c=$(curl -q -s --path-as-is -o /dev/null -w '%{http_code}' --max-time 120 "$B$u")
  case "$u:$c" in '/license.txt:200'|'/wp-login.php:200'|'/index.php/2026/:200'|'/index.php/2026/:404'|'/index.php/2026/:301') ;; *) echo "deploy-flow: FAIL: control GET $u answered $c"; S=1 ;; esac
done
[ "$S" = 0 ] || exit 1
echo "deploy-flow: no PHP source is served for a path that names a PHP file without ending in .php"
c=$(curl -q -s "${ST[@]}" -o /dev/null -w '%{http_code}' --max-time 120 "$B/_runcron")
[ "$c" = 200 ] || { echo "deploy-flow: FAIL: /_runcron answered $c"; exit 1; }
c=$(curl -q -s "${ST[@]}" -X POST -o "$A" -w '%{http_code}' --max-time 300 "$B/_activate?plugin=woocommerce/woocommerce.php")
act=$(python3 -I -c '
import json, sys
d = json.load(open(sys.argv[1])); out = d.get("out") or ""
# #661 nests install inside the shutdown object, so a scan that rejects nested braces misses active.
own = False
dec = json.JSONDecoder()
i = 0
while True:
    j = out.find("{", i)
    if j < 0:
        break
    try:
        obj, _end = dec.raw_decode(out, j)
    except json.JSONDecodeError:
        i = j + 1
        continue
    if isinstance(obj, dict) and obj.get("active") is True:
        own = True
        break
    i = j + 1
print("own" if own else "NOT-OWN:" + out[-160:].replace("\n", " "))' "$A" 2>/dev/null || echo "NOT-JSON")
echo "deploy-flow: /_activate after /_runcron: status $c, answer $act"
[ "$c" = 200 ] || { echo "deploy-flow: FAIL: /_activate answered $c"; exit 1; }
[ "$act" = own ] || { echo "deploy-flow: FAIL: /_activate did not answer its own result (#185): $act"; exit 1; }
read -r c1 booted1 live1 mib1 < <(ledger)
echo "deploy-flow: after /_runcron, /_activate and a page: status $c1, booted $booted0 -> $booted1, memLive $live1, retired $mib1 MiB"
[ "$c1" = 200 ] || { echo "deploy-flow: FAIL: the last page answered $c1"; exit 1; }
[ "$live1" = 1 ] || { echo "deploy-flow: VIOLATION: $live1 live memories after the deploy flow ($mib1 MiB retired)"; exit 1; }
[ "$booted1" = "$booted0" ] || { echo "deploy-flow: VIOLATION: the deploy flow booted $((booted1 - booted0)) more runtime(s) ($booted0 -> $booted1)"; exit 1; }
echo "deploy-flow: ok: one live memory, no extra boot, and /_activate answered its own result"
