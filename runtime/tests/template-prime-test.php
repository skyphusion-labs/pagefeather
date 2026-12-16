<?php
/**
 * mr1214 item 4: php/template-prime.php. A block theme page asked the external database for each template and template part
 * on its own (5 to 14 statements per page, measured on a real WordPress, template-prime-wp.php). The plugin answers them from
 * ONE statement. This test pins the rules with core stubbed (the SQL strings below are real WP 7.2 WP_Query->request values):
 *  - only the two shapes core builds for get_block_template() and get_block_templates() are answered; any other SQL is not;
 *  - one load statement per request, however many lookups follow;
 *  - a write to a table the answers come from ends it for the rest of the request (no stale read inside the request);
 *  - past the row or byte bound it steps aside.
 * Nothing is kept past the request: the rows are a static of this process. A separate process sees a new request
 * (template-prime-wp.php checks that against real core).
 *
 * Run: php runtime/tests/template-prime-test.php
 */
define( 'PAGEFEATHER_HYPERDRIVE', true );
$GLOBALS['sent'] = array(); $GLOBALS['rows'] = array(); $GLOBALS['primed'] = null; $GLOBALS['filters'] = array();
function add_filter( $h, $cb, $p = 10, $n = 1 ) { $GLOBALS['filters'][ $h ][] = $cb; return true; }
function add_action( $h, $cb, $p = 10, $n = 1 ) { $GLOBALS['actions'][ $h ][] = $cb; return true; }
function get_stylesheet() { return 'twentytwentyfive'; }
function get_template() { return 'twentytwentyfive'; }
function get_post( $p ) { return $p; }
function update_post_caches( &$posts, $types, $term, $meta ) { $GLOBALS['primed'] = count( $posts ); }
class WP_Query { public $request = ''; }
class Stub_Wpdb {
	public $posts = 'wp_posts'; public $term_relationships = 'wp_term_relationships'; public $term_taxonomy = 'wp_term_taxonomy';
	public $terms = 'wp_terms'; public $postmeta = 'wp_postmeta'; public $termmeta = 'wp_termmeta';
	public function prepare( $sql, $args ) { $i = 0; return preg_replace_callback( '/%[sd]/', static function ( $m ) use ( &$i, $args ) { $v = $args[ $i++ ]; return '%d' === $m[0] ? (int) $v : "'" . $v . "'"; }, $sql ); }
	public function get_results( $sql ) { $GLOBALS['sent'][] = $sql; return array_map( static function ( $r ) { return clone $r; }, $GLOBALS['rows'] ); }
}
$GLOBALS['wpdb'] = new Stub_Wpdb();
require __DIR__ . '/../php/template-prime.php';

$fail = 0;
function ok( $label, $cond ) { global $fail; echo ( $cond ? 'PASS ' : 'FAIL ' ) . $label . "\n"; if ( ! $cond ) { $fail++; } }
function req( $sql ) { $q = new WP_Query(); $q->request = $sql; return $q; }
function post( $id, $type, $slug, $status, $date, $tt, $content = 'x' ) { return (object) array( 'skyphusion_tt' => $tt, 'ID' => (string) $id, 'post_type' => $type, 'post_name' => $slug, 'post_status' => $status, 'post_date' => $date, 'post_content' => $content ); }
function reset_state( $rows ) { Skyphusion_Template_Prime::$state = 'idle'; $GLOBALS['sent'] = array(); $GLOBALS['rows'] = $rows; $GLOBALS['primed'] = null; }
function pre( $sql ) { return Skyphusion_Template_Prime::pre_query( null, req( $sql ) ); }
function ids( $r ) { return is_array( $r ) ? array_map( static function ( $p ) { return $p->ID; }, $r ) : $r; }

