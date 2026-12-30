<?php
/**
 * Autocommit off through Hyperdrive (#5027). Hyperdrive resets the session after each statement that is not in a
 * transaction, so `SET autocommit = 0` does not hold. A direct MySQL connection keeps it and hides the fault. The fake
 * Worker here runs a real MySQL and opens a new connection after every statement that leaves no transaction open.
 *
 *   PF_TEST_MYSQL_HOST, PF_TEST_MYSQL_PORT, PF_TEST_MYSQL_ADMIN_USER,
 *   PF_TEST_MYSQL_ADMIN_PASSWORD: a disposable MySQL 8.4. The test makes and
 *   drops the database pf_autocommit_test.
 *   php tests/a2/autocommit-test.php [path/to/hyperdrive-db.php]
 *
 * Exit 0 when every check passes, 2 when there is no MySQL to test against.
 */
foreach ( array( 'HOST', 'PORT', 'ADMIN_USER', 'ADMIN_PASSWORD' ) as $k ) {
	if ( false === getenv( "PF_TEST_MYSQL_$k" ) ) {
		fwrite( STDERR, "could not measure: PF_TEST_MYSQL_$k is not set\n" );
		exit( 2 );
	}
}
$DROPIN = $argv[1] ?? __DIR__ . '/../../runtime/php/hyperdrive-db.php';
$DB     = 'pf_autocommit_test';
$fails  = 0;
$runs   = 0;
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

// ---- The fake Hyperdrive ---------------------------------------------------
$SENT = array();
$CONN = null;
// The next statement equal to $FAIL[0] is not run; the bridge answers $FAIL[1]. $FAIL[2]: MySQL rolled back (deadlock).
$FAIL = null;
function skyphusion_worker_call( $json ) {
	global $SENT, $CONN, $FAIL, $DB;
	$sql    = json_decode( $json, true )['mysql'];
	$SENT[] = $sql;
	$CONN   = $CONN ?? connect( $DB );
	try {
		if ( null !== $FAIL && $FAIL[0] === $sql ) {
			list( , $reply, $rolled ) = $FAIL + array( 2 => false );
			$FAIL                    = null;
			if ( $rolled ) {
				$CONN->exec( 'ROLLBACK' );
			}
			return json_encode( $reply );
		}
		$st = $CONN->query( $sql );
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
	} finally {
		$st = null;
		if ( null !== $CONN && ! $CONN->inTransaction() ) {
			$CONN = null; // The session is gone, as behind Hyperdrive.
		}
	}
}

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
require $DROPIN;

// The raw mysqli entry. A PHP with the real extension does not declare the drop-in's object: load the file under other names.
$class = 'mysqli';
if ( ! defined( 'SKYPHUSION_USERLAND_MYSQLI' ) ) {
	$copy = tempnam( sys_get_temp_dir(), 'pfmysqli' );
	file_put_contents( $copy, str_replace( 'mysqli', 'pfmysqli', file_get_contents( dirname( $DROPIN ) . '/hyperdrive-mysqli.php' ) ) );
	require $copy;
	unlink( $copy );
	$class = 'pfmysqli';
}
$raw = new $class();

function w( $sql ) {
	return $GLOBALS['wpdb']->query( $sql );
}
function r( $sql ) {
	return $GLOBALS['raw']->query( $sql );
}
// The request ends with no COMMIT: its connection closes.
function end_request() {
	global $CONN;
	$CONN = null;
}
// Rows that another connection sees: only committed ones.
function committed() {
	global $DB;
	return (int) connect( $DB )->query( 'SELECT COUNT(*) FROM kept' )->fetchColumn();
}
// An empty table, no connection and no state from the case before.
function fresh() {
	global $DB, $SENT, $FAIL;
	end_request();
	$state = &skyphusion_hd_txn();
	foreach ( $state as $k => $v ) {
		$state[ $k ] = false;
	}
	$c = connect( $DB );
	$c->exec( 'DROP TABLE IF EXISTS kept, other' );
	$c->exec( 'CREATE TABLE kept (a int) ENGINE=InnoDB' );
	$SENT = array();
	$FAIL = null;
}
const PAGED  = 'SELECT SQL_CALC_FOUND_ROWS * FROM kept LIMIT 1';
const INSERT = 'INSERT INTO kept VALUES (1)';
const START  = 'START TRANSACTION';

