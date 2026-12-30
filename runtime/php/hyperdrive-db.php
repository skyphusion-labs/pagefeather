<?php
/**
 * wp-content/db.php for approach A: WordPress on MySQL through Hyperdrive.
 *
 * PHP in WebAssembly has no sockets in a Worker, so PHP cannot open a MySQL
 * connection. Each query goes to the Worker (post_message_to_js), which runs
 * it with mysql2 on the Hyperdrive binding and sends back the rows. The SQL
 * is WordPress's own MySQL; nothing is translated (approach B translates to
 * SQLite for D1). Values come back as strings, as mysqli returns them.
 *
 * Prior art: HostlessWP replaces wpdb the same way (docs/engineering/prior-art.md).
 *
 * A strict server (PlanetScale): with HYPERDRIVE_SQL_MODE set, every statement
 * carries WordPress's relaxed sql_mode itself (hyperdrive-sql-mode.php), because
 * Hyperdrive does not keep a SET between statements.
 */

require_once __DIR__ . '/hyperdrive-sql-mode.php';
// The escape, and SQL that is not UTF-8 as hex literals for the bridge (issue #79).
require_once __DIR__ . '/hyperdrive-literals.php';
// A mysqli for plugins that call mysqli_* on $wpdb->dbh (issue #29).
require_once __DIR__ . '/hyperdrive-mysqli.php';
// #296 step 3: the query trace (operator only, measure only): a query carries its caller while it is on.
require_once __DIR__ . '/hyperdrive-qtrace.php';

// The R2 Uploads and Edge Cache mu-plugins send their messages through this
// function. Approach B defines it in d1-pdo.php, which A does not load: without
// it R2 uploads stayed off and files were kept in one isolate's memory
// (measured 2026-11-05 with tests/break.py: an upload answered 201, then 404).
if ( ! function_exists( 'skyphusion_worker_call' ) ) {
	function skyphusion_worker_call( $json ) {
		return post_message_to_js( $json );
	}
}

/**
 * The transaction state of this request, for every door to the database (wpdb, the mysqli object, the DDL path): it
 * follows the statements that answered ok (#4892). `open`: START TRANSACTION or BEGIN. `manual`: autocommit is off.
 * When in doubt it stays open: hd_calc_found_rows() then sends no BEGIN, and a BEGIN too many commits the open one.
 * A failed statement and a lost connection change nothing; the COMMIT or ROLLBACK that follows closes it (but see
 * skyphusion_hd_call() for autocommit off). `ours`: the open transaction is one the drop-in opened because autocommit is off (#5027).
 */
function &skyphusion_hd_txn() {
	static $state = array(
		'open'   => false,
		'manual' => false,
		'ours'   => false,
		'locked' => false, // LOCK TABLES: its UNLOCK TABLES commits.
		'held'   => false, // The bridge's connection keeps the session (direct MySQL): autocommit off needs no help.
		'owner'  => null, // A WeakReference to the mysqli object that turned autocommit off. Its close() may turn it on again.
	);
	return $state;
}

function skyphusion_hd_in_tx() {
	$state = skyphusion_hd_txn();
	return $state['open'] || $state['manual'];
}

/**
 * The code of a statement: a comment is a space, a string is emptied unless it is a value of autocommit, and what an
 * executable comment holds stays (MySQL runs it). A string or comment with no end runs to the end of the text (a match
 * that fails there is tried again at every later quote). Null when the match fails.
 */
