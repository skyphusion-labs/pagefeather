<?php
// php runtime/tests/r2-refused-put-test.php
// A put that R2 refuses, or does not answer, must show as an upload error (#4919). PHP 8.3 copy(),
// file_put_contents() and move_uploaded_file() drop the result of the close, and fclose() returns true on
// every version, so php/r2-uploads.php records the key and the WordPress upload hooks report it. This test
// calls the hooks itself and does not read what copy() returns, so it holds on 8.3 and on later versions.

ini_set( 'display_errors', '1' );
error_reporting( E_ALL );
echo 'PHP ' . PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION . "\n";
$fail = 0;
function check( $label, $got, $want ) {
	global $fail;
	if ( $got === $want ) { echo "ok   $label\n"; return; }
	$fail++;
	echo "FAIL $label\n  got:  " . var_export( $got, true ) . "\n  want: " . var_export( $want, true ) . "\n";
}

// ---- A stub Worker. $GLOBALS['refuse'][key] = how many puts of that key fail. ----
function skyphusion_worker_call( $json ) {
	$op  = json_decode( $json, true )['r2'];
	$key = $op['key'] ?? ( $op['to'] ?? '' );
	$GLOBALS['ops'][] = $op['op'] . ' ' . $key;
	if ( 'put' === $op['op'] ) {
		if ( ( $GLOBALS['refuse'][ $key ] ?? 0 ) > 0 ) {
			--$GLOBALS['refuse'][ $key ];
			return json_encode( array( 'ok' => false, 'error' => 'timed out' ) );
		}
		$GLOBALS['files'][ $key ] = base64_decode( $op['body'] );
		return json_encode( array( 'ok' => true ) );
	}
	if ( 'head' === $op['op'] ) {
		if ( $GLOBALS['head_fails'] ) { return json_encode( array( 'ok' => false, 'error' => 'timed out' ) ); }
		return json_encode( isset( $GLOBALS['files'][ $key ] ) ? array( 'ok' => true, 'found' => true, 'size' => strlen( $GLOBALS['files'][ $key ] ), 'mtime' => 1 ) : array( 'ok' => true, 'found' => false ) );
	}
	if ( 'get' === $op['op'] ) {
		return json_encode( isset( $GLOBALS['files'][ $key ] ) ? array( 'ok' => true, 'found' => true, 'body' => base64_encode( $GLOBALS['files'][ $key ] ), 'size' => strlen( $GLOBALS['files'][ $key ] ), 'mtime' => 1 ) : array( 'ok' => true, 'found' => false ) );
	}
	// 'release' answers only where the Worker keeps the reservation; approach A does not know it.
	if ( 'release' === $op['op'] && $GLOBALS['worker_releases'] ) { return json_encode( array( 'ok' => true, 'released' => true ) ); }
	return json_encode( array( 'ok' => false, 'error' => 'unknown r2 op' ) );
}

class Fake_Db {
	public $options = 'wp_options';
	public $deleted = array();
	public function prepare( $sql, ...$args ) { return array( $sql, $args ); }
	public function query( $q ) {
		if ( 0 === strpos( $q[0], 'DELETE' ) ) { $this->deleted[] = $q[1][0]; }
		return 1;
	}
}

define( 'R2_UPLOADS', true );
define( 'ABSPATH', '/wordpress/' );
define( 'WP_CONTENT_DIR', '/wordpress/wp-content' );
$GLOBALS['hooks'] = array();
function add_filter( $hook, $cb, $prio = 10, $args = 1 ) { $GLOBALS['hooks'][ $hook ][ $prio ][] = array( $cb, $args ); }
function add_action( $hook, $cb, $prio = 10, $args = 1 ) {}
function apply_hook( $hook, $value, ...$more ) {
	$by_prio = $GLOBALS['hooks'][ $hook ] ?? array();
	ksort( $by_prio );
	foreach ( $by_prio as $list ) {
		foreach ( $list as list( $cb, $n ) ) { $value = $cb( ...array_slice( array_merge( array( $value ), $more ), 0, $n ) ); }
	}
	return $value;
}
function get_attached_file( $id ) { return 'r2://uploads/2026/12/a.jpg'; }
require __DIR__ . '/../php/r2-uploads.php';