// Real core text, with core's own whitespace (WP 7.2, wp-includes/block-template-utils.php).
$one  = "SELECT   wp_posts.*\n\t\t\t\t\t FROM wp_posts  LEFT JOIN wp_term_relationships ON (wp_posts.ID = wp_term_relationships.object_id)\n\t\t\t\t\t WHERE 1=1  AND wp_posts.post_name IN ('header') AND ( \n  wp_term_relationships.term_taxonomy_id IN (4)\n) AND wp_posts.post_type = 'wp_template_part' AND ((wp_posts.post_status = 'publish' OR wp_posts.post_status = 'draft' OR wp_posts.post_status = 'trash' OR wp_posts.post_status = 'auto-draft'))\n\t\t\t\t\t GROUP BY wp_posts.ID\n\t\t\t\t\t ORDER BY wp_posts.post_date DESC\n\t\t\t\t\t LIMIT 0, 1";
$list = "SELECT   wp_posts.*\n\t\t\t\t\t FROM wp_posts  LEFT JOIN wp_term_relationships ON (wp_posts.ID = wp_term_relationships.object_id)\n\t\t\t\t\t WHERE 1=1  AND wp_posts.post_name IN ('front-page','home','index') AND ( \n  wp_term_relationships.term_taxonomy_id IN (4)\n) AND wp_posts.post_type = 'wp_template' AND ((wp_posts.post_status = 'publish'))\n\t\t\t\t\t GROUP BY wp_posts.ID\n\t\t\t\t\t ORDER BY wp_posts.post_date DESC\n\t\t\t\t\t LIMIT 0, 3";
$all  = "SELECT   wp_posts.*\n\t\t\t\t\t FROM wp_posts  LEFT JOIN wp_term_relationships ON (wp_posts.ID = wp_term_relationships.object_id)\n\t\t\t\t\t WHERE 1=1  AND ( \n  wp_term_relationships.term_taxonomy_id IN (4)\n) AND wp_posts.post_type = 'wp_template_part' AND ((wp_posts.post_status = 'publish'))\n\t\t\t\t\t GROUP BY wp_posts.ID\n\t\t\t\t\t ORDER BY wp_posts.post_date DESC\n\t\t\t\t\t ";
$none = "SELECT   wp_posts.*\n\t\t\t\t\t FROM wp_posts \n\t\t\t\t\t WHERE 1=1  AND wp_posts.post_name IN ('header') AND ( 0 = 1 ) AND wp_posts.post_type = 'wp_template_part' AND ((wp_posts.post_status = 'publish'))\n\t\t\t\t\t \n\t\t\t\t\t ORDER BY wp_posts.post_date DESC\n\t\t\t\t\t LIMIT 0, 1";
$area = "SELECT   wp_posts.*\n\t\t\t\t\t FROM wp_posts  LEFT JOIN wp_term_relationships ON (wp_posts.ID = wp_term_relationships.object_id)  LEFT JOIN wp_term_relationships AS tt1 ON (wp_posts.ID = tt1.object_id)\n\t\t\t\t\t WHERE 1=1  AND ( \n  wp_term_relationships.term_taxonomy_id IN (4) \n  AND \n  tt1.term_taxonomy_id IN (2)\n) AND wp_posts.post_type = 'wp_template_part' AND ((wp_posts.post_status = 'publish'))\n\t\t\t\t\t GROUP BY wp_posts.ID\n\t\t\t\t\t ORDER BY wp_posts.post_date DESC\n\t\t\t\t\t ";
$byid = "SELECT   wp_posts.*\n\t\t\t\t\t FROM wp_posts \n\t\t\t\t\t WHERE 1=1  AND wp_posts.ID = 5 AND wp_posts.post_type = 'wp_template' AND ((wp_posts.post_status = 'publish' OR wp_posts.post_status = 'draft' OR wp_posts.post_status = 'auto-draft'))\n\t\t\t\t\t \n\t\t\t\t\t ORDER BY wp_posts.post_date DESC\n\t\t\t\t\t ";

