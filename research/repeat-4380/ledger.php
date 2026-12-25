<?php
// #3827 harness, reused by #4380. The loader pins eight existing products and a fresh run table.
add_action( 'init', function () {
	global $wpdb;
	$op = $_SERVER['HTTP_X_TRIAL_OP'] ?? '';
	if ( ! $op || 'POST' !== $_SERVER['REQUEST_METHOD'] ) return;
	$n = (int) $_SERVER['HTTP_X_TRIAL_ID'];
	$slot = (int) ( $_SERVER['HTTP_X_TRIAL_SLOT'] ?? 0 );
	$posts = $wpdb->posts;
	$ids = array_map( 'intval', explode( ',', get_option( 'trial_targets', '' ) ) );
	$fail = function () { wp_send_json( array( 'error' => 'trial invariant' ), 500 ); };
	if ( count( $ids ) !== 8 || ! isset( $ids[$slot] ) || ! class_exists( 'WC_Product_Simple' ) ) $fail();
	$pid = $ids[$slot];
	$table = 'pf_trial_receipts';
	if ( 'audit' === $op ) {
		$products = array();
		foreach ( $ids as $id ) {
			$p = wc_get_product( $id );
			$products[] = array( $p->get_id(), $p->get_name(), $p->get_description(), $p->get_sku() );
		}
		wp_send_json( array( 'products' => $products, 'version' => WC_VERSION,
			'published' => (int) wp_count_posts('product')->publish,
			'count' => (int) $wpdb->get_var( "SELECT COUNT(*) FROM $posts WHERE post_type='product' AND post_status='publish'" ),
			'orders' => (int) $wpdb->get_var( 'SELECT COUNT(*) FROM wp_wc_orders' ),
			'receipts' => $wpdb->get_results( "SELECT * FROM $table ORDER BY intent", ARRAY_A ),
			'heads' => $wpdb->get_results( "SELECT ID,post_title,post_content FROM $posts WHERE ID IN (" . implode(',', $ids) . ')', ARRAY_A ),
			'cache' => wp_using_ext_object_cache(), 'error' => $wpdb->last_error ) );
	}
	if ( ! in_array( $op, array( 'commit', 'savepoint', 'abort', 'hold' ), true ) || $n < 1 ) $fail();
	$query = function ( $sql ) use ( $wpdb, $fail ) {
		if ( false === $wpdb->query( $sql ) ) {
			$wpdb->query( 'ROLLBACK' );
			$fail();
		}
	};
	// A run of 55 s for the leave load: one receipt in a transaction, then short waits, so no query reaches its time
	// limit. No product row is touched or locked. A run that is ended leaves no receipt.
	if ( 'hold' === $op ) {
		$query( 'START TRANSACTION' );
		$query( "INSERT INTO $table (intent,lane,kind,prior_version) VALUES ($n,$slot,'hold',0)" );
		for ( $i = 0; $i < 11; $i++ ) $query( 'SELECT SLEEP(5)' );
		$query( 'COMMIT' );
		wp_send_json( array( 'intent' => $n, 'kind' => 'hold' ) );
	}
	$query( 'START TRANSACTION' );
	$read = "SELECT post_title FROM $posts WHERE ID=$pid";
	$before = $wpdb->get_var( $read . ( defined('DB_ENGINE') && 'sqlite' === DB_ENGINE ? '' : ' FOR UPDATE' ) );
	if ( ! preg_match( '/^Version[0-9]+$/D', (string) $before ) ) {
		$wpdb->query( 'ROLLBACK' );
		$fail();
	}
	$prior = (int) substr( $before, 7 );
	$old = $wpdb->get_row( "SELECT * FROM $table WHERE intent=$n", ARRAY_A );
	if ( $old ) {
		$query( 'ROLLBACK' );
		if ( (int) $old['lane'] !== $slot || $old['kind'] !== $op ) $fail();
		wp_send_json( array( 'replayed' => true, 'intent' => $n, 'kind' => $op ) );
	}
	// Claim before touching product state. An abort rolls the claim back too.
	$kind = 'abort' === $op ? 'forbidden' : $op;
	$query( "INSERT INTO $table (intent,lane,kind,prior_version) VALUES ($n,$slot,'$kind',$prior)" );
	$query( "UPDATE $posts SET post_title='Version$n' WHERE ID=$pid" );
	if ( 'savepoint' === $op ) {
		$query( 'SAVEPOINT trial' );
		$query( "UPDATE $posts SET post_title='Forbidden' WHERE ID=$pid" );
		$query( 'ROLLBACK TO SAVEPOINT trial' );
	}
	$query( "UPDATE $posts SET post_content='Pair$n' WHERE ID=$pid" );
	$during = $wpdb->get_var( $read );
	if ( $during !== "Version$n" ) {
		$wpdb->query( 'ROLLBACK' );
		$fail();
	}
	$query( 'abort' === $op ? 'ROLLBACK' : 'COMMIT' );
	// A missing post-rollback acknowledgment is unresolved, never assumed successful.
	if ( 'abort' === $op ) $query( "INSERT INTO $table (intent,lane,kind,prior_version) VALUES ($n,$slot,'abort',$prior)" );
	clean_post_cache( $pid );
	wp_send_json( array( 'intent' => $n, 'before' => $before, 'during' => $during,
		'after' => 'abort' === $op ? $before : $during, 'error' => $wpdb->last_error ) );
}, 99 );