function skyphusion_hd_txn_code( $sql ) {
	return preg_replace_callback(
		'~(\'[^\'\\\\]*+(?:\\\\.[^\'\\\\]*+)*+(?:\'|\\\\?\z)|"[^"\\\\]*+(?:\\\\.[^"\\\\]*+)*+(?:"|\\\\?\z)|`[^`]*+(?:`|\z))|/\*!\d*|\*/|/\*.*?(?:\*/|\z)|--(?=\s|$)[^\n]*|#[^\n]*~s',
		static function ( $m ) use ( $sql ) {
			$quoted = $m[1][0] ?? '';
			if ( '' === $quoted ) {
				return ' ';
			}
			if ( '`' === $quoted[0] ) {
				// A quoted name is a word of its own: UPDATE`t` must not read as one word.
				$name  = 0 === strcasecmp( substr( $quoted, 1, -1 ), 'autocommit' ) ? 'autocommit' : 'x';
				$at    = $m[0][1];
				$left  = $at > 0 && preg_match( '~[\w$]~', $sql[ $at - 1 ] ) ? ' ' : '';
				$right = preg_match( '~^[\w$]~', substr( $sql, $at + strlen( $m[0][0] ), 1 ) ) ? ' ' : '';
				return $left . $name . $right;
			}
			return preg_match( '~^.(0|1|off|on|false|true).$~i', $quoted ) ? $quoted : "''";
		},
		$sql,
		-1,
		$count,
		PREG_OFFSET_CAPTURE
	);
}

/** Each parenthesised group becomes `_`, in one pass: a comma inside one does not end an assignment. */
function skyphusion_hd_ungroup( $text ) {
	preg_match_all( '~[()]~', $text, $marks, PREG_OFFSET_CAPTURE );
	$open   = array();
	$groups = array();
	foreach ( $marks[0] as list( $mark, $offset ) ) {
		if ( '(' === $mark ) {
			$open[] = $offset;
		} elseif ( $open ) {
			$from = array_pop( $open );
			while ( $groups && $groups[ count( $groups ) - 1 ][0] > $from ) {
				array_pop( $groups );
			}
			$groups[] = array( $from, $offset + 1 );
		}
	}
	$out = '';
	$at  = 0;
	foreach ( $groups as list( $from, $to ) ) {
		$out .= substr( $text, $at, $from - $at ) . '_';
		$at   = $to;
	}
	return $out . substr( $text, $at );
}

/**
 * The session's autocommit after `SET <list>`: each assignment in order. GLOBAL, PERSIST and PERSIST_ONLY do not change
 * the session, and the word holds for the names after it that have none (@@ does not). A session value that is not a
 * complete literal leaves `manual` as 'doubt': it counts as off, but a later 1 is not taken to commit (it may have been
 * on all along).
 */
function skyphusion_hd_txn_set( $list ) {
	$state = &skyphusion_hd_txn();
	$list = skyphusion_hd_ungroup( $list );
	$word = 'session';
	foreach ( explode( ',', (string) preg_replace( '~;\s*$~', '', $list ) ) as $item ) {
		if ( preg_match( '~^\s*(global|persist_only|persist|session|local)\s+~i', $item, $w ) ) {
			$word = strtolower( $w[1] );
			$item = substr( $item, strlen( $w[0] ) );
		}
		if ( ! preg_match( '~^\s*(?:(@@)\s*(?:(global|persist_only|persist|session|local)\s*\.\s*)?)?autocommit\s*:?=(.*)$~is', $item, $v ) ) {
			continue;
		}
		$scope = '' !== $v[2] ? strtolower( $v[2] ) : ( '@@' === $v[1] ? 'session' : $word );
		if ( 'session' !== $scope && 'local' !== $scope ) {
			continue;
		}
		if ( ! preg_match( '~^\s*([\'"]?)(0|1|off|on|false|true)\1\s*$~i', $v[3], $literal ) ) {
			$state['manual'] = 'doubt';
			continue;
		}
		$manual = in_array( strtolower( $literal[2] ), array( '0', 'off', 'false' ), true );
		// Turning autocommit back on commits; setting it to 1 when it is 1 does not.
		if ( true === $state['manual'] && ! $manual ) {
			$state['open'] = false;
		}
		$state['manual'] = $manual;
	}
	if ( false === $state['manual'] ) {
		$state['owner'] = null; // Autocommit is on again, by whoever: no object has anything left to end.
	}
}

