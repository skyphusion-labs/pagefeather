<?php
/**
 * The PHP side of tests/a2/install-strict-test.mjs (#4514).
 *
 *   php install-strict.php reset <db>    drop and make the database; print the server's global sql_mode
 *   php install-strict.php tables <db>   print the tables of the database, one on each line
 *
 * Included as auto_prepend_file, it is the Worker bridge of the install: each statement runs on one real MySQL
 * connection (PF_TEST_DB). Hyperdrive resets the session after each statement (tests/a2/probe E1), so this
 * bridge does the same outside a transaction: a SET of sql_mode does not reach the next statement.
 */
function pf_strict_connect( $db ) {
	$dsn = 'mysql:host=' . getenv( 'PF_TEST_MYSQL_HOST' ) . ';port=' . getenv( 'PF_TEST_MYSQL_PORT' ) . ( $db ? ";dbname=$db" : '' );
	return new PDO( $dsn, getenv( 'PF_TEST_MYSQL_ADMIN_USER' ), getenv( 'PF_TEST_MYSQL_ADMIN_PASSWORD' ), array( PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION ) );
}

if ( isset( $argv[1] ) && in_array( $argv[1], array( 'reset', 'tables' ), true ) ) {
	$db = $argv[2];
	if ( ! preg_match( '/^pf_install_strict_[a-z]+$/', $db ) ) {
		exit( 3 );
	}
	$pdo = pf_strict_connect( '' );
	if ( 'reset' === $argv[1] ) {
		$pdo->exec( "DROP DATABASE IF EXISTS `$db`" );
		$pdo->exec( "CREATE DATABASE `$db` DEFAULT CHARACTER SET utf8mb4" );
		echo $pdo->query( 'SELECT @@global.sql_mode' )->fetchColumn();
	} else {
		foreach ( $pdo->query( "SHOW TABLES FROM `$db`" )->fetchAll( PDO::FETCH_COLUMN ) as $t ) {
			echo "$t\n";
		}
	}
	exit( 0 );
}

$_SERVER['HTTP_HOST']       = 'wp.invalid';
$_SERVER['SERVER_NAME']     = 'wp.invalid';
$_SERVER['SERVER_PROTOCOL'] = 'HTTP/1.1';
$_SERVER['REQUEST_METHOD']  = 'GET';
$_SERVER['REQUEST_URI']     = '/_install';

$GLOBALS['pf_strict_tx'] = false;
function skyphusion_worker_call( $json ) {
	static $conn = null;
	$m = json_decode( $json, true );
	if ( ! isset( $m['mysql'] ) ) {
		return json_encode( array( 'ok' => false, 'error' => 'not a database message' ) );
	}
	if ( null === $conn ) {
		$conn = pf_strict_connect( getenv( 'PF_TEST_DB' ) );
	}
	$sql = $m['mysql'];
	try {
		$st = $conn->query( $sql );
		if ( 0 === $st->columnCount() ) {
			$reply = array( 'ok' => true, 'affected' => $st->rowCount(), 'insert_id' => (int) $conn->lastInsertId() );
		} else {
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
			$reply = array( 'ok' => true, 'columns' => $names, 'rows' => $rows );
		}
		$st->closeCursor();
	} catch ( PDOException $e ) {
		fwrite( STDERR, 'mysql error ' . ( isset( $e->errorInfo[1] ) ? $e->errorInfo[1] : 0 ) . "\n" );
		$reply = array( 'ok' => false, 'error' => $e->getMessage(), 'errno' => isset( $e->errorInfo[1] ) ? $e->errorInfo[1] : 2000 );
	}
	if ( preg_match( '/^\s*(BEGIN|START\s+TRANSACTION)\b/i', $sql ) ) {
		$GLOBALS['pf_strict_tx'] = true;
	} elseif ( preg_match( '/^\s*(COMMIT|ROLLBACK)\b/i', $sql ) ) {
		$GLOBALS['pf_strict_tx'] = false;
	}
	if ( ! $GLOBALS['pf_strict_tx'] ) {
		$conn->exec( 'SET SESSION sql_mode = DEFAULT' );
	}
	return json_encode( $reply );
}
