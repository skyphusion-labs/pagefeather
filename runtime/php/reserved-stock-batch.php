<?php
/**
 * Plugin Name: Reserved stock in one query per request (approach A, skyphusion-labs/pagefeather#1825)
 * Description: WooCommerce's Store API quantity limits ask ReserveStock::get_reserved_stock() once per product, and a shop or
 *   archive page prints about 16 products: 16 `SELECT COALESCE( SUM( stock_quantity ), 0 ) FROM wc_reserved_stock ...` round
 *   trips of 10 to 15 ms each, one per stock-managed product. A local trace of WooCommerce 11.2.1 on a shop page (24 products,
 *   12 shown, half stock-managed) shows 9 of 94 statements, the largest repeated group left once options are cached. The
 *   statement has no core hook that can skip it (woocommerce_query_for_reserved_stock only rewrites the text), so
 *   Hyperdrive_WPDB offers the `skyphusion_hd_reply` filter and this plugin answers WooCommerce's exact per-product statement
 *   from ONE grouped statement for every product, run on the first one.
 * Exactness: only WooCommerce's own text (the posts form or the HPOS form, with its exact join and where) is answered; any
 *   other text goes to the database as before. The grouped statement has the same join, status, expiry and order exclusion as
 *   the per-product one, so a product's answer is the same sum (0 when it has no live hold). The memo is dropped at every
 *   statement that is not a read (a write, START TRANSACTION, COMMIT), so a request that reserves or releases stock reads its
 *   own change. A failed grouped statement sends the rest of the request back to one statement per product.
 */

if ( ! defined( 'PAGEFEATHER_HYPERDRIVE' ) || ! empty( $GLOBALS['skyphusion_reserved_stock_batch_loaded'] ) ) {
	return;
}
$GLOBALS['skyphusion_reserved_stock_batch_loaded'] = true;

/** The parts of WooCommerce's per-product statement, or null when the text is not exactly that. */
function skyphusion_reserved_stock_parts( $sql ) {
	$q = trim( preg_replace( '/\s+/', ' ', (string) $sql ) );
	$re = '/^SELECT COALESCE\( SUM\( stock_table\.`stock_quantity` \), 0 \) FROM ([A-Za-z0-9_]+) stock_table LEFT JOIN ([A-Za-z0-9_]+) (posts|orders) ON stock_table\.`order_id` = (?:posts\.ID|orders\.id) WHERE (?:posts\.post_status|orders\.status) IN \( \'wc-checkout-draft\', \'(wc-pending|pending)\' \) AND stock_table\.`expires` > NOW\(\) AND stock_table\.`product_id` = (\d+) AND stock_table\.`order_id` != (\d+)$/';
	if ( ! preg_match( $re, $q, $m ) ) {
		return null;
	}
	$posts = 'posts' === $m[3];
	if ( $posts !== ( false !== strpos( $q, 'posts.ID' ) ) ) {
		return null; // the join alias and its condition must agree.
	}
	return array(
		'table'   => $m[1],
		'join'    => $m[2] . ' ' . $m[3] . ' ON stock_table.`order_id` = ' . ( $posts ? 'posts.ID' : 'orders.id' ),
		'where'   => ( $posts ? 'posts.post_status' : 'orders.status' ) . " IN ( 'wc-checkout-draft', '" . $m[4] . "' )",
		'product' => (int) $m[5],
		'exclude' => (int) $m[6],
	);
}

add_filter(
	'skyphusion_hd_reply',
	static function ( $reply, $sql ) {
		static $memo = array();
		static $busy = false;
		static $dead = false;
		if ( null !== $reply || $busy ) {
			return $reply;
		}
		if ( ! preg_match( '/^\s*\(?\s*(SELECT|SHOW|DESCRIBE|EXPLAIN)\b/i', (string) $sql ) ) {
			$memo = array(); // a write or a transaction edge: what was read may have changed.
			return $reply;
		}
		if ( $dead ) {
			return $reply;
		}
		$p = skyphusion_reserved_stock_parts( $sql );
		if ( null === $p ) {
			return $reply;
		}
		global $wpdb;
		$key = $p['table'] . '|' . $p['join'] . '|' . $p['where'] . '|' . $p['exclude'];
		if ( ! isset( $memo[ $key ] ) ) {
			$busy = true;
			try {
				$rows = $wpdb->get_results(
					'SELECT stock_table.`product_id`, COALESCE( SUM( stock_table.`stock_quantity` ), 0 ) FROM ' . $p['table'] . ' stock_table LEFT JOIN ' . $p['join'] .
					' WHERE ' . $p['where'] . ' AND stock_table.`expires` > NOW() AND stock_table.`order_id` != ' . $p['exclude'] . ' GROUP BY stock_table.`product_id`',
					ARRAY_N
				);
			} finally {
				$busy = false;
			}
			if ( ! is_array( $rows ) || '' !== (string) $wpdb->last_error ) {
				$dead = true; // one statement per product, as before, for the rest of the request.
				return $reply;
			}
			$sums = array();
			foreach ( $rows as $r ) {
				$sums[ (int) $r[0] ] = (string) $r[1];
			}
			$memo[ $key ] = $sums;
		}
		$sum = isset( $memo[ $key ][ $p['product'] ] ) ? $memo[ $key ][ $p['product'] ] : '0';
		return array( 'ok' => true, 'columns' => array( 'COALESCE( SUM( stock_table.`stock_quantity` ), 0 )' ), 'rows' => array( array( $sum ) ) );
	},
	10,
	2
);