/** What a statement that answered ok did to the transaction. SAVEPOINT, ROLLBACK TO and the rest change nothing. */
function skyphusion_hd_txn_note( $sql ) {
	$sql = skyphusion_hd_head( $sql );
	if ( ! preg_match( '~^' . SKYPHUSION_HD_LEAD . '+(start|begin|commit|rollback|set|create|alter|drop|rename|truncate|lock|xa)\b~is', $sql, $m ) ) {
		return;
	}
	$state = &skyphusion_hd_txn();
	$word  = strtolower( $m[1] );
	if ( 'begin' === $word ) {
		$state['open'] = true;
	} elseif ( 'xa' === $word ) {
		// XA START and XA BEGIN open a transaction. PREPARE takes it off the session, COMMIT and ROLLBACK end it. XA END and
		// XA RECOVER change nothing.
		if ( preg_match( '~^' . SKYPHUSION_HD_GAP . '(start|begin|prepare|commit|rollback)\b~i', substr( $sql, strlen( $m[0] ) ), $xa ) ) {
			$state['open'] = in_array( strtolower( $xa[1] ), array( 'start', 'begin' ), true );
		}
	} elseif ( 'start' === $word || 'commit' === $word || 'rollback' === $word || 'set' === $word ) {
		$bare = skyphusion_hd_txn_code( substr( $sql, strlen( $m[0] ) ) );
		if ( null === $bare ) {
			return; // In doubt it stays open.
		}
		if ( 'set' === $word ) {
			skyphusion_hd_txn_set( $bare );
		} elseif ( 'start' === $word ) {
			if ( preg_match( '~^\s*transaction\b~i', $bare ) ) {
				$state['open'] = true;
			}
		} elseif ( 'rollback' !== $word || ! preg_match( '~^(\s+work)?\s+to\b~i', $bare ) ) {
			$state['open'] = (bool) preg_match( '~\band\s+chain\b~i', $bare );
		}
	} elseif ( skyphusion_hd_commits( $sql ) ) {
		$state['open'] = false;
	}
}

/**
 * True only for the forms known to commit (MySQL): CREATE, ALTER and DROP of a named kind of object, RENAME, TRUNCATE
 * and LOCK TABLES. Anything else leaves the transaction open: DROP PREPARE, LOCK INSTANCE, a TEMPORARY table, a form
 * this does not know, and a match that fails.
 */
function skyphusion_hd_commits( $sql ) {
	$gap      = SKYPHUSION_HD_GAP;
	$around   = '(?:' . $gap . ')?+';
	$modifier = '(?:or' . $gap . 'replace|unique|fulltext|spatial|online|offline|aggregate'
		. '|algorithm\s*=\s*\w+|definer' . $around . '=' . $around . '(?:current_user(?:\s*\(\s*\))?|(?!current_user(?:[\s(]|/\*|\*/|#|--\s|\z))(?:(?!/\*|\*/|#|--\s)\S)++)|sql' . $gap . 'security' . $gap . '\w+)';
	$object   = '(?:table|view|index|database|schema|trigger|procedure|function|event|user|role|server|tablespace)';
	$forms    = '(?:(?:create|alter|drop)' . $gap . '(?:' . $modifier . $gap . ')*' . $object . '\b'
		. '|rename' . $gap . '(?:tables?|user)\b|truncate\b|lock' . $gap . 'tables?\b)';
	return 1 === preg_match( '~^(?>' . SKYPHUSION_HD_LEAD . ')' . $forms . '~is', $sql );
}

/** The statement as MySQL runs it. With an executable comment in it, its code (skyphusion_hd_txn_code): the inner text stays. */
function skyphusion_hd_head( $sql ) {
	if ( false === strpos( $sql, '/*!' ) ) {
		return $sql;
	}
	$code = skyphusion_hd_txn_code( $sql );
	return null === $code ? $sql : $code;
}

