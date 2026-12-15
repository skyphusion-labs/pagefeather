<?php
/**
 * #1825: statements per shop page for WooCommerce's reserved-stock reads. Store API QuantityLimits asks
 * ReserveStock::get_reserved_stock() once per stock-managed product; each ask is one round trip. php/reserved-stock-batch.php
 * answers all of them from one grouped statement (Hyperdrive_WPDB calls skyphusion_reserved_stock_reply() for a SELECT, and
 * skyphusion_hd_call() calls skyphusion_reserved_stock_note() for every statement).
 *
 * The stub bridge counts every statement that reaches it and evaluates both statement shapes against one in-memory table, so the
 * test also checks the answers equal the per-product sums. The two WooCommerce statement texts are copied from
 * ReserveStock::get_query_for_reserved_stock (WooCommerce 11.2.1, the posts form and the HPOS form). The wpdb state findings
 * (last_result, the mysqli door, the DB error) are in reserved-stock-wpdb-test.php, on the real class-wpdb.php.
 *
 * Run: php runtime/tests/reserved-stock-batch-test.php
 */
define( 'PAGEFEATHER_HYPERDRIVE', true );
$GLOBALS['holds']  = array( 3 => array( array( 2, 900 ), array( 1, 901 ) ), 7 => array( array( 4, 900 ) ) );
$GLOBALS['bridge'] = array();
$GLOBALS['fail_batch'] = false;

/** The bridge, as skyphusion_hd_run() sees it. Every door ends in skyphusion_reserved_stock_note() through skyphusion_hd_call(). */
function skyphusion_hd_run( $sql ) {
	if ( function_exists( "skyphusion_reserved_stock_note" ) ) { skyphusion_reserved_stock_note( $sql ); }
	$GLOBALS['bridge'][] = $sql;
	if ( preg_match( '/^\s*(INSERT|UPDATE|DELETE)/i', $sql ) ) {
		if ( preg_match( '/^INSERT .*VALUES \((\d+), (\d+), (\d+)\)/', $sql, $m ) ) { $GLOBALS['holds'][ (int) $m[1] ][] = array( (int) $m[2], (int) $m[3] ); }
		return array( 'ok' => true, 'affected' => 1, 'insert_id' => 0 );
	}
	if ( preg_match( '/FROM \w+ stock_table.* GROUP BY/s', $sql ) ) {
		if ( $GLOBALS['fail_batch'] ) { return array( 'ok' => false, 'error' => 'boom' ); }
		preg_match( '/order_id` != (\d+)/', $sql, $m );
		$out = array();
		foreach ( $GLOBALS['holds'] as $pid => $rows ) { $s = 0; foreach ( $rows as $r ) { if ( $r[1] != (int) $m[1] ) { $s += $r[0]; } } if ( $s ) { $out[] = array( (string) $pid, (string) $s ); } }
		return array( 'ok' => true, 'columns' => array( 'a', 'b' ), 'rows' => $out );
	}
	if ( preg_match( '/product_id` = (\d+).*order_id` != (\d+)/s', $sql, $m ) ) {
		$s = 0; foreach ( $GLOBALS['holds'][ (int) $m[1] ] ?? array() as $r ) { if ( $r[1] != (int) $m[2] ) { $s += $r[0]; } }
		return array( 'ok' => true, 'columns' => array( 'c' ), 'rows' => array( array( (string) $s ) ) );
	}
	return array( 'ok' => true, 'columns' => array(), 'rows' => array() );
}
/** Hyperdrive_WPDB::query(), reduced to its two calls. */
function db( $sql ) {
	if ( preg_match( '/^\s*SELECT\b/i', $sql ) && function_exists( 'skyphusion_reserved_stock_reply' ) && is_array( $r = skyphusion_reserved_stock_reply( $sql ) ) ) { return $r['rows'][0][0]; }
	$r = skyphusion_hd_run( $sql );
	return $r['rows'][0][0] ?? null;
}

function posts_form( $pid, $ex ) {
	return "\n\t\t\tSELECT COALESCE( SUM( stock_table.`stock_quantity` ), 0 ) FROM wp_wc_reserved_stock stock_table\n\t\t\tLEFT JOIN wp_posts posts ON stock_table.`order_id` = posts.ID\n\t\t\tWHERE posts.post_status IN ( 'wc-checkout-draft', 'wc-pending' )\n\t\t\tAND stock_table.`expires` > NOW()\n\t\t\tAND stock_table.`product_id` = $pid\n\t\t\tAND stock_table.`order_id` != $ex\n\t\t\t";
}
function hpos_form( $pid, $ex ) {
	return "\n\t\t\tSELECT COALESCE( SUM( stock_table.`stock_quantity` ), 0 ) FROM wp_wc_reserved_stock stock_table\n\t\t\tLEFT JOIN wp_wc_orders orders ON stock_table.`order_id` = orders.id\n\t\t\tWHERE orders.status IN ( 'wc-checkout-draft', 'wc-pending' )\n\t\t\tAND stock_table.`expires` > NOW()\n\t\t\tAND stock_table.`product_id` = $pid\n\t\t\tAND stock_table.`order_id` != $ex\n\t\t\t";
}
function truth( $pid, $ex ) { $s = 0; foreach ( $GLOBALS['holds'][ $pid ] ?? array() as $r ) { if ( $r[1] != $ex ) { $s += $r[0]; } } return (string) $s; }

