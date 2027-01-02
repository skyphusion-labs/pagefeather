<?php
// Run by driver-rebuild-list.test.mjs (pagefeather#4863): php driver-rebuild-list.php <plugin dir> <list|plain|batch|bunny|native> <SQL as JSON>
// The pinned driver on D1_PDO, or for 'native' on PDO SQLite, as deploy/import runs it. Each message goes to the parent as an "@call " line; the reply is one line on stdin.
// The test fails on any message of PHP: they go to the parent with the replies.
error_reporting( -1 );
ini_set( 'display_errors', 'stdout' );
function post_message_to_js( $json ) {
	fwrite( STDOUT, '@call ' . $json . "\n" );
	fflush( STDOUT );
	$line = fgets( STDIN );
	if ( false !== $line && '@fatal' === trim( $line ) ) {
		str_repeat( 'x', 500000000 ); // out of memory: a fatal that no catch takes
	}
	if ( false !== $line && '@exit' === trim( $line ) ) {
		set_error_handler(
			function () {
				exit( 0 );
			}
		);
		trigger_error( 'exit in a handler' );
	}
	if ( false !== $line && '@throw' === trim( $line ) ) {
		throw new RuntimeException( 'thrown from a handler' );
	}
	// '@nest <json>': these statements run before PHP has the reply on the next line, as from a handler or destructor.
	if ( false !== $line && 0 === strpos( $line, '@nest ' ) ) {
		$nested = json_decode( substr( $line, 6 ), true );
		$line   = fgets( STDIN );
		foreach ( $nested as $sql ) {
			pf_test_statement( $sql, '@nested ' );
		}
	}
	return false === $line ? '' : $line;
}
// One statement, through the query filter first; '@do:x' asks the parent to do x, with no statement.
function pf_test_statement( $sql, $tag = '@result ' ) {
	global $dbh, $filter, $uncaught;
	if ( 0 === strpos( $sql, '@do:' ) ) {
		post_message_to_js( json_encode( array( 'test_do' => substr( $sql, 4 ) ) ) );
		return;
	}
	// '@failures': what the D1 layer kept about the statements that failed.
	if ( '@failures' === $sql ) {
		fwrite( STDOUT, $tag . json_encode( array( 'ok' => true, 'rows' => D1_PDO::$failures ) ) . "\n" );
		return;
	}
	// '@raw:<SQL>': past the driver, on its SQLite connection. In 'native' mode the parent cannot reach that database.
	if ( 0 === strpos( $sql, '@raw:' ) ) {
		$rows = $dbh->get_connection()->get_pdo()->query( substr( $sql, 5 ) )->fetchAll( PDO::FETCH_NUM );
		fwrite( STDOUT, $tag . json_encode( array( 'ok' => true, 'rows' => $rows ) ) . "\n" );
		return;
	}
	// '@assoc:<sql>': the rows with their column names.
	$fetch = PDO::FETCH_NUM;
	if ( 0 === strpos( $sql, '@assoc:' ) ) {
		$sql   = substr( $sql, 7 );
		$fetch = PDO::FETCH_ASSOC;
	}
	if ( $filter ) {
		$filter( $sql );
	}
	try {
		$rows   = $dbh->query( $sql )->fetchAll( $fetch );
		$result = array( 'ok' => true, 'rows' => $rows );
	} catch ( Throwable $e ) {
		if ( $uncaught ) {
			$uncaught = false;
			throw $e;
		}
		$result = array( 'ok' => false, 'error' => $e->getMessage() );
		if ( getenv( 'PF_TEST_ERROR_INFO' ) && $e instanceof PDOException ) {
			$result['info'] = array( $e->getCode(), $e->errorInfo );
		}
	}
	fwrite( STDOUT, $tag . json_encode( $result ) . "\n" );
}
if ( 'list' === $argv[2] ) {
	define( 'JS_SQL_LIST', true );
}
// 'batch': a database that runs a list in one transaction and commits each other statement (pagefeather#5264).
// 'bunny': the same on Bunny Database, which can turn foreign keys off in a batch.
if ( 'batch' === $argv[2] || 'bunny' === $argv[2] ) {
	define( 'JS_SQL_BATCH', 'bunny' === $argv[2] ? 'bunny' : true );
}
// 'wpdb': each statement passes the query filter of php/real-transactions.php first, as through $wpdb.
$filter = null;
if ( 'wpdb' === ( $argv[4] ?? '' ) ) {
	define( 'JS_REAL_TRANSACTIONS', true );
	function add_filter( $hook, $callback ) {
		$GLOBALS['filter'] = $callback;
	}
	require dirname( __DIR__ ) . '/php/real-transactions.php';
	$filter = $GLOBALS['filter'];
}

require $argv[1] . '/wp-includes/database/load.php';
require dirname( __DIR__ ) . '/php/d1-dialect.php';
require dirname( __DIR__ ) . '/php/d1-pdo.php';

$dbh = new WP_MySQL_On_SQLite( 'mysql-on-sqlite:path=:memory:;dbname=wp', null, null, 'native' === $argv[2] ? array() : array( 'sqlite_pdo' => new D1_PDO() ) );
$dbh->setAttribute( PDO::ATTR_STRINGIFY_FETCHES, true );
// 'log': each statement that the driver sends to SQLite goes to the parent as an "@sql " line.
if ( 'log' === ( $argv[4] ?? '' ) ) {
	$dbh->get_connection()->set_query_logger(
		function ( $sql ) {
			fwrite( STDOUT, '@sql ' . json_encode( $sql ) . "\n" );
		}
	);
}
fwrite( STDOUT, "@ready\n" );
$todo     = json_decode( $argv[3], true );
$uncaught = in_array( '@throw', $todo, true ); // the first failure is not caught
$run      = function () use ( &$todo ) {
	while ( $todo ) {
		$sql = array_shift( $todo );
		if ( ! in_array( $sql, array( '@fatal', '@exit', '@throw' ), true ) ) {
			pf_test_statement( $sql );
		}
	}
};
// A reply '@fatal', '@exit' or '@throw' ends PHP inside the statement: the statements after it run as shutdown code does.
if ( array_intersect( array( '@fatal', '@exit', '@throw' ), $todo ) ) {
	ini_set( 'memory_limit', '128M' );
	register_shutdown_function( $run );
}
$run();