/** Whether the statement starts with one of the words (a regex alternation), after comments. */
function skyphusion_hd_is( $words, $sql ) {
	return 1 === preg_match( '~^(?>' . SKYPHUSION_HD_LEAD . ')(?:' . $words . ')\b~is', $sql );
}

/**
 * A statement MySQL ends the open transaction for, from the manual "Statements That Cause an Implicit Commit"
 * (https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html). Wider than skyphusion_hd_commits(): used only with
 * autocommit off (#5027). Not here: BEGIN, START TRANSACTION, SET autocommit and UNLOCK TABLES, which
 * skyphusion_hd_call() handles, and LOAD DATA, which commits only for NDB.
 */
function skyphusion_hd_ends_tx( $sql ) {
	$gap   = SKYPHUSION_HD_GAP;
	$forms = 'grant|revoke|flush|reset(?!' . $gap . 'persist\b)|check' . $gap . 'tables?|cache' . $gap . 'index'
		. '|load' . $gap . 'index' . $gap . 'into' . $gap . 'cache|(?:analyze|optimize|repair)' . $gap . '(?:(?:local|no_write_to_binlog)' . $gap . ')?tables?'
		. '|(?:un)?install' . $gap . 'plugin|set' . $gap . 'password|(?:start|stop)' . $gap . 'replica|change' . $gap . 'replication' . $gap . 'source'
		. '|(?:create|alter|drop)' . $gap . '(?:or' . $gap . 'replace' . $gap . ')?spatial' . $gap . 'reference' . $gap . 'system';
	return skyphusion_hd_commits( $sql ) || skyphusion_hd_is( $forms, $sql );
}

/**
 * #5027: autocommit off. Hyperdrive resets the session after each statement, so the SET does not hold, and a write is committed
 * at once. A transaction does hold, so the drop-in opens one before the next statement, and sends the COMMIT that MySQL itself
 * would do: before a statement that ends a transaction, and when autocommit is turned on again. It marks the START TRANSACTION
 * as its own (`ours`): when the PHP run ends normally with it still open, the Worker sends the COMMIT (mysqlSettle), so the
 * writes are kept. After a fatal error the Worker rolls it back. A statement in it is never sent again on a new connection: the
 * Worker sees START TRANSACTION (mysql-lean-bridge.js, #1178). Sites that keep autocommit on send what they sent before.
 * In doubt the write is kept: `manual` = 'doubt' (a value that is not a literal) opens nothing.
 */
