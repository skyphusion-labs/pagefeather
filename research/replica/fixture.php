<?php
// Synthetic posts and paired rows for the private test Worker only.
add_action( 'init', function () {
	global $wpdb;
	if ( '/wp-json/wp/v2/posts' === $_SERVER['REQUEST_URI'] ) {
		$count = (int) get_option( 'trial_write_count', 0 ) + 1;
		update_option( 'trial_write_count', $count );
		wp_send_json( array( 'count' => $count ) );
	}
	$op = $_SERVER['HTTP_X_TRIAL_OP'] ?? '';
	if ( ! $op || 'POST' !== $_SERVER['REQUEST_METHOD'] ) return;
	$n = (int) $_SERVER['HTTP_X_TRIAL_ID'];
	if ( 'catalog' === $op ) {
		if ( ! class_exists( 'WC_Product_Simple' ) ) wp_send_json( array( 'active' => false ) );
		for ( $i = 1; $i <= 4; ++$i ) {
			$number = $n * 4 + $i;
			$sku = 'WC-TRIAL-' . $number;
			if ( wc_get_product_id_by_sku( $sku ) ) continue;
			$item = new WC_Product_Simple();
			$item->set_name( 'Sample ' . $number );
			$item->set_sku( $sku );
			$item->set_regular_price( (string) ( 10 + $number ) );
			$item->set_description( 'Sample product ' . $number );
			$item->set_manage_stock( true );
			$item->set_stock_quantity( 75 );
			$item->set_status( 'publish' );
			$item->save();
		}
		// Warm the durable attribute transient after import, including on a hot primary.
		wp_cache_delete( WC_Cache_Helper::get_cache_prefix( 'woocommerce-attributes' ) . 'attributes', 'woocommerce-attributes' );
		wc_get_attribute_taxonomies();
		$ids = array();
		for ( $i = 1; $i <= 9; ++$i ) $ids[] = (int) wc_get_product_id_by_sku( 'WC-TRIAL-' . $i );
		update_option( 'trial_ids', $ids );
		$pid = $ids[0];
		if ( 0 === $n ) {
			update_option( 'woocommerce_coming_soon', 'no' );
			update_option( 'woocommerce_cod_settings', array( 'enabled' => 'yes', 'enable_for_virtual' => 'yes' ) );
		}
		update_option( 'trial_product', $pid );
		wp_send_json( array( 'active' => true, 'wc' => WC_VERSION, 'ids' => $ids, 'id' => $pid, 'count' => (int) $wpdb->get_var( "SELECT COUNT(*) FROM $wpdb->posts WHERE post_type='product' AND post_status='publish'" ) ) );
	}
	// Force an over-budget image, then recover. The payload is fixed, never client input.
	if ( 'inflate' === $op || 'shrink' === $op ) {
		for ( $i = 0; $i < 16; ++$i ) {
			$name = 'replica_budget_' . $i;
			if ( 'inflate' === $op ) {
				update_option( $name, str_repeat( 'a', 100000 ), false );
			} else {
				delete_option( $name );
			}
		}
		$rows = $wpdb->get_var( "SELECT COUNT(*) FROM $wpdb->options WHERE option_name LIKE 'replica_budget_%'" );
		wp_send_json( array( 'rows' => (int) $rows, 'error' => $wpdb->last_error ) );
	}
	$posts = $wpdb->posts;
	$ids = get_option( 'trial_ids', array() );
	if ( 'audit' === $op ) {
		$item = wc_get_product( $ids[8] );
		$order = $n ? wc_get_order( $n ) : false;
		wp_send_json( array( 'stock' => $item->get_stock_quantity(), 'total' => $order ? $order->get_total() : null,
			'state' => $order ? $order->get_status() : null, 'items' => $order ? $order->get_item_count() : 0 ) );
	}
	$slot = (int) ( $_SERVER['HTTP_X_TRIAL_SLOT'] ?? 0 );
	$target = (int) ( $ids[ $slot ] ?? get_option( 'trial_product', 1 ) );
	$title = function () use ( $wpdb, $posts, $target ) {
		return $wpdb->get_var( "SELECT post_title FROM $posts WHERE ID=$target" );
	};
	$before = $title();
	$wpdb->query( 'START TRANSACTION' );
	$marker = 'Version' . $n;
	if ( 'insert' === $op ) {
		$id = wp_insert_post( array( 'post_title' => 'Extra' . $n, 'post_content' => 'Sample', 'post_status' => 'publish' ) );
	} elseif ( 'delete' === $op ) {
		wp_delete_post( $n, true );
	} else {
		$wpdb->update( $posts, array( 'post_title' => $marker ), array( 'ID' => $target ) );
		if ( 'savepoint' === $op ) {
			$wpdb->query( 'SAVEPOINT trial' );
			$wpdb->update( $posts, array( 'post_title' => 'Forbidden' ), array( 'ID' => $target ) );
			$wpdb->query( 'ROLLBACK TO SAVEPOINT trial' );
		}
		$wpdb->update( $posts, array( 'post_content' => 'Pair' . $n ), array( 'ID' => $target ) );
	}
	$during = $title();
	$wpdb->query( 'abort' === $op ? 'ROLLBACK' : 'COMMIT' );
	if ( $target > 1 ) clean_post_cache( $target );
	wp_send_json( array( 'before' => $before, 'during' => $during, 'after' => $title(), 'trans' => (int) $wpdb->get_var( "SELECT COUNT(*) FROM $wpdb->options WHERE option_name='_transient_wc_attribute_taxonomies'" ), 'id' => $id ?? null, 'error' => $wpdb->last_error ) );
}, 99 );
