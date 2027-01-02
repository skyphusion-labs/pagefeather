# Build-time patch of the pinned SQLite driver (pagefeather#5264).
#
# An ALTER TABLE writes the record of the table first and then rebuilds the table, one statement at a time. On a database
# that commits each statement, a refused or stopped change left the record wrong, and a row that another request added
# between the copy and the DROP was lost. With this patch, on a database that runs a list in one transaction (D1), the
# ALTER TABLE is planned first: the record is copied into a SQLite database in memory, the record writer works on that
# copy, and its writes, the rebuild and the later writes go to the database as ONE list. A guard at the start of the list
# stops it when another request changed the table after the copy was made.
#
# D1 and Bunny Database run such a list. A Bunny batch turns foreign keys off, as a rebuild one statement at a time
# does, so a table that a key points to can be changed there, and rows with no parent do not stop a change.
#
# It runs after all other patches, and it stops the build when a text it expects is not there, once.
import io
import os
import sys

eng = sys.argv[1]
con = os.path.join(os.path.dirname(eng), "class-wp-sqlite-connection.php")


def patch(path, edits):
    s = io.open(path, encoding="utf-8").read()
    for old, new in edits:
        if s.count(old) != 1:
            sys.exit("patch-plan: the text %r is there %d times, expected 1 (%s)" % (old, s.count(old), path))
        s = s.replace(old, new)
    io.open(path, "w", encoding="utf-8").write(s)


QUERY = "\tpublic function query( string $sql, array $params = array() ): PDOStatement {\n"
PREPARE = "\t\t$stmt = $this->pdo->prepare( $sql );\n\t\t$stmt->execute( $params );\n"

# A statement runs on the copy only by what it does, not by a name that it holds somewhere: a user's column can have any
# name, also the name of a record table, and a text value can hold any statement.
# - A write runs on the copy when its target, the word right after INSERT INTO, REPLACE INTO, UPDATE or DELETE FROM,
#   starts like a record table. No user table can: the driver refuses a table name that starts with _wp_sqlite_. The one
#   write that starts with WITH renumbers the keys of the record. Each other write that reaches here stops the ALTER
#   TABLE: the writes of the table are in the list of the batch and do not run here.
# - A read runs on the copy when the copy can prepare it. The copy holds the record tables only. A read that it cannot
#   prepare runs on the database, but not when a record table follows FROM or JOIN: those rows are old.
COPY = r'''		if ( null !== $this->pf_plan ) {
			$name   = '[`"]?_wp_sqlite_mysql_information_schema_';
			$writes = preg_match( '/^\s*(?:(?:INSERT|REPLACE)(?:\s+OR\s+[A-Z]+)?\s+INTO|UPDATE(?:\s+OR\s+[A-Z]+)?|DELETE\s+FROM)\s+' . $name . '/i', $sql )
				|| preg_match( '/^\s*WITH\b.*?\)\s*UPDATE\s+' . $name . '/is', $sql );
			$reads  = preg_match( '/^\s*(?:SELECT|PRAGMA|WITH(?!.*\)\s*(?:INSERT|REPLACE|UPDATE|DELETE)\b))\b/is', $sql );
			if ( ! $writes && ! $reads ) {
				throw new PDOException( 'D1: a write outside the batch of an ALTER TABLE: ' . substr( ltrim( $sql ), 0, 40 ) );
			}
			$stmt = null;
			if ( false !== strpos( $sql, '_wp_sqlite_mysql_information_schema_' ) && ( $writes || ! preg_match( '/\bsqlite_master\b|\bpragma_/i', $sql ) ) ) {
				try {
					$stmt = $this->pf_plan->prepare( $sql );
					$stmt->execute( $params );
				} catch ( PDOException $e ) {
					// The text values are left out: they can hold any statement.
					$plain = preg_replace_callback(
						'/`(?:[^`]++|``)*+`|\'(?:[^\']++|\'\')*+\'/',
						function ( $found ) {
							return '`' === $found[0][0] ? $found[0] : '?';
						},
						$sql
					);
					if ( $writes || null !== $stmt || null === $plain || preg_match( '/\b(?:FROM|JOIN)\s+' . $name . '/i', $plain ) ) {
						throw new PDOException( 'D1: ' . ( $e->errorInfo[2] ?? $e->getMessage() ) ); // as the database says it
					}
					$stmt = null; // it reads a table that the copy does not have, and no record table
				}
			}
			// Of columns and statistics, only the rows of some tables are here: a read of another table must not answer "no rows".
			if ( null !== $stmt && preg_match( '/\b(?:FROM|JOIN)\s+' . $name . '(?:columns|statistics)\b/i', $sql ) && preg_match( '/\bSELECT\b/i', $sql ) ) {
				$bare = preg_replace( '/`(?:[^`]++|``)*+`|\'(?:[^\']++|\'\')*+\'/', 'x', preg_replace( '/[`"]table_name[`"]/i', 'table_name', $sql ) ); // a quoted column name counts too
				preg_match_all( '/\btable_name\s*=\s*\?/i', $bare, $found, PREG_OFFSET_CAPTURE );
				$inside = ! empty( $found[0] );
				foreach ( $found[0] as list( $text, $at ) ) {
					$value  = $params[ substr_count( $bare, '?', 0, $at ) ] ?? '';
					$inside = $inside && isset( $this->pf_near[ strtolower( (string) $value ) ] );
				}
				if ( ! $inside ) {
					throw new PDOException( 'D1: a read of the record outside the tables of the change' );
				}
			}
			if ( null !== $stmt ) {
				if ( $writes ) {
					$this->pf_log[] = array( $sql, $params );
				}
				return $stmt;
			}
		}
'''

