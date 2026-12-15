<?php
/**
 * #1825: queries per guest page on a database with no triggers (PlanetScale / Vitess), approach A.
 * There JS_OBJECT_CACHE_VERSIONED is not defined (OBJECT_CACHE_VERSIONS=0, #1721) and options never persist across
 * requests (#491), so every request read each not-autoloaded option with its own single-row query: about 34 wp_options
 * reads in about 80 calls per guest page. php/option-prime.php now primes the learned list in ONE IN query there too.
 *
 * The stub models core's two paths with one counter: get_option() on a name that is not in the request cache sends
 * `SELECT option_value ... LIMIT 1` through the `query` filter and counts one query; wp_prime_option_caches() sends ONE
 * `... IN (...)` query for the names the request cache does not hold and fills it. The stubs encode core's behavior as
 * read from wp-includes/option.php; the live cell that proves the real gain is named in the PR.
 *
 * Run: php runtime/tests/option-prime-queries-test.php
 */
define( 'SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES', 524288 ); // the budget the plugin ships; a plugin that ignores it fails below.
define( 'PAGEFEATHER_HYPERDRIVE', true ); // approach A; JS_OBJECT_CACHE_VERSIONED is NOT defined on purpose.

$GLOBALS['db_opts'] = array(); // the database: name => value
$GLOBALS['cache']   = array(); // the request cache
$GLOBALS['queries'] = array(); // every statement the request sent
$GLOBALS['filters'] = array(); $GLOBALS['actions'] = array();
function add_filter( $h, $cb, $p = 10, $n = 1 ) { $GLOBALS['filters'][ $h ][] = $cb; return true; }
function add_action( $h, $cb, $p = 10, $n = 1 ) { $GLOBALS['actions'][ $h ][] = $cb; return true; }
function maybe_serialize( $v ) { return is_array( $v ) || is_object( $v ) ? serialize( $v ) : $v; }
function q( $sql ) {
	foreach ( $GLOBALS['filters']['query'] ?? array() as $cb ) { $sql = $cb( $sql ); }
	$GLOBALS['queries'][] = $sql;
	$GLOBALS['wpdb']->num_queries++;
	return $sql;
}
function get_option( $k, $d = false ) {
	if ( 'skyphusion_hot_options' === $k ) { return $GLOBALS['db_opts'][ $k ] ?? $d; } // autoloaded: it arrives with alloptions, no query
	if ( array_key_exists( $k, $GLOBALS['cache'] ) ) { return $GLOBALS['cache'][ $k ] ?? $d; }
	q( "SELECT option_value FROM wp_options WHERE option_name = '$k' LIMIT 1" );
	$GLOBALS['cache'][ $k ] = $GLOBALS['db_opts'][ $k ] ?? null;
	return $GLOBALS['cache'][ $k ] ?? $d;
}
function update_option( $k, $v, $autoload = null ) {
	q( "UPDATE wp_options SET option_value = 'x' WHERE option_name = '$k'" );
	$GLOBALS['db_opts'][ $k ] = $v; $GLOBALS['cache'][ $k ] = $v; return true;
}
function wp_prime_option_caches( $names ) {
	$todo = array_values( array_filter( $names, static fn( $n ) => ! array_key_exists( $n, $GLOBALS['cache'] ) ) );
	if ( ! $todo ) { return; }
	q( "SELECT option_name, option_value FROM wp_options WHERE option_name IN ('" . implode( "','", $todo ) . "')" );
	$rows = array();
	foreach ( $todo as $n ) {
		$GLOBALS['cache'][ $n ] = $GLOBALS['db_opts'][ $n ] ?? null;
		if ( isset( $GLOBALS['db_opts'][ $n ] ) ) { $rows[] = (object) array( 'option_name' => $n, 'option_value' => $GLOBALS['db_opts'][ $n ] ); }
	}
	$GLOBALS['wpdb']->last_result = $rows;
}
class Stub_DB { public $options = 'wp_options'; public $num_queries = 0; public $last_result = array(); }

const NAMES = 34;
function wp_names() { $o = array(); for ( $i = 0; $i < NAMES; $i++ ) { $o[] = "wc_opt_$i"; } return $o; }
foreach ( wp_names() as $n ) { $GLOBALS['db_opts'][ $n ] = "v$n"; }