// 1. The shape: core's two lookups, nothing else.
$sh = Skyphusion_Template_Prime::shape( $one );
ok( 'get_block_template shape: slug, theme term 4, type, four statuses, limit 1', $sh && array( 'header' ) === $sh['slugs'] && array( 4 ) === $sh['tts'] && 'wp_template_part' === $sh['type'] && 4 === count( $sh['statuses'] ) && 1 === $sh['limit'] );
$sh = Skyphusion_Template_Prime::shape( $list );
ok( 'get_block_templates shape: three slugs, publish only, limit 3', $sh && array( 'front-page', 'home', 'index' ) === $sh['slugs'] && array( 'publish' ) === $sh['statuses'] && 3 === $sh['limit'] );
$sh = Skyphusion_Template_Prime::shape( $all );
ok( 'no slug filter and no limit are accepted', $sh && null === $sh['slugs'] && null === $sh['limit'] );
$sh = Skyphusion_Template_Prime::shape( $none );
ok( 'a missing theme term (0 = 1) is recognised', $sh && null === $sh['tts'] );
ok( 'an area filter (a second JOIN) is not answered', null === Skyphusion_Template_Prime::shape( $area ) );
ok( 'a lookup by post ID is not answered', null === Skyphusion_Template_Prime::shape( $byid ) );
ok( 'an added WHERE term (a posts_where filter) is not answered', null === Skyphusion_Template_Prime::shape( str_replace( "ORDER BY", "AND 1=0 ORDER BY", $one ) ) );
ok( 'an extra JOIN (another plugin) is not answered', null === Skyphusion_Template_Prime::shape( str_replace( 'WHERE 1=1', 'INNER JOIN wp_icl_translations t ON t.element_id = wp_posts.ID WHERE 1=1', $one ) ) );
ok( 'SQL_CALC_FOUND_ROWS is not answered', null === Skyphusion_Template_Prime::shape( str_replace( 'SELECT   wp_posts.*', 'SELECT SQL_CALC_FOUND_ROWS wp_posts.*', $one ) ) );
ok( 'an ids-only query is not answered', null === Skyphusion_Template_Prime::shape( str_replace( 'wp_posts.*', 'wp_posts.ID', $one ) ) );
ok( 'another post type is not answered', null === Skyphusion_Template_Prime::shape( str_replace( "'wp_template_part'", "'post'", $one ) ) );
ok( 'a changed ORDER BY is not answered', null === Skyphusion_Template_Prime::shape( str_replace( 'post_date DESC', 'post_title ASC', $one ) ) );

foreach ( array( 'private', 'pending', 'future', 'inherit' ) as $stx ) {
	ok( "a query that lists '$stx' is not answered (the load does not read it)", null === Skyphusion_Template_Prime::shape( str_replace( "wp_posts.post_status = 'trash'", "wp_posts.post_status = '$stx'", $one ) ) );
}
ok( 'a query that adds private to publish is not answered', null === Skyphusion_Template_Prime::shape( str_replace( "'publish'))", "'publish' OR wp_posts.post_status = 'private'))", $list ) ) );

// 2. One load statement, many lookups; answers match what the database would return.
$rows = array(
	post( 7, 'wp_template_part', 'header', 'publish', '2026-01-02 00:00:00', 4 ),
	post( 8, 'wp_template_part', 'footer', 'draft', '2026-01-03 00:00:00', 4 ),
	post( 5, 'wp_template', 'home', 'publish', '2026-01-04 00:00:00', 4 ),
	post( 6, 'wp_template', 'front-page', 'publish', '2026-01-04 00:00:00', 4 ),
	post( 9, 'wp_template', 'index', 'trash', '2026-01-05 00:00:00', 4 ),
	(object) array( 'skyphusion_tt' => 12, 'ID' => null ), // a theme term with no template post
);
reset_state( $rows );
ok( 'header (any of four statuses) is found', array( '7' ) === array_map( 'strval', ids( pre( $one ) ) ) );
ok( 'ID is an int, the helper column is gone', true === ( 7 === pre( $one )[0]->ID ) && ! isset( pre( $one )[0]->skyphusion_tt ) );
ok( 'list: published only, equal dates by ascending ID, trash and draft left out', array( 5, 6 ) === ids( pre( $list ) ) );
$r = pre( $all );
ok( 'no slug filter: every published part of the theme (the draft footer is not published)', array( 7 ) === ids( $r ) );
ok( 'ONE statement loaded all of it, however many lookups', 1 === count( $GLOBALS['sent'] ) );
ok( 'the statement carries both theme names once and the row bound', 1 === preg_match( "/t\\.name IN \\('twentytwentyfive'\\) LIMIT 301$/", $GLOBALS['sent'][0] ) );
ok( 'posts, terms and meta were primed once, for the 5 template posts', 5 === $GLOBALS['primed'] );
ok( 'a theme term this request did not load is not answered', null === pre( str_replace( 'IN (4)', 'IN (77)', $one ) ) );
ok( 'a theme term with no posts answers empty', array() === pre( str_replace( 'IN (4)', 'IN (12)', $one ) ) );
reset_state( $rows );
ok( '0 = 1 answers an empty list', array() === pre( $none ) );
ok( '...and sends nothing', 0 === count( $GLOBALS['sent'] ) );