$fail = 0;
function ok( $label, $cond ) { global $fail; echo ( $cond ? 'PASS ' : 'FAIL ' ) . $label . "\n"; if ( ! $cond ) { $fail++; } }
function page( $form, $ids, $ex = 0 ) {
	$GLOBALS['bridge'] = array();
	$ans = array();
	foreach ( $ids as $id ) { $ans[ $id ] = db( $form( $id, $ex ) ); }
	return $ans;
}
$all_ok = static function ( $ans, $ex ) { foreach ( $ans as $id => $v ) { if ( (string) $v !== truth( $id, $ex ) ) { return false; } } return true; };
$ids = range( 1, 16 ); // a shop page: 16 stock-managed products

// Without the plugin: one statement per product (the baseline this test is red against).
page( 'posts_form', $ids );
echo 'statements for 16 products, no plugin: ' . count( $GLOBALS['bridge'] ) . "\n";

require __DIR__ . '/../php/reserved-stock-batch.php';

$a = page( 'posts_form', $ids );
$n = count( $GLOBALS['bridge'] );
echo "statements for 16 products, plugin: $n\n";
ok( 'posts form: 16 products read in ONE statement', 1 === $n );
ok( 'posts form: every answer equals the per-product sum', $all_ok( $a, 0 ) && '3' === $a[3] && '4' === $a[7] && '0' === $a[1] );
$a = page( 'hpos_form', $ids );
ok( 'HPOS form: one statement, same answers', 1 === count( $GLOBALS['bridge'] ) && $all_ok( $a, 0 ) );
$a = page( 'posts_form', $ids, 900 );
ok( 'the excluded order is honored (order 900 out: product 3 is 1, product 7 is 0)', 1 === count( $GLOBALS['bridge'] ) && '1' === $a[3] && '0' === $a[7] && $all_ok( $a, 900 ) );

// A write drops the memo, whichever door sends it: here the bridge itself (skyphusion_hd_run), not the db class.
$GLOBALS['bridge'] = array();
$first = db( posts_form( 3, 0 ) );
skyphusion_hd_run( 'INSERT INTO wp_wc_reserved_stock VALUES (3, 5, 902)' );
$after = db( posts_form( 3, 0 ) );
ok( 'a write at the bridge drops the memo: the new hold of 5 is read (3 then 8)', '3' === $first && '8' === $after );

// The drop needs no answer from anyone: it is not skipped because something else answered.
db( posts_form( 3, 0 ) );
skyphusion_reserved_stock_note( 'COMMIT' );
$GLOBALS['bridge'] = array();
db( posts_form( 3, 0 ) );
ok( 'COMMIT drops the memo (the next read goes to the bridge)', 1 === count( $GLOBALS['bridge'] ) );

// A statement that is not WooCommerce's exact text goes to the database as before.
$GLOBALS['bridge'] = array();
db( str_replace( "'wc-pending'", "'wc-pending', 'wc-x'", posts_form( 3, 0 ) ) );
ok( 'an altered text is not answered from the memo (it reaches the bridge)', 1 === count( $GLOBALS['bridge'] ) && false !== strpos( $GLOBALS['bridge'][0], "'wc-x'" ) );
$GLOBALS['bridge'] = array();
db( str_replace( '= 3', '= 99999999999999999999999', posts_form( 3, 0 ) ) );
ok( 'a 23 digit id is not matched (it reaches the bridge unchanged)', 1 === count( $GLOBALS['bridge'] ) );

// A failed grouped statement: the rest of the request falls back to one statement per product, with right answers.
skyphusion_reserved_stock_note( 'UPDATE wp_wc_reserved_stock SET expires = expires' );
$GLOBALS['fail_batch'] = true;
$a = page( 'posts_form', range( 1, 5 ) );
ok( 'a failed grouped statement: the grouped try plus one statement per product, answers right', 6 === count( $GLOBALS['bridge'] ) && $all_ok( $a, 0 ) );
$a = page( 'posts_form', range( 1, 5 ) );
ok( 'and it does not try the grouped statement again in that request', 5 === count( $GLOBALS['bridge'] ) );

ok( 'the plugin is wired into the build and the db class',
	false !== strpos( (string) file_get_contents( __DIR__ . '/../build.sh' ), 'php/reserved-stock-batch.php' )
	&& false !== strpos( (string) file_get_contents( __DIR__ . '/../php/hyperdrive-db.php' ), 'skyphusion_reserved_stock_reply( $query )' )
	&& false !== strpos( (string) file_get_contents( __DIR__ . '/../php/hyperdrive-db.php' ), 'skyphusion_reserved_stock_note( $sql )' )
	&& false === strpos( (string) file_get_contents( __DIR__ . '/../php/hyperdrive-db.php' ), "apply_filters( 'skyphusion_hd_reply'" ) );

echo $fail ? "\n$fail FAILED\n" : "\nALL PASS\n";
exit( $fail ? 1 : 0 );