function skyphusion_hd_call( $sql ) {
	$state = &skyphusion_hd_txn();
	$head  = false === $state['manual'] ? '' : skyphusion_hd_head( $sql );
	if ( false === $state['manual'] ) {
		return skyphusion_hd_send( $sql );
	}
	$emulate = true === $state['manual'] && ! $state['held'];
	$ends    = skyphusion_hd_ends_tx( $head );
	$begins  = skyphusion_hd_is( 'begin|start' . SKYPHUSION_HD_GAP . 'transaction', $head );
	$unlock  = skyphusion_hd_is( 'unlock' . SKYPHUSION_HD_GAP . 'tables?', $head );
	$set     = null; // For a SET that changes autocommit: the mode it leads to.
	if ( skyphusion_hd_is( 'set', $head ) ) {
		$before = $state;
		$state['manual'] = 'unchanged';
		skyphusion_hd_txn_note( $sql ); // Parse only: what does this SET do to autocommit?
		$set   = 'unchanged' === $state['manual'] ? null : $state['manual'];
		$state = $before;
	}
	// Does this statement end our transaction? A COMMIT goes first, so the Worker still sees the transaction while it is
	// sent: if the connection is lost there, nothing after it is sent (mysql-lean-bridge.js). SET autocommit = 1 commits, as
	// in MySQL: the session of our transaction never had autocommit off, so the SET itself would commit nothing. A value that
	// is not a literal may turn it on too.
	$ours_ends = $state['ours'] && ( $ends || $begins || false === $set || 'doubt' === $set || ( $unlock && $state['locked'] ) );
	// Autocommit on again, after it was off, also commits a transaction that the plugin opened itself.
	$set_commits = false === $set && true === $state['manual'] && ! $state['held'];
	if ( $state['open'] && ( $ours_ends || $set_commits ) ) {
		$reply = skyphusion_hd_send( 'COMMIT' );
		if ( empty( $reply['ok'] ) ) {
			if ( skyphusion_hd_rolled_back( $reply ) ) {
				$state['open'] = false;
				$state['ours'] = false;
			}
			return $reply;
		}
	}
	if ( $emulate && ! $state['open'] && ! $ends && ! skyphusion_hd_is( 'begin|start|commit|rollback|set|use|show|lock|unlock|xa', $head ) ) {
		$begin = skyphusion_hd_send( 'START TRANSACTION', true );
		if ( empty( $begin['ok'] ) ) {
			return $begin; // The statement is not sent: on its own it would be committed at once.
		}
		$state['ours'] = true;
	}
	$reply = skyphusion_hd_send( $sql );
	if ( empty( $reply['ok'] ) ) {
		if ( null !== $set ) {
			$state['manual'] = 'doubt'; // What the server applied of this SET is not known.
		}
		if ( skyphusion_hd_rolled_back( $reply ) ) {
			$state['open'] = false;
		}
	}
	// A refused statement can fail before the implicit commit (a parse error): the plugin's transaction is then still open.
	// MySQL does not say which, so ours counts as ended (it was committed above) and the plugin's as open.
	if ( $ends && ( ! empty( $reply['ok'] ) || $state['ours'] ) ) {
		$state['open'] = false;
	}
	if ( skyphusion_hd_is( 'lock' . SKYPHUSION_HD_GAP . 'tables?', $head ) ) {
		$state['locked'] = true;
	} elseif ( $unlock || $begins ) {
		$state['locked'] = false;
	}
	if ( ! $state['open'] || $begins ) {
		$state['ours'] = false;
	}
	return $reply;
}

/** A deadlock (1213) and a full lock table (1206) roll the whole transaction back: the next statement opens a new one. */
function skyphusion_hd_rolled_back( $reply ) {
	return in_array( (int) ( $reply['errno'] ?? 0 ), array( 1206, 1213 ), true );
}

/** One statement on the Worker bridge: {ok, columns, rows} or {ok, affected, insert_id} or {ok: false, error, errno}. */
function skyphusion_hd_send( $sql, $ours = false ) {
	// Every door to the database ends here (wpdb::query, the userland mysqli, the DDL path): a statement that is not a read
	// drops what php/reserved-stock-batch.php read earlier in this request (#1825).
	if ( function_exists( 'skyphusion_reserved_stock_note' ) ) {
		skyphusion_reserved_stock_note( $sql );
	}
	// The bridge carries JSON text: string literals that are not UTF-8 go as hex literals (issue #79).
	$text = skyphusion_hd_sql_for_bridge( $sql );
	if ( null === $text ) {
		return array(
			'ok'    => false,
			'error' => 'SQL has bytes that are not UTF-8 outside a string literal; the Worker bridge cannot carry it',
			'errno' => 2000,
		);
	}
	$msg = array( 'mysql' => $text );
	if ( $ours ) {
		$msg['ours'] = true; // #5027: the Worker commits this transaction when the run ends.
	}
	if ( skyphusion_hd_qtrace_on() ) {
		$msg['c'] = skyphusion_hd_caller();
	}
	$reply = json_decode( skyphusion_worker_call( json_encode( $msg ) ), true );
	if ( ! empty( $reply['ok'] ) ) {
		if ( ! empty( $reply['held'] ) ) {
			$state         = &skyphusion_hd_txn();
			$state['held'] = true;
		}
		skyphusion_hd_txn_note( $sql );
	}
	return is_array( $reply ) ? $reply : array(
		'ok'    => false,
		'error' => 'no reply from the Worker',
	);
}

