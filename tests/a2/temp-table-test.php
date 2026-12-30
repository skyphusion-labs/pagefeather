<?php
/**
 * CREATE TEMPORARY TABLE in a transaction, with HYPERDRIVE_SQL_MODE set (#4873).
 * The drop-in (runtime/php/hyperdrive-db.php and its mysqli object) talks to a
 * real MySQL: the fake Worker call runs each statement it gets on one connection.
 *
 *   PF_TEST_MYSQL_HOST, PF_TEST_MYSQL_PORT, PF_TEST_MYSQL_ADMIN_USER,
 *   PF_TEST_MYSQL_ADMIN_PASSWORD: a disposable MySQL 8.4. The test makes and
 *   drops the database pf_temp_table_test.
 *   php tests/a2/temp-table-test.php
 *
 * Exit 0 when every check passes, 2 when there is no MySQL to test against.
 */
$MODE = 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
putenv( 'HYPERDRIVE_SQL_MODE=' . $MODE );
$STRICT = 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE';
foreach ( array( 'HOST', 'PORT', 'ADMIN_USER', 'ADMIN_PASSWORD' ) as $k ) {
	if ( false === getenv( "PF_TEST_MYSQL_$k" ) ) {
		fwrite( STDERR, "could not measure: PF_TEST_MYSQL_$k is not set\n" );
		exit( 2 );
	}
}
$DB    = 'pf_temp_table_test';
$fails = 0;
$runs  = 0;
function check( $name, $got, $want ) {
	global $fails, $runs;
	++$runs;
	if ( $got === $want ) {
		echo "ok   $name\n";
		return;
	}
	++$fails;
	echo "FAIL $name\n  got:  " . var_export( $got, true ) . "\n  want: " . var_export( $want, true ) . "\n";
}
function connect( $db ) {
	$dsn = 'mysql:host=' . getenv( 'PF_TEST_MYSQL_HOST' ) . ';port=' . getenv( 'PF_TEST_MYSQL_PORT' ) . ( $db ? ";dbname=$db" : '' );
	return new PDO( $dsn, getenv( 'PF_TEST_MYSQL_ADMIN_USER' ), getenv( 'PF_TEST_MYSQL_ADMIN_PASSWORD' ), array( PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION ) );
}

// ---- The fake Worker: one real connection, the bridge reply shape ---------
$SENT  = array();
$CONN  = null;
function new_connection() {
	global $CONN, $DB, $STRICT;
	$CONN = null;
	$CONN = connect( $DB );
	$CONN->exec( "SET SESSION sql_mode = '$STRICT'" );
}
function skyphusion_worker_call( $json ) {
	global $SENT, $CONN;
	$m      = json_decode( $json, true );
	$SENT[] = $m['mysql'];
	try {
		$st = $CONN->query( $m['mysql'] );
		if ( 0 === $st->columnCount() ) {
			return json_encode( array( 'ok' => true, 'affected' => $st->rowCount(), 'insert_id' => (int) $CONN->lastInsertId() ) );
		}
		$names = array();
		for ( $i = 0; $i < $st->columnCount(); $i++ ) {
			$names[] = $st->getColumnMeta( $i )['name'];
		}
		$rows = array();
		foreach ( $st->fetchAll( PDO::FETCH_NUM ) as $r ) {
			$rows[] = array_map( static function ( $v ) {
				return null === $v ? null : (string) $v;
			}, $r );
		}
		return json_encode( array( 'ok' => true, 'columns' => $names, 'rows' => $rows ) );
	} catch ( PDOException $e ) {
		return json_encode( array( 'ok' => false, 'error' => $e->getMessage(), 'errno' => isset( $e->errorInfo[1] ) ? $e->errorInfo[1] : 2000 ) );
	}
}

// ---- A minimal wpdb, enough for the drop-in's query() ----------------------
define( 'DB_USER', 'u' );
define( 'DB_PASSWORD', 'p' );
define( 'DB_NAME', $DB );
define( 'DB_HOST', 'h' );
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
$admin = connect( '' );
$admin->exec( "DROP DATABASE IF EXISTS $DB" );
$admin->exec( "CREATE DATABASE $DB" );
new_connection();
require __DIR__ . '/../../runtime/php/hyperdrive-db.php';

// The raw mysqli entry. A PHP with the real extension does not declare the
// drop-in's mysqli object, so load the same file under other names.
$class = 'mysqli';
if ( ! defined( 'SKYPHUSION_USERLAND_MYSQLI' ) ) {
	$src  = file_get_contents( __DIR__ . '/../../runtime/php/hyperdrive-mysqli.php' );
	$copy = tempnam( sys_get_temp_dir(), 'pfmysqli' );
	file_put_contents( $copy, str_replace( 'mysqli', 'pfmysqli', $src ) );
	require $copy;
	unlink( $copy );
	$class = 'pfmysqli';
}
$raw = new $class();

