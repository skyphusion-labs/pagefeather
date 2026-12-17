<?php
define( 'DOING_CRON', true );
require '/wordpress/wp-load.php';

$mark = static function ( $phase ) {
	post_message_to_js( wp_json_encode( array( 'bunnyCronPhase' => $phase ) ) );
};
$mark( 'loaded' );
$started = microtime( true );
$actions = 0;
if ( class_exists( 'ActionScheduler' ) ) {
	$store = ActionScheduler::store();
	$runner = ActionScheduler::runner();
	$first_email = static function ( $order ) {
		return "ORDER BY CASE WHEN hook = 'woocommerce_send_queued_transactional_email' THEN 0 ELSE 1 END, scheduled_date_gmt DESC, action_id DESC";
	};
	foreach ( array( true, false ) as $prioritize_email ) {
		if ( microtime( true ) - $started > 10 ) {
			break;
		}
		$mark( 'action-claim' );
		if ( $prioritize_email ) {
			add_filter( 'action_scheduler_claim_actions_order_by', $first_email );
		}
		try {
			$claim = $store->stake_claim( 1 );
		} finally {
			remove_filter( 'action_scheduler_claim_actions_order_by', $first_email );
		}
		try {
			foreach ( $claim->get_actions() as $action_id ) {
				$mark( 'action-run' );
				$runner->process_action( $action_id, 'Pagefeather Bunny tick' );
				++$actions;
				wp_cache_flush_runtime();
			}
		} finally {
			$mark( 'action-release' );
			$store->release_claim( $claim );
		}
	}
}

$events_run = 0;
$event_limit = defined( 'PAGEFEATHER_CRON_MAX_EVENTS' ) ? max( 1, min( 4, (int) PAGEFEATHER_CRON_MAX_EVENTS ) ) : 1;
foreach ( wp_get_ready_cron_jobs() as $timestamp => $hooks ) {
	foreach ( $hooks as $hook => $events ) {
		if ( 'action_scheduler_run_queue' === $hook ) {
			continue;
		}
		foreach ( $events as $event ) {
			if ( $events_run >= $event_limit || microtime( true ) - $started > 10 ) {
				break 3;
			}
			$mark( 'wp-event' );
			if ( ! empty( $event['schedule'] ) && true !== wp_reschedule_event( $timestamp, $event['schedule'], $hook, $event['args'], true ) ) {
				exit( 1 );
			}
			if ( true !== wp_unschedule_event( $timestamp, $hook, $event['args'], true ) ) {
				exit( 1 );
			}
			do_action_ref_array( $hook, $event['args'] );
			++$events_run;
		}
	}
}

echo "\nPAGEFEATHER_CRON:{$events_run}:{$actions}\n";