/**
 * DDL in WordPress's relaxed sql_mode: SET inside a transaction holds for the
 * DDL (tests/a2/probe E2), where a hint cannot go. Three extra round trips;
 * DDL is rare (install, plugin activation, upgrades). The DDL's own reply is
 * returned. COMMIT is sent whenever BEGIN ran.
 */
function skyphusion_hd_ddl( $query, $mode ) {
	$begin = skyphusion_hd_call( 'BEGIN' );
	// #5027: with autocommit off, BEGIN commits first. When that fails, the DDL is not sent.
	if ( empty( $begin['ok'] ) && false !== skyphusion_hd_txn()['manual'] ) {
		return $begin;
	}
	if ( ! empty( $begin['ok'] ) ) {
		skyphusion_hd_call( "SET SESSION sql_mode = '" . $mode . "'" );
	}
	$reply = skyphusion_hd_call( $query );
	if ( ! empty( $begin['ok'] ) ) {
		skyphusion_hd_call( 'COMMIT' );
	}
	return $reply;
}

/** A statement as wpdb runs it: with WordPress's sql_mode on a strict server (HYPERDRIVE_SQL_MODE). Also used by mysqli. */
function skyphusion_hd_run( $query ) {
	// Every statement of this request passes here, wpdb's and the raw mysqli shim's (which skip the `query` filter). A plugin that must
	// see every write (php/template-prime.php) hooks this action. Not defined yet before WordPress loads: then nobody listens.
	if ( function_exists( 'do_action' ) ) {
		do_action( 'skyphusion_hd_statement', $query );
	}
	$mode = skyphusion_hd_sql_mode();
	if ( null === $mode ) {
		return skyphusion_hd_call( $query );
	}
	if ( skyphusion_hd_is_ddl( $query ) && ! skyphusion_hd_is_temporary_create( $query ) ) {
		return skyphusion_hd_ddl( $query, $mode );
	}
	return skyphusion_hd_call( skyphusion_hd_hint( $query, $mode ) );
}

class Hyperdrive_WPDB extends wpdb {
	private $hd_version = null;
	private $hd_columns = array();
	// #498: session state Hyperdrive does not keep between statements. It pools to the origin in
	// transaction mode and resets the session after each statement (tests/a2 probe E1), so a
	// SELECT FOUND_ROWS() or SELECT LAST_INSERT_ID() sent on its own can run on another origin
	// connection and read its state (X-WP-Total 0 in 4 of 16 reads on wp-a-lean). The pair is kept
	// on one connection instead, and the second statement is answered from what the first produced.
	/** @var int|null FOUND_ROWS() of the SQL_CALC_FOUND_ROWS query just run, read on its own connection. */
	private $hd_found_rows = null;
	/** @var int|null The insert id of the write just run (its OK packet): LAST_INSERT_ID() right after it. */
	private $hd_last_insert = null;
	/** @var string|null What the previous statement was: 'calc', 'write' or null. */
	private $hd_prev = null;

	public function db_connect( $allow_bail = true ) {
		// As wpdb::db_connect() does: failed queries return false, not an exception.
		// Plugins that call mysqli_* on $wpdb->dbh expect that.
		if ( function_exists( 'mysqli_report' ) ) {
			mysqli_report( MYSQLI_REPORT_OFF );
		}
		// A mysqli object on the bridge (hyperdrive-mysqli.php), so a plugin can
		// call mysqli_* on $wpdb->dbh. Without the userland one: a placeholder.
		$this->dbh           = defined( 'SKYPHUSION_USERLAND_MYSQLI' ) ? new mysqli() : 'hyperdrive';
		$this->has_connected = true;
		$this->ready         = true;
		$this->set_charset( $this->dbh );
		return true;
	}

	public function check_connection( $allow_bail = true ) {
		return true;
	}

	public function select( $db, $dbh = null ) {}

