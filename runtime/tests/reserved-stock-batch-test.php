<?php
/**
 * #1825: statements per shop page for WooCommerce's reserved-stock reads. Store API QuantityLimits asks
 * ReserveStock::get_reserved_stock() once per stock-managed product; each ask is one round trip. php/reserved-stock-batch.php
 * answers all of them from one grouped statement (Hyperdrive_WPDB calls skyphusion_reserved_stock_reply() for a SELECT, and
 * skyphusion_hd_call() calls skyphusion_reserved_stock_note() for every statement).
 *
 * The stub bridge counts every statement that reaches it and runs it on SQLite in memory, so the test also checks that each
 * grouped answer equals the answer of the per-product statement. The two WooCommerce statement texts are copied from
 * ReserveStock::get_query_for_reserved_stock (WooCommerce 11.4.2, the posts form and the HPOS form). The wpdb state findings
 * (last_result, the mysqli door, the DB error) are in reserved-stock-wpdb-test.php, on the real class-wpdb.php.
 *
 * Run: php runtime/tests/reserved-stock-batch-test.php
 */
define( 'PAGEFEATHER_HYPERDRIVE', true );
$GLOBALS['bridge']     = array();
$GLOBALS['fail_batch'] = false;

// The stub bridge runs every statement on a real SQL engine (SQLite in memory), so the status condition of a statement is
// evaluated, not guessed: the grouped statement and the per-product statement give their own answers from the same rows.
$GLOBALS['pdo'] = class_exists( 'Pdo\\Sqlite' ) ? new Pdo\Sqlite( 'sqlite::memory:' ) : new PDO( 'sqlite::memory:' );
$GLOBALS['pdo']->setAttribute( PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION );
$GLOBALS['pdo']->{ method_exists( $GLOBALS['pdo'], 'createFunction' ) ? 'createFunction' : 'sqliteCreateFunction' }( 'NOW', static function () { return '2026-01-01 00:00:00'; }, 0 );
foreach ( array(
	'CREATE TABLE wp_posts (ID INTEGER PRIMARY KEY, post_status TEXT)',
	'CREATE TABLE wp_wc_orders (id INTEGER PRIMARY KEY, status TEXT)',
	'CREATE TABLE wp_wc_reserved_stock (order_id INTEGER, product_id INTEGER, stock_quantity INTEGER, expires TEXT, timestamp TEXT)',
) as $ddl ) { $GLOBALS['pdo']->exec( $ddl ); }

/** One order in $status with its holds, product id => quantity. */
function order( $id, $status, array $holds ) {
	$GLOBALS['pdo']->exec( "INSERT INTO wp_posts VALUES ($id, '$status')" );
	$GLOBALS['pdo']->exec( "INSERT INTO wp_wc_orders VALUES ($id, '$status')" );
	foreach ( $holds as $pid => $qty ) { $GLOBALS['pdo']->exec( "INSERT INTO wp_wc_reserved_stock VALUES ($id, $pid, $qty, '2027-01-01 00:00:00', '2025-01-01 00:00:00')" ); }
}
// The six statuses that WooCommerce counts, one status that it does not count, and one that only a filtered list counts.
const COUNTED = array( 'wc-checkout-draft', 'wc-pending', 'wc-failed', 'wc-processing', 'wc-on-hold', 'wc-completed' );
const ALL     = array( 'wc-checkout-draft', 'wc-pending', 'wc-failed', 'wc-processing', 'wc-on-hold', 'wc-completed', 'wc-cancelled', 'wc-awaiting_ship' );
foreach ( ALL as $i => $status ) { order( 900 + $i, $status, array( 3 => 1 << $i, 10 + $i => 2 ) ); }
order( 950, 'wc-pending', array( 7 => 4 ) );

/** The bridge, as skyphusion_hd_run() sees it. Every door ends in skyphusion_reserved_stock_note() through skyphusion_hd_call(). */
function skyphusion_hd_run( $sql ) {
	if ( function_exists( "skyphusion_reserved_stock_note" ) ) { skyphusion_reserved_stock_note( $sql ); }
	$GLOBALS['bridge'][] = $sql;
	if ( preg_match( '/^\s*(INSERT|UPDATE|DELETE)/i', $sql ) ) {
		$GLOBALS['pdo']->exec( $sql );
		return array( 'ok' => true, 'affected' => 1, 'insert_id' => 0 );
	}
	if ( preg_match( '/^\s*SELECT\b/i', $sql ) ) {
		if ( $GLOBALS['fail_batch'] && false !== strpos( $sql, 'GROUP BY' ) ) { return array( 'ok' => false, 'error' => 'boom' ); }
		$st   = $GLOBALS['pdo']->query( $sql );
		$rows = array_map( static function ( $r ) { return array_map( 'strval', $r ); }, $st->fetchAll( PDO::FETCH_NUM ) );
		return array( 'ok' => true, 'columns' => array_fill( 0, $st->columnCount(), 'c' ), 'rows' => $rows );
	}
	return array( 'ok' => true, 'columns' => array(), 'rows' => array() );
}
/** Hyperdrive_WPDB::query(), reduced to its two calls. */
function db( $sql ) {
	if ( preg_match( '/^\s*SELECT\b/i', $sql ) && function_exists( 'skyphusion_reserved_stock_reply' ) && is_array( $r = skyphusion_reserved_stock_reply( $sql ) ) ) { return $r['rows'][0][0]; }
	$r = skyphusion_hd_run( $sql );
	return $r['rows'][0][0] ?? null;
}

