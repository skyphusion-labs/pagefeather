<?php
// The PHP half of object-cache-oversize-option.test.mjs (pagefeather#1595). Do not run it by hand.
//
// The drop-in is the real one (php/object-cache-js.php). post_message_to_js writes each op to stdout and reads the reply
// from stdin, so the Node test answers with the real objectCacheOp. The PHP array stands in for the database.
// The model covers alloptions for autoloaded options and individual keys for other options. It omits the
// notoptions lookup and initialization, the forced alloptions read during update, and the cache changes
// when an option switches autoload mode (#3967). It does not load WordPress core.
//   php object-cache-oversize-option-wp.php <autoload: yes|no> <bytes of the new value>

function send( $line ) {
	fwrite( STDOUT, $line . "\n" );
	fflush( STDOUT );
}
function post_message_to_js( $json ) {
	send( 'OC ' . $json );
	return rtrim( (string) fgets( STDIN ), "\n" );
}
function is_multisite() { return false; }
function get_current_blog_id() { return 1; }
function wp_suspend_cache_addition() { return false; }
require __DIR__ . '/../php/object-cache-js.php';

$autoload = 'yes' === $argv[1];
$size     = (int) $argv[2];
$db       = array( 'pf_probe' => 'OLD' );

// One request: the node test starts its own request state, and the drop-in starts with empty memory. $kind is 'warm'
// (the same isolate as before) or 'cold' (a new isolate: empty L1, the same L2).
function request( $kind ) {
	send( 'REQUEST ' . $kind );
	fgets( STDIN );
	$GLOBALS['cache'] = new JS_Object_Cache();
}
function load_alloptions() {
	global $cache, $db, $autoload;
	$all = $cache->get( 'alloptions', 'options' );
	if ( ! $all ) {
		$all = $autoload ? $db : array();
		$all['blogname'] = 'x';
		$cache->add( 'alloptions', $all, 'options' );
	}
	return $all;
}
function get_opt( $name ) {
	global $cache, $db;
	$all = load_alloptions();
	if ( isset( $all[ $name ] ) ) {
		return $all[ $name ];
	}
	$v = $cache->get( $name, 'options' );
	if ( false === $v ) {
		$v = $db[ $name ];
		$cache->add( $name, $v, 'options' );
	}
	return $v;
}
function update_opt( $name, $value ) {
	global $cache, $db, $autoload;
	get_opt( $name );
	$db[ $name ] = $value;
	if ( $autoload ) {
		$all          = load_alloptions();
		$all[ $name ] = $value;
		$cache->set( 'alloptions', $all, 'options' );
	} else {
		$cache->set( $name, $value, 'options' );
	}
}
function seen( $v ) {
	global $size;
	return 'OLD' === $v ? 'old' : ( str_repeat( 'N', $size ) === $v ? 'new' : 'other' );
}

$out = array();
request( 'warm' );
get_opt( 'pf_probe' );
request( 'warm' );
$out['before'] = seen( get_opt( 'pf_probe' ) );
request( 'warm' );
update_opt( 'pf_probe', str_repeat( 'N', $size ) );
request( 'warm' );
$out['same_isolate'] = seen( get_opt( 'pf_probe' ) );
request( 'cold' );
$out['new_isolate'] = seen( get_opt( 'pf_probe' ) );
send( 'DONE ' . json_encode( $out ) );
