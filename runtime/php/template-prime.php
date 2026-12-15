<?php
/**
 * Plugin Name: Block template lookups in one query (approach A, mr1214 item 4)
 * Description: A block theme page asks the database for each template and template part on its own: core runs a
 *   WP_Query per part (front-page, header, footer, and so on), and for each part that is stored in the database it then
 *   reads the post, its meta, and its terms in more statements. On approach A every statement is a round trip to the
 *   external database (about 7 ms each, measured on w7c: one uncached guest page was 28 statements in 196 ms, all
 *   sequential). This plugin answers those lookups from ONE statement per request: it reads every template and template
 *   part of the active theme (and its parent) once, primes their post, term and meta caches in one batch, and hands the
 *   matching rows to WP_Query through core's `posts_pre_query` filter.
 * Stale reads (#491): nothing is kept past the request. The rows live in a static of this request, so a change another
 *   request made is read by the NEXT request, exactly as before. Inside a request the rows are dropped for good at the
 *   first write that names the posts, terms, term_taxonomy, term_relationships or postmeta table (a template saved in
 *   this request is then read back from the database), and at any statement this file does not know to be a read.
 * Fail closed: a query is answered here only if its final SQL (WP_Query->request, after every plugin filter) is
 *   byte for byte one of the two shapes core builds for get_block_template() and get_block_templates(), and every
 *   term_taxonomy id in it belongs to a theme this request loaded. Anything else (an added JOIN, a changed WHERE, a
 *   found-rows request, an `ids` query, an area filter, another theme) runs as core wrote it. Approach A only
 *   (PAGEFEATHER_HYPERDRIVE); SKYPHUSION_TEMPLATE_PRIME_OFF turns it off to measure.
 * Limits: switch_to_blog() is not handled (pagefeather is not multisite). Writes by a connection other than this request's
 *   (another process) are by design not seen: the rows are one request old at most, like any read in a request.
 * Bounds: at most 300 rows and 2 MiB of post content; past either the request runs every lookup as core wrote it.
 */

if ( ! defined( 'PAGEFEATHER_HYPERDRIVE' ) || defined( 'SKYPHUSION_TEMPLATE_PRIME_OFF' ) || ! empty( $GLOBALS['skyphusion_template_prime_loaded'] ) ) {
	return;
}
$GLOBALS['skyphusion_template_prime_loaded'] = true;

final class Skyphusion_Template_Prime {
	const MAX_ROWS  = 300;
	const MAX_BYTES = 2097152;
	/** The statuses load() reads; shape() refuses a query that lists any other. */
	const LOADED_STATUSES = array( 'publish', 'auto-draft', 'draft', 'trash' );

	/** @var string idle (nothing read yet) | loaded | off (a write, or past a bound: core runs its own queries) */
	public static $state = 'idle';
	/** @var array<int,array<int,object>> term_taxonomy_id => post rows (stdClass, as the database returned them) */
	private static $by_tt = array();
	/** @var int How many statements this request answered here (for a test). */
	public static $answered = 0;

	/** Every statement passes here (the `query` filter). A write to a table the answers come from ends the prime. */
	public static function guard( $sql ) {
		if ( 'off' === self::$state || ! is_string( $sql ) ) {
			return $sql;
		}
		$s = ltrim( $sql, " \t\r\n(" );
		if ( preg_match( '/^(?:SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION|SAVEPOINT|RELEASE\s+SAVEPOINT)\b/i', $s ) ) {
			return $sql;
		}
		global $wpdb;
		if ( preg_match( '/^(?:INSERT|REPLACE|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|RENAME|LOAD)\b/i', $s ) ) {
			$tables = array( $wpdb->posts, $wpdb->term_relationships, $wpdb->term_taxonomy, $wpdb->terms, $wpdb->postmeta, $wpdb->termmeta );
			$hit    = false;
			foreach ( $tables as $t ) {
				if ( is_string( $t ) && '' !== $t && false !== stripos( $sql, $t ) ) {
					$hit = true;
					break;
				}
			}
			if ( ! $hit ) {
				return $sql; // a write to wp_options, wp_usermeta, and so on: not what the answers read
			}
		}
		self::$state  = 'off';
		self::$by_tt  = array();
		return $sql;
	}

