<?php
// Run by driver-last-insert-id.test.mjs (pagefeather#5091): php driver-last-insert-id.php <WP_CONTENT_DIR> <class-wpdb.php>
// The b-dosql chain: class-wpdb.php, wp-content/db.php (D1_WPDB), the driver, D1_PDO. Each statement goes to the
// parent process as an "@call " line, where runtime/index/db-bridge.mjs runs it; the reply is one line on stdin.
error_reporting( E_ALL & ~E_DEPRECATED );
function skyphusion_worker_call( $json ) {
	fwrite( STDOUT, '@call ' . $json . "\n" );
	fflush( STDOUT );
	$line = fgets( STDIN );
	return false === $line ? '' : $line;
}
define( 'WP_CONTENT_DIR', $argv[1] );
define( 'WPINC', 'wp-includes' );
define( 'ABSPATH', $argv[1] . '/' );
define( 'WP_DEBUG', false );
define( 'WP_DEBUG_DISPLAY', false );
function add_filter( ...$a ) { return true; }
function apply_filters( $h, $v, ...$a ) { return $v; }
function has_filter( ...$a ) { return false; }
function do_action( ...$a ) {}
function wp_load_translations_early() {}
function __( $s ) { return $s; }
function is_multisite() { return false; }
function mbstring_binary_safe_encoding( ...$a ) {}
function reset_mbstring_encoding() {}
require $argv[2];
require dirname( __DIR__ ) . '/php/db.php';

global $wpdb;
$wpdb->suppress_errors( true );

function say( $case, ...$values ) {
	fwrite( STDOUT, '@result ' . json_encode( array( $case, $values ) ) . "\n" );
}
function must( $sql ) {
	global $wpdb;
	if ( false === $wpdb->query( $sql ) ) {
		fwrite( STDERR, $wpdb->last_error . ' <- ' . $sql . "\n" );
		exit( 1 );
	}
}
// $wpdb->insert_id after the statement, then SELECT LAST_INSERT_ID(). Null: the statement failed.
function run( $case, $sql ) {
	global $wpdb;
	$ok = false !== $wpdb->query( $sql );
	$id = $wpdb->insert_id;
	$rows = $wpdb->rows_affected;
	$error = $wpdb->last_error;
	$last = $wpdb->get_var( 'SELECT LAST_INSERT_ID()' );
	say( $case, $ok, $id, $last, $ok ? $wpdb->last_error : $error, $rows );
}

// WooCommerce 11.2.3 and 11.4.2, QRLoginRateLimits: the table and the statement.
must( 'CREATE TABLE rate_limits (rate_limit_id bigint(20) unsigned NOT NULL AUTO_INCREMENT, rate_limit_key varchar(200) NOT NULL, rate_limit_expiry bigint(20) unsigned NOT NULL, rate_limit_remaining smallint(10) NOT NULL DEFAULT 0, PRIMARY KEY (rate_limit_id), UNIQUE KEY rate_limit_key (rate_limit_key))' );
function woo( $key, $now ) {
	global $wpdb;
	return $wpdb->prepare(
		'INSERT INTO rate_limits (`rate_limit_key`, `rate_limit_expiry`, `rate_limit_remaining`)
		VALUES (%s, %d, %d)
		ON DUPLICATE KEY UPDATE
			`rate_limit_id` = IF(`rate_limit_expiry` < %d OR `rate_limit_remaining` > 0, LAST_INSERT_ID(`rate_limit_id`), LAST_INSERT_ID(0) + `rate_limit_id`),
			`rate_limit_remaining` = IF(`rate_limit_expiry` < %d, VALUES(`rate_limit_remaining`), IF(`rate_limit_remaining` > 0, `rate_limit_remaining` - 1, 0)),
			`rate_limit_expiry` = IF(`rate_limit_expiry` < %d, VALUES(`rate_limit_expiry`), `rate_limit_expiry`);',
		$key, $now + 60, 2, $now, $now, $now
	);
}
say( 'before', $wpdb->get_var( 'SELECT LAST_INSERT_ID()' ) );
foreach ( array( 1000, 1001, 1002, 1003, 2000 ) as $now ) {
	run( "woo $now", woo( 'k', $now ) );
}
say( 'woo row', $wpdb->get_row( 'SELECT * FROM rate_limits', ARRAY_N ) );

// Another request changes the row between the two statements of a refused attempt.
must( 'UPDATE rate_limits SET rate_limit_remaining = 0' );
say( 'race', 'refill' );
run( 'woo race refill', woo( 'k', 2001 ) );
must( 'UPDATE rate_limits SET rate_limit_remaining = 0' );
say( 'race', 'delete' );
run( 'woo race delete', woo( 'k', 2002 ) );

