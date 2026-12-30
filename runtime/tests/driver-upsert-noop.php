<?php
// Run by driver-upsert-noop.test.mjs (pagefeather#5066): php driver-upsert-noop.php <WP_CONTENT_DIR> <class-wpdb.php>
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
// The rows and the insert id that the caller of $wpdb reads.
function run( $case, $sql ) {
	global $wpdb;
	$rows = $wpdb->query( $sql );
	say( $case, $rows, $wpdb->insert_id, $wpdb->last_error );
}
function must( $sql ) {
	global $wpdb;
	if ( false === $wpdb->query( $sql ) ) {
		fwrite( STDERR, $wpdb->last_error . "\n" );
		exit( 1 );
	}
}

// Action Scheduler 4.2.0: the columns of its actions table that the unique insert reads and writes.
must( "CREATE TABLE actions (action_id bigint(20) unsigned NOT NULL auto_increment, hook varchar(191) NOT NULL, status varchar(20) NOT NULL, group_id bigint(20) unsigned NOT NULL default '0', args varchar(191), unique_key varchar(191) DEFAULT NULL, PRIMARY KEY (action_id), UNIQUE KEY unique_key (unique_key))" );
must( "CREATE TABLE logs (log_id bigint(20) unsigned NOT NULL auto_increment, message varchar(191), PRIMARY KEY (log_id))" );

// ActionScheduler_DBStore::build_insert_sql() for a unique action.
function unique_insert( $hook, $key ) {
	global $wpdb;
	return $wpdb->prepare(
		"
INSERT INTO actions ( `hook`, `status`, `group_id`, `args`, `unique_key` )
SELECT %s, %s, %d, %s, %s FROM DUAL
WHERE ( SELECT action_id FROM actions
WHERE status IN ( %s, %s )
AND hook = %s
AND `group_id` = %d
AND args = %s
 LIMIT 1 ) IS NULL
ON DUPLICATE KEY UPDATE `unique_key` = VALUES(`unique_key`)",
		$hook, 'pending', 1, '[]', $key, 'pending', 'in-progress', $hook, 1, '[]'
	);
}
// An insert of its own before each case, so a stale insert id shows.
function other() {
	global $wpdb;
	$wpdb->query( "INSERT INTO logs (message) VALUES ('x')" );
}

for ( $i = 0; $i < 6; $i++ ) { other(); }
run( 'first', unique_insert( 'h', 'k' ) );
other();
run( 'pending duplicate', unique_insert( 'h', 'k' ) );
must( "UPDATE actions SET status = 'complete'" );
other();
run( 'finished with key', unique_insert( 'h', 'k' ) );
say( 'rows after finished with key', $wpdb->get_var( 'SELECT COUNT(*) FROM actions' ) );
must( "UPDATE actions SET unique_key = NULL WHERE unique_key = 'k' AND status IN ('complete', 'failed', 'canceled')" );
other();
run( 'finished without key', unique_insert( 'h', 'k' ) );
say( 'id of the new row', $wpdb->get_var( "SELECT action_id FROM actions WHERE unique_key = 'k'" ) );