// Each entry runs one transaction of the drop-in: begin, run, rollback.
$ENTRIES = array(
	'wpdb'               => array(
		function () { $GLOBALS['wpdb']->query( 'START TRANSACTION' ); },
		function ( $sql ) { return $GLOBALS['wpdb']->query( $sql ); },
		function () { $GLOBALS['wpdb']->query( 'ROLLBACK' ); },
	),
	'mysqli begin'       => array(
		function () { $GLOBALS['raw']->begin_transaction(); },
		function ( $sql ) { return $GLOBALS['raw']->query( $sql ); },
		function () { $GLOBALS['raw']->rollback(); },
	),
	'mysqli autocommit0' => array(
		function () { $GLOBALS['raw']->query( 'SET autocommit=0' ); },
		function ( $sql ) { return $GLOBALS['raw']->query( $sql ); },
		function () { $GLOBALS['raw']->rollback(); $GLOBALS['raw']->query( 'SET autocommit=1' ); },
	),
);
// Read on the connection of the drop-in, past the drop-in.
function count_of( $table ) {
	global $CONN;
	try {
		return (int) $CONN->query( "SELECT COUNT(*) FROM $table" )->fetchColumn();
	} catch ( PDOException $e ) {
		return 'errno ' . $e->errorInfo[1];
	}
}
// A new connection, a real table, then: begin, one row, $sql, $inside, rollback.
function in_transaction( $entry, $sql, $inside = null, $before = array() ) {
	global $ENTRIES, $CONN, $SENT;
	new_connection();
	$CONN->exec( 'DROP TABLE IF EXISTS kept' );
	$CONN->exec( 'CREATE TABLE kept (a int)' );
	foreach ( $before as $s ) {
		$CONN->exec( $s );
	}
	list( $begin, $run, $rollback ) = $ENTRIES[ $entry ];
	$begin();
	$run( 'INSERT INTO kept VALUES (1)' );
	$SENT = array();
	$run( $sql );
	$sent = $SENT;
	$seen = null === $inside ? null : $inside( $run );
	$rollback();
	return array( $sent, $seen, count_of( 'kept' ) );
}

$SPELLINGS = array(
	'plain'            => 'CREATE TEMPORARY TABLE tmp (a int)',
	'comment, 2 lines' => "create /* x */\ntemporary table tmp (a int)",
	'leading comments' => "/* a */\n-- b\n# c\n  Create\n\tTemporary\nTable tmp (a int)",
	'versioned word'   => 'CREATE /*!32312 TEMPORARY */ TABLE tmp (a int)',
	'hint comment'     => 'CREATE /*+ x */ TEMPORARY TABLE tmp (a int)',
);
foreach ( array_keys( $ENTRIES ) as $entry ) {
	foreach ( $SPELLINGS as $name => $sql ) {
		list( $sent, $rows_in_tmp, $kept ) = in_transaction( $entry, $sql, function ( $run ) {
			$run( 'INSERT INTO tmp VALUES (1)' );
			return count_of( 'tmp' );
		} );
		check( "$entry, $name: sent as written, with no BEGIN and no COMMIT", $sent, array( $sql ) );
		check( "$entry, $name: the temporary table is there in the transaction", $rows_in_tmp, 1 );
		check( "$entry, $name: ROLLBACK removes the row", $kept, 0 );
	}
	list( $sent, , $kept ) = in_transaction( $entry, 'DROP TEMPORARY TABLE tmp', null, array( 'CREATE TEMPORARY TABLE tmp (a int)' ) );
	check( "$entry, DROP TEMPORARY TABLE: sent alone", $sent, array( 'DROP TEMPORARY TABLE tmp' ) );
	check( "$entry, DROP TEMPORARY TABLE: ROLLBACK removes the row", $kept, 0 );

	// ALTER does not say that its table is temporary, and MySQL itself commits on it.
	list( $sent, , $kept ) = in_transaction( $entry, 'ALTER TABLE tmp ADD b int', null, array( 'CREATE TEMPORARY TABLE tmp (a int)' ) );
	// #5027: with autocommit off, the open transaction of the drop-in is committed before the wrapper.
	$head = false !== strpos( $entry, 'autocommit0' ) ? array( 'COMMIT', 'BEGIN' ) : array( 'BEGIN' );
	check( "$entry, ALTER of a temporary table: keeps the wrapper", array_merge( array_slice( $sent, 0, count( $head ) ), array( end( $sent ) ) ), array_merge( $head, array( 'COMMIT' ) ) );
	check( "$entry, ALTER of a temporary table: commits, so the row stays", $kept, 1 );
}
new_connection();
$CONN->exec( 'CREATE TABLE kept2 (a int)' );
$CONN->exec( 'CREATE TEMPORARY TABLE tmp (a int)' );
$CONN->exec( 'START TRANSACTION' );
$CONN->exec( 'INSERT INTO kept2 VALUES (1)' );
$CONN->exec( 'ALTER TABLE tmp ADD b int' );
$CONN->exec( 'ROLLBACK' );
check( 'MySQL alone: ALTER of a temporary table commits', count_of( 'kept2' ), 1 );

// The mode. Control: a normal CREATE TABLE still gets it.
$ZERO = "(d datetime NOT NULL DEFAULT '0000-00-00 00:00:00')";
new_connection();
$SENT = array();
check( 'control: CREATE TABLE with a zero date works', $wpdb->query( "CREATE TABLE zero $ZERO" ), true );
check( 'control: CREATE TABLE is wrapped with the mode', $SENT, array( 'BEGIN', "SET SESSION sql_mode = '$MODE'", "CREATE TABLE zero $ZERO", 'COMMIT' ) );
new_connection();
check( 'a temporary table with a zero date fails on a strict server', $wpdb->query( "CREATE TEMPORARY TABLE zerotmp $ZERO" ), false );
check( 'and WordPress gets errno 1067', false !== strpos( $wpdb->last_error, '1067' ), true );
$wpdb->query( "CREATE TABLE zero2 $ZERO" );
check( 'after a wrapped statement the session keeps the mode, and it works', $wpdb->query( "CREATE TEMPORARY TABLE zerotmp $ZERO" ), true );

$admin->exec( "DROP DATABASE $DB" );
echo "$runs checks, $fails failed\n";
exit( $fails ? 1 : 0 );