// ---- Rollback and commit, through both entries -----------------------------
$OFF = array(
	'mysqli autocommit(false)' => function () { $GLOBALS['raw']->autocommit( false ); },
	'wpdb SET autocommit = 0'  => function () { w( 'SET autocommit = 0' ); },
);
foreach ( $OFF as $name => $off ) {
	foreach ( array( 'mysqli' => 'r', 'wpdb' => 'w' ) as $door => $send ) {
		fresh();
		$off();
		$send( INSERT );
		check( "$name, $door write: nothing is committed before COMMIT", committed(), 0 );
		$send( 'ROLLBACK' );
		check( "$name, $door write: ROLLBACK removes the row", committed(), 0 );
		check( "$name, $door write: the statements", $SENT, array( 'SET autocommit = 0', START, INSERT, 'ROLLBACK' ) );

		fresh();
		$off();
		$send( INSERT );
		$send( 'COMMIT' );
		check( "$name, $door write: COMMIT keeps the row", committed(), 1 );
	}
}

fresh();
r( 'SET autocommit = 0' );
r( INSERT );
r( 'COMMIT' );
r( INSERT );
r( 'ROLLBACK' );
check( 'two transactions in a row: the second opens again and rolls back', committed(), 1 );
check( 'two transactions in a row: the statements', $SENT, array( 'SET autocommit = 0', START, INSERT, 'COMMIT', START, INSERT, 'ROLLBACK' ) );

fresh();
r( 'SET autocommit = 0' );
r( 'COMMIT' );
r( 'ROLLBACK' );
r( 'SET autocommit = 1' );
check( 'COMMIT, ROLLBACK and SET with no work open nothing', in_array( START, $SENT, true ), false );

// ---- SET autocommit = 1 commits ---------------------------------------------
fresh();
r( 'SET autocommit = 0' );
r( INSERT );
w( 'SET autocommit = 1' );
check( 'SET autocommit = 1 commits', committed(), 1 );
r( INSERT );
r( 'ROLLBACK' );
check( 'and the next write is committed at once', committed(), 2 );

fresh();
r( 'SET autocommit = 0' );
r( INSERT );
$FAIL = array( 'COMMIT', array( 'ok' => false, 'error' => 'injected', 'errno' => 1180 ) );
check( 'a failed COMMIT of SET autocommit = 1 is an error to the caller', w( 'SET autocommit = 1' ), false );
r( 'ROLLBACK' );
check( 'and the transaction is still there to roll back', committed(), 0 );
check( 'and the SET was not sent', in_array( 'SET autocommit = 1', $SENT, true ), false );

fresh();
r( 'SET autocommit = 0' );
r( INSERT );
$SENT = array();
r( 'SET autocommit = 1' );
check( 'SET autocommit = 1: COMMIT goes first, inside the transaction', $SENT, array( 'COMMIT', 'SET autocommit = 1' ) );

// ---- A statement that ends the transaction ----------------------------------
foreach ( array( 'CREATE TABLE other (a int)', 'ANALYZE TABLE kept' ) as $ddl ) {
	fresh();
	r( 'SET autocommit = 0' );
	r( INSERT );
	w( $ddl );
	check( "$ddl: commits what was before it", committed(), 1 );
	r( INSERT );
	r( 'ROLLBACK' );
	check( "$ddl: the next write is in a new transaction", committed(), 1 );
}
fresh();
$admin->exec( "CREATE TABLE $DB.other (a int)" );
r( 'SET autocommit = 0' );
r( INSERT );
w( 'CREATE TABLE other (a int)' );
r( INSERT );
r( 'ROLLBACK' );
check( 'a DDL that fails after its implicit commit: the next write still rolls back', committed(), 1 );

