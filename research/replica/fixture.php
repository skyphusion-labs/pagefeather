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
	$title = function () use ( $wpdb, $posts ) {
		return $wpdb->get_var( "SELECT post_title FROM $posts WHERE ID=1" );
	};
	$before = $title();
	$wpdb->query( 'START TRANSACTION' );
	$marker = 'Version' . $n;
	if ( 'insert' === $op ) {
		$id = wp_insert_post( array( 'post_title' => 'Extra' . $n, 'post_content' => 'Sample', 'post_status' => 'publish' ) );
	} elseif ( 'delete' === $op ) {
		wp_delete_post( $n, true );
	} else {
		$wpdb->update( $posts, array( 'post_title' => $marker ), array( 'ID' => 1 ) );
		if ( 'savepoint' === $op ) {
			$wpdb->query( 'SAVEPOINT trial' );
			$wpdb->update( $posts, array( 'post_title' => 'Forbidden' ), array( 'ID' => 1 ) );
			$wpdb->query( 'ROLLBACK TO SAVEPOINT trial' );
		}
		$wpdb->update( $posts, array( 'post_content' => 'Pair' . $n ), array( 'ID' => 1 ) );
	}
	$during = $title();
	$wpdb->query( 'abort' === $op ? 'ROLLBACK' : 'COMMIT' );
	wp_send_json( array( 'before' => $before, 'during' => $during, 'after' => $title(), 'id' => $id ?? null, 'error' => $wpdb->last_error ) );
}, 99 );
