#!/usr/bin/env bash
# #4974 offline, after a build: woo-matches-check.py passes on the pinned WooCommerce package that build.sh downloaded
# (build/cache), and fails, with the name of the match, on a copy with planted changes for each of the five matches.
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

check "the pinned package $woo passes" 0 "5 of 5 matches found"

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

# #5061: the status condition, and the default of the own-holds exclusion.
plant "$rs" 'OR $status_column IN ( ' 'OR $status_column NOT IN ( '
check "other ReserveStock status condition: red" 1 "reserved stock statement"
cp "$T/saved" "$W/$rs"
plant "$rs" "'woocommerce_own_stock_hold_exclusion_threshold_minutes', false" "'woocommerce_own_stock_hold_exclusion_threshold_minutes', 0"
check "the own-holds exclusion on by default: red" 1 "reserved stock statement"
cp "$T/saved" "$W/$rs"

# #5081: any second assignment to $query, not only ".=".
plant "$rs" '$query .= $this->get_stale_own_holds_exclusion_clause(' '$query = $query . "";
		$query .= $this->get_stale_own_holds_exclusion_clause('
check "a second assignment to the reserved stock query: red" 1 "reserved stock statement"
cp "$T/saved" "$W/$rs"

# #5081: the other ways to build an order.
planted=src/PlantedOrder.php
for body in '$o = new $order_class_name();' '$order = new $classname();' 'use Automattic\WooCommerce\Admin\Overrides\Order;' 'use WC_Order as PlantedAlias;'; do
  printf '%s\n' '<?php' "$body" > "$W/$planted"
  check "a new file with: $body red" 1 "$planted"
done
rm "${W:?}/${planted:?}"

# #5061: a new route that builds an order, and a new route that extends one that does.
routes=src/StoreApi/Routes/V1
printf '%s\n' '<?php' 'class PlantedRoute { public function get_response() { $order = new \WC_Order(); } }' > "$W/$routes/PlantedRoute.php"
check "a new route that builds an order: red" 1 "$routes/PlantedRoute.php"
printf '%s\n' '<?php' 'namespace Automattic\WooCommerce\StoreApi\Routes\V1;' 'class PlantedRoute extends Checkout {}' > "$W/$routes/PlantedRoute.php"
check "a new route that extends the checkout route: red" 1 "$routes/PlantedRoute.php"
rm "${W:?}/${routes:?}/PlantedRoute.php"

inst=includes/class-wc-install.php
plant "$inst" "false === get_option( \$feature_controller->feature_enable_option_name( 'ucp' ) )" 'true'
check "WooCommerce turns UCP on over our preset: red" 1 "UCP on a new store"
cp "$T/saved" "$W/$inst"

check "the restored copy passes" 0 "5 of 5 matches found"
echo "$fails failing case(s)"
exit $((fails > 0))
