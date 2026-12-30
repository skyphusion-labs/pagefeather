<?php
/**
 * Plugin Name: Reserved stock in one query per request (approach A, skyphusion-labs/pagefeather#1825)
 * Description: WooCommerce's Store API quantity limits ask ReserveStock::get_reserved_stock() once per product, and a shop or
 *   archive page prints about 16 products: 16 `SELECT COALESCE( SUM( stock_quantity ), 0 ) FROM wc_reserved_stock ...` round
 *   trips of 10 to 15 ms each, one per stock-managed product. A local trace of WooCommerce 11.2.1 on a shop page (24 products,
 *   12 shown, half stock-managed) shows 9 of 94 statements, the largest repeated group left once options are cached. The
 *   statement has no core hook that can skip it (woocommerce_query_for_reserved_stock only rewrites the text), so
 *   Hyperdrive_WPDB calls skyphusion_reserved_stock_reply() for a SELECT, and this file answers WooCommerce's exact
 *   per-product statement from ONE grouped statement for every product, run on the first one.
 * Exactness: only WooCommerce's own text (the posts form or the HPOS form, with its join and status condition) is answered;
 *   any other text goes to the database as before. That includes the text with the own-holds exclusion that
 *   woocommerce_own_stock_hold_exclusion_threshold_minutes turns on (off by default): it is for one shopper and one product.
 *   The status condition is not fixed here. WooCommerce 11.4.2 counts six order statuses and a filter,
 *   woocommerce_reserved_stock_order_statuses, can change them, so the condition goes into the grouped statement as
 *   WooCommerce wrote it. The grouped statement has the same join, status, expiry and order exclusion as
 *   the per-product one, so a product's answer is the same sum (0 when it has no live hold). The grouped statement goes
 *   straight to the bridge: it leaves no wpdb state (last_result, last_query) and prints no database error. A failed one
 *   sends the rest of the request back to one statement per product.
 * The memo is dropped by skyphusion_reserved_stock_note(), which skyphusion_hd_call() runs for EVERY statement from every door
 *   (wpdb::query, the userland mysqli, the DDL path): a write, START TRANSACTION, COMMIT, ROLLBACK, CALL, SET read as a drop.
 * Limits (ernst, #2589): a concurrent request that reserves or releases stock is not seen until THIS request makes a write.
 *   Before this change the window was one statement; now it is the rest of the request, and `expires > NOW()` is fixed at
 *   the first read. A hold that expires in that window reads as still held (the safe side); a new hold by another shopper
 *   reads as free until WooCommerce's atomic INSERT ... SELECT refuses it (it is the guard, and it is never answered here).
 *   The memo feeds display and pre-checks only.
 */

if ( ! defined( 'PAGEFEATHER_HYPERDRIVE' ) || function_exists( 'skyphusion_reserved_stock_reply' ) ) {
	return;
}

/** The request's memo, dead flag and statement-in-flight flag, one array by reference. */
function &skyphusion_reserved_stock_state() {
	static $state = array( 'memo' => array(), 'dead' => false, 'busy' => false );
	return $state;
}

/** Every statement from every door: anything that is not a read drops the memo. */
function skyphusion_reserved_stock_note( $sql ) {
	if ( ! preg_match( '/^\s*\(?\s*(SELECT|SHOW|DESCRIBE|EXPLAIN)\b/i', (string) $sql ) ) {
		$st         = &skyphusion_reserved_stock_state();
		$st['memo'] = array();
	}
}

/** The parts of WooCommerce's per-product statement, or null when the text is not exactly that. */
function skyphusion_reserved_stock_parts( $sql ) {
	$q  = trim( preg_replace( '/\s+/', ' ', (string) $sql ) );
	$re = '/^SELECT COALESCE\( SUM\( stock_table\.`stock_quantity` \), 0 \) FROM ([A-Za-z0-9_]+) stock_table LEFT JOIN ([A-Za-z0-9_]+) (posts|orders) ON stock_table\.`order_id` = (?:posts\.ID|orders\.id) WHERE (\( (?:posts\.post_status|orders\.status) IN \( \'[\w-]+\'(?:, \'[\w-]+\')* \) OR (?:posts\.post_status|orders\.status) IN \( \'[\w-]+\'(?:, \'[\w-]+\')* \) \)|(?:posts\.post_status|orders\.status) IN \( \'[\w-]+\'(?:, \'[\w-]+\')* \)) AND stock_table\.`expires` > NOW\(\) AND stock_table\.`product_id` = (\d{1,18}) AND stock_table\.`order_id` != (\d{1,18})$/';
	if ( ! preg_match( $re, $q, $m ) ) {
		return null;
	}
	if ( ( 'posts' === $m[3] ) !== ( false !== strpos( $q, 'posts.ID' ) ) ) {
		return null; // the join alias and its condition must agree.
	}
	return array(
		'table'   => $m[1],
		'join'    => $m[2] . ' ' . $m[3] . ' ON stock_table.`order_id` = ' . ( 'posts' === $m[3] ? 'posts.ID' : 'orders.id' ),
		'where'   => $m[4],
		'product' => (int) $m[5],
		'exclude' => (int) $m[6],
	);
}

/** A bridge cell as text: a binary-charset column comes as { $b: base64 }. */
function skyphusion_reserved_stock_cell( $v ) {
	return ( is_array( $v ) && isset( $v['$b'] ) ) ? (string) base64_decode( $v['$b'] ) : (string) $v;
}

/** The bridge-shaped reply for WooCommerce's per-product statement, or null (the statement goes to the database). */
function skyphusion_reserved_stock_reply( $sql ) {
	$st = &skyphusion_reserved_stock_state();
	if ( $st['busy'] || $st['dead'] ) {
		return null;
	}
	$p = skyphusion_reserved_stock_parts( $sql );
	if ( null === $p ) {
		return null;
	}
	$key = $p['table'] . '|' . $p['join'] . '|' . $p['where'] . '|' . $p['exclude'];
	if ( ! isset( $st['memo'][ $key ] ) ) {
		$st['busy'] = true;
		try {
			$r = skyphusion_hd_run(
				'SELECT stock_table.`product_id`, COALESCE( SUM( stock_table.`stock_quantity` ), 0 ) FROM ' . $p['table'] . ' stock_table LEFT JOIN ' . $p['join'] .
				' WHERE ' . $p['where'] . ' AND stock_table.`expires` > NOW() AND stock_table.`order_id` != ' . $p['exclude'] . ' GROUP BY stock_table.`product_id`'
			);
		} finally {
			$st['busy'] = false;
		}
		if ( empty( $r['ok'] ) || ! isset( $r['rows'] ) || ! is_array( $r['rows'] ) ) {
			$st['dead'] = true; // one statement per product, as before, for the rest of the request.
			return null;
		}
		$sums = array();
		foreach ( $r['rows'] as $row ) {
			$sums[ (int) skyphusion_reserved_stock_cell( $row[0] ) ] = skyphusion_reserved_stock_cell( $row[1] );
		}
		$st['memo'][ $key ] = $sums;
	}
	$sum = isset( $st['memo'][ $key ][ $p['product'] ] ) ? $st['memo'][ $key ][ $p['product'] ] : '0';
	return array( 'ok' => true, 'columns' => array( 'COALESCE( SUM( stock_table.`stock_quantity` ), 0 )' ), 'rows' => array( array( $sum ) ) );
}
