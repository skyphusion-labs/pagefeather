<?php
// Offline comparison with native SQLite. Run both with and without the reader flag.
if ( 'reader' === $argv[1] ) define( 'PF_SQLITE_READER', true );
function skyphusion_worker_call( $message ) { throw new RuntimeException( 'bridge' ); }
require __DIR__ . '/../../runtime/php/d1-pdo.php';
$native = new PDO( 'sqlite::memory:' );
$reader = new D1_PDO();
foreach ( array( "SELECT 'NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO'", "SELECT 'STRICT_TRANS_TABLES' AS `@@SESSION.sql_mode`",
	"SELECT 'A' FROM t", "SELECT 'A';", "SELECT 'A'\n", "SELECT 'A''B'", "SELECT 'A' AS x", "SELECT 'a'", "SELECT ?", "SELECT 'A' || 'B'" ) as $i => $sql ) {
	foreach ( array( array(), array( 1 ) ) as $params ) {
		$expected = 'reader' === $argv[1] && $i < 2 && ! $params;
		try { $result = $reader->d1( $sql, $params ); }
		catch ( RuntimeException $e ) {
			if ( $expected || $e->getMessage() !== 'bridge' ) throw $e;
			continue;
		}
		if ( ! $expected || array_combine( $result['columns'], $result['rows'][0] ) !== $native->query( $sql )->fetch( PDO::FETCH_ASSOC ) ) throw new Exception( $sql );
	}
}
echo "PASS $argv[1]\n";