patch(con, [
    (QUERY,
     "\t/** @var PDO|null pagefeather#5264: the copy of the record in memory. While set, statements on the record run there. */\n"
     "\tpublic $pf_plan = null;\n\n"
     "\t/** @var array The tables whose rows of columns and statistics the plan has. */\n"
     "\tpublic $pf_near = array();\n\n"
     "\t/** @var array The writes that ran on the copy. */\n"
     "\tpublic $pf_log = array();\n\n"
     + QUERY),
    (PREPARE,
     COPY
     + PREPARE),
])

PLAN = """\t/** pagefeather#5264: true when the database runs a list in one transaction and commits each other statement (D1, Bunny Database). */
	private function pf_takes_batch(): bool {
		$pdo = $this->connection->get_pdo();
		return method_exists( $pdo, 'takes_batch' ) && $pdo->takes_batch();
	}

	/** A rebuild: an ALTER TABLE with an action that is not DISABLE or ENABLE KEYS and not a new name for the table or an index. */
	private function pf_alter_rebuilds( WP_Parser_Node $node ): bool {
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$new_name = WP_MySQL_Lexer::RENAME_SYMBOL === $action->get_first_child_token()->id && ( $action->has_child_node( 'tableName' ) || $action->has_child_node( 'keyOrIndex' ) );
			if ( ! $new_name && ! $action->has_child_token( WP_MySQL_Lexer::KEYS_SYMBOL ) ) {
				return true;
			}
		}
		return false;
	}

	/**
	 * The foreign keys that the statement adds: the parent table and the lower case names of each pair of a column and a
	 * parent column. The statement names both as they are after it. A REFERENCES on a column makes no key.
	 */
	private function pf_alter_new_keys( WP_Parser_Node $node, string $table ): array {
		$name = function ( $item ): string {
			return $this->unquote_sqlite_identifier( $this->translate( $item ) );
		};
		$keys  = array();
		$lower = function ( $item ) use ( $name ): string {
			return strtolower( $name( $item ) );
		};
		foreach ( $node->get_descendant_nodes( 'tableConstraintDef' ) as $def ) {
			$reference = $def->get_first_descendant_node( 'references' );
			if ( ! $reference ) {
				continue;
			}
			$targets = $reference->get_first_child_node( 'identifierListWithParentheses' )->get_descendant_nodes( 'identifier' );
			$pairs   = array();
			foreach ( $def->get_descendant_nodes( 'keyPart' ) as $i => $part ) {
				$pairs[] = array( $lower( $part->get_first_child_node( 'identifier' ) ), $lower( $targets[ $i ] ) );
			}
			$parts  = $reference->get_first_child_node( 'tableRef' )->get_descendant_nodes( 'identifier' );
			$parent = $name( end( $parts ) );
			$keys[] = array( 0 === strcasecmp( $parent, $table ) ? $this->pf_alter_name_after( $node, $table ) : $parent, $pairs );
		}
		return $keys;
	}

	/** The name that the table has after the statement. */
	private function pf_alter_name_after( WP_Parser_Node $node, string $table ): string {
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			if ( WP_MySQL_Lexer::RENAME_SYMBOL === $action->get_first_child_token()->id && $action->has_child_node( 'tableName' ) ) {
				$parts = $action->get_first_child_node( 'tableName' )->get_descendant_nodes( 'identifier' );
				$table = $this->unquote_sqlite_identifier( $this->translate( end( $parts ) ) );
			}
		}
		return $table;
	}

	private function pf_alter_checked( WP_Parser_Node $node ): void {
		if ( ! $this->pf_takes_batch() || ! $this->pf_alter_rebuilds( $node ) ) {
			$this->pf_alter_unplanned( $node );
			return;
		}
		$table = $this->unquote_sqlite_identifier( $this->translate( $node->get_first_descendant_node( 'tableRef' ) ) );
		// The tables that the statement names: only their part of the two big record tables is copied.
		$named = array( $table );
		// The last part of each name, as get_table_name_from_node() takes it: a schema is not translated here, which throws for
		// one that the driver takes in REFERENCES or UNION.
		foreach ( $node->get_descendant_nodes( 'tableRef' ) as $name ) {
			$parts   = $name->get_descendant_nodes( 'identifier' );
			$named[] = $this->unquote_sqlite_identifier( $this->translate( end( $parts ) ) );
		}
		try {
			$guard = $this->pf_plan_begin( $table, $named );
			$this->pf_alter_unplanned( $node );
			if ( null !== $guard ) {
				$this->pf_plan_send( $guard, $this->pf_alter_name_after( $node, $table ), $table, $this->pf_alter_new_keys( $node, $table ) );
			}
		} finally {
			$this->connection->pf_plan = null;
			$this->pf_list             = null;
		}
	}

	/**
	 * Copies the record into memory and starts the list.
	 *
	 * A record that a stopped change left has other column names than the table. Its repair needs each write to stay, also
	 * when the rebuild then fails (docs/guide/limits.md): such a statement is not planned.
	 *
	 * @return array|null The guard: the statements that stop the list when the table or its record is not the one that was
	 *                    read. Null when the record is damaged and the statement runs one by one.
	 */
	private function pf_plan_begin( string $table, array $named ): ?array {
		$this->connection->get_pdo()->forget_schema(); // another request can have changed the record
		$shape  = "coalesce((SELECT group_concat(sql, ';') FROM (SELECT sql FROM sqlite_master WHERE tbl_name = ? COLLATE NOCASE ORDER BY name)), '')";
		$prefix = "'\\_wp\\_sqlite\\_mysql\\_information\\_schema\\_%' ESCAPE '\\'";
		$schema = $this->execute_sqlite_query(
			"SELECT type, name, sql FROM sqlite_master WHERE tbl_name LIKE $prefix AND sql IS NOT NULL UNION ALL SELECT 'shape', '', $shape UNION ALL SELECT 'real', '=' || name, '' FROM pragma_table_info(?)"
			. " UNION ALL SELECT 'listed', '=' || column_name, '' FROM _wp_sqlite_mysql_information_schema_columns WHERE lower(table_name) = lower(?) ORDER BY 1 DESC",
			array( $table, $table, $table )
		)->fetchAll( PDO::FETCH_NUM );

		// One statement reads one moment: only this tells a damaged record from one that another request changes now.
		// The '=' before a column name: D1_PDO takes a row of a read of sqlite_master away when a value starts with _cf_.
		$names = array(
			'real'   => array(),
			'listed' => array(),
		);
		foreach ( $schema as list( $type, $name ) ) {
			if ( isset( $names[ $type ] ) ) {
				$names[ $type ][] = substr( $name, 1 );
			}
		}
		sort( $names['real'], SORT_STRING );
		sort( $names['listed'], SORT_STRING );
		if ( $names['listed'] !== $names['real'] ) {
			return null;
		}

		$mem = new PDO( 'sqlite::memory:' );
		$mem->setAttribute( PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION );
		$mem->setAttribute( PDO::ATTR_STRINGIFY_FETCHES, $this->connection->get_pdo()->getAttribute( PDO::ATTR_STRINGIFY_FETCHES ) );
		$was = '';
		// A schema with thousands of tables does not fit in the memory of a Worker when these two are copied whole.
		$big   = array(
			'_wp_sqlite_mysql_information_schema_columns'    => true,
			'_wp_sqlite_mysql_information_schema_statistics' => true,
		);
		$later = array();
		// 'table' sorts before 'shape' and 'index', so each table is there before its rows and its indexes.
		foreach ( $schema as list( $type, $name, $sql ) ) {
			if ( isset( $names[ $type ] ) ) {
				continue;
			}
			if ( 'shape' === $type ) {
				$was = $sql;
				continue;
			}
			$mem->exec( $sql );
			if ( 'table' !== $type ) {
				continue;
			}
			if ( isset( $big[ $name ] ) ) {
				$later[] = $name;
				continue;
			}
			$this->pf_plan_copy( $mem, $name, '', array() );
		}

		// The rows that the statement can read: of the tables it names, and of each table tied to one of them by a
		// foreign key. The other record tables are whole, because a constraint name is checked over the whole schema.
		$in   = 'SELECT lower(value) FROM json_each(?)';
		$rc   = '_wp_sqlite_mysql_information_schema_referential_constraints';
		$near = $mem->prepare(
			"$in UNION SELECT lower(referenced_table_name) FROM $rc WHERE lower(table_name) IN ($in)"
			. " UNION SELECT lower(table_name) FROM $rc WHERE lower(referenced_table_name) IN ($in)"
		);
		$near->execute( array_fill( 0, 3, json_encode( $named ) ) );
		$near = $near->fetchAll( PDO::FETCH_COLUMN );
		foreach ( $later as $name ) {
			$this->pf_plan_copy( $mem, $name, ' WHERE lower(table_name) IN (SELECT value FROM json_each(?))', array( json_encode( $near ) ) );
		}

		$listed = $mem->prepare( 'SELECT column_name FROM _wp_sqlite_mysql_information_schema_columns WHERE lower(table_name) = lower(?)' );
		$listed->execute( array( $table ) );
		$listed = $listed->fetchAll( PDO::FETCH_COLUMN );
		sort( $listed, SORT_STRING );
		if ( $listed !== $names['real'] ) {
			throw $this->pf_plan_lost(); // another request changed the table while the rows of the record were read
		}

		// The rows of the record that belong to the table, as one text. quote() writes a value the same way everywhere.
		$parts  = array( $shape );
		$params = array( $table );
		foreach ( $this->pf_catalog( false, $table ) as list( $catalog, $where, $values ) ) {
			$columns = array();
			foreach ( $mem->query( "PRAGMA table_info($catalog)" )->fetchAll( PDO::FETCH_ASSOC ) as $column ) {
				$columns[] = 'quote(' . $this->quote_sqlite_identifier( $column['name'] ) . ')';
			}
			$parts[] = "coalesce((SELECT group_concat(r, char(10)) FROM (SELECT " . implode( " || ',' || ", $columns ) . " AS r FROM $catalog WHERE $where ORDER BY r)), '')";
			$params  = array_merge( $params, $values );
		}
		$record = $mem->prepare( 'SELECT ' . implode( " || char(30) || ", array_slice( $parts, 1 ) ) );
		$record->execute( array_slice( $params, 1 ) );
		$params[] = $was . "\x1e" . $record->fetchColumn();

		$this->connection->pf_plan = $mem;
		$this->connection->pf_near = array_fill_keys( $near, true );
		$this->connection->pf_log  = array();
		$this->pf_list             = array();

		$guard = '_wp_sqlite_pf_guard';
		return array(
			array( "CREATE TABLE $guard (ok int)", array() ),
			array( "CREATE TRIGGER {$guard}_stop BEFORE INSERT ON $guard WHEN NEW.ok = 0 BEGIN SELECT RAISE(ABORT, 'pf: the table changed'); END", array() ),
			array( "INSERT INTO $guard SELECT CASE WHEN (" . implode( ' || char(30) || ', $parts ) . ') IS ? THEN 1 ELSE 0 END', $params ),
			array( "DROP TABLE $guard", array() ),
		);
	}

	/** Copies rows of one record table into memory, with their rowids. */
	private function pf_plan_copy( PDO $mem, string $name, string $where, array $params ): void {
		$insert = null;
		foreach ( $this->execute_sqlite_query( 'SELECT rowid AS pf_rowid, * FROM ' . $this->quote_sqlite_identifier( $name ) . $where, $params )->fetchAll( PDO::FETCH_ASSOC ) as $row ) {
			if ( null === $insert ) {
				$columns = array( 'rowid' );
				foreach ( array_slice( array_keys( $row ), 1 ) as $column ) {
					$columns[] = $this->quote_sqlite_identifier( $column );
				}
				$marks  = implode( ', ', array_fill( 0, count( $columns ), '?' ) );
				$insert = $mem->prepare( 'INSERT INTO ' . $this->quote_sqlite_identifier( $name ) . ' (' . implode( ', ', $columns ) . ") VALUES ($marks)" );
			}
			$insert->execute( array_values( $row ) );
		}
	}

	/** Another request changed the table or its record: nothing is written, and the request can run the statement again. */
	private function pf_plan_lost(): Throwable {
		$message = 'Deadlock found when trying to get lock; try restarting transaction';
		return $this->new_driver_exception( "SQLSTATE[40001]: Serialization failure: 1213 $message", '40001', null, array( '40001', 1213, $message ) );
	}

	/** Sends the guard, the writes of the record and the writes of the table as one list. */
	private function pf_plan_send( array $guard, string $name_after, string $table, array $new_keys ): void {
		$list                      = array_merge( $this->connection->pf_log, $this->pf_list );
		$this->connection->pf_plan = null;
		$this->pf_list             = null;
		if ( ! $list ) {
			return;
		}
		$pdo      = $this->connection->get_pdo();
		$keys_off = $pdo->batch_keys_off();
		if ( $keys_off ) {
			// A drop of the table with the keys on deletes or changes the rows that point to it: the keys must be off here.
			$name = '_wp_sqlite_pf_guard';
			array_splice(
				$guard,
				-1,
				0,
				array(
					array( "CREATE TRIGGER {$name}_keys BEFORE INSERT ON $name WHEN NEW.ok = 2 BEGIN SELECT RAISE(ABORT, 'pf: the foreign keys are on'); END", array() ),
					array( "INSERT INTO $name SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys) = 0 THEN 1 ELSE 2 END", array() ),
				)
			);
			// With the keys off nothing checks a new key. Another request can have added a row since the first check.
			// Only the new keys are read: a row with no parent under an older key does not stop the change, as before.
			if ( $new_keys && ! in_array( $this->session_system_variables['foreign_key_checks'] ?? 1, array( 0, '0', false ), true ) ) {
				$name   = '_wp_sqlite_pf_check';
				$list[] = array( "CREATE TABLE $name (ok int)", array() );
				$list[] = array( "CREATE TRIGGER {$name}_stop BEFORE INSERT ON $name WHEN NEW.ok = 0 BEGIN SELECT RAISE(ABORT, 'pf: a row has no parent'); END", array() );
				foreach ( $new_keys as list( $parent, $pairs ) ) {
					// An older key can have the same columns and parent table: each pair must be the same.
					$count  = count( $pairs );
					$marks  = implode( ', ', array_fill( 0, $count, '(?, ?)' ) );
					$list[] = array(
						"INSERT INTO $name SELECT CASE WHEN EXISTS (SELECT 1 FROM pragma_foreign_key_check(?) AS v WHERE v.fkid IN (SELECT id FROM pragma_foreign_key_list(?) WHERE `table` = ? COLLATE NOCASE GROUP BY id HAVING count(*) = $count AND sum((lower(`from`), lower(`to`)) IN (VALUES $marks)) = $count)) THEN 0 ELSE 1 END",
						array_merge( array( $name_after, $name_after, $parent ), ...$pairs ),
					);
				}
				$list[] = array( "DROP TABLE $name", array() );
			}
		}
		try {
			$this->connection->get_pdo()->run_list( array_merge( $guard, $list ), true, $table, $keys_off );
		} catch ( PDOException $e ) {
			if ( false !== strpos( $e->getMessage(), 'pf: the table changed' ) ) {
				throw $this->pf_plan_lost();
			}
			if ( false !== strpos( $e->getMessage(), 'pf: the result is not known' ) ) {
				$message = 'Lost connection to MySQL server during query';
				throw $this->new_driver_exception( "SQLSTATE[HY000]: General error: 2013 $message", 'HY000', null, array( 'HY000', 2013, $message ) );
			}
			if ( false !== strpos( $e->getMessage(), 'pf: a row has no parent' ) ) {
				$message = 'Cannot add or update a child row: a foreign key constraint fails';
				throw $this->new_driver_exception( "SQLSTATE[23000]: Integrity constraint violation: 1452 $message", '23000', null, array( '23000', 1452, $message ) );
			}
			if ( false !== strpos( $e->getMessage(), 'pf: over the limits' ) ) {
				$message = "This version of MySQL doesn't yet support 'a table change of $table that needs a statement over the limits of this database'";
				throw $this->new_driver_exception( "SQLSTATE[42000]: Syntax error or access violation: 1235 $message", '42000', null, array( '42000', 1235, $message ) );
			}
			throw $e;
		}
	}

	private function pf_alter_unplanned( WP_Parser_Node $node ): void {
"""