function reset_world() {
	global $wpdb;
	$wpdb                       = new Fake_Db();
	$GLOBALS['files']           = array();
	$GLOBALS['refuse']          = array();
	$GLOBALS['ops']             = array();
	$GLOBALS['head_fails']      = false;
	$GLOBALS['worker_releases'] = false;
	R2_Uploads_Stream::request_clear();
	clearstatcache();
}
function handled( $key ) {
	return apply_hook( 'wp_handle_upload', array( 'file' => 'r2://' . $key, 'type' => 'image/jpeg', 'url' => 'u' ) );
}
function deletes() {
	return count( preg_grep( '/^delete /', $GLOBALS['ops'] ) );
}
$key  = 'uploads/2026/12/a.jpg';
$path = 'r2://' . $key;
$tmp  = tempnam( sys_get_temp_dir(), 'pf' );
file_put_contents( $tmp, 'jpeg bytes' );

// 1. copy(): core's move of an uploaded file.
reset_world();
$GLOBALS['refuse'][ $key ] = 99;
@copy( $tmp, $path );
check( 'copy(): a refused put is an upload error', isset( handled( $key )['error'] ), true );
check( 'copy(): no object is deleted', deletes(), 0 );

// 2. fopen, fwrite, fclose: wp_upload_bits().
reset_world();
$GLOBALS['refuse'][ $key ] = 99;
$h = fopen( $path, 'wb' );
fwrite( $h, 'jpeg bytes' );
@fclose( $h );
check( 'fwrite(): a refused put is an upload error', isset( handled( $key )['error'] ), true );

// 3. The marker of a large upload.
reset_world();
$GLOBALS['refuse'][ $key ] = 99;
file_put_contents( $tmp, "R2STAGED\n" . json_encode( array( 'key' => 'staging/x', 'size' => 5, 'sniffed' => 'image/jpeg' ) ) );
@copy( $tmp, $path );
check( 'large upload: a refused marker put is an upload error', isset( handled( $key )['error'] ), true );
check( 'large upload: no object is deleted', deletes(), 0 );
file_put_contents( $tmp, 'jpeg bytes' );

// 4. Controls.
reset_world();
copy( $tmp, $path );
check( 'a put that succeeds gives no error', isset( handled( $key )['error'] ), false );
reset_world();
$GLOBALS['refuse'][ $key ] = 1; // stream_close() sends the put again
@copy( $tmp, $path );
check( 'a refused put whose second try succeeds gives no error', array( isset( handled( $key )['error'] ), isset( $GLOBALS['files'][ $key ] ) ), array( false, true ) );
reset_world();
$GLOBALS['refuse'][ $key ] = 2;
@copy( $tmp, $path );
copy( $tmp, $path );
check( 'a later copy that succeeds clears the record', isset( handled( $key )['error'] ), false );

// 5. The reserved name. Approach A keeps it as an option row.
$row = R2_Uploads_Stream::reserved_option( $key );
reset_world();
$GLOBALS['refuse'][ $key ] = 99;
@copy( $tmp, $path );
handled( $key );
check( 'no object: the name is released', $wpdb->deleted, array( $row ) );
reset_world();
$GLOBALS['files'][ $key ]  = 'old';
$GLOBALS['refuse'][ $key ] = 99;
@copy( $tmp, $path );
handled( $key );
check( 'the object is there: the name is kept', $wpdb->deleted, array() );
reset_world();
$GLOBALS['refuse'][ $key ] = 99;
@copy( $tmp, $path );
$GLOBALS['head_fails'] = true;
handled( $key );
check( 'a failed head keeps the name', $wpdb->deleted, array() );
reset_world();
$GLOBALS['worker_releases'] = true;
$GLOBALS['refuse'][ $key ]  = 99;
@copy( $tmp, $path );
handled( $key );
check( 'the Worker is asked to release its reservation', in_array( 'release ' . $key, $GLOBALS['ops'], true ), true );
check( 'and the option row is left alone', $wpdb->deleted, array() );

// 6. A generated size that R2 refused is not listed.
reset_world();
$meta = array( 'file' => '2026/12/a.jpg', 'sizes' => array( 'thumbnail' => array( 'file' => 'a-150x150.jpg' ), 'medium' => array( 'file' => 'a-300x300.jpg' ) ) );
$GLOBALS['refuse']['uploads/2026/12/a-150x150.jpg'] = 99;
@file_put_contents( 'r2://uploads/2026/12/a-150x150.jpg', 'x' );
file_put_contents( 'r2://uploads/2026/12/a-300x300.jpg', 'x' );
foreach ( array( 'wp_generate_attachment_metadata', 'wp_update_attachment_metadata' ) as $hook ) {
	check( "$hook drops only the refused size", array_keys( apply_hook( $hook, $meta, 7 )['sizes'] ), array( 'medium' ) );
}

unlink( $tmp );
echo $fail ? "\n$fail CASE(S) FAILED\n" : "\nALL CASES PASS\n";
exit( $fail ? 1 : 0 );