// One guest page: the plugin loads, then the page reads its 34 not-autoloaded options, then shutdown runs.
function guest_page() {
	$GLOBALS['cache'] = array(); $GLOBALS['queries'] = array(); $GLOBALS['filters'] = array(); $GLOBALS['actions'] = array();
	$GLOBALS['wpdb'] = new Stub_DB();
	$GLOBALS['skyphusion_option_prime_loaded'] = false;
	require __DIR__ . '/../php/option-prime.php';
	foreach ( wp_names() as $n ) { get_option( $n ); }
	foreach ( $GLOBALS['actions']['shutdown'] ?? array() as $cb ) { $cb(); }
	return count( $GLOBALS['queries'] );
}
function singles() { return count( array_filter( $GLOBALS['queries'], static fn( $s ) => 0 === strpos( $s, 'SELECT option_value FROM wp_options WHERE option_name = ' ) ) ); }

$fail = 0;
function ok( $label, $cond ) { global $fail; echo ( $cond ? 'PASS ' : 'FAIL ' ) . $label . "\n"; if ( ! $cond ) { $fail++; } }

$n1 = guest_page();  // learns the 34 names (34 single reads, then one write of the list)
ok( 'page 1 learns the list: 34 single reads and one write', 34 === singles() && 35 === $n1 );
$n2 = guest_page();  // the list is autoloaded; this page primes it
echo "queries per guest page: first $n1, then $n2\n";
ok( 'page 2: no single-row wp_options read left', 0 === singles() );
ok( 'page 2: the 34 reads are ONE IN query', 1 === $n2 && 0 === strpos( $GLOBALS['queries'][0], 'SELECT option_name, option_value FROM wp_options WHERE option_name IN (' ) );
ok( 'page 2: no write (nothing new to learn)', 0 === count( array_filter( $GLOBALS['queries'], static fn( $s ) => 0 === strpos( $s, 'UPDATE' ) ) ) );
ok( 'every page after that stays at one', 1 === guest_page() && 1 === guest_page() );

// The total-bytes budget (#2585 review): a prime loads VALUES on every request, so the list may not grow past
// SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES of values. 12 options of 60,000 bytes each (every one under the 64 KB per-name cap)
// are 720,000 bytes: without the budget the whole list is learned and every request loads all of it.
function loaded_bytes() {
	$b = 0;
	foreach ( $GLOBALS['wpdb']->last_result as $r ) { $b += strlen( (string) $r->option_value ); }
	return $b;
}
function listed_bytes() {
	$b = 0;
	foreach ( $GLOBALS['db_opts']['skyphusion_hot_options'] ?? array() as $n ) { $b += strlen( (string) ( $GLOBALS['db_opts'][ $n ] ?? '' ) ); }
	return $b;
}
$GLOBALS['db_opts'] = array();
$big = array();
for ( $i = 0; $i < 12; $i++ ) { $big[] = "big_$i"; $GLOBALS['db_opts'][ "big_$i" ] = str_repeat( 'v', 60000 ); }
function big_page( $names ) {
	$GLOBALS['cache'] = array(); $GLOBALS['queries'] = array(); $GLOBALS['filters'] = array(); $GLOBALS['actions'] = array();
	$GLOBALS['wpdb'] = new Stub_DB();
	$GLOBALS['skyphusion_option_prime_loaded'] = false;
	require __DIR__ . '/../php/option-prime.php';
	foreach ( $names as $n ) { get_option( $n ); }
	foreach ( $GLOBALS['actions']['shutdown'] ?? array() as $cb ) { $cb(); }
}
big_page( $big );
ok( 'budget: the learned list holds at most the budget in values (' . listed_bytes() . ' of ' . SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES . ')', listed_bytes() <= SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES && listed_bytes() > 0 );
big_page( $big );
ok( 'budget: a prime loads at most the budget (' . loaded_bytes() . ' bytes)', loaded_bytes() <= SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES );
// An older list (learned before the budget) over the budget is trimmed on the next request.
$GLOBALS['db_opts']['skyphusion_hot_options'] = $big;
big_page( array() );
ok( 'budget: an over-budget list is trimmed at shutdown', listed_bytes() <= SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES && count( $GLOBALS['db_opts']['skyphusion_hot_options'] ) < 12 );

echo $fail ? "\n$fail FAILED\n" : "\nALL PASS\n";
exit( $fail ? 1 : 0 );
