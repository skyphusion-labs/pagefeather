#!/usr/bin/env bash
# #4974 offline, after a build: woo-matches-check.py passes on the pinned WooCommerce package that build.sh downloaded
# (build/cache), and fails, with the name of the match, on a copy with one planted change for each of the three matches.
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
woo=$(sed -n 's/^WOO_VERSION=//p' "$HERE/build.sh" | head -1)
zip=$HERE/build/cache/woocommerce-$woo.zip
[ -f "$zip" ] || { echo "  FAIL no $zip: run build.sh first"; exit 1; }
T=$(mktemp -d "${TMPDIR:-/tmp}/woo-matches.XXXXXX"); trap 'rm -rf "${T:?}"' EXIT
unzip -q "$zip" -d "$T"
W=$T/woocommerce
fails=0
# check <name> <wanted exit> <text the output must hold>
check() {
  out=$(python3 -I "$HERE/woo-matches-check.py" "$W" 2>&1); rc=$?
  if [ "$rc" = "$2" ] && grep -qF -- "$3" <<<"$out"; then echo "  ok   $1"
  else echo "  FAIL $1 (exit $rc): $out"; fails=$((fails+1)); fi
}
# plant <file in the package> <text> <new text>: the text must be there, so a plant can never be a no-op.
plant() {
  cp "$W/$1" "$T/saved"
  python3 -I - "$W/$1" "$2" "$3" <<'PY' || { echo "  FAIL the planted text is not in $1"; fails=$((fails+1)); }
import sys
path, old, new = sys.argv[1:]
text = open(path, encoding="utf-8").read()
if old not in text:
    sys.exit(1)
open(path, "w", encoding="utf-8").write(text.replace(old, new))
PY
}

check "the pinned package $woo passes" 0 "3 of 3 matches found"

img=assets/images/placeholder-attachment.webp
mv "$W/$img" "$T/saved"
check "no placeholder image at its path: red" 1 "placeholder image"
mv "$T/saved" "$W/$img"

rs=src/Checkout/Helpers/ReserveStock.php
plant "$rs" 'stock_table.`expires` > NOW()' 'stock_table.`expires` >= NOW()'
check "other ReserveStock statement text: red" 1 "reserved stock statement"
cp "$T/saved" "$W/$rs"

ap=src/Admin/API/ActivityPanelCounts.php
plant "$ap" "'activity-panel/counts'" "'activity-panel/totals'"
check "a preloaded route that the package does not register: red" 1 "/wc-analytics/activity-panel/counts"
cp "$T/saved" "$W/$ap"

check "the restored copy passes" 0 "3 of 3 matches found"
echo "$fails failing case(s)"
exit $((fails > 0))
