<?php
/**
 * #1825: statements per shop page for WooCommerce's reserved-stock reads. Store API QuantityLimits asks
 * ReserveStock::get_reserved_stock() once per stock-managed product; each ask is one round trip. php/reserved-stock-batch.php
 * answers all of them from one grouped statement through Hyperdrive_WPDB's `skyphusion_hd_reply` filter.
 *
 * The stub bridge counts every statement that reaches it and evaluates both statement shapes against one in-memory table, so the
 * test also checks the answers equal the per-product sums. The two WooCommerce statement texts are copied from
 * ReserveStock::get_query_for_reserved_stock (WooCommerce 11.2.1, the posts form and the HPOS form).
 *
 * Run: php runtime/tests/reserved-stock-batch-test.php
 */
define( 'PAGEFEATHER_HYPERDRIVE', true );
define( 'ARRAY_N', 'ARRAY_N' );
$GLOBALS['filters'] = array();
function add_filter( $h, $cb, $p = 10, $n = 1 ) { $GLOBALS['filters'][ $h ][] = $cb; return true; }
function apply_filters( $h, $v, ...$a ) { foreach ( $GLOBALS['filters'][ $h ] ?? array() as $cb ) { $v = $cb( $v, ...$a ); } return $v; }

// The live holds: product_id => list of [qty, order_id].
$GLOBALS['holds'] = array( 3 => array( array( 2, 900 ), array( 1, 901 ) ), 7 => array( array( 4, 900 ) ) );
$GLOBALS['bridge'] = array();

class Stub_WPDB {
	public $last_error = '';
	public $fail_batch = false;
	/** The bridge: counts the statement and evaluates it. */
	private function bridge( $sql ) {
		$GLOBALS['bridge'][] = $sql;
		if ( preg_match( '/FROM \w+ stock_table.* GROUP BY/s', $sql ) ) {
			if ( $this->fail_batch ) { $this->last_error = 'boom'; return null; }
			preg_match( '/order_id` != (\d+)/', $sql, $m );
			$out = array();
			foreach ( $GLOBALS['holds'] as $pid => $rows ) { $s = 0; foreach ( $rows as $r ) { if ( $r[1] != (int) $m[1] ) { $s += $r[0]; } } if ( $s ) { $out[] = array( (string) $pid, (string) $s ); } }
			return $out;
		}
		if ( preg_match( '/product_id` = (\d+).*order_id` != (\d+)/s', $sql, $m ) ) {
			$s = 0; foreach ( $GLOBALS['holds'][ (int) $m[1] ] ?? array() as $r ) { if ( $r[1] != (int) $m[2] ) { $s += $r[0]; } }
			return array( array( (string) $s ) );
		}
		return array();
	}
	/** Hyperdrive_WPDB::query(), reduced to the filter hook and the bridge. */
	public function get_var( $sql ) {
		$r = apply_filters( 'skyphusion_hd_reply', null, $sql );
		if ( is_array( $r ) ) { return $r['rows'][0][0]; }
		$rows = $this->bridge( $sql );
		return $rows[0][0];
	}
	public function write( $sql ) {
		apply_filters( 'skyphusion_hd_reply', null, $sql );
		$GLOBALS['bridge'][] = $sql;
		if ( preg_match( '/^INSERT .*VALUES \((\d+), (\d+), (\d+)\)/', $sql, $m ) ) { $GLOBALS['holds'][ (int) $m[1] ][] = array( (int) $m[2], (int) $m[3] ); }
	}
	public function get_results( $sql, $mode = null ) {
		$this->last_error = '';
		// not through the filter's own path again: a real get_results() goes through query(), and the filter sees it.
		$r = apply_filters( 'skyphusion_hd_reply', null, $sql );
		return is_array( $r ) ? $r['rows'] : $this->bridge( $sql );
	}
}
$GLOBALS['wpdb'] = new Stub_WPDB();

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
	foreach ( $ids as $id ) { $ans[ $id ] = $GLOBALS['wpdb']->get_var( $form( $id, $ex ) ); }
	return $ans;
}

$ids = range( 1, 16 );        // a shop page: 16 stock-managed products
$all_ok = static function ( $ans, $ex ) { foreach ( $ans as $id => $v ) { if ( (string) $v !== truth( $id, $ex ) ) { return false; } } return true; };

// 0. Without the plugin: one statement per product (the baseline this test is red against).
$a = page( 'posts_form', $ids );
$n_before = count( $GLOBALS['bridge'] );
echo "statements for 16 products, no plugin: $n_before\n";

require __DIR__ . '/../php/reserved-stock-batch.php';
$GLOBALS['wpdb'] = new Stub_WPDB();

$a = page( 'posts_form', $ids );
$n = count( $GLOBALS['bridge'] );
echo "statements for 16 products, plugin: $n\n";
ok( 'posts form: 16 products read in ONE statement', 1 === $n );
ok( 'posts form: every answer equals the per-product sum', $all_ok( $a, 0 ) && '3' === $a[3] && '4' === $a[7] && '0' === $a[1] );
$a = page( 'hpos_form', $ids );
ok( 'HPOS form: one statement, same answers', 1 === count( $GLOBALS['bridge'] ) && $all_ok( $a, 0 ) );
$a = page( 'posts_form', $ids, 900 );
ok( 'the excluded order is honored (order 900 out: product 3 is 1, product 7 is 0)', 1 === count( $GLOBALS['bridge'] ) && '1' === $a[3] && '0' === $a[7] && $all_ok( $a, 900 ) );

// A write drops the memo: a hold made in this request is read back.
$GLOBALS['bridge'] = array();
$w = $GLOBALS['wpdb'];
$first = $w->get_var( posts_form( 3, 0 ) );
$w->write( 'INSERT INTO wp_wc_reserved_stock VALUES (3, 5, 902)' );
$after = $w->get_var( posts_form( 3, 0 ) );
ok( 'a write drops the memo: the new hold of 5 is read (3 then 8)', '3' === $first && '8' === $after );

// A statement that is not WooCommerce's exact text goes to the database as before.
$GLOBALS['bridge'] = array();
$other = str_replace( "'wc-pending'", "'wc-pending', 'wc-x'", posts_form( 3, 0 ) );
$GLOBALS['wpdb']->get_var( $other );
ok( 'an altered text is not answered from the memo (it reaches the bridge)', 1 === count( $GLOBALS['bridge'] ) && false !== strpos( $GLOBALS['bridge'][0], "'wc-x'" ) );

// A failed grouped statement: the rest of the request falls back to one statement per product, with right answers.
$w->write( "UPDATE wp_wc_reserved_stock SET expires = expires" ); // drop the memo
$w->fail_batch = true;
$a = page( 'posts_form', range( 1, 5 ) );
ok( 'a failed grouped statement: the grouped try plus one statement per product, answers right', 6 === count( $GLOBALS['bridge'] ) && $all_ok( $a, 0 ) );
$a = page( 'posts_form', range( 1, 5 ) );
ok( 'and it does not try the grouped statement again in that request', 5 === count( $GLOBALS['bridge'] ) );

ok( 'the plugin is wired into the build and the db class', false !== strpos( (string) file_get_contents( __DIR__ . '/../build.sh' ), 'php/reserved-stock-batch.php' ) && false !== strpos( (string) file_get_contents( __DIR__ . '/../php/hyperdrive-db.php' ), "apply_filters( 'skyphusion_hd_reply'" ) );

echo $fail ? "\n$fail FAILED\n" : "\nALL PASS\n";
exit( $fail ? 1 : 0 );