/** ReserveStock::quote_status_list() and get_status_clause() (WooCommerce 11.4.2). */
function quoted( array $list ) { return "'" . implode( "', '", $list ) . "'"; }
function clause( $col, array $statuses ) {
	$legacy = array( 'wc-checkout-draft', 'wc-pending' );
	$extra  = array_values( array_diff( $statuses, $legacy ) );
	if ( count( array_intersect( $legacy, $statuses ) ) !== count( $legacy ) ) { return "$col IN ( " . quoted( $statuses ) . ' )'; }
	$clause = "$col IN ( " . quoted( $legacy ) . ' )';
	return $extra ? "( $clause OR $col IN ( " . quoted( $extra ) . ' ) )' : $clause;
}
function statement( $join, $where, $pid, $ex, $tail = '' ) {
	return "\n\t\t\tSELECT COALESCE( SUM( stock_table.`stock_quantity` ), 0 ) FROM wp_wc_reserved_stock stock_table\n\t\t\tLEFT JOIN $join\n\t\t\tWHERE $where\n\t\t\tAND stock_table.`expires` > NOW()\n\t\t\tAND stock_table.`product_id` = $pid\n\t\t\tAND stock_table.`order_id` != $ex\n\t\t\t$tail";
}
function posts_form( $pid, $ex, array $statuses = COUNTED, $tail = '' ) {
	return statement( 'wp_posts posts ON stock_table.`order_id` = posts.ID', clause( 'posts.post_status', $statuses ), $pid, $ex, $tail );
}
function hpos_form( $pid, $ex, array $statuses = COUNTED, $tail = '' ) {
	return statement( 'wp_wc_orders orders ON stock_table.`order_id` = orders.id', clause( 'orders.status', $statuses ), $pid, $ex, $tail );
}
/** The per-product statement itself, run on the engine: the answer the plugin must give. */
function single( $sql ) { return (string) $GLOBALS['pdo']->query( $sql )->fetchColumn(); }

$fail = 0;
function ok( $label, $cond ) { global $fail; echo ( $cond ? 'PASS ' : 'FAIL ' ) . $label . "\n"; if ( ! $cond ) { $fail++; } }
function page( $form, $ids, $ex = 0, array $statuses = COUNTED ) {
	$GLOBALS['bridge'] = array();
	$ans = array();
	foreach ( $ids as $id ) { $ans[ $id ] = db( $form( $id, $ex, $statuses ) ); }
	return $ans;
}
$all_ok = static function ( $form, $ans, $ex = 0, array $statuses = COUNTED ) { foreach ( $ans as $id => $v ) { if ( (string) $v !== single( $form( $id, $ex, $statuses ) ) ) { return false; } } return true; };
$ids = range( 3, 18 ); // a shop page: 16 stock-managed products

// Without the plugin: one statement per product (the baseline this test is red against).
page( 'posts_form', $ids );
echo 'statements for 16 products, no plugin: ' . count( $GLOBALS['bridge'] ) . "\n";

require __DIR__ . '/../php/reserved-stock-batch.php';

foreach ( array( 'posts_form', 'hpos_form' ) as $form ) {
	skyphusion_reserved_stock_note( 'COMMIT' );
	$a = page( $form, $ids );
	ok( "$form: 16 products read in ONE statement", 1 === count( $GLOBALS['bridge'] ) );
	ok( "$form: the six statuses count (product 3 is 63), each grouped answer equals the single statement", '63' === $a[3] && '4' === $a[7] && $all_ok( $form, $a ) );
	ok( "$form: an order in each status gives the same answer alone", '2' === $a[10] && '2' === $a[11] && '2' === $a[12] && '2' === $a[13] && '2' === $a[14] && '2' === $a[15] && '0' === $a[16] && '0' === $a[17] );
	$filtered = array(
		'a list with a custom status'          => array_merge( COUNTED, array( 'wc-awaiting_ship' ) ),
		'only the two statuses of before 11.3.1' => array( 'wc-checkout-draft', 'wc-pending' ),
		'a list without the two old statuses'  => array( 'wc-processing', 'wc-cancelled' ),
	);
	foreach ( $filtered as $label => $list ) {
		$a = page( $form, $ids, 0, $list );
		ok( "$form, filtered, $label: one statement, same answers", 1 === count( $GLOBALS['bridge'] ) && $all_ok( $form, $a, 0, $list ) );
	}
	$a = page( $form, $ids, 900 );
	ok( "$form: the excluded order is honored (order 900 out: product 3 is 62, product 10 is 0)", 1 === count( $GLOBALS['bridge'] ) && '62' === $a[3] && '0' === $a[10] && $all_ok( $form, $a, 900 ) );
}

