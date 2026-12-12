<?php
// The Deno HTTP host mounts the plugin. Verify the option list passed to core.
$autoloaded = array();
$primes     = array();
$installing = false;
$callback   = null;

function add_action( $name, $callback, $priority ) {
	if ( 'muplugins_loaded' !== $name || 0 !== $priority ) {
		throw new RuntimeException( 'Expected the early must-use plugin hook.' );
	}
	$GLOBALS['callback'] = $callback;
}

function wp_installing() {
	return $GLOBALS['installing'];
}

function wp_load_alloptions() {
	return $GLOBALS['autoloaded'];
}

function wp_prime_option_caches( $options ) {
	$GLOBALS['primes'][] = $options;
}

require __DIR__ . '/../deno/prime-options.php';

$expected = array(
	'WPLANG',
	'current_theme',
	'theme_switched',
	'medium_crop',
	'medium_large_crop',
	'large_crop',
	'fresh_site',
	'wp_calendar_block_has_published_posts',
);

$installing = true;
$callback();
if ( $primes ) {
	throw new RuntimeException( 'Installation must skip option priming.' );
}

$installing = false;
$callback();
$autoloaded = array( 'stylesheet' => 'example-child' );
$callback();
if ( array( $expected, array_merge( $expected, array( 'theme_mods_example-child' ) ) ) !== $primes ) {
	throw new RuntimeException( 'Expected one core prime with the matching theme option when available.' );
}

echo "Deno option priming checks passed.\n";