// Other upserts.
must( "CREATE TABLE opts (option_id bigint(20) unsigned NOT NULL auto_increment, name varchar(191) NOT NULL, val longtext, hits int NOT NULL default 0, PRIMARY KEY (option_id), UNIQUE KEY name (name))" );
$up = "INSERT INTO opts (name, val) VALUES ('a', '%s') ON DUPLICATE KEY UPDATE name = VALUES(name), val = VALUES(val)";
run( 'option new', sprintf( $up, 'one' ) );
other();
run( 'option same', sprintf( $up, 'one' ) );
run( 'option case only', sprintf( $up, 'ONE' ) );
run( 'option new value', sprintf( $up, 'two' ) );
run( 'option to NULL', "INSERT INTO opts (name, val) VALUES ('a', NULL) ON DUPLICATE KEY UPDATE val = VALUES(val)" );
run( 'option NULL again', "INSERT INTO opts (name, val) VALUES ('a', NULL) ON DUPLICATE KEY UPDATE val = VALUES(val)" );
run( 'counter', "INSERT INTO opts (name) VALUES ('a') ON DUPLICATE KEY UPDATE hits = hits + 1" );
run( 'same literal', "INSERT INTO opts (name) VALUES ('a') ON DUPLICATE KEY UPDATE hits = 1" );
$long = str_repeat( 'long value ', 12000 );
run( 'long literal', "INSERT INTO opts (name) VALUES ('a') ON DUPLICATE KEY UPDATE val = '$long'" );
run( 'long literal again', "INSERT INTO opts (name) VALUES ('a') ON DUPLICATE KEY UPDATE val = '$long'" );
run( 'ignored insert', "INSERT IGNORE INTO opts (name) VALUES ('a')" );
// The same row, the same value, drawn: FLOOR(RAND()*1) is 0. A volatile value is not written twice.
must( "UPDATE opts SET hits = 0" );
run( 'volatile same', "INSERT INTO opts (name) VALUES ('a') ON DUPLICATE KEY UPDATE hits = FLOOR(RAND()*1)" );

// A binary value goes into the SQL as x'..', never as a parameter (as Wordfence's wfConfig::set writes it).
$bin  = str_repeat( "a\0", 10000 );
$give = $wpdb->prepare( "INSERT INTO opts (name, val) VALUES ('bin', %s) ON DUPLICATE KEY UPDATE val = %s", $bin, $bin );
run( 'big binary new', $give );
run( 'big binary again', $give );
say( 'big binary stored', $wpdb->get_var( "SELECT val FROM opts WHERE name = 'bin'" ) === $bin );

// Many assigned values in the UPDATE part only.
function wide( $table, $count, $type ) {
	$columns = array();
	for ( $i = 1; $i <= $count; $i++ ) { $columns[] = "c$i $type"; }
	must( "CREATE TABLE $table (id int NOT NULL, " . implode( ', ', $columns ) . ', PRIMARY KEY (id))' );
}
function set_texts( $table, $count, $bytes ) {
	$set = array();
	for ( $i = 1; $i <= $count; $i++ ) { $set[] = "c$i = '" . str_repeat( 'x', $bytes ) . "'"; }
	return "INSERT INTO $table (id) VALUES (1) ON DUPLICATE KEY UPDATE " . implode( ', ', $set );
}
wide( 'w49', 49, 'text' );
run( '49 texts', set_texts( 'w49', 49, 1000 ) );
wide( 'w51', 51, 'text' );
run( '51 texts', set_texts( 'w51', 51, 1100 ) );
wide( 'w97', 97, 'int' );
$names = array();
for ( $i = 1; $i <= 97; $i++ ) { $names[] = "c$i"; }
$all = 'INSERT INTO w97 (id, ' . implode( ', ', $names ) . ') VALUES (1' . str_repeat( ', 7', 97 ) . ') ON DUPLICATE KEY UPDATE '
	. implode( ', ', array_map( function ( $c ) { return "$c = VALUES($c)"; }, $names ) );
run( '97 columns', $all );
run( '97 columns same', $all );

must( "CREATE TABLE stamped (id int NOT NULL, val varchar(20), updated datetime NOT NULL default '2000-01-01 00:00:00' ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (id))" );
must( "INSERT INTO stamped (id, val) VALUES (1, 'a')" );
run( 'stamped same', "INSERT INTO stamped (id, val) VALUES (1, 'a') ON DUPLICATE KEY UPDATE val = VALUES(val)" );
say( 'stamp after same', $wpdb->get_var( 'SELECT updated FROM stamped' ) );
run( 'stamped change', "INSERT INTO stamped (id, val) VALUES (1, 'b') ON DUPLICATE KEY UPDATE val = VALUES(val)" );
say( 'stamp after change', '2000-01-01 00:00:00' !== $wpdb->get_var( 'SELECT updated FROM stamped' ) );
say( 'done' );
