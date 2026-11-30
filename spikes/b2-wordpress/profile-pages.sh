#!/bin/bash
# #582 E3: the pages the HOT SET of the lazy bodies is profiled on, beyond e2e.sh and tests/woo.py. Run by opcache.sh in its
# profile pass (PF_PROFILE_PASS=1, opcache.pagefeather_profile=1): every function body these pages CALL is recorded into
# its script's .hot, so the boot packs carry those bodies and the cold packs carry the rest (opcache-remote.py).
#
#   profile-pages.sh <port>        (the local dev server, local-spike-token, local-spike-password)
#
# What it walks, logged in as admin: the admin screens of a store (the dashboard, the post and product lists, the editor
# of a post, a page and a product, a new post and a new product, WooCommerce settings and orders, plugins, themes,
# media, comments, users, profile, general settings), then the front page, a post, the shop and a product as a visitor.
# It makes one product (REST) when the build has none, so the product editor opens. It fails loud: a page that answers
# 5xx stops the build, because a hot set profiled on an error page is a hot set of the error page.
set -euo pipefail
cd "$(dirname "$0")"
P=${1:?port}
B=http://localhost:$P
PW=${ADMIN_PASSWORD:-local-spike-password}
# shellcheck source=fetch-bound.sh
. ./fetch-bound.sh
J=$(mktemp "${TMPDIR:-/tmp}/profile-jar.XXXXXX"); trap 'rm -f "$J"' EXIT
bcurl -s -c "$J" -b "$J" -o /dev/null --data-urlencode "pwd=$PW" -d 'log=admin&wp-submit=Log+In&redirect_to=%2Fwp-admin%2F&testcookie=1' "$B/wp-login.php"
NONCE=$(bcurl -s -b "$J" "$B/wp-admin/admin-ajax.php?action=rest-nonce")
get() { # path -> http code
  local code
  code=$(bcurl -s -c "$J" -b "$J" -o /dev/null -w '%{http_code}' "$B$1")
  case "$code" in 2*|3*) ;; *) echo "profile-pages: STOP: $1 answered $code: a hot set profiled on an error page is the error page's" >&2; exit 1 ;; esac
  echo "$code $1"
}
PID=$(bcurl -s -b "$J" -H "X-WP-Nonce: $NONCE" "$B/?rest_route=/wc/v3/products&per_page=1&_fields=id" | python3 -c 'import json,sys
try:
    d = json.load(sys.stdin); print(d[0]["id"] if d else "")
except Exception:
    print("")')
if [ -z "$PID" ]; then
  PID=$(bcurl -s -b "$J" -H "X-WP-Nonce: $NONCE" -H 'content-type: application/json' -d '{"name":"profile product","type":"simple","regular_price":"9","status":"publish"}' "$B/?rest_route=/wc/v3/products" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))')
fi
[ -n "$PID" ] || { echo "profile-pages: STOP: no product to open in the editor (WooCommerce is not active?)" >&2; exit 1; }
for pass in 1 2; do
  for path in /wp-admin/ /wp-admin/edit.php /wp-admin/edit.php?post_type=page '/wp-admin/edit.php?post_type=product' \
    /wp-admin/post-new.php '/wp-admin/post-new.php?post_type=page' '/wp-admin/post-new.php?post_type=product' \
    '/wp-admin/post.php?post=1&action=edit' "/wp-admin/post.php?post=$PID&action=edit" \
    /wp-admin/upload.php /wp-admin/edit-comments.php /wp-admin/plugins.php /wp-admin/themes.php /wp-admin/users.php /wp-admin/profile.php \
    /wp-admin/options-general.php '/wp-admin/admin.php?page=wc-settings' '/wp-admin/admin.php?page=wc-status' \
    '/wp-admin/edit-tags.php?taxonomy=category' '/wp-admin/edit-tags.php?taxonomy=product_cat&post_type=product' \
    '/?post_type=product' /?p=1 /shop/ "/?p=$PID"; do
    get "$path"
  done
done > "${PROFILE_PAGES_LOG:-build/profile-pages.log}"
echo "profile-pages: $(wc -l < "${PROFILE_PAGES_LOG:-build/profile-pages.log}" | tr -d ' ') requests, product $PID"
