<?php
/**
 * Real SQL transactions for b-dosql (issue #60).
 *
 * On b-dosql the database is the PHP object's own SQLite. Its API refuses
 * BEGIN and SAVEPOINT (only ctx.storage.transaction() and transactionSync()),
 * and a storage transaction held open across awaits neither captures
 * statements made from outside its callback nor survives an outbound fetch()
 * (measured 2026-11-06, docs/research/approach-b.md 8l). So php/d1-pdo.php answered
 * BEGIN and COMMIT in PHP, and ROLLBACK undid nothing.
 *
 * This mu-plugin makes a transaction that PHP starts through $wpdb real, with
 * SQLite's documented undo technique: while a transaction is open, triggers
 * record the inverse of each row change, and ROLLBACK replays them (index.js,
 * txnOp). It watches the query filter, which WordPress applies to every query,
 * for the MySQL transaction statements:
 *   START TRANSACTION, BEGIN [WORK]           a transaction begins (an open one is committed first, as MySQL does)
 *   COMMIT [WORK]                             kept
 *   ROLLBACK [WORK]                           undone
 *   SAVEPOINT x, ROLLBACK [WORK] TO [SAVEPOINT] x, RELEASE SAVEPOINT x
 *   CREATE, ALTER, DROP, RENAME, TRUNCATE     an open transaction is committed first (MySQL's implicit commit),
 *                                             but not for CREATE TEMPORARY or DROP TEMPORARY, as in MySQL
 * Comments do not hide a statement: the driver reads past them, so this filter does too (pagefeather#5233).
 * The SQLite driver's own wrapper transactions (around each statement it
 * translates) do not pass the query filter, so they cost nothing here.
 * A transaction still open at the end of the request is rolled back, as MySQL
 * does when a connection closes; writes outside a transaction stay.
 *
 * On only when the Worker defines JS_REAL_TRANSACTIONS: with the database in the
 * object (one writer). On D1 (b-do) a transaction is still not real.
 */

if ( ! defined( 'JS_REAL_TRANSACTIONS' ) || ! function_exists( 'post_message_to_js' ) ) {
	return;
}

/**
 * pagefeather#5233: the position of the next word of $sql at or after $i, past white space and comments, read as the
 * driver's lexer reads them: "-- " (with white space after it) and "#" to the line end, and a block comment to its end
 * or, when it has none, to the end of the statement. The content of /*!, with no version or one that the driver's
 * MySQL version (8.0.38) has, is SQL. No preg here, so no length of a comment can reach a limit.
 */
function skyphusion_sql_gap( $sql, $i ) {
	$space = " \t\n\r\f\v";
	$end   = strlen( $sql );
	while ( $i < $end ) {
		$i  += strspn( $sql, $space, $i );
		$two = (string) substr( $sql, $i, 2 );
		if ( 0 === strpos( $two, '#' ) || ( '--' === $two && $i + 2 < $end && false !== strpos( $space, $sql[ $i + 2 ] ) ) ) {
			$i += strcspn( $sql, "\r\n", $i );
		} elseif ( '/*' === $two ) {
			if ( '!' === substr( $sql, $i + 2, 1 ) ) {
				$length = strspn( $sql, '0123456789', $i + 3, 5 ) < 5 ? 0 : 5;
				if ( (int) substr( $sql, $i + 3, $length ) <= 80038 ) {
					$i += 3 + $length;
					continue;
				}
			}
			$close = strpos( $sql, '*/', $i + 2 );
			$i     = false === $close ? $end : $close + 2;
		} elseif ( '*/' === $two ) {
			$i += 2; // The end of a /*! comment.
		} else {
			break;
		}
	}
	return $i;
}

/** $sql from $i on, each gap as one space. For the transaction statements only: it does not know strings. */
function skyphusion_sql_words( $sql, $i ) {
	$words = '';
	$end   = strlen( $sql );
	while ( $i < $end ) {
		$next = skyphusion_sql_gap( $sql, $i );
		if ( $next > $i ) {
			$words .= ' ';
			$i      = $next;
		} else {
			$length = 1 + strcspn( $sql, " \t\n\r\f\v#-/*", $i + 1 );
			$words .= substr( $sql, $i, $length );
			$i     += $length;
		}
	}
	return $words;
}

add_filter(
	'query',
	function ( $query ) {
		$q  = (string) $query;
		$at = skyphusion_sql_gap( $q, 0 ); // pagefeather#5233: a comment in front does not change the kind.
		// Most queries are SELECT, INSERT, UPDATE, DELETE, SHOW: leave fast.
		if ( $at >= strlen( $q ) || false === strpos( 'SBCRADTsbcradt', $q[ $at ] ) ) {
			return $query;
		}
		$word = substr( $q, $at, strspn( $q, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', $at ) );
		if ( preg_match( '/^(START|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)$/i', $word ) ) {
			$q = skyphusion_sql_words( $q, $at ); // Comments between the words and after them, too.
		} else {
			// Of the other statements only the first word counts, and whether TEMPORARY comes next.
			$next = skyphusion_sql_gap( $q, $at + strlen( $word ) );
			$q    = substr( $q, $at, strlen( $word ) ) . ' ' . substr( $q, $next, 10 );
		}
		$op   = null;
		$name = null;
		if ( preg_match( '/^(START\s+TRANSACTION\b|BEGIN(\s+WORK)?\s*;?\s*$)/i', $q ) ) {
			$op = 'begin';
		} elseif ( preg_match( '/^COMMIT(\s+WORK)?\s*;?\s*$/i', $q ) ) {
			$op = 'commit';
		} elseif ( preg_match( '/^ROLLBACK(\s+WORK)?\s+TO\s+(SAVEPOINT\s+)?`?(\w+)`?\s*;?\s*$/i', $q, $m ) ) {
			$op   = 'rollback_to';
			$name = $m[3];
		} elseif ( preg_match( '/^ROLLBACK(\s+WORK)?\s*;?\s*$/i', $q ) ) {
			$op = 'rollback';
		} elseif ( preg_match( '/^SAVEPOINT\s+`?(\w+)`?\s*;?\s*$/i', $q, $m ) ) {
			$op   = 'savepoint';
			$name = $m[1];
		} elseif ( preg_match( '/^RELEASE\s+SAVEPOINT\s+`?(\w+)`?\s*;?\s*$/i', $q, $m ) ) {
			$op   = 'release';
			$name = $m[1];
		} elseif ( preg_match( '/^(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i', $q )
			// White space and comments may stand between the words, also /*!32312 TEMPORARY*/ (pagefeather#5165).
			&& ! preg_match( '/^(?:CREATE|DROP) TEMPORARY(?!\w)/i', $q ) ) {
			$op = 'ddl';
		}
		if ( null !== $op ) {
			$txn = array( 'op' => $op, 'name' => $name );
			// pagefeather#4863: from inside a table change, this op must not undo what that change has written.
			if ( class_exists( 'D1_PDO', false ) && D1_PDO::statement_running() ) {
				$txn['nested'] = true;
			}
			$reply = json_decode( post_message_to_js( json_encode( array( 'txn' => $txn ) ) ), true );
			if ( is_array( $reply ) && empty( $reply['ok'] ) && ! empty( $reply['error'] ) ) {
				error_log( 'real-transactions: ' . $op . ' ' . $name . ': ' . $reply['error'] );
			}
		}
		return $query;
	},
	PHP_INT_MAX
);
