export const INSTALL = `<?php
// #3798: siteurl can exist after MySQL rejected part of the schema.
// Check the active prefix on both the first install and subsequent retries.
// pagefeather#4514: three texts, one for each case. $new_install is true only for the check after wp_install. A partly
// made database stays partly made, so a second try of a failed first install lands in the installed case, which is
// also the case of a live site: that text never says to leave a database that has data.
function pagefeather_check_install_schema( $new_install = false ) {
	global $wpdb;
	if ( ! ( $wpdb instanceof Hyperdrive_WPDB ) ) { return; }
	$required = $wpdb->tables();
	$found = $wpdb->get_col( 'SHOW TABLES' );
	// A failed query answers an empty list and sets last_error.
	$unread = ! $required || ! is_array( $found ) || ! empty( $wpdb->last_error );
	$missing = $unread ? array() : array_diff( $required, $found );
	// #3804: only fold a mismatch when MySQL confirms case-insensitive names.
	if ( $missing ) {
		$mode = (string) $wpdb->get_var( 'SELECT @@lower_case_table_names' );
		if ( '' === $mode || ! empty( $wpdb->last_error ) ) {
			$unread = true;
		} elseif ( '1' === $mode || '2' === $mode ) {
			$missing = array_diff( array_map( 'strtolower', $missing ), array_map( 'strtolower', $found ) );
		}
	}
	if ( ! $unread && ! $missing ) { return; }
	$text = 'WordPress core tables are incomplete or could not be read. ';
	$fix = 'set HYPERDRIVE_SQL_MODE=ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
	if ( $unread ) {
		$text .= 'The table check failed: check the database connection, then deploy again.';
	} elseif ( $new_install ) {
		$text .= 'A strict sql_mode can be the cause: ' . $fix . ' and install again with a new, empty database.';
	} else {
		$text .= 'Do not delete a database that has data. If this is a first install that failed before, a strict sql_mode can be the cause: ' . $fix . ' and use a new, empty database.';
	}
	// The deploy shows at most 300 characters (deploy/provision/ops.mjs and deploy/install.sh).
	echo json_encode( array( 'installed' => false, 'new_install' => $new_install && ! $unread, 'error' => $text ) );
	exit;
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
pagefeather_check_install_schema( true );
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