	// Hyperdrive pools connections and resets the session after each statement
	// (measured, tests/a2/probe E1), so a session setting (SET NAMES, sql_mode)
	// does not hold. The database is created utf8mb4. For sql_mode on a strict
	// server, see HYPERDRIVE_SQL_MODE (query() and hyperdrive-sql-mode.php).
	public function set_charset( $dbh, $charset = null, $collate = null ) {}

	public function set_sql_mode( $modes = array() ) {}

	public function close() {
		return true;
	}

	/** The escaping of mysqli_real_escape_string() for utf8mb4. */
	public function _real_escape( $data ) {
		if ( ! is_scalar( $data ) ) {
			return '';
		}
		return $this->add_placeholder_escape( skyphusion_mysql_escape( $data ) );
	}

	/**
	 * #498: a SELECT SQL_CALC_FOUND_ROWS and its FOUND_ROWS() on ONE origin connection. A transaction pins
	 * the connection in Hyperdrive (the DDL path relies on the same, tests/a2 probe E2). Inside a transaction
	 * already open (a plugin's, through either entry, or autocommit off), no BEGIN is sent: it would COMMIT theirs.
	 */
	private function hd_calc_found_rows( $query ) {
		$own = ! skyphusion_hd_in_tx();
		if ( $own ) {
			$begin = skyphusion_hd_call( 'BEGIN' );
			$own   = ! empty( $begin['ok'] );
		}
		$reply = skyphusion_hd_run( $query );
		$found = null;
		if ( ! empty( $reply['ok'] ) && ( $own || skyphusion_hd_in_tx() ) ) {
			$f = skyphusion_hd_call( 'SELECT FOUND_ROWS()' );
			if ( ! empty( $f['ok'] ) && isset( $f['rows'][0][0] ) ) {
				$v     = $f['rows'][0][0];
				$v     = ( is_array( $v ) && isset( $v['$b'] ) ) ? base64_decode( $v['$b'] ) : $v;
				$found = is_numeric( $v ) ? (int) $v : null;
			}
		}
		if ( $own ) {
			skyphusion_hd_call( 'COMMIT' );
		}
		$this->hd_found_rows = $found;
		return $reply;
	}

	public function db_server_info() {
		if ( null === $this->hd_version ) {
			$reply            = skyphusion_hd_call( 'SELECT VERSION()' );
			$this->hd_version = ( ! empty( $reply['ok'] ) && isset( $reply['rows'][0][0] ) ) ? $reply['rows'][0][0] : '8.0.0';
		}
		return $this->hd_version;
	}

