<?php
// Run with native PHP against a disposable unpacked Pagefeather archive.
if ( PHP_SAPI !== 'cli' || $argc !== 3 ) {
	exit( 2 );
}
$root = realpath( $argv[1] );
$database = $argv[2];
if ( ! $root || ! is_file( "$root/wp-load.php" ) || file_exists( $database ) ) {
	exit( 2 );
}

define( 'FQDB', $database );
define( 'WP_HOME', 'https://fixture.azion.run' );
define( 'WP_SITEURL', WP_HOME );
define( 'WP_INSTALLING', true );
define( 'WP_HTTP_BLOCK_EXTERNAL', true );
define( 'SKYPHUSION_HTTP_BRIDGE_OFF', true );

$dropin = "$root/wp-content/plugins/sqlite-database-integration/db.copy";
if ( ! copy( $dropin, "$root/wp-content/db.php" ) ) {
	exit( 1 );
}
require "$root/wp-load.php";
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
$result = wp_install( 'Pagefeather Azion fixture', 'admin', 'admin@example.com', false, '', bin2hex( random_bytes( 32 ) ) );
if ( empty( $result['user_id'] ) || ! is_file( $database ) ) {
	exit( 1 );
}
echo "Seeded disposable SQLite fixture.\n";