// 3. Writes end it.
reset_state( $rows );
pre( $one );
Skyphusion_Template_Prime::guard( "SELECT * FROM wp_posts WHERE ID = 7" );
Skyphusion_Template_Prime::guard( "UPDATE wp_options SET option_value = 'x' WHERE option_name = 'y'" );
Skyphusion_Template_Prime::guard( "DELETE FROM wp_usermeta WHERE user_id = 1" );
Skyphusion_Template_Prime::guard( "START TRANSACTION" );
ok( 'reads, a write to wp_options or wp_usermeta, and transaction control keep it', 'loaded' === Skyphusion_Template_Prime::$state && array( 7 ) === ids( pre( $one ) ) );
Skyphusion_Template_Prime::guard( "UPDATE wp_posts SET post_content = 'new' WHERE ID = 7" );
ok( 'a write to wp_posts ends it', 'off' === Skyphusion_Template_Prime::$state && null === pre( $one ) );
ok( 'the raw mysqli path is hooked: skyphusion_hd_statement runs the same guard', isset( $GLOBALS['actions']['skyphusion_hd_statement'] ) && $GLOBALS['actions']['skyphusion_hd_statement'][0] === $GLOBALS['filters']['query'][0] );
reset_state( $rows );
pre( $one );
call_user_func( $GLOBALS['actions']['skyphusion_hd_statement'][0], "UPDATE wp_posts SET post_content = 'raw mysqli' WHERE ID = 7" );
ok( 'a raw mysqli write to wp_posts (via the action) ends it', 'off' === Skyphusion_Template_Prime::$state && null === pre( $one ) );
foreach ( array( "INSERT INTO wp_term_relationships VALUES (1,2)", "DELETE FROM wp_term_taxonomy WHERE term_id = 1", "UPDATE wp_postmeta SET meta_value = 1", "REPLACE INTO wp_terms VALUES (1)", "TRUNCATE TABLE wp_posts", "CALL something()", "SET autocommit = 0" ) as $w ) {
	reset_state( $rows );
	Skyphusion_Template_Prime::guard( $w );
	ok( 'ends it: ' . $w, 'off' === Skyphusion_Template_Prime::$state && null === pre( $one ) && 0 === count( $GLOBALS['sent'] ) );
}
reset_state( $rows );
Skyphusion_Template_Prime::guard( "INSERT INTO wp_posts (post_title) VALUES ('t')" );
ok( 'a write BEFORE the first lookup: core runs it, nothing is loaded', null === pre( $one ) && 0 === count( $GLOBALS['sent'] ) );

// 4. Bounds.
$many = array();
for ( $i = 0; $i < 301; $i++ ) { $many[] = post( 100 + $i, 'wp_template_part', "p$i", 'publish', '2026-01-01 00:00:00', 4 ); }
reset_state( $many );
ok( 'over 300 rows: not answered, state off', null === pre( $one ) && 'off' === Skyphusion_Template_Prime::$state );
reset_state( array( post( 1, 'wp_template_part', 'header', 'publish', '2026-01-01 00:00:00', 4, str_repeat( 'x', 2097153 ) ) ) );
ok( 'over 2 MiB of content: not answered, state off', null === pre( $one ) && 'off' === Skyphusion_Template_Prime::$state );
reset_state( array( post( 1, 'wp_template_part', 'header', 'publish', '2026-01-01 00:00:00', 4, str_repeat( 'x', 2097152 ) ) ) );
ok( 'exactly 2 MiB is still answered', array( 1 ) === ids( pre( $one ) ) );
ok( 'the filters are registered: query (guard) and posts_pre_query', isset( $GLOBALS['filters']['query'] ) && isset( $GLOBALS['filters']['posts_pre_query'] ) );

echo $fail ? "$fail FAILED\n" : "all passed\n";
exit( $fail ? 1 : 0 );