AUTO = "\t\t// Update the value in the \"sqlite_sequence\" table.\n"

patch(eng, [
    ("\tprivate function pf_alter_checked( WP_Parser_Node $node ): void {\n", PLAN),
    # A planned statement has its list already: the rebuild adds to it and does not send it.
    ("\t\t$this->pf_list = $this->pf_takes_list() ? array() : null;\n",
     "\t\tif ( null !== $this->connection->pf_plan ) {\n\t\t\treturn true; // pagefeather#5264\n\t\t}\n"
     "\t\t$this->pf_list = $this->pf_takes_list() ? array() : null;\n"),
    ("\t\t$list          = $this->pf_list;\n\t\t$this->pf_list = null;\n\t\tif ( $list ) {\n",
     "\t\tif ( null !== $this->connection->pf_plan ) {\n\t\t\treturn; // pagefeather#5264: pf_plan_send() sends it\n\t\t}\n"
     "\t\t$list          = $this->pf_list;\n\t\t$this->pf_list = null;\n\t\tif ( $list ) {\n"),
    # A statement that runs below this one (a handler, a destructor) sees the database, not the plan.
    ("\t\t$this->pf_kept = null;\n\t\t$this->pf_list = null;\n\t\ttry {\n\t\t\treturn $this->pf_query( ...$args );\n",
     "\t\t$this->pf_kept = null;\n\t\t$this->pf_list = null;\n"
     "\t\t$pf_plan       = array( $this->connection->pf_plan, $this->connection->pf_log, $this->connection->pf_near ); // pagefeather#5264\n"
     "\t\t$this->connection->pf_plan = null;\n"
     "\t\ttry {\n\t\t\treturn $this->pf_query( ...$args );\n"),
    ("\t\t} finally {\n\t\t\tif ( null !== $outer ) {\n",
     "\t\t} finally {\n\t\t\tlist( $this->connection->pf_plan, $this->connection->pf_log, $this->connection->pf_near ) = $pf_plan;\n\t\t\tif ( null !== $outer ) {\n"),
    # pagefeather#5274 refuses a CHANGE chain over foreign key columns where each statement commits by itself. A planned
    # statement is one batch.
    ("\t\t$each = $pdo instanceof D1_PDO && ! $pdo->takes_list();\n",
     "\t\t$each = $pdo instanceof D1_PDO && ! $pdo->takes_list() && null === $this->connection->pf_plan;\n"),
    # D1 has foreign keys on, whatever the PRAGMA says. A planned Bunny batch turns them off itself.
    ("\t\t// Ask the database, not the backend's name: SQLite ignores the setting inside a transaction.\n\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = OFF' );\n\t\ttry {\n\t\t\t$held = $this->execute_sqlite_query( 'PRAGMA foreign_keys' )->fetchColumn();\n\t\t} finally {\n\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = ON' );\n\t\t}\n",
     "\t\t// Ask the database, not the backend's name: SQLite ignores the setting inside a transaction.\n"
     "\t\t$held = $this->pf_takes_batch(); // pagefeather#5264: D1 ignores the setting\n"
     "\t\tif ( $held && $this->connection->get_pdo()->batch_keys_off() ) {\n"
     "\t\t\tif ( null !== $this->connection->pf_plan ) {\n"
     "\t\t\t\treturn;\n"
     "\t\t\t}\n"
     "\t\t\t$held = false; // one statement at a time: ask, as below\n"
     "\t\t}\n"
     "\t\tif ( ! $held ) {\n"
     "\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = OFF' );\n"
     "\t\t\ttry {\n\t\t\t\t$held = $this->execute_sqlite_query( 'PRAGMA foreign_keys' )->fetchColumn();\n"
     "\t\t\t} finally {\n\t\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = ON' );\n\t\t\t}\n\t\t}\n"),
    # AUTO_INCREMENT = N: nothing tells what the UPDATE of a list did, so the INSERT has its own condition.
    (AUTO,
     "\t\tif ( null !== $this->connection->pf_plan ) { // pagefeather#5264\n"
     "\t\t\t$this->pf_write( sprintf( 'UPDATE %s.sqlite_sequence SET seq = %s WHERE name = ?', $schema, $seq_expr ), array( $table_name ) );\n"
     "\t\t\t$this->pf_write(\n"
     "\t\t\t\tsprintf( 'INSERT INTO %s.sqlite_sequence (name, seq) SELECT ?, %s WHERE NOT EXISTS (SELECT 1 FROM %s.sqlite_sequence WHERE name = ?)', $schema, $seq_expr, $schema ),\n"
     "\t\t\t\tarray( $table_name, $table_name )\n"
     "\t\t\t);\n"
     "\t\t\treturn;\n"
     "\t\t}\n\n"
     + AUTO),
])
