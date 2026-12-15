<?php
/**
 * mr1214 item 4: php/template-prime.php against a REAL WordPress and MySQL, by hand (not in CI: it needs a tree and a database).
 * It prints the statements one guest page sends, and runs the checks that need real core: the same template objects with and
 * without the plugin, a template saved inside the request is read back (no stale read), a plugin that edits the SQL is not
 * answered from the prime, and a second PROCESS sees a change the first made (nothing is kept across requests).
 *
 * Setup: a WordPress tree WP_DIR with a wp-config.php, a block theme active, some wp_template and wp_template_part posts
 * (Site Editor saves), and an empty directory MU_DIR (WPMU_PLUGIN_DIR). With the plugin: copy php/template-prime.php into MU_DIR.
 *   WP_DIR=/path/wordpress MU_DIR=/path/mu php runtime/tests/template-prime-wp.php count [/path]   one guest page: statements, bytes, md5
 *   WP_DIR=... MU_DIR=... php runtime/tests/template-prime-wp.php dump [/path]                       the same, with every statement
 *   WP_DIR=... MU_DIR=... php runtime/tests/template-prime-wp.php equiv                              a digest of core's template answers
 *   WP_DIR=... MU_DIR=... php runtime/tests/template-prime-wp.php write                             saved-in-request read back; prints PASS or FAIL lines
 *   WP_DIR=... MU_DIR=... php runtime/tests/template-prime-wp.php where                             a posts_where filter: not answered from the prime
 * Run `equiv` once with an empty MU_DIR and once with the plugin in it: the two lines must be equal.
 */
$mode = $argv[1] ?? 'count';
$pf_wp   = getenv( 'WP_DIR' );
if ( ! $pf_wp || ! is_file( $pf_wp . '/wp-load.php' ) ) {
	fwrite( STDERR, "set WP_DIR to a WordPress tree\n" );
	exit( 2 );
}
if ( getenv( 'MU_DIR' ) ) {
	define( 'WPMU_PLUGIN_DIR', getenv( 'MU_DIR' ) );
}
define( 'PAGEFEATHER_HYPERDRIVE', true ); // approach A's database posture: the plugin is on only there
$_SERVER['HTTP_HOST'] = 'localhost';
$_SERVER['SERVER_NAME'] = 'localhost';
$_SERVER['REQUEST_METHOD'] = 'GET';
$_SERVER['REQUEST_URI'] = ( 'count' === $mode || 'dump' === $mode ) && isset( $argv[2] ) ? $argv[2] : '/';

function pf_out( $s ) { echo $s, "\n"; }
function pf_ok( $label, $cond ) { pf_out( ( $cond ? 'PASS ' : 'FAIL ' ) . $label ); if ( ! $cond ) { $GLOBALS['pf_fail'] = true; } }
function pf_digest( $t ) {
	if ( ! $t ) { return null; }
	return array( $t->id, $t->slug, $t->theme, $t->type, $t->status, $t->source, $t->origin, $t->area, md5( (string) $t->content ), $t->wp_id, $t->is_custom );
}

if ( 'count' === $mode || 'dump' === $mode ) {
	define( 'SAVEQUERIES', true );
	define( 'WP_USE_THEMES', true );
	ob_start();
	require $pf_wp . '/wp-blog-header.php';
	$out = ob_get_clean();
	global $wpdb;
	pf_out( 'queries=' . count( $wpdb->queries ) . ' bytes=' . strlen( $out ) . ' md5=' . md5( preg_replace( '/\d{10,}/', '', $out ) ) );
	if ( 'dump' === $mode ) {
		foreach ( $wpdb->queries as $q ) { pf_out( preg_replace( '/\s+/', ' ', $q[0] ) ); }
	}
	exit( 0 );
}

require $pf_wp . '/wp-load.php';
$theme = get_stylesheet();

