<?php
/**
 * Staging-only probes for the scheduled WordPress event, mail and object cache.
 */

add_action( 'pf_azion_staging_event', static function ( $marker ) {
	if ( ! is_string( $marker ) || ! preg_match( '/\A[a-f0-9]{24}\z/', $marker ) ) {
		return;
	}
	$key = 'pf_azion_staging_' . $marker;
	$result = get_option( $key );
	if ( ! is_array( $result ) || ! empty( $result['ran'] ) ) {
		return;
	}
	$result['ran'] = true;
	$result['mail'] = wp_mail( 'staging@example.invalid', 'Pagefeather staging ' . $marker, $marker );
	update_option( $key, $result, false );
} );

if ( defined( 'DOING_CRON' ) && DOING_CRON ) {
	add_filter( 'pre_unschedule_event', static function ( $pre, $timestamp, $hook ) {
		post_message_to_js( wp_json_encode( array( 'cronHook' => $hook ) ) );
		return $pre;
	}, 10, 3 );
}

function pf_azion_ops_fixture( $marker, $create ) {
	$key = 'pf_azion_staging_' . $marker;
	if ( $create && false === get_option( $key ) ) {
		$scheduled = wp_schedule_single_event( time() + 5, 'pf_azion_staging_event', array( $marker ), true );
		if ( true !== $scheduled ) {
			return array( 'scheduled' => false );
		}
		add_option( $key, array( 'scheduled' => true ), '', false );
	}
	$cache = $GLOBALS['wp_object_cache'];
	$cache->set_group_salt( 'theme_json', md5( $key ) );
	if ( $create ) {
		wp_cache_set( $key, $marker, 'theme_json', 240 );
	}
	$result = get_option( $key, array() );
	$result['cache'] = wp_cache_get( $key, 'theme_json' ) === $marker;
	return $result;
}
