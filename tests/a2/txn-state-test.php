<?php
/**
 * One transaction state for wpdb and the raw mysqli object (#4892). The drop-in
 * puts its own BEGIN and COMMIT around a paged query (SQL_CALC_FOUND_ROWS). It
 * must not do that while a transaction is open, whoever opened it: a second
 * BEGIN commits the first transaction. A real MySQL answers: the fake Worker
 * call runs each statement it gets on one connection.
 *
 *   PF_TEST_MYSQL_HOST, PF_TEST_MYSQL_PORT, PF_TEST_MYSQL_ADMIN_USER,
 *   PF_TEST_MYSQL_ADMIN_PASSWORD: a disposable MySQL 8.4. The test makes and
 *   drops the database pf_txn_state_test.
 *   php tests/a2/txn-state-test.php
 *
 * Exit 0 when every check passes, 2 when there is no MySQL to test against.
 */
foreach ( array( 'HOST', 'PORT', 'ADMIN_USER', 'ADMIN_PASSWORD' ) as $k ) {
	if ( false === getenv( "PF_TEST_MYSQL_$k" ) ) {
		fwrite( STDERR, "could not measure: PF_TEST_MYSQL_$k is not set\n" );
		exit( 2 );
	}
}
$DB    = 'pf_txn_state_test';
// The statement forms, run also by the Worker bridge test (#4899, runtime/tests/mysql-lean-bridge.test.mjs).
$CASES = json_decode( file_get_contents( __DIR__ . '/txn-state-cases.json' ), true );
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
$SENT = array();
$CONN = null;
// The next statement equal to $FAIL[0] is not run; the bridge answers $FAIL[1].
$FAIL = null;
// Statements MySQL does not parse (MariaDB's): not run, the bridge answers ok.
$OTHER_SERVER = array( 'CREATE OR REPLACE TEMPORARY TABLE tmp (a int)', "CREATE OR REPLACE -- x\nTEMPORARY TABLE tmp (a int)" );
function new_connection() {
	global $CONN, $DB;
	$CONN = null;
	$CONN = connect( $DB );
}
function skyphusion_worker_call( $json ) {
	global $SENT, $CONN, $FAIL, $OTHER_SERVER;
	$m      = json_decode( $json, true );
	$SENT[] = $m['mysql'];
	if ( null !== $FAIL && $FAIL[0] === $m['mysql'] ) {
		$reply = $FAIL[1];
		$FAIL  = null;
		return json_encode( $reply );
	}
	if ( in_array( $m['mysql'], $OTHER_SERVER, true ) ) {
		return json_encode( array( 'ok' => true, 'affected' => 0, 'insert_id' => 0 ) );
	}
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

function w( $sql ) {
	return $GLOBALS['wpdb']->query( $sql );
}
function r( $sql ) {
	return $GLOBALS['raw']->query( $sql );
}
const PAGED = 'SELECT SQL_CALC_FOUND_ROWS * FROM kept LIMIT 1';
// Rows of `kept` that a second connection sees: only committed ones.
function committed() {
	global $DB;
	return (int) connect( $DB )->query( 'SELECT COUNT(*) FROM kept' )->fetchColumn();
}
// A new connection, an empty table, and no state left from the case before.
function fresh() {
	global $DB;
	$admin = connect( '' );
	$admin->exec( "DROP DATABASE IF EXISTS pf_txn_state_extra" );
	$admin->exec( "DROP DATABASE $DB" );
	$admin->exec( "CREATE DATABASE $DB" );
	new_connection();
	// The drop-in's own state is per request: close it as a request's end would.
	r( 'SET autocommit = 0' );
	r( 'SET autocommit = 1' );
	r( 'ROLLBACK' );
	$GLOBALS['CONN']->exec( 'DROP TABLE IF EXISTS kept' );
	$GLOBALS['CONN']->exec( 'CREATE TABLE kept (a int) ENGINE=InnoDB' );
}
// The statements a paged query through wpdb sends now.
function paged() {
	global $SENT;
	$SENT = array();
	w( PAGED );
	return $SENT;
}
const PINNED  = array( 'BEGIN', PAGED, 'SELECT FOUND_ROWS()', 'COMMIT' );
const AS_OPEN = array( PAGED, 'SELECT FOUND_ROWS()' );

// ---- The data: begin, write, paged query, rollback -------------------------
$BEGINS = array(
	'mysqli begin_transaction()' => function () { $GLOBALS['raw']->begin_transaction(); },
	'mysqli autocommit(false)'   => function () { $GLOBALS['raw']->autocommit( false ); },
);
foreach ( $CASES['begins'] as $sql ) {
	foreach ( array( 'mysqli' => 'r', 'wpdb' => 'w' ) as $door => $send ) {
		$BEGINS[ "$door " . json_encode( $sql ) ] = function () use ( $send, $sql ) { $send( $sql ); };
	}
}
foreach ( $BEGINS as $name => $begin ) {
	foreach ( array( 'raw write' => 'r', 'wpdb write' => 'w' ) as $writer => $write ) {
		fresh();
		$begin();
		$write( 'INSERT INTO kept VALUES (1)' );
		$sent = paged();
		check( "$name, $writer: the paged query sends no BEGIN and no COMMIT", $sent, AS_OPEN );
		check( "$name, $writer: FOUND_ROWS() counts the row", array( w( 'SELECT FOUND_ROWS()' ), $GLOBALS['wpdb']->last_result[0]->{'FOUND_ROWS()'} ?? null ), array( 1, '1' ) );
		check( "$name, $writer: nothing is committed", committed(), 0 );
		r( 'ROLLBACK' );
		check( "$name, $writer: ROLLBACK removes the row", committed(), 0 );
	}
}

// ---- What keeps the transaction open ---------------------------------------
$KEEPS = array_column( $CASES['keeps'], 'sql', 'name' );
foreach ( $KEEPS as $name => $statements ) {
	fresh();
	$GLOBALS['raw']->begin_transaction();
	foreach ( $statements as $s ) {
		r( $s );
	}
	r( 'INSERT INTO kept VALUES (1)' );
	check( "$name: the transaction stays open", paged(), AS_OPEN );
	r( 'ROLLBACK' );
	check( "$name: ROLLBACK removes the row written after it", committed(), 0 );
}

// ---- In doubt: MySQL may have closed it, so only what is sent is checked -----
foreach ( array_column( $CASES['unsure'], 'sql', 'name' ) as $name => $statements ) {
	fresh();
	foreach ( $statements as $s ) {
		r( $s );
	}
	check( "$name: in doubt, no BEGIN is sent", paged(), AS_OPEN );
}

// ---- What closes it: the next paged query pins its own connection again -----
foreach ( array_column( $CASES['closes'], 'steps', 'name' ) as $name => $steps ) {
	fresh();
	foreach ( $steps as list( $door, $sql ) ) {
		$door( $sql );
	}
	check( "$name: the next paged query is wrapped", paged(), PINNED );
	check( "$name: and the one after it", paged(), PINNED );
}

// ---- Replies that failed ----------------------------------------------------
$LOST  = array( 'ok' => false, 'error' => 'Connection lost: The server closed the connection.' );
$ERROR = array( 'ok' => false, 'error' => 'injected', 'errno' => 1180 );

fresh();
$FAIL = array( 'START TRANSACTION', $ERROR );
w( 'START TRANSACTION' );
check( 'a BEGIN that failed opens nothing', paged(), PINNED );

fresh();
r( 'BEGIN' );
r( 'INSERT INTO kept VALUES (1)' );
$FAIL = array( 'COMMIT', $ERROR );
w( 'COMMIT' );
check( 'a COMMIT that failed closes nothing', paged(), AS_OPEN );
r( 'ROLLBACK' );
check( 'a COMMIT that failed: ROLLBACK removes the row', committed(), 0 );
check( 'and then the paged query is wrapped', paged(), PINNED );

// A lost connection: the drop-in cannot know what the server holds, so it sends
// no BEGIN until a COMMIT or a ROLLBACK answers.
fresh();
r( 'BEGIN' );
$FAIL = array( 'ROLLBACK', $LOST );
w( 'ROLLBACK' );
check( 'a lost connection closes nothing', paged(), AS_OPEN );
w( 'ROLLBACK' );
check( 'the next ROLLBACK that answers closes it', paged(), PINNED );

fresh();
$FAIL = array( 'BEGIN', $ERROR );
$SENT = array();
w( PAGED );
check( 'the own BEGIN failed: no COMMIT and no count', $SENT, array( 'BEGIN', PAGED ) );
check( 'and the next paged query tries again', paged(), PINNED );

// Text built to make the parser backtrack is read in bounded time, and the answer is the safe one.
$SLOW = array(
	'repeated definers'                        => 'DROP ' . str_repeat( 'DEFINER=current_user ', 28 ) . '!',
	'definers joined by comments'              => 'DROP ' . str_repeat( 'definer=x/**/', 40 ) . '!',
	'an unterminated string of escaped quotes' => "SET a='" . str_repeat( "\\'", 100000 ),
	'an unterminated double quoted string'     => 'SET a="' . str_repeat( '\\"', 100000 ),
	'unterminated comments'                    => 'SET a=1 ' . str_repeat( '/*', 100000 ),
	'deep parentheses'                         => 'SET a=' . str_repeat( '(', 100000 ) . str_repeat( ')', 100000 ),
);
foreach ( $SLOW as $name => $sql ) {
	fresh();
	r( 'BEGIN' );
	$at = microtime( true );
	skyphusion_hd_txn_note( $sql );
	check( "$name: read in bounded time", microtime( true ) - $at < 1, true );
	check( "$name: the transaction stays open", skyphusion_hd_in_tx(), true );
	r( 'ROLLBACK' );
}

$admin->exec( 'DROP DATABASE IF EXISTS pf_txn_state_extra' );
$admin->exec( "DROP DATABASE $DB" );
echo "$runs checks, $fails failed\n";
exit( $fails ? 1 : 0 );
