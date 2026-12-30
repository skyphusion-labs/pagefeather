<?php
// php runtime/tests/driver-delete-alias-test.php  (pagefeather#4881; needs the driver checkout build.sh fetches)
// A copy of the pinned driver is patched with php/patch-delete-alias.py, as build.sh does, and each form of a
// multi-table DELETE runs on it: the rows that match go, the others stay.
$b2   = dirname( __DIR__ );
$from = $b2 . '/build/cache/sqlite-database-integration/packages/mysql-on-sqlite/src';
$tmp  = sys_get_temp_dir() . '/delete-alias-' . getmypid() . '-' . bin2hex( random_bytes( 4 ) );

$fail = 0;
function check( $label, $got, $want ) {
	global $fail;
	if ( $got === $want ) { echo "ok   $label\n"; return; }
	$fail++; echo "FAIL $label\n  got:  " . var_export( $got, true ) . "\n  want: " . var_export( $want, true ) . "\n";
}
function run_patch( $file ) {
	global $b2;
	exec( 'python3 -I ' . escapeshellarg( $b2 . '/php/patch-delete-alias.py' ) . ' ' . escapeshellarg( $file ) . ' 2>&1', $out, $code );
	return $code;
}

$it = new RecursiveIteratorIterator( new RecursiveDirectoryIterator( $from, FilesystemIterator::SKIP_DOTS ), RecursiveIteratorIterator::SELF_FIRST );
mkdir( $tmp );
register_shutdown_function( function () use ( $tmp ) {
	$all = new RecursiveIteratorIterator( new RecursiveDirectoryIterator( $tmp, FilesystemIterator::SKIP_DOTS ), RecursiveIteratorIterator::CHILD_FIRST );
	foreach ( $all as $f ) { $f->isDir() ? rmdir( $f->getPathname() ) : unlink( $f->getPathname() ); }
	rmdir( $tmp );
} );
foreach ( $it as $f ) {
	$to = $tmp . '/' . $it->getSubPathname();
	$f->isDir() ? mkdir( $to ) : copy( $f->getPathname(), $to );
}
$engine = $tmp . '/sqlite/class-wp-mysql-on-sqlite.php';

check( 'the patch applies to the pinned driver', run_patch( $engine ), 0 );
$patched = file_get_contents( $engine );
check( 'the patch stops when its text is not there (a second run)', 0 !== run_patch( $engine ), true );
check( 'and leaves the file alone then', file_get_contents( $engine ), $patched );
check( 'build.sh runs the patch on the driver it ships', 1, preg_match( '~^python3 php/patch-delete-alias\.py "\$wp/wp-content/plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite\.php"$~m', file_get_contents( $b2 . '/build.sh' ) ) );

require $tmp . '/load.php';

// Items 1 and 2 are of order 1, item 3 is of order 2. Each has one meta row.
function fixture() {
	$db = new WP_MySQL_On_SQLite( 'mysql-on-sqlite:path=:memory:;dbname=app' );
	$db->query( 'CREATE TABLE items (order_item_id bigint PRIMARY KEY, order_id bigint)' );
	$db->query( 'CREATE TABLE meta (meta_id bigint PRIMARY KEY, order_item_id bigint)' );
	$db->query( 'INSERT INTO items VALUES (1, 1), (2, 1), (3, 2)' );
	$db->query( 'INSERT INTO meta VALUES (11, 1), (12, 2), (13, 3)' );
	return $db;
}
function ids( $db, $sql ) {
	return array_map( 'intval', $db->query( $sql )->fetchAll( PDO::FETCH_COLUMN ) );
}
$forms = array(
	'AS and WHERE (WooCommerce)' => 'DELETE m FROM meta as m INNER JOIN items as i WHERE m.order_item_id = i.order_item_id AND i.order_id = 1',
	'AS and ON'                  => 'DELETE m FROM meta AS m INNER JOIN items AS i ON m.order_item_id = i.order_item_id WHERE i.order_id = 1',
	'no AS and WHERE'            => 'DELETE m FROM meta m INNER JOIN items i WHERE m.order_item_id = i.order_item_id AND i.order_id = 1',
	'no AS and ON'               => 'DELETE m FROM meta m INNER JOIN items i ON m.order_item_id = i.order_item_id WHERE i.order_id = 1',
	'comma join'                 => 'DELETE m FROM meta m, items i WHERE m.order_item_id = i.order_item_id AND i.order_id = 1',
	'comma join with AS'         => 'DELETE `m` FROM `meta` AS `m`, `items` AS `i` WHERE m.order_item_id = i.order_item_id AND i.order_id = 1',
);
foreach ( $forms as $label => $sql ) {
	try {
		$db = fixture();
		$db->query( $sql );
		check( "$label: only the meta rows of order 1 go", ids( $db, 'SELECT meta_id FROM meta ORDER BY meta_id' ), array( 13 ) );
		check( "$label: the joined table keeps its rows", ids( $db, 'SELECT order_item_id FROM items ORDER BY order_item_id' ), array( 1, 2, 3 ) );
	} catch ( Throwable $e ) {
		check( $label, get_class( $e ) . ': ' . $e->getMessage(), 'no error' );
	}
}

echo $fail ? "$fail FAILED\n" : "all passed\n";
exit( $fail ? 1 : 0 );
