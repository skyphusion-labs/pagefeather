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
 * It runs itself once more with HYPERDRIVE_SQL_MODE set (PF_SQL_MODE, the child). What the Worker does when the request
 * ends is in tests/a2/autocommit-end-test.mjs.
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
			if ( $reply instanceof Throwable ) {
				throw $reply;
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
$MODE = getenv( 'PF_SQL_MODE' );
if ( $MODE ) {
	define( 'HYPERDRIVE_SQL_MODE', $MODE );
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
	// A new object first: the destructor of the old one runs close(), and that must not count.
	$class          = get_class( $GLOBALS['raw'] );
	$GLOBALS['raw'] = new $class();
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
const OFF    = 'SET autocommit = 0';

// The child: DDL goes in its own transaction with the sql_mode (skyphusion_hd_ddl), and the rest carries the hint.
if ( $MODE ) {
	$set    = "SET SESSION sql_mode = '" . $MODE . "'";
	$create = 'CREATE TABLE other (a int)';
	fresh();
	w( INSERT );
	w( $create );
	w( 'UPDATE kept SET a = 2' );
	w( 'SELECT a FROM kept' );
	$hinted = static function ( $sql ) {
		return skyphusion_hd_hint( $sql, getenv( 'PF_SQL_MODE' ) );
	};
	check( 'mode, autocommit never off: the statements are unchanged', $SENT, array( $hinted( INSERT ), 'BEGIN', $set, $create, 'COMMIT', $hinted( 'UPDATE kept SET a = 2' ), $hinted( 'SELECT a FROM kept' ) ) );

	fresh();
	r( OFF );
	r( INSERT );
	$SENT = array();
	w( $create );
	check( 'mode, autocommit off: DDL commits first, once', $SENT, array( 'COMMIT', 'BEGIN', $set, $create, 'COMMIT' ) );
	check( 'mode, autocommit off: the row before the DDL is kept', committed(), 1 );

	fresh();
	r( OFF );
	r( INSERT );
	$SENT = array();
	$FAIL = array( 'COMMIT', array( 'ok' => false, 'error' => 'injected', 'errno' => 1180 ) );
	check( 'mode: a DDL whose COMMIT fails is an error', w( $create ), false );
	check( 'mode: and the DDL is not sent', $SENT, array( 'COMMIT' ) );
	fresh();
	end_request();
	$admin->exec( "DROP DATABASE $DB" );
	echo "$runs checks, $fails failed\n";
	exit( $fails ? 1 : 0 );
}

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

// ---- The connection closes, or the server ends the transaction --------------
fresh();
r( 'SET autocommit = 0' );
r( INSERT );
end_request();
check( 'a connection that closes with no COMMIT saves nothing', committed(), 0 );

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

// ---- close() and the destructor of the object that turned autocommit off ----
fresh();
r( OFF );
$raw->close();
$SENT = array();
fresh();
$raw->autocommit( false );
r( INSERT );
$raw->close();
check( 'close(): COMMIT, then autocommit on', $SENT, array( OFF, START, INSERT, 'COMMIT', 'SET autocommit = 1' ) );
check( 'close(): the row is kept', committed(), 1 );
$SENT = array();
w( INSERT );
check( 'close(): a later $wpdb write is committed at once', array( $SENT, committed() ), array( array( INSERT ), 2 ) );

fresh();
$m = new $class();
$m->autocommit( false );
$m->query( INSERT );
unset( $m );
check( 'destroyed object: COMMIT, then autocommit on', $SENT, array( OFF, START, INSERT, 'COMMIT', 'SET autocommit = 1' ) );
check( 'destroyed object: the row is kept', committed(), 1 );

fresh();
w( OFF );
$m = new $class();
$m->query( INSERT );
$SENT = array();
$m->close();
unset( $m );
check( 'an object that did not turn autocommit off changes nothing', $SENT, array() );

// A transaction that the plugin opened stays open: close() and the destructor send nothing.
foreach ( array( 'close', 'destructor' ) as $how ) {
	fresh();
	$m = new $class();
	$m->autocommit( false );
	$m->query( 'BEGIN' );
	$m->query( INSERT );
	$SENT = array();
	if ( 'close' === $how ) {
		$m->close();
	}
	unset( $m );
	check( "$how inside the plugin's transaction: nothing is sent", $SENT, array() );
	r( 'ROLLBACK' );
	check( "$how inside the plugin's transaction: ROLLBACK still removes the row", committed(), 0 );
}

// autocommit(true) commits, as MySQL does, also the transaction that the plugin opened.
fresh();
$raw->autocommit( false );
w( 'BEGIN' );
r( INSERT );
$SENT = array();
$raw->autocommit( true );
check( 'autocommit(true) in the plugin transaction: COMMIT goes first', $SENT, array( 'COMMIT', 'SET autocommit = 1' ) );
check( 'autocommit(true) in the plugin transaction: the row is kept', committed(), 1 );
fresh();
w( 'BEGIN' );
r( INSERT );
$SENT = array();
w( 'SET autocommit = 1' );
check( 'SET autocommit = 1 when it was never off: no COMMIT is added', $SENT, array( 'SET autocommit = 1' ) );

// Direct MySQL keeps the session (`held`): closing commits nothing, as before this change.
fresh();
$raw->autocommit( false );
r( INSERT );
$state         = &skyphusion_hd_txn();
$state['held'] = true;
unset( $state );
$SENT = array();
$raw->close();
check( 'direct MySQL: close() sends nothing', $SENT, array() );

// The destructor does not call close(): a subclass can override it.
eval( 'class Closes_Loudly extends ' . $class . ' {
	public static $closed = 0;
	public function close() {
		++self::$closed;
		return parent::close();
	}
}' );
fresh();
$m = new Closes_Loudly();
$m->autocommit( false );
$m->query( INSERT );
unset( $m );
check( 'destructor: an overridden close() is not called, and the row is kept', array( Closes_Loudly::$closed, committed() ), array( 0, 1 ) );

// PHP shutdown also runs after a fatal error: nothing is sent, the Worker decides. Last: the flag stays.
function at_shutdown() {
	$class = get_class( $GLOBALS['raw'] );
	fresh();
	$GLOBALS['raw']->autocommit( false );
	r( INSERT );
	$GLOBALS['SENT']           = array();
	$class::$hd_shutting_down = true;
	$GLOBALS['raw']->close();
	check( 'close() at shutdown sends nothing', $GLOBALS['SENT'], array() );
	$class::$hd_shutting_down = false;
}
at_shutdown();

// ---- The owner of autocommit off ------------------------------------------------
fresh();
$a = new $class();
$b = new $class();
$a->autocommit( false );
$b->autocommit( true );
$b->autocommit( false );
$b->query( INSERT );
$SENT = array();
unset( $a );
check( 'another object turned autocommit off again: the first one ends nothing', $SENT, array() );
r( 'ROLLBACK' );
check( 'and the other object can still roll back', committed(), 0 );
unset( $b );

fresh();
$a = new $class();
$a->autocommit( false );
w( 'SET autocommit = 1' );
w( OFF );
r( INSERT );
$SENT = array();
unset( $a );
check( '$wpdb turned autocommit off again: the old object ends nothing', $SENT, array() );

// The destructor calls no method that a subclass can replace, and nothing escapes it.
eval( 'class Queries_Loudly extends ' . $class . ' {
	public static $queried = array();
	public function real_query( $sql ) {
		self::$queried[] = $sql;
		return parent::real_query( $sql );
	}
}' );
fresh();
$m = new Queries_Loudly();
$m->autocommit( false );
$m->query( INSERT );
Queries_Loudly::$queried = array();
unset( $m );
check( 'destructor: an overridden real_query() is not called, and the row is kept', array( Queries_Loudly::$queried, committed() ), array( array(), 1 ) );
fresh();
$m = new $class();
$m->autocommit( false );
$m->query( INSERT );
$FAIL    = array( 'COMMIT', new Error( 'thrown by the bridge' ) );
$escaped = null;
try {
	unset( $m );
} catch ( Throwable $e ) {
	$escaped = $e->getMessage();
}
check( 'destructor: a thrown Error does not escape', $escaped, null );

// ---- XA ------------------------------------------------------------------------
fresh();
r( OFF );
$SENT = array();
check( 'XA START with autocommit off is accepted', w( "XA START 'x1'" ) === false, false );
check( 'and no transaction is opened before it', $SENT, array( "XA START 'x1'" ) );
w( "XA END 'x1'" );
w( "XA ROLLBACK 'x1'" );

// A write in an XA transaction is sent in it: no START TRANSACTION of ours, which MySQL refuses there.
$ends = array(
	'two phases' => array( "XA PREPARE 'x2'", "XA COMMIT 'x2'", 1 ),
	'one phase'  => array( "XA COMMIT 'x2' ONE PHASE", null, 1 ),
	'rollback'   => array( "XA /* c */ ROLLBACK 'x2'", null, 0 ),
);
foreach ( $ends as $name => list( $first, $second, $kept ) ) {
	foreach ( array( 'XA START', 'XA BEGIN' ) as $open ) {
		fresh();
		r( OFF );
		$SENT  = array();
		$steps = array_values( array_filter( array( "$open 'x2'", INSERT, "XA END 'x2'", $first, $second ) ) );
		$ok    = array();
		foreach ( $steps as $sql ) {
			$ok[] = w( $sql ) !== false;
		}
		check( "$open, $name: every statement is accepted", $ok, array_fill( 0, count( $steps ), true ) );
		check( "$open, $name: nothing else is sent", $SENT, $steps );
		check( "$open, $name: the rows", committed(), $kept );
		// The XA transaction is over: the next write is in a transaction of ours again.
		$SENT = array();
		r( INSERT );
		check( "$open, $name: the next write", $SENT, array( START, INSERT ) );
	}
}

// XA START with autocommit on, then off inside it.
fresh();
w( "XA START 'x3'" );
r( OFF );
check( 'autocommit off inside an XA transaction: the write is sent', w( INSERT ) !== false, true );
w( "XA END 'x3'" );
w( "XA COMMIT 'x3' ONE PHASE" );
check( 'and the row is kept', committed(), 1 );

// A refused XA statement changes nothing, and XA RECOVER opens nothing.
fresh();
r( OFF );
w( "XA START 'x4'" );
check( 'a COMMIT of an active XA transaction is refused', w( "XA COMMIT 'x4'" ), false );
$SENT = array();
w( INSERT );
check( 'and the transaction is still open', $SENT, array( INSERT ) );
w( "XA END 'x4'" );
w( "XA ROLLBACK 'x4'" );
fresh();
r( OFF );
w( 'XA RECOVER' );
$SENT = array();
w( INSERT );
check( 'XA RECOVER opens nothing', $SENT, array( START, INSERT ) );

// PHP gives the id of a dead object to a new one: the new one did not turn autocommit off.
eval( 'class Own_Destructor extends ' . $class . ' {
	public function __destruct() {}
}' );
fresh();
$a  = new Own_Destructor();
$id = spl_object_id( $a );
$a->autocommit( false );
unset( $a );
$b = new $class();
check( 'the new object has the id of the dead one', spl_object_id( $b ), $id );
w( INSERT );
$SENT = array();
$b->close();
unset( $b );
check( 'it ends nothing at close() and at its end', $SENT, array() );
r( 'ROLLBACK' );
check( 'and the row can be rolled back', committed(), 0 );

// ---- A SET that is not a literal, or that fails ------------------------------
foreach ( array( 'SET autocommit = @gone', 'SET autocommit = 1, no_such_variable = 1' ) as $set ) {
	fresh();
	r( OFF );
	r( INSERT );
	check( "$set: fails", w( $set ), false );
	r( INSERT );
	check( "$set: the statements", $SENT, array( OFF, START, INSERT, 'COMMIT', $set, INSERT ) );
	check( "$set: both rows are kept", committed(), 2 );
}

fresh();
r( OFF );
r( INSERT );
w( 'SET autocommit = 0, no_such_variable = 1' );
r( INSERT );
r( 'ROLLBACK' );
check( 'a SET autocommit = 0 that fails: the open transaction stays open', committed(), 0 );

// ---- LOCK TABLES --------------------------------------------------------------
fresh();
r( OFF );
w( 'LOCK TABLES kept WRITE' );
r( INSERT );
w( 'UNLOCK TABLES' );
check( 'UNLOCK TABLES after LOCK TABLES: COMMIT goes first', $SENT, array( OFF, 'LOCK TABLES kept WRITE', START, INSERT, 'COMMIT', 'UNLOCK TABLES' ) );
check( 'UNLOCK TABLES: the row is kept', committed(), 1 );

fresh();
r( OFF );
r( INSERT );
w( 'UNLOCK TABLES' );
r( 'ROLLBACK' );
check( 'UNLOCK TABLES with no LOCK TABLES does not commit', array( $SENT, committed() ), array( array( OFF, START, INSERT, 'UNLOCK TABLES', 'ROLLBACK' ), 0 ) );

// ---- Executable comments --------------------------------------------------------
fresh();
w( '/*!40101 SET autocommit=0 */' );
r( INSERT );
r( 'ROLLBACK' );
check( '/*! SET autocommit=0 */ is seen', array( $SENT, committed() ), array( array( '/*!40101 SET autocommit=0 */', START, INSERT, 'ROLLBACK' ), 0 ) );
foreach ( array( '/*!40101 SET autocommit=1 */', '/*!50503 CREATE TABLE other (a int) */' ) as $sql ) {
	fresh();
	r( OFF );
	r( INSERT );
	w( $sql );
	check( "$sql: COMMIT goes first", $SENT, array( OFF, START, INSERT, 'COMMIT', $sql ) );
	check( "$sql: the row is kept", committed(), 1 );
}

// ---- Every implicit commit of the MySQL 8.4 manual --------------------------------
// The statement is not run: the bridge answers for MySQL. A refused one can have failed before the commit, so only our own
// transaction, which was committed first, counts as over then.
$ends = array(
	'CREATE SPATIAL REFERENCE SYSTEM 4000 NAME \'a\' DEFINITION \'b\'',
	'DROP SPATIAL REFERENCE SYSTEM 4000',
	'INSTALL PLUGIN p SONAME \'p.so\'',
	'UNINSTALL PLUGIN p',
	'GRANT SELECT ON *.* TO u',
	'REVOKE SELECT ON *.* FROM u',
	'SET PASSWORD = \'x\'',
	'ANALYZE TABLE kept',
	'ANALYZE NO_WRITE_TO_BINLOG TABLE kept',
	'OPTIMIZE TABLE kept',
	'REPAIR LOCAL TABLE kept',
	'CHECK TABLE kept',
	'CACHE INDEX kept IN c',
	'LOAD INDEX INTO CACHE kept',
	'FLUSH TABLES',
	'RESET BINARY LOGS AND GTIDS',
	'START REPLICA',
	'STOP REPLICA',
	'CHANGE REPLICATION SOURCE TO SOURCE_HOST = \'h\'',
	'TRUNCATE TABLE other',
	'RENAME TABLE other TO o2',
	'ALTER TABLE other ADD b int',
	'DROP TABLE other',
	'CREATE INDEX i ON kept (a)',
);
foreach ( $ends as $sql ) {
	foreach ( array( 'ran' => array( 'ok' => true, 'affected' => 0 ), 'refused' => array( 'ok' => false, 'error' => 'injected', 'errno' => 1064 ) ) as $how => $reply ) {
		foreach ( array( 'autocommit off' => array( START ), 'after BEGIN' => array( 'BEGIN' ) ) as $case => $open ) {
			fresh();
			r( OFF );
			if ( 'BEGIN' === $open[0] ) {
				w( 'BEGIN' );
			}
			r( INSERT );
			$FAIL = array( $sql, $reply );
			$SENT = array();
			w( $sql );
			r( INSERT );
			r( 'ROLLBACK' );
			$still = 'refused' === $how && 'BEGIN' === $open[0];
			$first = START === $open[0] ? array( 'COMMIT', $sql ) : array( $sql );
			$next  = $still ? array( INSERT, 'ROLLBACK' ) : array( START, INSERT, 'ROLLBACK' );
			check( "$case, $sql $how: " . ( $still ? 'the transaction stays open' : 'the transaction is over' ), $SENT, array_merge( $first, $next ) );
		}
	}
}
// Real refusals that MySQL does not commit for: nothing of the plugin's transaction is kept.
foreach ( array( 1064 => 'CREATE TABLE other (a in)', 1273 => 'CREATE TABLE other (a text) COLLATE no_such', 1286 => 'CREATE TABLE other (a int) ENGINE=no_such' ) as $errno => $sql ) {
	fresh();
	r( OFF );
	w( 'BEGIN' );
	r( INSERT );
	check( "$errno: refused", w( $sql ), false );
	check( "$errno: the MySQL error", $CONN ? (int) $CONN->errorInfo()[1] : null, $errno );
	r( INSERT );
	r( 'ROLLBACK' );
	check( "$errno: a refused DDL in the plugin's transaction keeps nothing", committed(), 0 );
}
foreach ( array( 'RESET PERSIST', 'CREATE TEMPORARY TABLE t (a int)', 'LOAD DATA INFILE \'f\' INTO TABLE kept', 'CHECKSUM TABLE kept' ) as $sql ) {
	check( "$sql: no implicit commit", skyphusion_hd_ends_tx( $sql ), false );
}

// ---- The server ends the transaction -------------------------------------------------
fresh();
r( OFF );
r( INSERT );
$FAIL = array( 'DELETE FROM kept', array( 'ok' => false, 'error' => 'lock table is full', 'errno' => 1206 ), true );
w( 'DELETE FROM kept' );
r( INSERT );
r( 'ROLLBACK' );
check( 'after error 1206 the next write is in a new transaction', array( $SENT, committed() ), array( array( OFF, START, INSERT, 'DELETE FROM kept', START, INSERT, 'ROLLBACK' ), 0 ) );
foreach ( array( 1213, 1206 ) as $errno ) {
	fresh();
	r( OFF );
	r( INSERT );
	$FAIL = array( 'COMMIT', array( 'ok' => false, 'error' => 'injected', 'errno' => $errno ), true );
	check( "COMMIT failed with $errno: an error", w( 'SET autocommit = 1' ), false );
	r( INSERT );
	r( 'ROLLBACK' );
	check( "COMMIT failed with $errno: the next write opens a new transaction", array( $SENT, committed() ), array( array( OFF, START, INSERT, 'COMMIT', START, INSERT, 'ROLLBACK' ), 0 ) );
}
fresh();
r( OFF );
r( INSERT );
$SENT = array();
$FAIL = array( 'COMMIT', array( 'ok' => false, 'error' => 'injected', 'errno' => 1180 ) );
check( 'a DDL whose COMMIT fails is an error', w( 'CREATE TABLE other (a int)' ), false );
check( 'and the DDL is not sent', $SENT, array( 'COMMIT' ) );

// ---- A connection that keeps the session (direct MySQL) -----------------------------
fresh();
$FAIL = array( OFF, array( 'ok' => true, 'affected' => 0, 'held' => true ) );
r( OFF );
r( INSERT );
check( 'the bridge holds the session: no transaction is added', $SENT, array( OFF, INSERT ) );

// ---- A site that never turns autocommit off sends what it sent before --------
fresh();
$plain = array( 'SELECT 1', INSERT, 'SET autocommit = 1', START, 'UPDATE kept SET a = 2', 'COMMIT', 'BEGIN', 'DELETE FROM kept', 'ROLLBACK', 'CREATE TABLE other (a int)', 'ANALYZE TABLE kept', 'SHOW TABLES', 'SET @x = 1' );
foreach ( $plain as $sql ) {
	w( $sql );
}
w( PAGED );
r( INSERT );
check( 'autocommit never off: the statements are unchanged', $SENT, array_merge( $plain, array( 'BEGIN', PAGED, 'SELECT FOUND_ROWS()', 'COMMIT', INSERT ) ) );

fresh();
end_request();
$admin->exec( "DROP DATABASE $DB" );
echo "$runs checks, $fails failed\n";
putenv( 'PF_SQL_MODE=NO_ENGINE_SUBSTITUTION' );
passthru( escapeshellarg( PHP_BINARY ) . ' ' . escapeshellarg( __FILE__ ) . ' ' . escapeshellarg( $DROPIN ), $child );
exit( $fails || $child ? 1 : 0 );
