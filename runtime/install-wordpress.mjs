export const INSTALL = `<?php
define( 'WP_INSTALLING', true );
require '/wordpress/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
if ( is_blog_installed() ) { echo json_encode( array( 'installed' => 'already' ) ); exit; }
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
$tz = trim( (string) @file_get_contents( '/tmp/site-timezone' ) );
@unlink( '/tmp/site-timezone' );
if ( $tz === '' || ! in_array( $tz, timezone_identifiers_list(), true ) ) {
	$tz = 'America/Detroit';
}
update_option( 'timezone_string', $tz );
echo json_encode( array( 'installed' => true, 'user_id' => $r['user_id'], 'title' => $title, 'timezone_string' => get_option( 'timezone_string' ) ) );
`;