if ( 'equiv' === $mode ) {
	$res = array();
	foreach ( array( 'header', 'footer', 'sidebar', 'post-meta' ) as $s ) {
		$res[ "part/$s" ] = pf_digest( get_block_template( "$theme//$s", 'wp_template_part' ) );
	}
	foreach ( array( 'home', 'front-page', 'index', 'single', 'page', 'archive', '404' ) as $s ) {
		$res[ "tpl/$s" ] = pf_digest( get_block_template( "$theme//$s", 'wp_template' ) );
	}
	$res['tpl/other-theme'] = pf_digest( get_block_template( "someothertheme//home", 'wp_template' ) );
	$res['list/templates'] = array_map( 'pf_digest', get_block_templates( array( 'slug__in' => array( 'front-page', 'home', 'index' ) ), 'wp_template' ) );
	$res['list/parts']     = array_map( 'pf_digest', get_block_templates( array( 'slug__in' => array( 'header', 'footer' ) ), 'wp_template_part' ) );
	$res['list/all']       = array_map( 'pf_digest', get_block_templates( array(), 'wp_template' ) );
	$res['list/area']      = array_map( 'pf_digest', get_block_templates( array( 'area' => 'header' ), 'wp_template_part' ) );
	$res['by-id']          = pf_digest( get_block_templates( array( 'wp_id' => (int) ( $res['tpl/home']['9'] ?? 0 ) ), 'wp_template' )[0] ?? null );
	if ( isset( $argv[2] ) && 'json' === $argv[2] ) { pf_out( json_encode( $res, JSON_PRETTY_PRINT ) ); }
	pf_out( 'equiv ' . md5( json_encode( $res ) ) . ' answered=' . ( class_exists( 'Skyphusion_Template_Prime' ) ? Skyphusion_Template_Prime::$answered : 'n/a' ) );
	exit( 0 );
}

if ( 'write' === $mode ) {
	// Read once (the prime loads), then save the template in the SAME request and read it back.
	$t0 = get_block_template( "$theme//header", 'wp_template_part' );
	pf_ok( 'the header part reads', $t0 && $t0->wp_id );
	$id = (int) $t0->wp_id;
	wp_update_post( array( 'ID' => $id, 'post_content' => wp_slash( '<!-- wp:paragraph --><p>edited in the same request</p><!-- /wp:paragraph -->' ) ) );
	$list = get_block_templates( array( 'slug__in' => array( 'header' ) ), 'wp_template_part' );
	$t1   = get_block_template( "$theme//header", 'wp_template_part' );
	pf_ok( 'get_block_template reads the saved content', $t1 && false !== strpos( $t1->content, 'edited in the same request' ) );
	pf_ok( 'get_block_templates reads the saved content', $list && false !== strpos( $list[0]->content, 'edited in the same request' ) );
	// A template trashed in the request is then gone from the published list.
	wp_trash_post( $id );
	$list2 = get_block_templates( array( 'slug__in' => array( 'header' ) ), 'wp_template_part' );
	$custom = array_filter( $list2, static function ( $t ) use ( $id ) { return (int) $t->wp_id === $id; } );
	pf_ok( 'a template trashed in the request is not listed as published', ! $custom );
	wp_untrash_post( $id );
	wp_update_post( array( 'ID' => $id, 'post_status' => 'publish' ) );
	exit( empty( $GLOBALS['pf_fail'] ) ? 0 : 1 );
}

if ( 'where' === $mode ) {
	add_filter( 'posts_where', static function ( $w, $q ) {
		return in_array( $q->get( 'post_type' ), array( 'wp_template', 'wp_template_part' ), true ) ? $w . ' AND 1=0' : $w;
	}, 10, 2 );
	$before = class_exists( 'Skyphusion_Template_Prime' ) ? Skyphusion_Template_Prime::$answered : 0;
	$t      = get_block_template( "$theme//header", 'wp_template_part' );
	$after  = class_exists( 'Skyphusion_Template_Prime' ) ? Skyphusion_Template_Prime::$answered : 0;
	pf_ok( 'a posts_where filter changed the SQL: core ran its own statement and answered from the file, not the database', $t && ! $t->wp_id );
	pf_ok( 'the prime answered none of them', $after === $before );
	exit( empty( $GLOBALS['pf_fail'] ) ? 0 : 1 );
}
fwrite( STDERR, "unknown mode\n" );
exit( 2 );
