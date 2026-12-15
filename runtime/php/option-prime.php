<?php
/**
 * Plugin Name: Option priming for a cold isolate (approach A, #1090)
 * Description: On approach A the object cache lives in each Worker isolate (its L1), so a request on a cold isolate
 *   read every not-autoloaded option it needed one query at a time: measured on cf759hx (strummer, #1144's trace), 52
 *   single-row reads at about 24 ms on a just-booted isolate for the posts list, from about 30 WooCommerce callers;
 *   the same isolate's next render, 0. The overflow pool (on by default, #1119) spreads requests over more isolates, so
 *   cold isolates are more frequent. This plugin keeps the site's learned list of those names in ONE autoloaded option
 *   (it arrives with alloptions, which a cold isolate reads in one query anyway) and primes them early in every request
 *   with core's wp_prime_option_caches: one IN query on a cold isolate, none on a warm one (core checks the cache first).
 *   A name is learned from core's own single-row miss (get_option's "SELECT option_value ... WHERE option_name = ...
 *   LIMIT 1"); the list is written only when it grows, so it converges: each write bumps the options version once.
 *   Transients are never listed. Approach A only (JS_OBJECT_CACHE_VERSIONED, or PAGEFEATHER_HYPERDRIVE for a database
 *   with no triggers: there the prime is a per-request read, one IN query for the whole list, #1825).
 * Bounds (#1090 review): a cold prime loads the VALUES, so a name whose value is over SKYPHUSION_HOT_OPTION_MAX_BYTES
 *   (64 KB) is never learned, and each cold prime reports its count and bytes to the Worker (an option-prime line).
 *   The list never shrinks: a deleted option is primed into notoptions (no value to load), and SKYPHUSION_HOT_OPTIONS_MAX
 *   (400 names) bounds it.
 */

// Approach A only: either the options are versioned (cross-isolate cache, #1090) or the database is external
// (PAGEFEATHER_HYPERDRIVE). The second case covers a provider with no triggers (PlanetScale / Vitess), where options
// are never kept across requests (#491) and each request used to read every not-autoloaded option one query at a time:
// about 34 single-row wp_options reads per guest page (skyphusion-labs/pagefeather#1825). One IN query per request
// replaces them; no value is kept past the request, so nothing can go stale.
if ( ( ! defined( 'JS_OBJECT_CACHE_VERSIONED' ) && ! defined( 'PAGEFEATHER_HYPERDRIVE' ) ) || ! empty( $GLOBALS['skyphusion_option_prime_loaded'] ) ) {
	return;
}
$GLOBALS['skyphusion_option_prime_loaded'] = true;
if ( ! defined( 'SKYPHUSION_HOT_OPTIONS_MAX' ) ) {
	define( 'SKYPHUSION_HOT_OPTIONS_MAX', 400 );
}
if ( ! defined( 'SKYPHUSION_HOT_OPTION_MAX_BYTES' ) ) {
	define( 'SKYPHUSION_HOT_OPTION_MAX_BYTES', 65536 );
}
// A budget for the VALUES one prime loads, per request (a prime now runs on every request on approach A, #1825). The
// per-name cap above and the name cap alone allowed 400 x 64 KB, about 25 MB of option values per request. 512 KiB is
// about 11 times the autoload set measured on a real store (294 rows, 46 KiB, #2083), and small against the 128 MiB
// isolate with PHP's heap near 99 MiB. The list is learned and trimmed to fit (shutdown below).
if ( ! defined( 'SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES' ) ) {
	define( 'SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES', 524288 );
}
$GLOBALS['skyphusion_option_misses'] = array();
$GLOBALS['skyphusion_prime_bytes']   = null;

