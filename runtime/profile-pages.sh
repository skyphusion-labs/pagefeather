#!/bin/bash
# #582 E3: the pages the HOT SET of the lazy bodies is profiled on, beyond e2e.sh and tests/woo.py. Run by opcache.sh in its
# profile pass (PF_PROFILE_PASS=1, opcache.pagefeather_profile=1): every function body these pages CALL is recorded into
# its script's .hot, so the boot packs carry those bodies and the cold packs carry the rest (opcache-remote.py).
#
#   profile-pages.sh <port>        (the local dev server, local-spike-token, local-spike-password)
#
# What it walks, logged in as admin: the screens an editor of a store works in (the dashboard, the post and product lists, the
# editor of a post and of a product, a new post and a new product, the profile), then the front: a post, the shop, a product.
# The hot set is the UNION of the bodies these pages call, so the list is short on purpose: every page added makes every
# boot carry more bodies. Add a page here only for a screen the site is judged on.
# WooCommerce off (the default build): the product, shop, cart and checkout pages are skipped and the rest is profiled. WooCommerce
# on: it makes one product (REST) when the build has none, so the product editor opens; no product is then a STOP. It fails loud: a page that answers
# 5xx stops the build, because a hot set profiled on an error page is a hot set of the error page.
set -euo pipefail
cd "$(dirname "$0")"
HERE=$(pwd)
P=${1:?port}
B=http://localhost:$P
PW=${ADMIN_PASSWORD:-local-spike-password}
# shellcheck source=fetch-bound.sh
. ./fetch-bound.sh
J=$(mktemp "${TMPDIR:-/tmp}/profile-jar.XXXXXX"); trap 'rm -f "$J" "$J.products"' EXIT
bcurl -s -c "$J" -b "$J" -o /dev/null --data-urlencode "pwd=$PW" -d 'log=admin&wp-submit=Log+In&redirect_to=%2Fwp-admin%2F&testcookie=1' "$B/wp-login.php"
NONCE=$(bcurl -s -b "$J" "$B/wp-admin/admin-ajax.php?action=rest-nonce")
get() { # path -> http code
  local code
  code=$(bcurl -s -c "$J" -b "$J" -o /dev/null -w '%{http_code}' "$B$1")
  case "$code" in 2*|3*) ;; *) echo "profile-pages: STOP: $1 answered $code: a hot set profiled on an error page is the error page's" >&2; exit 1 ;; esac
  echo "$code $1"
}
# WooCommerce is decided from the RUNNING SITE: its REST product route answers 2xx when WooCommerce is active and 404 (no
# route) when it is not. WOO_ACTIVE=1 (what opcache.sh got from the build) is the claim the site must meet: if it says 1 and
# the route does not answer, that is a real setup failure, not a site without a shop. With WooCommerce off (the default build,
# WOO_ACTIVE unset) the product editor, the shop, the cart and the checkout do not exist, so they are skipped (pagefeather#1883).
WOO=0
code=$(bcurl -s -b "$J" -H "X-WP-Nonce: $NONCE" -o "$J.products" -w '%{http_code}' "$B/?rest_route=/wc/v3/products&per_page=1&_fields=id")
# Only 2xx (on) and a 404 that says rest_no_route (off) are answers. Anything else (a 401 or 403 from a failed login, a 5xx)
# is not "WooCommerce is off": it would silently drop the shop pages, so it stops the build.
case "$code" in
  2*) WOO=1 ;;
  404) grep -q rest_no_route "$J.products" || { echo "profile-pages: STOP: the WooCommerce product route answered 404 without rest_no_route: not a site with WooCommerce off" >&2; exit 1; } ;;
  *) echo "profile-pages: STOP: the WooCommerce product route answered $code: WooCommerce is neither on (2xx) nor off (404 rest_no_route); a failed login or a server error?" >&2; exit 1 ;;
esac
if [ "${WOO_ACTIVE:-0}" = 1 ] && [ "$WOO" = 0 ]; then
  echo "profile-pages: STOP: WOO_ACTIVE=1 but the WooCommerce product route answered $code (WooCommerce is not active?)" >&2; exit 1
fi
if [ "$WOO" = 1 ]; then
  PID=$(python3 -c 'import json,sys
try:
    d = json.load(open(sys.argv[1])); print(d[0]["id"] if d else "")
except Exception:
    print("")' "$J.products")
  if [ -z "$PID" ]; then
    PID=$(bcurl -s -b "$J" -H "X-WP-Nonce: $NONCE" -H 'content-type: application/json' -d '{"name":"profile product","type":"simple","regular_price":"9","status":"publish"}' "$B/?rest_route=/wc/v3/products" | python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("id", ""))
except Exception:
    print("")')
  fi
  [ -n "$PID" ] || { echo "profile-pages: STOP: no product to open in the editor (WooCommerce is active but a product could not be made)" >&2; exit 1; }
else
  PID=1
  echo "profile-pages: WooCommerce is not active: the product, shop, cart and checkout pages are skipped"
fi
# shellcheck source=profile-ajax.sh
. ./profile-ajax.sh
pf_ajax_init "$PID"
# The admin screens fire REST calls of their own (the WooCommerce admin app: onboarding tasks, notes, options, the current
# user), and a request that is the FIRST of a fresh isolate runs their code cold. Measured on pfbwk (2026-11-29): boots
# whose first request was one of these fetched 4 to 7 cold packs, because no page of the list below called those bodies.
# A 4xx is a route that ran and said no (still profiled); only a 5xx stops the build.
rest() { # route -> http code
  local code
  code=$(bcurl -s -c "$J" -b "$J" -H "X-WP-Nonce: $NONCE" -o /dev/null -w '%{http_code}' "$B/?rest_route=$1")
  case "$code" in 5*) echo "profile-pages: STOP: REST $1 answered $code: a hot set profiled on an error is the error's" >&2; exit 1 ;; esac
  echo "$code REST $1"
}
for pass in 1 2; do
  paths=(/wp-admin/ /wp-admin/edit.php /wp-admin/post-new.php '/wp-admin/post.php?post=1&action=edit' /wp-admin/profile.php /?p=1)
  if [ "$WOO" = 1 ]; then
    paths+=('/wp-admin/edit.php?post_type=product' '/wp-admin/post-new.php?post_type=product' "/wp-admin/post.php?post=$PID&action=edit"
      '/?post_type=product' /shop/ "/?p=$PID")
  fi
  for path in "${paths[@]}"; do
    get "$path"
  done
  # the REST routes the admin screens call, one per line (profile-rest-routes.txt, also what file-trace.sh boots on); the product
  # route needs the product id
  while IFS= read -r route; do
    [ -n "$route" ] || continue
    rest "$route"
  done < "$HERE/profile-rest-routes.txt"
  if [ "$WOO" = 1 ]; then rest "/wc/v3/products/$PID"; fi
  # the admin-ajax calls of the editor (profile-ajax.sh); load_variations is a WooCommerce call
  calls="heartbeat permalink"; if [ "$WOO" = 1 ]; then calls="$calls variations"; fi
  for call in $calls; do
    pf_ajax_call "$call" || { rc=$?; [ "$rc" = 1 ] || exit "$rc"; echo "profile-pages: STOP: admin-ajax $call answered 5xx: a hot set profiled on an error is the error's" >&2; exit 1; }
  done
done > "${PROFILE_PAGES_LOG:-build/profile-pages.log}"
echo "profile-pages: $(wc -l < "${PROFILE_PAGES_LOG:-build/profile-pages.log}" | tr -d ' ') requests, product $PID"