	/** The shape core builds, or null. Returns slugs (null: no name filter), tts (null: the theme term does not exist), type, statuses, limit. */
	public static function shape( $request ) {
		global $wpdb;
		$p  = preg_quote( $wpdb->posts, '/' );
		$tr = preg_quote( $wpdb->term_relationships, '/' );
		$re = '/^SELECT ' . $p . '\.\* FROM ' . $p . ' '
			. '(?:LEFT JOIN ' . $tr . ' ON \(' . $p . '\.ID = ' . $tr . '\.object_id\) )?'
			. 'WHERE 1=1 '
			. '(?:AND ' . $p . '\.post_name IN \((?P<slugs>\'[a-z0-9_-]+\'(?:, ?\'[a-z0-9_-]+\')*)\) )?'
			. 'AND \( (?:' . $tr . '\.term_taxonomy_id IN \((?P<tts>\d+(?:, ?\d+)*)\)|(?P<none>0 = 1)) \) '
			. 'AND ' . $p . '\.post_type = \'(?P<type>wp_template|wp_template_part)\' '
			. 'AND \(\((?P<st>' . $p . '\.post_status = \'[a-z-]+\'(?: OR ' . $p . '\.post_status = \'[a-z-]+\')*)\)\) '
			. '(?:GROUP BY ' . $p . '\.ID )?'
			. 'ORDER BY ' . $p . '\.post_date DESC'
			. '(?: LIMIT 0, (?P<lim>\d+))?$/';
		if ( ! preg_match( $re, trim( preg_replace( '/\s+/', ' ', (string) $request ) ), $m ) ) {
			return null;
		}
		if ( ! empty( $m['none'] ) !== ( empty( $m['tts'] ) ) ) {
			return null;
		}
		preg_match_all( "/'([a-z0-9_-]+)'/", isset( $m['slugs'] ) ? $m['slugs'] : '', $sl );
		preg_match_all( "/post_status = '([a-z-]+)'/", $m['st'], $st );
		if ( array_diff( $st[1], self::LOADED_STATUSES ) ) {
			return null; // load() reads only these statuses: a query that lists private, pending or future is core's
		}
		return array(
			'slugs'    => isset( $m['slugs'] ) && '' !== $m['slugs'] ? array_map( 'strtolower', $sl[1] ) : null,
			'tts'      => ! empty( $m['tts'] ) ? array_map( 'intval', preg_split( '/,\s?/', $m['tts'] ) ) : null,
			'type'     => $m['type'],
			'statuses' => $st[1],
			'limit'    => isset( $m['lim'] ) && '' !== $m['lim'] ? (int) $m['lim'] : null,
		);
	}

