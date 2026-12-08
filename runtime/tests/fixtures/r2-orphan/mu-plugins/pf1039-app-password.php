<?php
/**
 * Plugin Name: #1039 test fixture: an admin application password (TEST BUILDS ONLY)
 * Imported only by tests/frame-r2-orphan-e2e.sh; never part of a site build. Local http has no TLS, so application
 * passwords are allowed here (test builds only). GET /?pf1039=app-password with the spike token makes one for the
 * admin and answers {"user":..., "password":...}. ?pf1039=activate-hello and ?pf1039=deactivate-hello switch Hello Dolly
 * with activate_plugin and deactivate_plugins, as wp-admin's Plugins screen does.
 */
add_filter( 'wp_is_application_passwords_available', '__return_true' );
add_action(
	'init',
	static function () {
		if ( ! isset( $_GET['pf1039'] ) ) {
			return;
		}
		// #1650: the Worker no longer passes the token to PHP; it sets this header only when it verified the token, and removes
		// any client-sent copy first (token-headers.mjs).
		if ( ! isset( $_SERVER['HTTP_X_PF_OPERATOR_VERIFIED'] ) || '1' !== $_SERVER['HTTP_X_PF_OPERATOR_VERIFIED'] ) {
			return;
		}
		if ( 'activate-hello' === $_GET['pf1039'] || 'deactivate-hello' === $_GET['pf1039'] ) {
			require_once ABSPATH . 'wp-admin/includes/plugin.php';
			$r = 'activate-hello' === $_GET['pf1039'] ? activate_plugin( 'hello.php' ) : deactivate_plugins( 'hello.php' );
			wp_send_json( array( 'active' => is_plugin_active( 'hello.php' ), 'error' => is_wp_error( $r ) ? $r->get_error_message() : null ) );
		}
		if ( 'app-password' !== $_GET['pf1039'] ) {
			return;
		}
		$user = get_user_by( 'login', 'admin' );
		$made = WP_Application_Passwords::create_new_application_password( $user->ID, array( 'name' => 'pf1039-' . wp_generate_password( 6, false ) ) );
		wp_send_json( array( 'user' => 'admin', 'password' => is_wp_error( $made ) ? null : $made[0] ) );
	}
);
