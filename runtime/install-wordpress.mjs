export const INSTALL = `<?php
// #3798: siteurl can exist after MySQL rejected part of the schema.
// Check the active prefix on both the first install and subsequent retries.
function pagefeather_check_install_schema() {
	global $wpdb;
	if ( ! ( $wpdb instanceof Hyperdrive_WPDB ) ) { return; }
	$required = $wpdb->tables();
	$found = $wpdb->get_col( 'SHOW TABLES' );
	// #3804: only fold a mismatch when MySQL confirms case-insensitive names.
	$missing = $required && is_array( $found ) ? array_diff( $required, $found ) : null;
	if ( $missing ) {
		$mode = (string) $wpdb->get_var( 'SELECT @@lower_case_table_names' );
		if ( '1' === $mode || '2' === $mode ) {
			$missing = array_diff( array_map( 'strtolower', $missing ), array_map( 'strtolower', $found ) );
		}
	}
	if ( array() !== $missing ) {
		// pagefeather#4514: the deploy shows at most 200 characters of this text (cleanInstallError in deploy/provision/ops.mjs).
		// A partly made database stays partly made: a second install answers 'already' and fails here again.
		echo json_encode( array( 'installed' => false, 'error' => 'WordPress core tables are incomplete or could not be read. A strict sql_mode can be the cause: set HYPERDRIVE_SQL_MODE=ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION; use a new database.' ) );
		exit;
	}
}

define( 'WP_INSTALLING', true );
require '/wordpress/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
if ( is_blog_installed() ) {
	pagefeather_check_install_schema();
	echo json_encode( array( 'installed' => 'already' ) );
	exit;
}
$pw = trim( (string) @file_get_contents( '/tmp/admin-password' ) );
@unlink( '/tmp/admin-password' );
if ( strlen( $pw ) < 12 ) { echo json_encode( array( 'installed' => false, 'error' => 'admin password missing or shorter than 12' ) ); exit; }
$admin_email = trim( (string) @file_get_contents( '/tmp/admin-email' ) );
@unlink( '/tmp/admin-email' );
// A test deploy keeps the placeholder admin@example.com, which the mail layer now
// drops as undeliverable so its New Order mail never bounces (#198); a real deploy
// sets ADMIN_EMAIL / x-admin-email to a deliverable address.
if ( $admin_email === '' || ! is_email( $admin_email ) ) { $admin_email = 'admin@example.com'; }
// #1098: the chosen title (SITE_TITLE, else the site name, else the hostname).
// An empty file is a refused install, never a product name. An already
// installed site returned above, so this does not change a title the owner set.
$title = trim( (string) @file_get_contents( '/tmp/site-title' ) );
@unlink( '/tmp/site-title' );
if ( $title === '' ) { echo json_encode( array( 'installed' => false, 'error' => 'site title missing' ) ); exit; }
$r = wp_install( $title, 'admin', $admin_email, false, '', $pw );
pagefeather_check_install_schema();
$tz = trim( (string) @file_get_contents( '/tmp/site-timezone' ) );
@unlink( '/tmp/site-timezone' );
if ( $tz === '' || ! in_array( $tz, timezone_identifiers_list(), true ) ) {
	$tz = 'America/Detroit';
}
update_option( 'timezone_string', $tz );
// pagefeather#4032: wp_install keeps the password of an admin user that already exists. Say if this request's password is the stored one.
$user = get_userdata( $r['user_id'] );
$password_set = $user && wp_check_password( $pw, $user->user_pass, $user->ID );
echo json_encode( array( 'installed' => true, 'password_set' => $password_set, 'user_id' => $r['user_id'], 'title' => $title, 'timezone_string' => get_option( 'timezone_string' ) ) );
`;
