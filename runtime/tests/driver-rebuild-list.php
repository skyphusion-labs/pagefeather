<?php
// Run by driver-rebuild-list.test.mjs (pagefeather#4863): php driver-rebuild-list.php <plugin dir> <list|plain> <SQL as JSON>
// The pinned driver on D1_PDO. Each message goes to the parent as an "@call " line; the reply is one line on stdin.
error_reporting( E_ALL & ~E_DEPRECATED );
function post_message_to_js( $json ) {
	fwrite( STDOUT, '@call ' . $json . "\n" );
	fflush( STDOUT );
	$line = fgets( STDIN );
	return false === $line ? '' : $line;
}
if ( 'list' === $argv[2] ) {
	define( 'JS_SQL_LIST', true );
}
require $argv[1] . '/wp-includes/database/load.php';
require dirname( __DIR__ ) . '/php/d1-dialect.php';
require dirname( __DIR__ ) . '/php/d1-pdo.php';

$dbh = new WP_MySQL_On_SQLite( 'mysql-on-sqlite:path=:memory:;dbname=wp', null, null, array( 'sqlite_pdo' => new D1_PDO() ) );
$dbh->setAttribute( PDO::ATTR_STRINGIFY_FETCHES, true );
fwrite( STDOUT, "@ready\n" );
foreach ( json_decode( $argv[3], true ) as $sql ) {
	try {
		$rows = $dbh->query( $sql )->fetchAll( PDO::FETCH_NUM );
		fwrite( STDOUT, '@result ' . json_encode( array( 'ok' => true, 'rows' => $rows ) ) . "\n" );
	} catch ( Throwable $e ) {
		fwrite( STDOUT, '@result ' . json_encode( array( 'ok' => false, 'error' => $e->getMessage() ) ) . "\n" );
	}
}
