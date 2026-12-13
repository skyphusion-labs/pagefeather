<?php
// Match the existing bounded WP-Cron leg. Action Scheduler has its own runner.
define( 'DOING_CRON', true );
require '/wordpress/wp-load.php';

foreach ( wp_get_ready_cron_jobs() as $timestamp => $hooks ) {
	foreach ( $hooks as $hook => $events ) {
		if ( 'action_scheduler_run_queue' === $hook ) {
			continue;
		}
		foreach ( $events as $event ) {
			if ( ! empty( $event['schedule'] ) && true !== wp_reschedule_event( $timestamp, $event['schedule'], $hook, $event['args'], true ) ) {
				exit( 1 );
			}
			if ( true !== wp_unschedule_event( $timestamp, $hook, $event['args'], true ) ) {
				exit( 1 );
			}
			do_action_ref_array( $hook, $event['args'] );
			echo "\nPAGEFEATHER_CRON:1\n";
			return;
		}
	}
}

echo "\nPAGEFEATHER_CRON:0\n";
