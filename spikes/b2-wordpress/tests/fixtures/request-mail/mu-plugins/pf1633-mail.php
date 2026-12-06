<?php
/**
 * Plugin Name: #1633 test fixture: a request that calls wp_mail and then does one more write (TEST BUILDS ONLY)
 * Imported only by tests/request-mail-e2e.sh; never part of a site build. With the spike token:
 *   ?pf1633=mail&tag=T   wp_mail to the site's test recipient, then one option write named pf1633_after_T (the statement the
 *                        stall seam waits on, so the request can be held AFTER its mail was queued), then answers json.
 *   ?pf1633=ping         answers json at once (a request that queues behind a stalled run).
 */
add_action(
	'init',
	static function () {
		if ( ! isset( $_GET['pf1633'] ) ) {
			return;
		}
		$token = getenv( 'SPIKE_TOKEN' ) ?: ( defined( 'SPIKE_TOKEN' ) ? SPIKE_TOKEN : '' );
		$given = isset( $_SERVER['HTTP_X_SPIKE_TOKEN'] ) ? (string) $_SERVER['HTTP_X_SPIKE_TOKEN'] : '';
		if ( '' === $given || ( '' !== $token && ! hash_equals( $token, $given ) ) ) {
			return;
		}
		if ( 'mail' === $_GET['pf1633'] ) {
			$tag = preg_replace( '/[^a-z0-9]/', '', strtolower( isset( $_GET['tag'] ) ? (string) $_GET['tag'] : 'x' ) );
			wp_mail( 'pf1633-test@skyphusion.org', 'pf1633 ' . $tag, 'body' );
			update_option( 'pf1633_after_' . $tag, '1', false );
			wp_send_json( array( 'mailed' => $tag ) );
		}
		wp_send_json( array( 'ok' => 1 ) );
	}
);