	/** One statement: the theme terms of the active theme and its parent, and every template post tagged with them. */
	private static function load() {
		global $wpdb;
		$themes = array_values( array_unique( array_filter( array( get_stylesheet(), get_template() ) ) ) );
		if ( ! $themes ) {
			return false;
		}
		$in  = implode( ',', array_fill( 0, count( $themes ), '%s' ) );
		$sql = $wpdb->prepare(
			"SELECT tt.term_taxonomy_id AS skyphusion_tt, p.* FROM {$wpdb->term_taxonomy} tt INNER JOIN {$wpdb->terms} t ON t.term_id = tt.term_id"
			. " LEFT JOIN {$wpdb->term_relationships} tr ON tr.term_taxonomy_id = tt.term_taxonomy_id"
			. " LEFT JOIN {$wpdb->posts} p ON p.ID = tr.object_id AND p.post_type IN ('wp_template','wp_template_part') AND p.post_status IN ('" . implode( "','", self::LOADED_STATUSES ) . "')"
			. " WHERE tt.taxonomy = 'wp_theme' AND t.name IN ($in) LIMIT %d", // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared, WordPress.DB.PreparedSQLPlaceholders.UnfinishedPrepare
			array_merge( $themes, array( self::MAX_ROWS + 1 ) )
		);
		$rows = $wpdb->get_results( $sql );
		if ( ! is_array( $rows ) || count( $rows ) > self::MAX_ROWS ) {
			return false;
		}
		$by_tt = array();
		$bytes = 0;
		$cache = array();
		foreach ( $rows as $r ) {
			$tt = (int) $r->skyphusion_tt;
			unset( $r->skyphusion_tt );
			if ( ! isset( $by_tt[ $tt ] ) ) {
				$by_tt[ $tt ] = array();
			}
			if ( null === $r->ID ) {
				continue; // a theme term with no template post (or a global styles post)
			}
			$bytes += strlen( (string) $r->post_content );
			if ( $bytes > self::MAX_BYTES ) {
				return false;
			}
			$r->ID                  = (int) $r->ID;
			$by_tt[ $tt ][]         = $r;
			$cache[ $r->ID ]        = $r;
		}
		if ( $cache ) {
			// What WP_Query's own _prime_post_caches does for a result, once for all the rows: posts, terms and meta.
			$posts = array_values( $cache );
			update_post_caches( $posts, array( 'wp_template', 'wp_template_part' ), true, true );
		}
		self::$by_tt = $by_tt;
		return true;
	}

	/** `posts_pre_query`: the posts, or null to let core run its statement. */
	public static function pre_query( $posts, $query ) {
		if ( null !== $posts || 'off' === self::$state || ! ( $query instanceof WP_Query ) ) {
			return $posts;
		}
		$shape = self::shape( $query->request );
		if ( null === $shape ) {
			return $posts;
		}
		if ( null === $shape['tts'] ) {
			++self::$answered;
			return array(); // the theme term does not exist: core's own `0 = 1` would return nothing
		}
		if ( 'idle' === self::$state ) {
			if ( ! self::load() ) {
				self::$state = 'off';
				return $posts;
			}
			self::$state = 'loaded';
		}
		$found = array();
		foreach ( $shape['tts'] as $tt ) {
			if ( ! isset( self::$by_tt[ $tt ] ) ) {
				return $posts; // a theme this request did not load: core asks the database
			}
			foreach ( self::$by_tt[ $tt ] as $r ) {
				if ( $r->post_type !== $shape['type'] || ! in_array( $r->post_status, $shape['statuses'], true ) ) {
					continue;
				}
				if ( null !== $shape['slugs'] && ! in_array( strtolower( (string) $r->post_name ), $shape['slugs'], true ) ) {
					continue;
				}
				$found[ $r->ID ] = $r; // GROUP BY ID
			}
		}
		// ORDER BY post_date DESC (core adds no tie break; with GROUP BY ID the database lists equal dates by ID, measured on MySQL 8.4, so ascending ID here).
		usort(
			$found,
			static function ( $a, $b ) {
				$c = strcmp( (string) $b->post_date, (string) $a->post_date );
				return 0 !== $c ? $c : $a->ID - $b->ID;
			}
		);
		if ( null !== $shape['limit'] ) {
			$found = array_slice( $found, 0, $shape['limit'] );
		}
		++self::$answered;
		return array_map( 'get_post', $found );
	}
}

add_filter( 'query', array( 'Skyphusion_Template_Prime', 'guard' ), 1 );
// Raw mysqli writes (php/hyperdrive-mysqli.php) skip the `query` filter; skyphusion_hd_run() announces every statement.
add_action( 'skyphusion_hd_statement', array( 'Skyphusion_Template_Prime', 'guard' ), 1 );
add_filter( 'posts_pre_query', array( 'Skyphusion_Template_Prime', 'pre_query' ), 10, 2 );