// ---- A paged query and FOUND_ROWS() -----------------------------------------
foreach ( array( 'mysqli' => 'r', 'wpdb' => 'w' ) as $door => $send ) {
	fresh();
	r( 'SET autocommit = 0' );
	$send( INSERT );
	$send( INSERT );
	$SENT = array();
	w( PAGED );
	w( 'SELECT FOUND_ROWS()' );
	check( "$door writes, paged query: FOUND_ROWS() counts both rows", $GLOBALS['wpdb']->last_result[0]->{'FOUND_ROWS()'} ?? null, '2' );
	check( "$door writes, paged query: in the open transaction", $SENT, array( PAGED, 'SELECT FOUND_ROWS()' ) );
	r( 'ROLLBACK' );
	check( "$door writes, paged query: ROLLBACK still removes the rows", committed(), 0 );
}
fresh();
r( 'SET autocommit = 0' );
$SENT = array();
w( PAGED );
check( 'a paged query first: it opens the transaction', $SENT, array( START, PAGED, 'SELECT FOUND_ROWS()' ) );

// ---- The request ends, or the server ends the transaction -------------------
fresh();
r( 'SET autocommit = 0' );
r( INSERT );
end_request();
check( 'a request that ends with no COMMIT saves nothing', committed(), 0 );

fresh();
r( 'SET autocommit = 0' );
r( INSERT );
$FAIL = array( 'DELETE FROM kept', array( 'ok' => false, 'error' => 'Deadlock found', 'errno' => 1213 ), true );
w( 'DELETE FROM kept' );
r( INSERT );
r( 'ROLLBACK' );
check( 'after a deadlock the next write is in a new transaction', committed(), 0 );

fresh();
r( 'SET autocommit = 0' );
$FAIL = array( START, array( 'ok' => false, 'error' => 'injected', 'errno' => 1040 ) );
check( 'START TRANSACTION failed: the caller sees an error', w( INSERT ), false );
check( 'START TRANSACTION failed: the write is not sent', in_array( INSERT, $SENT, true ), false );

// ---- A value that is not a literal ('doubt') ---------------------------------
fresh();
r( 'SET autocommit = 0+1' );
r( INSERT );
check( 'doubt: no transaction is opened, so the write is committed', array( committed(), in_array( START, $SENT, true ) ), array( 1, false ) );

fresh();
r( 'SET autocommit = 0' );
r( INSERT );
w( 'SET autocommit = 0+1' );
check( 'off, then doubt: what the drop-in opened is committed, so no write is lost', committed(), 1 );

fresh();
w( 'BEGIN' );
r( INSERT );
w( 'SET autocommit = 0+1' );
w( 'SET autocommit = 1' );
r( 'ROLLBACK' );
check( 'doubt inside a transaction the plugin opened: it is not committed', committed(), 0 );

// ---- A site that never turns autocommit off sends what it sent before --------
fresh();
$plain = array( 'SELECT 1', INSERT, 'SET autocommit = 1', START, 'UPDATE kept SET a = 2', 'COMMIT', 'BEGIN', 'DELETE FROM kept', 'ROLLBACK', 'CREATE TABLE other (a int)', 'ANALYZE TABLE kept', 'SHOW TABLES', 'SET @x = 1' );
foreach ( $plain as $sql ) {
	w( $sql );
}
w( PAGED );
r( INSERT );
check( 'autocommit never off: the statements are unchanged', $SENT, array_merge( $plain, array( 'BEGIN', PAGED, 'SELECT FOUND_ROWS()', 'COMMIT', INSERT ) ) );

end_request();
$admin->exec( "DROP DATABASE $DB" );
echo "$runs checks, $fails failed\n";
exit( $fails ? 1 : 0 );
