<?php

// Run with native PHP against an empty, disposable MySQL WordPress schema.
if ( PHP_SAPI !== 'cli' ) {
	exit;
}
if ( $argc !== 2 || ! is_file( $argv[1] . '/wp-load.php' ) ) {
	fwrite( STDERR, "Usage: php mysql-fixture-install.php <native-wordpress-dir>\n" );
	exit( 2 );
}

define( 'WP_INSTALLING', true );
require $argv[1] . '/wp-load.php';
require ABSPATH . 'wp-admin/includes/upgrade.php';

if ( $wpdb->prefix !== 'wp_' || ! defined( 'MYSQL_CLIENT_FLAGS' )
	|| ( MYSQL_CLIENT_FLAGS & MYSQLI_CLIENT_SSL_VERIFY_SERVER_CERT ) === 0 ) {
	throw new RuntimeException( 'Use the fixture table prefix and verified MySQL TLS' );
}

$fixture_name = 'Pagefeather Azure fixture';
if ( ! is_blog_installed() ) {
	add_filter( 'pre_wp_mail', '__return_true' );
	wp_install( $fixture_name, 'pfowner', 'fixture@example.invalid', true, '', bin2hex( random_bytes( 24 ) ) );
}
if ( get_option( 'blogname' ) !== $fixture_name ) {
	throw new RuntimeException( 'The database must belong to this disposable fixture' );
}

$engines = $wpdb->get_col(
	"SELECT ENGINE FROM information_schema.tables
	WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('wp_posts', 'wp_postmeta')"
);
if ( $engines !== array( 'InnoDB', 'InnoDB' ) ) {
	throw new RuntimeException( 'The fixture requires InnoDB posts and metadata tables' );
}

$slug = 'fastedge-azure-read-back';
$existing = get_page_by_path( $slug, OBJECT, 'post' );
$post_id = $existing ? $existing->ID : wp_insert_post(
	array(
		'post_title'   => 'FastEdge Azure read-back',
		'post_name'    => $slug,
		'post_status'  => 'publish',
		'post_content' => 'A synthetic WordPress post on the temporary Azure MySQL server.',
	),
	true
);
if ( is_wp_error( $post_id ) || ! $post_id ) {
	throw new RuntimeException( 'Could not prepare the WordPress fixture post' );
}

$key = '_pf_wasi_revision';
if ( ! metadata_exists( 'post', $post_id, $key ) ) {
	add_post_meta( $post_id, $key, bin2hex( random_bytes( 16 ) ), true );
}
$ids = $wpdb->get_col(
	$wpdb->prepare( "SELECT meta_id FROM $wpdb->postmeta WHERE post_id = %d AND meta_key = %s", $post_id, $key )
);
if ( count( $ids ) !== 1 || ! preg_match( '/\A[0-9a-f]{32}\z/', get_post_meta( $post_id, $key, true ) ) ) {
	throw new RuntimeException( 'The fixture needs one revision metadata row' );
}
printf( "%d\t%d\n", $post_id, $ids[0] );