$skyphusion_hot = get_option( 'skyphusion_hot_options' );
$skyphusion_hot = is_array( $skyphusion_hot ) ? array_values( array_filter( $skyphusion_hot, 'is_string' ) ) : array();
if ( $skyphusion_hot && function_exists( 'wp_prime_option_caches' ) ) {
	global $wpdb;
	$skyphusion_q0 = isset( $wpdb->num_queries ) ? (int) $wpdb->num_queries : 0;
	wp_prime_option_caches( $skyphusion_hot );
	// A cold prime ran its one IN query: count what it loaded (the shutdown below trims the list to the budget), and report
	// it (numbers only), so a read can see the memory it costs.
	if ( isset( $wpdb->num_queries ) && (int) $wpdb->num_queries > $skyphusion_q0 ) {
		$skyphusion_bytes = 0;
		$skyphusion_rows  = is_array( $wpdb->last_result ) ? $wpdb->last_result : array();
		foreach ( $skyphusion_rows as $skyphusion_row ) {
			$skyphusion_bytes += isset( $skyphusion_row->option_value ) ? strlen( (string) $skyphusion_row->option_value ) : 0;
		}
		$GLOBALS['skyphusion_prime_bytes'] = $skyphusion_bytes;
		if ( function_exists( 'post_message_to_js' ) ) {
			post_message_to_js( json_encode( array( 'optionPrime' => array( 'n' => count( $skyphusion_rows ), 'bytes' => $skyphusion_bytes, 'listed' => count( $skyphusion_hot ) ) ) ) );
		}
	}
}

add_filter(
	'query',
	static function ( $sql ) {
		global $wpdb;
		$t = isset( $wpdb->options ) ? $wpdb->options : 'wp_options';
		if ( is_string( $sql ) && 0 === strpos( $sql, 'SELECT option_value FROM ' . $t . " WHERE option_name = '" )
			&& preg_match( "/^SELECT option_value FROM \\S+ WHERE option_name = '([^']{1,191})' LIMIT 1$/", $sql, $m )
			&& 0 !== strpos( $m[1], '_transient_' ) && 0 !== strpos( $m[1], '_site_transient_' ) ) {
			$GLOBALS['skyphusion_option_misses'][ $m[1] ] = true;
		}
		return $sql;
	}
);

add_action(
	'shutdown',
	static function () {
		// Over budget: this request's prime loaded more than the budget (values grew, or an older list). Trim below.
		$over = null !== $GLOBALS['skyphusion_prime_bytes'] && $GLOBALS['skyphusion_prime_bytes'] > SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES;
		if ( empty( $GLOBALS['skyphusion_option_misses'] ) && ! $over ) {
			return;
		}
		$have = get_option( 'skyphusion_hot_options' );
		$have = is_array( $have ) ? array_values( array_filter( $have, 'is_string' ) ) : array();
		// The values are in this request's cache already (primed, or the miss just loaded them).
		$size  = static function ( $name ) {
			return strlen( (string) maybe_serialize( get_option( $name, false ) ) );
		};
		$dirty = false;
		if ( $over ) {
			// Keep the smallest values that fit the budget, in the list's own order.
			$sizes = array();
			foreach ( $have as $i => $name ) {
				$sizes[ $i ] = $size( $name );
			}
			asort( $sizes );
			$keep = array();
			$sum  = 0;
			foreach ( $sizes as $i => $n ) {
				if ( $sum + $n <= SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES ) {
					$keep[ $i ] = true;
					$sum       += $n;
				}
			}
			$kept  = array_values( array_intersect_key( $have, $keep ) );
			$dirty = count( $kept ) !== count( $have );
			$have  = $kept;
		}
		$total = 0;
		foreach ( $have as $name ) {
			$total += $size( $name );
		}
		$new = array();
		foreach ( array_diff( array_keys( $GLOBALS['skyphusion_option_misses'] ), $have ) as $name ) {
			$n = $size( $name );
			// A big value is never learned, and no name is learned that would take the list past the total budget.
			if ( $n <= SKYPHUSION_HOT_OPTION_MAX_BYTES && $total + $n <= SKYPHUSION_HOT_OPTIONS_TOTAL_BYTES ) {
				$new[]  = $name;
				$total += $n;
			}
		}
		if ( count( $have ) >= SKYPHUSION_HOT_OPTIONS_MAX ) {
			$new = array();
		}
		if ( ! $new && ! $dirty ) {
			return;
		}
		update_option( 'skyphusion_hot_options', array_slice( array_merge( $have, $new ), 0, SKYPHUSION_HOT_OPTIONS_MAX ), true );
	},
	1
);
