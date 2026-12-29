<?php
// #4916: a failed SELECT DATABASE() names the database error where errors show (local), and not on a deploy.
// The block is cut from the real php/wp-config.php. The bridge reply is made up.
$src   = file_get_contents( __DIR__ . '/../php/wp-config.php' );
$start = strpos( $src, "if ( defined( 'PAGEFEATHER_HYPERDRIVE' )" );
$end   = strpos( $src, '// In the checkout Container' );
if ( false === $start || false === $end || $end <= $start ) {
	fwrite( STDERR, "FAIL: the schema read block is not in wp-config.php\n" );
	exit( 1 );
}
$block = substr( $src, $start, $end - $start );
function post_message_to_js( $message ) {
	return json_encode( $GLOBALS['reply'] );
}
define( 'PAGEFEATHER_HYPERDRIVE', true );

$failed = 0;
function message_for( $block, $reply ) {
	$GLOBALS['reply'] = $reply;
	try {
		eval( $block );
	} catch ( RuntimeException $e ) {
		return $e->getMessage();
	}
	return '(no exception)';
}
function check( $name, $want, $got ) {
	global $failed;
	if ( $want !== $got ) {
		++$failed;
	}
	echo ( $want === $got ? 'ok   ' : 'FAIL ' ) . $name . ( $want === $got ? '' : ': ' . $got ) . "\n";
}

$plain  = 'Hyperdrive could not read the selected database.';
$denied = array( 'ok' => false, 'error' => "Access denied for user 'pf'@'localhost' (using password: YES)", 'errno' => 1045 );
// WP_DEBUG is not defined yet: no wp-runtime.php, so this is a local run.
check( 'local: the message names the database error', "$plain Database error 1045: {$denied['error']}", message_for( $block, $denied ) );
check( 'local: an error with no number is named too', "$plain Database error 0: MYSQL_TRANSPORT_INVALID", message_for( $block, array( 'ok' => false, 'error' => 'MYSQL_TRANSPORT_INVALID' ) ) );
check( 'local: a reply with no error keeps the plain message', $plain, message_for( $block, array( 'ok' => true, 'rows' => array( array( '' ) ) ) ) );
define( 'WP_DEBUG', false ); // as wp-runtime.php does on a deploy
check( 'deploy: the message holds no database error', $plain, message_for( $block, $denied ) );
exit( $failed ? 1 : 0 );
