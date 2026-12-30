<?php
/**
 * #5027: one PHP request for tests/a2/autocommit-end-test.mjs, with the real drop-in and the real userland mysqli.
 * Each statement goes to the Node process as one line on stdout, and the reply comes back as one line on stdin.
 *
 *   php autocommit-end.php <case>    one request
 *   php autocommit-end.php setup     a new database with the empty table `kept`
 *   php autocommit-end.php count     the number of rows that another connection sees in `kept`
 *   php autocommit-end.php kill      close the connections to the database
 */
const DB = 'pf_autocommit_end_test';
$case    = $argv[1];

if ( 'setup' === $case || 'count' === $case || 'kill' === $case ) {
	$pdo = new PDO( 'mysql:host=' . getenv( 'PF_TEST_MYSQL_HOST' ) . ';port=' . getenv( 'PF_TEST_MYSQL_PORT' ), getenv( 'PF_TEST_MYSQL_ADMIN_USER' ), getenv( 'PF_TEST_MYSQL_ADMIN_PASSWORD' ), array( PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION ) );
	if ( 'setup' === $case ) {
		$pdo->exec( 'DROP DATABASE IF EXISTS ' . DB );
		$pdo->exec( 'CREATE DATABASE ' . DB );
		$pdo->exec( 'CREATE TABLE ' . DB . '.kept (a int) ENGINE=InnoDB' );
	} elseif ( 'kill' === $case ) {
		// The connections of the test database, so that the next statement of the request gets no answer.
		foreach ( $pdo->query( "SELECT id FROM information_schema.processlist WHERE db = '" . DB . "'" )->fetchAll( PDO::FETCH_COLUMN ) as $id ) {
			$pdo->exec( 'KILL ' . (int) $id );
		}
	} else {
		echo $pdo->query( 'SELECT COUNT(*) FROM ' . DB . '.kept' )->fetchColumn();
	}
	exit( 0 );
}

function skyphusion_worker_call( $json ) {
	fwrite( STDOUT, "\x01" . str_replace( "\n", ' ', $json ) . "\n" );
	return (string) fgets( STDIN );
}
function apply_filters( $hook, $v ) {
	return $v;
}
class wpdb {
	public $ready = true, $last_error = '', $last_query, $func_call, $insert_id = 0, $rows_affected = 0, $num_rows = 0;
	public $num_queries = 0, $last_result = array(), $result, $col_info, $dbh, $has_connected;
	public function __construct( $u, $p, $n, $h ) {}
	public function flush() {
		$this->last_result = array();
		$this->col_info    = null;
	}
	public function print_error( $e = '' ) {}
	public function add_placeholder_escape( $s ) {
		return $s;
	}
}
define( 'DB_USER', 'u' );
define( 'DB_PASSWORD', 'p' );
define( 'DB_NAME', DB );
define( 'DB_HOST', 'h' );
$dropin = __DIR__ . '/../../runtime/php/hyperdrive-db.php';
require $dropin;
// A PHP with the real mysqli extension does not declare the drop-in's object: load the file under another name.
$class = 'mysqli';
if ( ! defined( 'SKYPHUSION_USERLAND_MYSQLI' ) ) {
	$copy = tempnam( sys_get_temp_dir(), 'pfmysqli' );
	file_put_contents( $copy, str_replace( 'mysqli', 'pfmysqli', file_get_contents( dirname( $dropin ) . '/hyperdrive-mysqli.php' ) ) );
	require $copy;
	unlink( $copy );
	$class = 'pfmysqli';
}
$raw = new $class();

const INSERT = 'INSERT INTO kept VALUES (1)';
if ( 'plugin begin' === $case ) {
	$raw->query( 'BEGIN' );
	$raw->query( INSERT );
	exit;
}
$raw->query( 'SET autocommit = 0' );
$raw->query( INSERT );
if ( 'exit' === $case ) {
	exit;
}
if ( 'fatal' === $case ) {
	pf_no_such_function();
}
if ( 'late writes' === $case ) {
	register_shutdown_function( static function () {
		register_shutdown_function( static function () {
			$GLOBALS['wpdb']->query( INSERT );
		} );
	} );
	$last = new class( $GLOBALS['wpdb'] ) {
		public function __construct( private $db ) {}
		public function __destruct() {
			$this->db->query( INSERT );
		}
	};
}