	public function query( $query ) {
		if ( ! $this->ready ) {
			return false;
		}
		$query = apply_filters( 'query', $query );
		if ( ! $query ) {
			$this->insert_id = 0;
			return false;
		}
		$this->flush();
		$this->func_call  = "\$db->query(\"$query\")";
		$this->last_query = $query;
		if ( defined( 'SAVEQUERIES' ) && SAVEQUERIES ) {
			$this->timer_start();
		}
		// #498: keep session state that spans two statements on one connection (see hd_calc_found_rows).
		$q    = ltrim( $query );
		$prev = $this->hd_prev;
		$this->hd_prev = null;
		if ( 'calc' === $prev && null !== $this->hd_found_rows && preg_match( '/^SELECT\s+FOUND_ROWS\(\s*\)\s*;?\s*$/i', $q ) ) {
			$reply = array( 'ok' => true, 'columns' => array( 'FOUND_ROWS()' ), 'rows' => array( array( (string) $this->hd_found_rows ) ) );
		} elseif ( 'write' === $prev && null !== $this->hd_last_insert && preg_match( '/^SELECT\s+LAST_INSERT_ID\(\s*\)\s*;?\s*$/i', $q ) ) {
			$reply = array( 'ok' => true, 'columns' => array( 'LAST_INSERT_ID()' ), 'rows' => array( array( (string) $this->hd_last_insert ) ) );
		} elseif ( preg_match( '/^SELECT\s+SQL_CALC_FOUND_ROWS\b/i', $q ) ) {
			$reply = $this->hd_calc_found_rows( $query );
			$this->hd_prev = empty( $reply['ok'] ) ? null : 'calc';
		} elseif ( function_exists( 'skyphusion_reserved_stock_reply' ) && preg_match( '/^SELECT\b/i', $q ) && is_array( $reply = skyphusion_reserved_stock_reply( $query ) ) ) {
			// php/reserved-stock-batch.php answered WooCommerce's reserved stock read without a round trip (#1825). It
			// has the bridge's shape (ok, columns, rows) and touches no wpdb state: this method sets it below, as for any read.
			$this->hd_prev = null;
		} else {
			$reply = skyphusion_hd_run( $query );
			if ( ! empty( $reply['ok'] ) && preg_match( '/^(INSERT|REPLACE|UPDATE)\b/i', $q ) ) {
				// The OK packet's insert id answers LAST_INSERT_ID() right after this write when it is exact:
				// - the write set it with LAST_INSERT_ID(expr) (WooCommerce QRLoginRateLimits), 0 included;
				// - or it is above 0 (a new AUTO_INCREMENT id).
				// Otherwise (0 from a table with no AUTO_INCREMENT) MySQL keeps the PREVIOUS value, which lives
				// on an unknown pooled connection, so the SELECT goes to the database as before. That fall-through
				// keeps the pooling risk of #498; no answer is exact there.
				$id = isset( $reply['insert_id'] ) ? (int) $reply['insert_id'] : null;
				if ( null !== $id && ( $id > 0 || false !== stripos( $q, 'LAST_INSERT_ID(' ) ) ) {
					$this->hd_last_insert = $id;
					$this->hd_prev        = 'write';
				}
			}
		}
		++$this->num_queries;
		if ( defined( 'SAVEQUERIES' ) && SAVEQUERIES ) {
			$this->log_query( $query, $this->timer_stop(), $this->get_caller(), $this->time_start, array() );
		}
		if ( empty( $reply['ok'] ) ) {
			$this->last_error = isset( $reply['error'] ) ? $reply['error'] : 'unknown error';
			if ( $this->insert_id && preg_match( '/^\s*(insert|replace)\s/i', $query ) ) {
				$this->insert_id = 0;
			}
			// print_error() with no argument calls mysqli_error(), which needs a real mysqli link.
			$this->print_error( $this->last_error );
			return false;
		}
		$this->last_error = '';
		if ( preg_match( '/^\s*(create|alter|truncate|drop)\s/i', $query ) ) {
			$this->result = true;
			return true;
		}
		if ( preg_match( '/^\s*(insert|delete|update|replace)\s/i', $query ) ) {
			$this->rows_affected = (int) $reply['affected'];
			if ( preg_match( '/^\s*(insert|replace)\s/i', $query ) ) {
				$this->insert_id = (int) $reply['insert_id'];
			}
			return $this->rows_affected;
		}
		$columns          = isset( $reply['columns'] ) ? $reply['columns'] : array();
		$this->hd_columns = $columns;
		$num_rows         = 0;
		foreach ( isset( $reply['rows'] ) ? $reply['rows'] : array() as $values ) {
			$row = new stdClass();
			foreach ( $columns as $i => $name ) {
				$v = $values[ $i ];
				if ( is_array( $v ) && isset( $v['$b'] ) ) {
					$v = base64_decode( $v['$b'] );
				}
				$row->$name = $v;
			}
			$this->last_result[ $num_rows ] = $row;
			++$num_rows;
		}
		$this->num_rows = $num_rows;
		return $num_rows;
	}

	protected function load_col_info() {
		if ( $this->col_info ) {
			return;
		}
		$this->col_info = array();
		foreach ( $this->hd_columns as $i => $name ) {
			$this->col_info[ $i ] = (object) array(
				'name'  => $name,
				'table' => '',
			);
		}
	}
}

$wpdb = new Hyperdrive_WPDB( DB_USER, DB_PASSWORD, DB_NAME, DB_HOST );
