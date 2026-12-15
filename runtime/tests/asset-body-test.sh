#!/usr/bin/env bash
# #2497: asset-body.sh's asset_body_ok, the body check of e2e.sh's scripts_ok (#578). WordPress 7.2 ships
# wp-includes/css/dist/reusable-blocks/style.min.css (and nux, since before 7.2) with 0 bytes, so a bar of
# 32 bytes alone failed every 7.2 build. A short body passes only when the build's own copy has that size.
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=../asset-body.sh
. "$HERE/asset-body.sh"
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
P=$(mktemp -d); trap 'rm -rf "$P"' EXIT
mkdir -p "$P/wp-includes/css/dist/reusable-blocks" "$P/wp-includes/js"
: > "$P/wp-includes/css/dist/reusable-blocks/style.min.css"
printf 'jQuery' > "$P/wp-includes/js/short.js"
head -c 579 /dev/zero > "$P/wp-includes/js/full.js"
B=http://localhost:19418
yes_() { asset_body_ok "$1" "$2" "$3" "$B" "$P" && echo 1 || echo 0; }
no_() { asset_body_ok "$1" "$2" "$3" "$B" "$P" && echo 0 || echo 1; }
ok "a full body passes" "$(yes_ 200 579 "$B/wp-includes/js/full.js")"
ok "an empty file of the build, served empty, passes" "$(yes_ 200 0 "$B/wp-includes/css/dist/reusable-blocks/style.min.css?ver=7.2")"
ok "a short file of the build, served at its size, passes" "$(yes_ 200 6 "$B/wp-includes/js/short.js")"
ok "an empty answer for a full file of the build FAILS" "$(no_ 200 0 "$B/wp-includes/js/full.js?ver=1")"
ok "an empty answer with no file in the build FAILS (#578: load-scripts.php)" "$(no_ 200 0 "$B/wp-admin/load-scripts.php?load=jquery")"
ok "a short answer for an empty file of the build FAILS (sizes differ)" "$(no_ 200 3 "$B/wp-includes/css/dist/reusable-blocks/style.min.css")"
ok "a 404 FAILS even for an empty file of the build" "$(no_ 404 0 "$B/wp-includes/css/dist/reusable-blocks/style.min.css")"
ok "a path that climbs out of the build FAILS" "$(no_ 200 0 "$B/../wp-includes/css/dist/reusable-blocks/style.min.css")"
ok "with no build directory, a short body FAILS" "$(asset_body_ok 200 0 "$B/wp-includes/css/dist/reusable-blocks/style.min.css" "$B" "$P/none" && echo 0 || echo 1)"
ok "e2e.sh uses it in scripts_ok and keeps no size bar of its own" "$(grep -q 'asset_body_ok "\$code" "\$size" "\$u" "\$B"' "$HERE/e2e.sh" && ! grep -q '"\$size" -lt 32' "$HERE/e2e.sh" && echo 1 || echo 0)"
echo "$fails failing case(s)"
[ "$fails" = 0 ]