// An ordinary insert costs no read of the columns that the driver did not do before.
must( 'CREATE TABLE cost (id int NOT NULL AUTO_INCREMENT, v int, PRIMARY KEY (id))' );
say( 'count', 'start' );
must( 'INSERT INTO cost (v) VALUES (1)' );
say( 'count', 'stop' );

// A counter, and a table without AUTO_INCREMENT keeps the value.
must( 'CREATE TABLE seq (k varchar(20) NOT NULL, v int NOT NULL, note varchar(20), PRIMARY KEY (k))' );
must( 'CREATE TABLE p (id int NOT NULL AUTO_INCREMENT, k varchar(20), n int, PRIMARY KEY (id), UNIQUE KEY k (k))' );
run( 'multi', "INSERT INTO p (k, n) VALUES ('a', 1), ('b', 1), ('c', 1)" );
run( 'no auto column', "INSERT INTO seq (k, v) VALUES ('a', 10)" );
run( 'counter', "UPDATE seq SET v = LAST_INSERT_ID(v + 1) WHERE k = 'a'" );
run( 'counter no row', "UPDATE seq SET v = LAST_INSERT_ID(v + 1) WHERE k = 'none'" );
run( 'ignored', "INSERT IGNORE INTO p (k, n) VALUES ('a', 1)" );
run( 'keep', "INSERT INTO p (k, n) VALUES ('b', 1) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), n = 5" );
run( 'keep unchanged', "INSERT INTO p (k, n) VALUES ('b', 1) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), n = 5" );
run( 'keep new', "INSERT INTO p (k, n) VALUES ('d', 1) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), n = 5" );
say( 'id of d', $wpdb->get_var( "SELECT id FROM p WHERE k = 'd'" ) );
run( 'set form', "INSERT INTO p SET k = 'z', n = 2" );
say( 'id of z', $wpdb->get_var( "SELECT id FROM p WHERE k = 'z'" ) );
run( 'replace', "REPLACE INTO p (k, n) VALUES ('z', 3)" );
say( 'id of new z', $wpdb->get_var( "SELECT id FROM p WHERE k = 'z'" ) );
run( 'own id', "INSERT INTO p (id, k, n) VALUES (100, 'y', 1)" );
run( 'plain again', "INSERT INTO p (k, n) VALUES ('x', 1)" );
run( 'plain upsert', "INSERT INTO p (k, n) VALUES ('a', 1) ON DUPLICATE KEY UPDATE n = 9" );
// An upsert that changes nothing (#5066): 0 rows, and LAST_INSERT_ID() keeps its value.
run( 'before noop', "INSERT INTO p (k, n) VALUES ('w', 1)" );
run( 'noop upsert', "INSERT INTO p (k, n) VALUES ('a', 9) ON DUPLICATE KEY UPDATE n = VALUES(n)" );

// Forms that the driver cannot answer: an error, and no change.
foreach ( array(
	'select expr'   => 'SELECT LAST_INSERT_ID(5)',
	'other column'  => "INSERT INTO p (k, n) VALUES ('a', 1) ON DUPLICATE KEY UPDATE n = LAST_INSERT_ID(n)",
	'inside a sum'  => "UPDATE p SET n = 1 + LAST_INSERT_ID(n) WHERE k = 'a'",
	'text column'   => "UPDATE seq SET note = LAST_INSERT_ID(v) WHERE k = 'a'",
	'set twice'     => "UPDATE seq SET v = LAST_INSERT_ID(v + 1), v = 0 WHERE k = 'a'",
	'later read'    => "UPDATE seq SET v = LAST_INSERT_ID(7), note = LAST_INSERT_ID() WHERE k = 'a'",
	'later upsert'  => "INSERT INTO p (k, n) VALUES ('a', 1) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), n = LAST_INSERT_ID()",
	'id twice'      => "INSERT INTO p (k, n) VALUES ('a', 1) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), id = 77",
	'two rows'      => "INSERT INTO p (k, n) VALUES ('a', 1), ('q', 1) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)",
) as $case => $sql ) {
	$ok = false !== $wpdb->query( $sql );
	say( $case, $ok, $wpdb->last_error );
}
say( 'unchanged', $wpdb->get_var( "SELECT n FROM p WHERE k = 'a'" ), $wpdb->get_var( "SELECT v FROM seq WHERE k = 'a'" ) );

must( "INSERT INTO seq (k, v) VALUES ('b', 10)" );
run( 'two counters', 'UPDATE seq SET v = LAST_INSERT_ID(v + 1)' );
// LAST_INSERT_ID() inside the first expression, and in the WHERE, is the value from before.
run( 'before nested', "INSERT INTO p (k, n) VALUES ('m', 1)" );
run( 'nested', "UPDATE seq SET v = LAST_INSERT_ID(LAST_INSERT_ID() + 1) WHERE k = 'a' AND LAST_INSERT_ID() > 0" );
say( 'done' );
