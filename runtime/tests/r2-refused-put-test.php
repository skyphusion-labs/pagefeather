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
			if ( $GLOBALS['put_lands'] ) { $GLOBALS['files'][ $key ] = base64_decode( $op['body'] ); } // only the answer is lost
			return json_encode( array( 'ok' => false, 'error' => 'timed out' ) );
		}
		$GLOBALS['files'][ $key ] = base64_decode( $op['body'] );
		return json_encode( array( 'ok' => true ) );
	}
	if ( 'head' === $op['op'] ) {
		if ( $GLOBALS['head_fails'] || ( $GLOBALS['fail_after_copy'] && preg_grep( '/^copy /', $GLOBALS['ops'] ) ) ) { return json_encode( array( 'ok' => false, 'error' => 'timed out' ) ); }
		return json_encode( isset( $GLOBALS['files'][ $key ] ) ? array( 'ok' => true, 'found' => true, 'size' => strlen( $GLOBALS['files'][ $key ] ), 'mtime' => 1 ) : array( 'ok' => true, 'found' => false ) );
	}
	if ( 'get' === $op['op'] ) {
		return json_encode( isset( $GLOBALS['files'][ $key ] ) ? array( 'ok' => true, 'found' => true, 'body' => base64_encode( $GLOBALS['files'][ $key ] ), 'size' => strlen( $GLOBALS['files'][ $key ] ), 'mtime' => 1 ) : array( 'ok' => true, 'found' => false ) );
	}
	if ( 'copy' === $op['op'] ) {
		$how = $GLOBALS['copy'];
		if ( 'notfound' === $how ) { return json_encode( array( 'ok' => true, 'found' => false ) ); }
		if ( 'lost' !== $how ) { $GLOBALS['files'][ $op['to'] ] = str_repeat( 'p', $GLOBALS['photo'] ); }
		if ( 'ok' === $how && ! empty( $op['move'] ) ) { unset( $GLOBALS['files'][ $op['from'] ] ); }
		return json_encode( 'ok' === $how ? array( 'ok' => true, 'found' => true ) : array( 'ok' => false, 'error' => 'timed out' ) );
	}
	// The render of the Cloudflare Images editor and of the Bunny editor.
	if ( 'image' === $op['op'] || 'bunnyImage' === $op['op'] ) {
		$GLOBALS['ops'][] = 'render ' . $op['dest'];
		if ( ! empty( $GLOBALS['refuse'][ $op['dest'] ] ) ) { return json_encode( array( 'ok' => false, 'error' => 'timed out' ) ); }
		$GLOBALS['files'][ $op['dest'] ] = 'render';
		return json_encode( array( 'ok' => true, 'size' => 6 ) );
	}
	if ( 'delete' === $op['op'] ) {
		unset( $GLOBALS['files'][ $key ] );
		return json_encode( array( 'ok' => true ) );
	}
	if ( 'info' === $op['op'] ) { return json_encode( array( 'ok' => true, 'found' => true, 'width' => 1000, 'height' => 800, 'format' => 'image/jpeg' ) ); }
	// The reply of the images op in index/r2-ops.mjs: ok, one text per failed job, and the failed destinations.
	if ( 'images' === $op['op'] ) {
		if ( 'lost' === $GLOBALS['images'] ) { return json_encode( array( 'ok' => false, 'error' => 'timed out' ) ); }
		$failed = array();
		$keys   = array();
		foreach ( $op['jobs'] as $j ) {
			if ( ( $GLOBALS['refuse'][ $j['dest'] ] ?? 0 ) > 0 ) {
				$failed[] = 'Error: put failed';
				$keys[]   = $j['dest'];
			} else {
				$GLOBALS['files'][ $j['dest'] ] = 'size';
			}
		}
		$out = array( 'ok' => true, 'failed' => $failed );
		if ( 'old' !== $GLOBALS['images'] ) { $out['failedKeys'] = $keys; }
		return json_encode( $out );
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
$abs = sys_get_temp_dir() . '/pf-refused-' . getmypid() . '/';
mkdir( $abs . 'wp-includes', 0700, true );
file_put_contents( $abs . 'wp-includes/class-wp-image-editor.php', '<?php
class WP_Image_Editor {
	protected $file; protected $size; protected $mime_type;
	public function __construct( $file ) { $this->file = $file; }
	protected function update_size( $w, $h ) { $this->size = array( "width" => (int) $w, "height" => (int) $h ); return true; }
	protected function set_quality() { return true; }
	protected function get_quality() { return 82; }
	protected function get_output_format( $f = null, $m = null ) { return array( $f, "jpg", "image/jpeg" ); }
	public function maybe_exif_rotate() { return false; }
	// Core 7.2 make_image() for a stream: the encoder writes to a buffer, file_put_contents() stores it.
	protected function make_image( $filename, $callback, $arguments ) {
		ob_start();
		$result = call_user_func_array( $callback, $arguments );
		if ( $result && false === @file_put_contents( $filename, ob_get_contents() ) ) { $result = false; }
		ob_end_clean();
		return $result;
	}
	public function generate_filename( $s = null, $d = null, $e = null ) { return dirname( $this->file ) . "/a-" . $this->size["width"] . "x" . $this->size["height"] . ".jpg"; }
}' );
// The part of core's GD editor that save() runs through.
file_put_contents( $abs . 'wp-includes/class-wp-image-editor-gd.php', '<?php
class WP_Image_Editor_GD extends WP_Image_Editor {
	public function save( $f = null, $m = null ) {
		if ( ! $this->make_image( $f, "stub_encode", array() ) ) { return new WP_Error(); }
		return array( "path" => $f, "file" => basename( $f ), "width" => 1, "height" => 1, "mime-type" => "image/jpeg", "filesize" => 4 );
	}
	protected function make_image( $filename, $callback, $arguments ) { return parent::make_image( $filename, $callback, $arguments ); }
}' );
function stub_encode() { echo 'gd'; return true; }
function wp_getimagesize( $f ) { return array( 1000, 800, 'mime' => 'image/jpeg' ); }
define( 'ABSPATH', $abs );
define( 'WPINC', 'wp-includes' );
class WP_Error {}
function is_wp_error( $v ) { return $v instanceof WP_Error; }
function __( $s ) { return $s; }
function wp_basename( $p ) { return basename( $p ); }
function apply_filters( $hook, $value, ...$more ) { return apply_hook( $hook, $value, ...$more ); }
function image_resize_dimensions( $w, $h, $max_w, $max_h ) { return array( 0, 0, 0, 0, $max_w, $max_h, $w, $h ); }
function wp_get_attachment_metadata( $id ) { return $GLOBALS['stored']; }
function wp_update_attachment_metadata( $id, $meta ) { $GLOBALS['stored'] = apply_hook( 'wp_update_attachment_metadata', $meta, $id ); return true; }
define( 'WP_CONTENT_DIR', '/wordpress/wp-content' );
$GLOBALS['hooks'] = array();
function add_filter( $hook, $cb, $prio = 10, $args = 1 ) { $GLOBALS['hooks'][ $hook ][ $prio ][] = array( $cb, $args ); }
function add_action( $hook, $cb, $prio = 10, $args = 1 ) { add_filter( $hook, $cb, $prio, $args ); }
function apply_hook( $hook, $value, ...$more ) {
	$by_prio = $GLOBALS['hooks'][ $hook ] ?? array();
	ksort( $by_prio );
	foreach ( $by_prio as $list ) {
		foreach ( $list as list( $cb, $n ) ) { $value = $cb( ...array_slice( array_merge( array( $value ), $more ), 0, $n ) ); }
	}
	return $value;
}
function get_attached_file( $id ) { return 'r2://uploads/2026/12/a.jpg'; }
// The plugin and its editors where build.sh puts them, so the wp_image_editors filter loads them as on a site.
mkdir( $abs . 'mu/r2-uploads', 0700, true );
copy( __DIR__ . '/../php/r2-uploads.php', $abs . 'mu/r2-uploads.php' );
foreach ( array( 'cf-images-editor.php', 'bunny-images-editor.php', 'r2-gd-editor.php' ) as $f ) {
	if ( is_file( __DIR__ . '/../php/' . $f ) ) { copy( __DIR__ . '/../php/' . $f, $abs . 'mu/r2-uploads/' . $f ); }
}
require $abs . 'mu/r2-uploads.php';
require $abs . 'mu/r2-uploads/cf-images-editor.php';
require $abs . 'mu/r2-uploads/bunny-images-editor.php';

function reset_world() {
	global $wpdb;
	$wpdb                       = new Fake_Db();
	$GLOBALS['files']           = array();
	$GLOBALS['refuse']          = array();
	$GLOBALS['ops']             = array();
	$GLOBALS['head_fails']      = false;
	$GLOBALS['fail_after_copy'] = false;
	$GLOBALS['worker_releases'] = false;
	$GLOBALS['put_lands']       = false;
	$GLOBALS['copy']            = 'ok';
	$GLOBALS['photo']           = 5000;
	$GLOBALS['images']          = 'new';
	$GLOBALS['stored']          = null;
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

// 7. The image-service editor sends the sizes as one images op.
$small = 'uploads/2026/12/a-150x150.jpg';
$large = 'uploads/2026/12/a-300x300.jpg';
function queued_sizes() {
	$e = new CF_Images_Editor( 'r2://uploads/2026/12/a.jpg' );
	$e->load();
	return array( 'file' => '2026/12/a.jpg', 'sizes' => $e->multi_resize( array( 'thumbnail' => array( 'width' => 150, 'height' => 150 ), 'medium' => array( 'width' => 300, 'height' => 300 ) ) ) );
}
reset_world();
$GLOBALS['refuse'][ $small ] = 99;
check( 'images: a refused size is not listed', array_keys( apply_hook( 'wp_generate_attachment_metadata', queued_sizes(), 7 )['sizes'] ), array( 'medium' ) );
reset_world();
$GLOBALS['refuse'][ $small ] = 99;
$GLOBALS['images']           = 'old';
check( 'images: an engine that names no keys keeps the upload as it was', array_keys( apply_hook( 'wp_generate_attachment_metadata', queued_sizes(), 7 )['sizes'] ), array( 'thumbnail', 'medium' ) );
reset_world();
$GLOBALS['images']          = 'lost';
$GLOBALS['files'][ $large ] = 'size';
check( 'images: with no answer, only a size that is there stays', array_keys( apply_hook( 'wp_generate_attachment_metadata', queued_sizes(), 7 )['sizes'] ), array( 'medium' ) );
// A resumed upload stores the sizes before the queue is sent, at shutdown.
reset_world();
$GLOBALS['refuse'][ $small ] = 99;
wp_update_attachment_metadata( 7, queued_sizes() );
apply_hook( 'shutdown', null );
check( 'images: a size refused at shutdown leaves the stored list', array_keys( $GLOBALS['stored']['sizes'] ), array( 'medium' ) );

// 8. The marker put lands and both answers are lost: the upload still finishes.
$marker = "R2STAGED\n" . json_encode( array( 'key' => 'staging/x', 'size' => 5000, 'sniffed' => 'image/jpeg' ) );
function staged_upload() {
	global $tmp, $path, $marker;
	file_put_contents( $tmp, $marker );
	@copy( $tmp, $path );
	file_put_contents( $tmp, 'jpeg bytes' );
}
reset_world();
$GLOBALS['put_lands']      = true;
$GLOBALS['refuse'][ $key ] = 99;
staged_upload();
check( 'large upload: a marker that landed is finished', array( isset( handled( $key )['error'] ), strlen( $GLOBALS['files'][ $key ] ) ), array( false, 5000 ) );

// 9. The copy of a staged upload: delete only when the copy ANSWERED that the staged object is not there.
// A request over 1 MB stages every file part, so a staged photo can be smaller than a marker may be.
foreach ( array(
	'no answer, the marker is there'     => array( 'lost', 5000, 0 ),
	'no answer, a 2000 byte photo is there' => array( 'landed', 2000, 0 ),
	'no answer, a large photo is there'  => array( 'landed', 5000, 0 ),
	'the staged object is not found'     => array( 'notfound', 5000, 1 ),
) as $label => list( $how, $bytes, $want ) ) {
	reset_world();
	staged_upload();
	$GLOBALS['copy']  = $how;
	$GLOBALS['photo'] = $bytes;
	$out = handled( $key );
	check( "staged copy, $label: an error", isset( $out['error'] ), true );
	check( "staged copy, $label: deletes", deletes(), $want );
}

// 9b. A refused put accepts only the marker of this request. An earlier one can be at the same name.
$old = "R2STAGED\n" . json_encode( array( 'key' => 'staging/old', 'size' => 5000, 'sniffed' => 'image/jpeg' ) );
foreach ( array( 'plain bytes' => 'jpeg bytes', 'a new marker' => $marker ) as $label => $body ) {
	reset_world();
	$GLOBALS['files'][ $key ]  = $old;
	$GLOBALS['refuse'][ $key ] = 99;
	file_put_contents( $tmp, $body );
	@copy( $tmp, $path );
	$out = handled( $key );
	check( "an earlier marker under a refused put of $label: an error", isset( $out['error'] ), true );
	check( "an earlier marker under a refused put of $label: no copy", count( preg_grep( '/^copy /', $GLOBALS['ops'] ) ), 0 );
	check( "an earlier marker under a refused put of $label: no delete", deletes(), 0 );
}
file_put_contents( $tmp, 'jpeg bytes' );

// 9c. Core stores the metadata after each size: one head for each refused size, until the key is written again.
reset_world();
$GLOBALS['refuse'][ $small ] = 99;
@file_put_contents( "r2://$small", 'x' );
$meta = array( 'file' => '2026/12/a.jpg', 'sizes' => array( 'thumbnail' => array( 'file' => 'a-150x150.jpg' ) ) );
function heads() {
	return count( preg_grep( '/^head /', $GLOBALS['ops'] ) );
}
$before = heads();
for ( $i = 0; $i < 5; $i++ ) {
	$out = apply_hook( 'wp_update_attachment_metadata', $meta, 7 );
}
check( 'five stores ask for a refused size once', heads() - $before, 1 );
check( 'and the size stays dropped', $out['sizes'], array() );
$GLOBALS['put_lands']        = true;
$GLOBALS['refuse'][ $small ] = 99;
@file_put_contents( "r2://$small", 'y' );
$before = heads();
check( 'after another put the size is asked for again', array( array_keys( apply_hook( 'wp_update_attachment_metadata', $meta, 7 )['sizes'] ), heads() - $before > 0 ), array( array( 'thumbnail' ), true ) );

// 10. Two size names can share one file.
$shared = array( 'file' => '2026/12/a.jpg', 'sizes' => array( 'one' => array( 'file' => 'a-150x150.jpg' ), 'two' => array( 'file' => 'a-150x150.jpg' ) ) );
foreach ( array( false, true ) as $no_head ) {
	reset_world();
	file_put_contents( "r2://$small", 'x' );
	$GLOBALS['refuse'][ $small ] = 99;
	@file_put_contents( "r2://$small", 'x' );
	$GLOBALS['head_fails'] = $no_head;
	check( $no_head ? 'shared file, the head fails: dropped' : 'shared file that is there: both sizes stay', array_keys( apply_hook( 'wp_generate_attachment_metadata', $shared, 7 )['sizes'] ), $no_head ? array() : array( 'one', 'two' ) );
}

// 11. A delete and the source of a move drop the remembered head answer: the size is not listed after them.
foreach ( array(
	'a delete'           => function () use ( $small ) { unlink( "r2://$small" ); },
	'the from of a move' => function () use ( $small ) { R2_Uploads_Stream::call( array( 'op' => 'copy', 'from' => $small, 'to' => 'uploads/2026/12/moved.jpg', 'move' => true ) ); },
) as $label => $remove ) {
	reset_world();
	$GLOBALS['put_lands']        = true;
	$GLOBALS['refuse'][ $small ] = 99;
	@file_put_contents( "r2://$small", 'x' );
	$before = apply_hook( 'wp_update_attachment_metadata', $meta, 7 );
	$remove();
	$after = apply_hook( 'wp_update_attachment_metadata', $meta, 7 );
	check( "after $label the size is not listed", array( array_keys( $before['sizes'] ), array_keys( $after['sizes'] ) ), array( array( 'thumbnail' ), array() ) );
}

// 12. Only an answered head is remembered.
reset_world();
$GLOBALS['put_lands']        = true;
$GLOBALS['refuse'][ $small ] = 99;
@file_put_contents( "r2://$small", 'x' );
$GLOBALS['head_fails'] = true;
$lost                  = apply_hook( 'wp_update_attachment_metadata', $meta, 7 );
$GLOBALS['head_fails'] = false;
$next                  = apply_hook( 'wp_update_attachment_metadata', $meta, 7 );
check( 'a lost head does not drop the size for the rest of the request', array( array_keys( $lost['sizes'] ), array_keys( $next['sizes'] ) ), array( array(), array( 'thumbnail' ) ) );

// 13. The GD editor (#4954): a save that R2 did not take is an error, so core keeps the old attached file,
// also for a -scaled or -rotated main image and for the REST edit route. They test is_wp_error().
$edit = 'uploads/2026/12/a-e1.jpg';
reset_world();
$editors = apply_hook( 'wp_image_editors', array( 'WP_Image_Editor_Imagick', 'WP_Image_Editor_GD' ) );
check( 'the GD editor is the R2 one, in its place', $editors, array( 'WP_Image_Editor_Imagick', 'R2_Image_Editor_GD' ) );
$gd = end( $editors );
foreach ( array( 'refused' => false, 'stored with the answer lost' => true ) as $label => $lands ) {
	reset_world();
	$GLOBALS['put_lands']       = $lands;
	$GLOBALS['refuse'][ $edit ] = 99;
	check( "GD save, $label: an error", is_wp_error( ( new $gd( $path ) )->save( "r2://$edit" ) ), true );
	check( "GD save, $label: no delete", deletes(), 0 );
}
reset_world();
check( 'GD save that R2 took', ( new $gd( $path ) )->save( "r2://$edit" )['path'], "r2://$edit" );

// 14. wp_save_image() of core tests only "! $saved_image", and a WP_Error is not false. The filter it asks
// answers false, so core says "Unable to save the image." and writes nothing.
function edit_saved( $editor, $to, $override = null ) {
	return apply_hook( 'wp_save_image_editor_file', $override, $to, $editor, 'image/jpeg', 7 );
}
define( 'PAGEFEATHER_BUNNY_IMAGES', true );
foreach ( array( 'GD' => $gd, 'Cloudflare Images' => 'CF_Images_Editor', 'Bunny' => 'Pagefeather_Bunny_Images_Editor' ) as $label => $class ) {
	reset_world();
	$e = new $class( $path );
	if ( 'GD' !== $label ) { $e->load(); }
	$GLOBALS['refuse'][ $edit ] = 99;
	check( "$label edit that R2 refused: the save answers false", edit_saved( $e, "r2://$edit" ), false );
	check( "$label edit that R2 refused: no delete", deletes(), 0 );
	$GLOBALS['refuse'] = array();
	$saved             = edit_saved( $e, "r2://$edit" );
	check( "$label edit that R2 took: the saved file", $saved['path'] ?? $saved, "r2://$edit" );
}
reset_world();
check( 'an earlier override is kept', edit_saved( new $gd( $path ), "r2://$edit", true ), true );
check( 'a file outside R2 is left to core', edit_saved( new $gd( $path ), '/tmp/a.jpg' ), null );

unlink( $tmp );
array_map( 'unlink', array_merge( glob( $abs . 'wp-includes/*.php' ), glob( $abs . 'mu/r2-uploads/*.php' ), glob( $abs . 'mu/*.php' ) ) );
rmdir( $abs . 'mu/r2-uploads' );
rmdir( $abs . 'mu' );
rmdir( $abs . 'wp-includes' );
rmdir( $abs );
echo $fail ? "\n$fail CASE(S) FAILED\n" : "\nALL CASES PASS\n";
exit( $fail ? 1 : 0 );
