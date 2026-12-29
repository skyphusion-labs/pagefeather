<?php
/**
 * sql_mode for WordPress on a strict MySQL server through Hyperdrive (issue #50).
 *
 * Stock wpdb relaxes sql_mode once per connection (set_sql_mode). Through
 * Hyperdrive that does not hold: Hyperdrive resets the session after each
 * statement, so a SET SESSION sql_mode reaches neither the next DML nor DDL
 * (measured on PlanetScale, 2026-11-06, tests/a2/probe E1). PlanetScale
 * (Vitess) is strict and its global mode cannot be changed. What does reach
 * the server (same probe):
 *
 * - a SET_VAR optimizer hint on SELECT, INSERT, UPDATE, REPLACE and DELETE
 *   (E3): the mode for that one statement, with no extra round trip;
 * - SET SESSION sql_mode inside BEGIN ... COMMIT, for DDL (E2). MySQL commits
 *   before DDL, but the DDL still runs in the relaxed mode. CREATE TEMPORARY
 *   TABLE does not commit, so it has no BEGIN and COMMIT and gets no mode
 *   (skyphusion_hd_is_temporary_create(), #4873).
 *
 * Opt-in: only when HYPERDRIVE_SQL_MODE is set to the mode, for example
 * ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION: the PHP constant (the
 * Worker writes it into wp-runtime.php from its var HYPERDRIVE_SQL_MODE), or
 * else the environment variable. Unset, nothing changes (variant a on MariaDB). These functions have no
 * WordPress dependency, so tests/a2/sql-mode-test.php can test them.
 */

/** The mode to use, or null when unset or outside the allowlist. */
function skyphusion_hd_sql_mode() {
	static $mode = false;
	if ( false !== $mode ) {
		return $mode;
	}
	$mode = null;
	$value = defined( 'HYPERDRIVE_SQL_MODE' ) ? (string) HYPERDRIVE_SQL_MODE : getenv( 'HYPERDRIVE_SQL_MODE' );
	if ( false === $value || strlen( $value ) > 400 ) {
		return $mode;
	}
	if ( '' === $value ) {
		return $mode = '';
	}
	$path = __DIR__ . '/hyperdrive-sql-modes.json';
	if ( ! is_file( $path ) ) {
		// Support the offline PHP tests that load the drop-in from the source tree.
		$path = __DIR__ . '/../../deploy/provision/hyperdrive-sql-modes.json';
	}
	$json = @file_get_contents( $path );
	$allowed = false === $json ? null : json_decode( $json, true );
	$names = explode( ',', strtoupper( $value ) );
	if ( is_array( $allowed ) && ! array_diff( $names, $allowed ) && count( $names ) === count( array_unique( $names ) ) ) {
		$mode = implode( ',', $names );
	}
	return $mode;
}

// Leading whitespace and comments (but not an optimizer hint /*+ ... */).
const SKYPHUSION_HD_LEAD = '(?:\s+|/\*(?!\+).*?\*/|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$))*';

// Between two words of a statement: space, comments, and the marks of a versioned comment, which MySQL runs as text.
const SKYPHUSION_HD_GAP = '(?:\s|/\*!\d*|\*/|/\*(?!!).*?\*/|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$))++';

/** True for CREATE and ALTER statements: these get the transaction wrap. */
function skyphusion_hd_is_ddl( $sql ) {
	return (bool) preg_match( '~^' . SKYPHUSION_HD_LEAD . '(create|alter)\b~is', $sql );
}

// CREATE TEMPORARY TABLE does not commit a transaction, so the BEGIN and COMMIT
// around DDL would commit the caller's work (#4873). It is never wrapped, and
// no flag guesses if a transaction is open. Between the words: space, comments,
// and the marks of a versioned comment, which MySQL runs as text. A match that
// fails with an error counts as temporary: no BEGIN is the safe side.
function skyphusion_hd_is_temporary_create( $sql ) {
	$gap = SKYPHUSION_HD_GAP;
	return 0 !== preg_match( '~^(?>' . SKYPHUSION_HD_LEAD . ')create' . $gap . '(?:or' . $gap . 'replace' . $gap . ')?temporary\b~is', $sql );
}

/**
 * The statement with a SET_VAR(sql_mode=...) hint right after its first
 * keyword, when that keyword is SELECT, INSERT, UPDATE, REPLACE or DELETE.
 * An existing hint comment right after the keyword gets the SET_VAR added to
 * it (MySQL reads one hint comment there). Anything else is returned as is:
 * a statement that starts with "(" (a UNION of parenthesized SELECTs) or WITH
 * has its first SELECT inside, where SET_VAR is ignored.
 */
function skyphusion_hd_hint( $sql, $mode ) {
	$set = "SET_VAR(sql_mode='" . $mode . "')";
	$re  = '~^(' . SKYPHUSION_HD_LEAD . ')(select|insert|update|replace|delete)\b(\s*/\*\+)?~is';
	if ( ! preg_match( $re, $sql, $m ) ) {
		return $sql;
	}
	$head = $m[1] . $m[2];
	$rest = substr( $sql, strlen( $m[0] ) );
	if ( ! empty( $m[3] ) ) {
		return $head . ' /*+ ' . $set . ' ' . ltrim( $rest );
	}
	return $head . ' /*+ ' . $set . ' */' . $rest;
}