// The own-holds exclusion (woocommerce_own_stock_hold_exclusion_threshold_minutes) is for one shopper and one product:
// the statement goes to the database unchanged.
$own = "\n\t\t\tAND NOT (\n\t\t\t\tstock_table.`order_id` IN ( 900,901 )\n\t\t\t\tAND posts.post_status IN ( 'wc-checkout-draft', 'wc-pending', 'wc-failed' )\n\t\t\t\tAND stock_table.`timestamp` < '2025-06-01'\n\t\t\t)\n\t\t\t";
skyphusion_reserved_stock_note( 'COMMIT' );
$GLOBALS['bridge'] = array();
$q = posts_form( 3, 0, COUNTED, $own );
$v = db( $q );
ok( 'a statement with the own-holds exclusion reaches the database unchanged', array( $q ) === $GLOBALS['bridge'] && '60' === (string) $v );

// A write drops the memo, whichever door sends it: here the bridge itself (skyphusion_hd_run), not the db class.
$GLOBALS['bridge'] = array();
$first = db( posts_form( 3, 0 ) );
skyphusion_hd_run( "INSERT INTO wp_wc_reserved_stock VALUES (950, 3, 5, '2027-01-01 00:00:00', '2025-01-01 00:00:00')" );
$after = db( posts_form( 3, 0 ) );
ok( 'a write at the bridge drops the memo: the new hold of 5 is read (63 then 68)', '63' === $first && '68' === $after );

// The drop needs no answer from anyone: it is not skipped because something else answered.
db( posts_form( 3, 0 ) );
skyphusion_reserved_stock_note( 'COMMIT' );
$GLOBALS['bridge'] = array();
db( posts_form( 3, 0 ) );
ok( 'COMMIT drops the memo (the next read goes to the bridge)', 1 === count( $GLOBALS['bridge'] ) );

// A statement that is not WooCommerce's exact text goes to the database as before.
$GLOBALS['bridge'] = array();
db( str_replace( 'WHERE ', 'WHERE stock_table.`stock_quantity` > 1 AND ', posts_form( 3, 0 ) ) );
ok( 'an altered text is not answered from the memo (it reaches the bridge)', 1 === count( $GLOBALS['bridge'] ) && false !== strpos( $GLOBALS['bridge'][0], '> 1 AND' ) );
$GLOBALS['bridge'] = array();
db( str_replace( '= 3', '= 99999999999999999999999', posts_form( 3, 0 ) ) );
ok( 'a 23 digit id is not matched (it reaches the bridge unchanged)', 1 === count( $GLOBALS['bridge'] ) );

// A failed grouped statement: the rest of the request falls back to one statement per product, with right answers.
skyphusion_reserved_stock_note( 'UPDATE wp_wc_reserved_stock SET expires = expires' );
$GLOBALS['fail_batch'] = true;
$a = page( 'posts_form', range( 3, 7 ) );
ok( 'a failed grouped statement: the grouped try plus one statement per product, answers right', 6 === count( $GLOBALS['bridge'] ) && $all_ok( 'posts_form', $a ) );
$a = page( 'posts_form', range( 3, 7 ) );
ok( 'and it does not try the grouped statement again in that request', 5 === count( $GLOBALS['bridge'] ) );

ok( 'the plugin is wired into the build and the db class',
	false !== strpos( (string) file_get_contents( __DIR__ . '/../build.sh' ), 'php/reserved-stock-batch.php' )
	&& false !== strpos( (string) file_get_contents( __DIR__ . '/../php/hyperdrive-db.php' ), 'skyphusion_reserved_stock_reply( $query )' )
	&& false !== strpos( (string) file_get_contents( __DIR__ . '/../php/hyperdrive-db.php' ), 'skyphusion_reserved_stock_note( $sql )' )
	&& false === strpos( (string) file_get_contents( __DIR__ . '/../php/hyperdrive-db.php' ), "apply_filters( 'skyphusion_hd_reply'" ) );

echo $fail ? "\n$fail FAILED\n" : "\nALL PASS\n";
exit( $fail ? 1 : 0 );
