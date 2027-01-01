#!/usr/bin/env python3
# pagefeather#5188, pagefeather#5258: the record of the character set and collation of a table and its columns.
#
# The pinned driver gives the table the first COLLATE of the statement, also one of a column, and gives every column
# without its own collation utf8mb4_0900_ai_ci. ALTER TABLE ... CHARACTER SET, COLLATE and CONVERT TO answer ok and
# record nothing. Only the record changes here: SQLite still compares all text with NOCASE, so no row is touched.
#
# It runs after patch-alter-answers.py. It stops the build when an anchor does not match.
import os
import sys

# The ALTER errors of MySQL, before the first write.
CALL = """		if ( $this->pf_alter_refusals( $node, $database, $table_name ) ) {
			return;
		}
"""
# The checks of pf_alter_table() and the record read the same collations.
ALTER_CALL = "		$this->pf_alter_table( $node );\n"
PLANNED = """		$this->information_schema_builder->pf_begin_collation( $node ); // pagefeather#5188
		try {
			$this->pf_alter_table( $node );
		} finally {
			$this->information_schema_builder->pf_end_collation();
		}
"""
# A column of the primary key that the statement does not define again: CONVERT TO changes its collation too.
KEPT_OLD = "				'collation' => $column['COLLATION_NAME'],\n"
KEPT_NEW = "				'collation' => $this->information_schema_builder->pf_collation_after( $column['COLLATION_NAME'] ), // pagefeather#5188\n"

REFUSALS = r"""	/** pagefeather#5188: the errors of MySQL for the character set and collation of an ALTER TABLE. */
	private function pf_charset_refusals( WP_Parser_Node $node ): void {
		list( $sets, $collations, $convert ) = $this->information_schema_builder->pf_charset_of( $node );
		$error = function ( $state, $code, $message ) {
			throw $this->pf_alter_error( $state, $code, $message );
		};
		$known = WP_SQLite_Information_Schema_Builder::CHARSET_DEFAULT_COLLATION_MAP + array( 'binary' => 'binary' );
		$set   = null;
		foreach ( $sets as $name ) {
			if ( ! isset( $known[ $name ] ) ) {
				$error( '42000', 1115, "Unknown character set: '$name'" );
			}
			if ( null !== $set && $set !== $name ) {
				$error( 'HY000', 1302, "Conflicting declarations: 'CHARACTER SET $set' and 'CHARACTER SET $name'" );
			}
			$set = $name;
		}
		foreach ( $collations as $name ) {
			$of = $this->information_schema_builder->pf_charset_of_collation( $name );
			if ( ! isset( $known[ $of ] ) ) {
				$error( 'HY000', 1273, "Unknown collation: '$name'" );
			}
			if ( null !== $set && $set !== $of ) {
				$error( '42000', 1253, "COLLATION '$name' is not valid for CHARACTER SET '$set'" );
			}
			$set = $of;
		}
		if ( $convert && 'binary' === $set ) {
			// MySQL changes the column types here, which is not done.
			$error( '42000', 1235, "This version of MySQL doesn't yet support 'CONVERT TO CHARACTER SET binary'" );
		}
		if ( ! $convert ) {
			return;
		}
		if ( $collations && preg_match( '/_(bin|cs)$/', end( $collations ) ) ) {
			$this->pf_require_foreign_key_collation( $node );
		}
		// Rare forms. MySQL has rules of its own for which part wins, and they are not made here.
		foreach ( $node->get_descendant_nodes( 'createTableOption' ) as $option ) {
			if ( $option->has_child_node( 'defaultCharset' ) || $option->has_child_node( 'defaultCollation' ) ) {
				$error( '42000', 1235, "This version of MySQL doesn't yet support 'CONVERT TO CHARACTER SET with a CHARACTER SET or COLLATE table option'" );
			}
		}
		foreach ( $node->get_descendant_nodes( 'charsetWithOptBinary' ) as $column ) {
			if ( $column->has_child_token( WP_MySQL_Lexer::BINARY_SYMBOL ) ) {
				$error( '42000', 1235, "This version of MySQL doesn't yet support 'CONVERT TO CHARACTER SET with a BINARY column'" );
			}
		}
	}

	/**
	 * pagefeather#5188: CONVERT TO a _bin or _cs collation of a table whose primary key is an index of its own makes
	 * that index keep letter case. SQLite then refuses every write through a foreign key that points at it, with
	 * "foreign key mismatch". MySQL 8.4 refuses the statement too, with this error.
	 */
	private function pf_require_foreign_key_collation( WP_Parser_Node $node ): void {
		$table  = $this->unquote_sqlite_identifier( $this->translate( $node->get_first_descendant_node( 'tableRef' ) ) );
		$schema = $this->information_schema_builder;
		$key    = $this->execute_sqlite_query(
			sprintf(
				"SELECT k.column_name, k.referenced_column_name, k.constraint_name FROM %s k
					JOIN %s s ON s.table_schema = k.referenced_table_schema AND s.table_name = k.referenced_table_name COLLATE NOCASE AND s.column_name = k.referenced_column_name COLLATE NOCASE
					JOIN %s c ON c.table_schema = s.table_schema AND c.table_name = s.table_name AND c.column_name = s.column_name
					WHERE k.referenced_table_schema = ? AND k.referenced_table_name = ? COLLATE NOCASE AND s.index_name = 'PRIMARY' COLLATE BINARY
					AND c.collation_name IS NOT NULL AND c.collation_name != 'binary'
					AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? COLLATE NOCASE) LIMIT 1",
				$this->quote_sqlite_identifier( $schema->get_table_name( false, 'key_column_usage' ) ),
				$this->quote_sqlite_identifier( $schema->get_table_name( false, 'statistics' ) ),
				$this->quote_sqlite_identifier( $schema->get_table_name( false, 'columns' ) )
			),
			array( $this->get_saved_db_name(), $table, self::RESERVED_PREFIX . $this->get_sqlite_index_name( $table, 'primary' ) )
		)->fetch( PDO::FETCH_NUM );
		if ( $key ) {
			throw $this->pf_alter_error( 'HY000', 3780, "Referencing column '$key[0]' and referenced column '$key[1]' in foreign key constraint '$key[2]' are incompatible." );
		}
	}

"""

# record_alter_table() keeps its body under another name.
ALTER_HEAD = "	public function record_alter_table( WP_Parser_Node $node ): void {\n"

BUILDER = r"""	/** pagefeather#5188: the collation that a column with none of its own takes. */
	private $pf_collation = null;

	/** pagefeather#5188: the collation that CONVERT TO gives every string column. */
	private $pf_convert = null;

	/** pagefeather#5188: whether the two values above are those of the ALTER TABLE that runs. */
	private $pf_planned = false;

	/** pagefeather#5188: the character set of a collation. The driver keeps utf8mb3 as utf8. */
	public function pf_charset_of_collation( string $collation ): string {
		$name = explode( '_', $collation )[0];
		return 'utf8mb3' === $name ? 'utf8' : $name;
	}

	/**
	 * pagefeather#5188: what the table options and CONVERT TO of a statement name, in lower case. DEFAULT is the
	 * database default, utf8mb4.
	 *
	 * @return array{ string[], string[], bool } The character sets, the collations, and whether CONVERT TO is there.
	 */
	public function pf_charset_of( WP_Parser_Node $node ): array {
		$sets       = array();
		$collations = array();
		$convert    = false;
		$name       = function ( $of ) {
			return $of->has_child_token( WP_MySQL_Lexer::DEFAULT_SYMBOL ) ? null : strtolower( $this->get_value( $of ) );
		};
		$add_set    = function ( $of ) use ( &$sets, $name ) {
			$set    = $name( $of ) ?? 'utf8mb4';
			$sets[] = 'utf8mb3' === $set ? 'utf8' : $set;
		};
		foreach ( $node->get_descendant_nodes( 'createTableOption' ) as $option ) {
			$charset = $option->get_first_child_node( 'defaultCharset' );
			if ( null !== $charset ) {
				$add_set( $charset->get_first_child_node( 'charsetName' ) );
			}
			$collation = $option->get_first_child_node( 'defaultCollation' );
			if ( null !== $collation ) {
				$value        = $name( $collation->get_first_child_node( 'collationName' ) );
				$collations[] = $value ?? 'utf8mb4_0900_ai_ci';
			}
		}
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$first = $action->get_first_child_token();
			if ( null === $first || WP_MySQL_Lexer::CONVERT_SYMBOL !== $first->id ) {
				continue;
			}
			$convert = true;
			$charset = $action->get_first_child_node( 'charsetName' );
			if ( null === $charset ) {
				$sets[] = 'utf8mb4';
			} else {
				$add_set( $charset );
			}
			$collate = $action->get_first_child_node( 'collate' );
			if ( null !== $collate ) {
				$collations[] = $name( $collate->get_first_child_node( 'collationName' ) ) ?? 'utf8mb4_0900_ai_ci';
			}
		}
		return array( $sets, $collations, $convert );
	}

	/** pagefeather#5188: the table collation that a statement names: COLLATE, or the default of the character set. */
	private function pf_named_collation( WP_Parser_Node $node ): ?string {
		list( $sets, $collations ) = $this->pf_charset_of( $node );
		if ( $collations ) {
			return end( $collations );
		}
		if ( ! $sets ) {
			return null;
		}
		$set = end( $sets );
		return self::CHARSET_DEFAULT_COLLATION_MAP[ $set ] ?? ( 'binary' === $set ? 'binary' : $set . '_general_ci' );
	}

	/**
	 * pagefeather#5188: the collations that the table and its columns have after an ALTER TABLE. It is computed one
	 * time, before the first check, so that the checks and the record use the same value.
	 * pf_end_collation() must follow, also after an error.
	 */
	public function pf_begin_collation( WP_Parser_Node $node ): void {
		$table     = $this->get_table_name_from_node( $node->get_first_descendant_node( 'tableRef' ) );
		$temporary = $this->temporary_table_exists( $table );
		$tables    = $this->get_table_name( $temporary, 'tables' );
		$named     = $this->pf_named_collation( $node );

		$collation = $named ?? $this->connection->query(
			'SELECT table_collation FROM ' . $this->connection->quote_identifier( $tables ) . ' WHERE table_schema = ? AND table_name = ?',
			array( self::SAVED_DATABASE_NAME, $table )
		)->fetchColumn();
		$collation = $collation ? $collation : null;
		// An older record has utf8mb4 columns under the character set of the table option or of one column. A column
		// that is added or changed there stays utf8mb4: WordPress refuses characters that a column cannot hold.
		if ( null === $named && null !== $collation && 'utf8mb4' !== $this->pf_charset_of_collation( $collation ) ) {
			$old       = $this->connection->query(
				'SELECT COUNT(*) FROM ' . $this->connection->quote_identifier( $this->get_table_name( $temporary, 'columns' ) ) . " WHERE table_schema = ? AND table_name = ? AND collation_name = 'utf8mb4_0900_ai_ci'",
				array( self::SAVED_DATABASE_NAME, $table )
			)->fetchColumn();
			$collation = $old ? 'utf8mb4_0900_ai_ci' : $collation;
		}
		$this->pf_collation = $collation;
		$this->pf_convert   = $this->pf_charset_of( $node )[2] ? $named : null;
		$this->pf_planned   = true;
	}

	/** pagefeather#5188: no statement takes the collations of another one. */
	public function pf_end_collation(): void {
		$this->pf_collation = null;
		$this->pf_convert   = null;
		$this->pf_planned   = false;
	}

	/** pagefeather#5188: the collation that a string column has after the statement. A binary one stays. */
	public function pf_collation_after( ?string $collation ): ?string {
		return null !== $this->pf_convert && $collation && 'binary' !== $collation ? $this->pf_convert : $collation;
	}

	/** pagefeather#5188: ALTER TABLE. A column that it adds or changes takes the collation that the table gets. */
	public function record_alter_table( WP_Parser_Node $node ): void {
		$table     = $this->get_table_name_from_node( $node->get_first_descendant_node( 'tableRef' ) );
		$temporary = $this->temporary_table_exists( $table );
		// CREATE INDEX and DROP INDEX come here with no checks before.
		$own = ! $this->pf_planned;
		if ( $own ) {
			$this->pf_begin_collation( $node );
		}
		try {
			$this->pf_record_alter_table( $node );
		} finally {
			if ( $own ) {
				$this->pf_end_collation();
			}
		}
		$this->pf_record_table_charset( $temporary, $table, $node );
	}

	/** pagefeather#5188: the collation of the table and, for CONVERT TO, of its string columns. */
	public function pf_record_table_charset( bool $temporary, string $table, WP_Parser_Node $node ): void {
		$tables  = $this->get_table_name( $temporary, 'tables' );
		$columns = $this->get_table_name( $temporary, 'columns' );
		$named   = $this->pf_named_collation( $node );
		if ( null === $named ) {
			return;
		}
		$this->update_values(
			$tables,
			array( 'table_collation' => $named ),
			array(
				'table_schema' => self::SAVED_DATABASE_NAME,
				'table_name'   => $table,
			)
		);
		if ( ! $this->pf_charset_of( $node )[2] ) {
			return;
		}
		// CONVERT TO: every string column, also one with its own collation. A binary column stays.
		$set   = $this->pf_charset_of_collation( $named );
		$bytes = (int) ( self::CHARSET_MAX_BYTES_MAP[ $set ] ?? 1 );
		$this->connection->query(
			'UPDATE ' . $this->connection->quote_identifier( $columns ) . " SET character_set_name = ?, collation_name = ?,
				character_octet_length = CASE WHEN data_type IN ('char', 'varchar', 'enum', 'set') THEN character_maximum_length * $bytes ELSE character_octet_length END
				WHERE table_schema = ? AND table_name = ? AND character_set_name IS NOT NULL AND character_set_name != 'binary'",
			array( $set, $named, self::SAVED_DATABASE_NAME, $table )
		);
	}

"""

TABLE_HEAD = "	private function get_table_collation( WP_Parser_Node $node ): string {\n"
TABLE_OLD = """		$collate_node = $node->get_first_descendant_node( 'collationName' );
		if ( null === $collate_node ) {
			// @TODO: Use default DB collation or DB_CHARSET & DB_COLLATE.
			return 'utf8mb4_0900_ai_ci';
		}
		return strtolower( $this->get_value( $collate_node ) );
"""
TABLE_NEW = """		// pagefeather#5258: the table options only, not a COLLATE of a column. The columns that follow take it.
		$named = $this->pf_named_collation( $node );
		$known = self::CHARSET_DEFAULT_COLLATION_MAP + array( 'binary' => 'binary' );
		if ( null !== $named && ! isset( $known[ $this->pf_charset_of_collation( $named ) ] ) ) {
			// An unknown character set: CREATE TABLE answers ok, and the record is the one of an unpatched driver.
			$this->pf_collation = 'utf8mb4_0900_ai_ci';
			$collate_node       = $node->get_first_descendant_node( 'collationName' );
			return null === $collate_node ? 'utf8mb4_0900_ai_ci' : strtolower( $this->get_value( $collate_node ) );
		}
		$this->pf_collation = $named ?? 'utf8mb4_0900_ai_ci';
		return $this->pf_collation;
"""

COLUMN_OLD = """		if ( null === $charset && null === $collation ) {
			$charset = 'utf8mb4';
			// @TODO: "BINARY" (seems to change varchar to varbinary).
			// @TODO: "DEFAULT"
		}
"""
COLUMN_NEW = """		if ( null === $charset && null === $collation ) {
			// pagefeather#5188: the collation of the table. With BINARY, the _bin collation of its character set.
			$table   = $this->pf_collation ?? 'utf8mb4_0900_ai_ci';
			$charset = $this->pf_charset_of_collation( $table );
			if ( ! $is_binary || 'binary' === $charset ) {
				$collation = $table;
			}
			// @TODO: "BINARY" (seems to change varchar to varbinary).
			// @TODO: "DEFAULT"
		}
"""
DERIVE_OLD = """			$charset = substr( $collation, 0, strpos( $collation, '_' ) );
"""
DERIVE_NEW = """			$charset = $this->pf_charset_of_collation( $collation );
"""

# SHOW CREATE TABLE: a column that differs from the table. utf8mb4_0900_ai_ci on a utf8mb4 table is not shown:
# records made before this patch hold it for every column that named none.
SHOW_OLD = """			$sql .= ' ' . $column['COLUMN_TYPE'];
"""
SHOW_NEW = """			$sql .= ' ' . $column['COLUMN_TYPE'];
			// pagefeather#5188
			$pf_col = (string) $column['COLLATION_NAME'];
			$pf_of  = explode( '_', (string) $table_info['TABLE_COLLATION'] )[0];
			if ( '' !== $pf_col && $pf_col !== $table_info['TABLE_COLLATION'] && ! ( 'utf8mb4_0900_ai_ci' === $pf_col && 'utf8mb4' === $pf_of ) ) {
				if ( $column['CHARACTER_SET_NAME'] !== $pf_of ) {
					$sql .= ' CHARACTER SET ' . $column['CHARACTER_SET_NAME'];
				}
				$sql .= ' COLLATE ' . $pf_col;
			}
"""
DEFINED_OLD = "		return (string) $this->get_column_charset_and_collation( $node, $data_type )[1];\n"
DEFINED_NEW = "		return (string) $this->pf_collation_after( $this->get_column_charset_and_collation( $node, $data_type )[1] ); // pagefeather#5188\n"

# CREATE TABLE: the next statement of the request does not take the collation of this one.
CREATE_CALL = "		$this->information_schema_builder->record_create_table( $node );\n"
CREATE_PLANNED = """		try {
			$this->information_schema_builder->record_create_table( $node );
		} finally {
			$this->information_schema_builder->pf_end_collation(); // pagefeather#5188
		}
"""

CHARSET_OLD = """		$charset   = substr( $collation, 0, strpos( $collation, '_' ) );
"""
CHARSET_NEW = """		$charset   = explode( '_', $collation )[0]; // pagefeather#5188: 'binary' has no '_'
"""

# ALTER TABLE with table options and no action on a column, and the two paths that return early.
RECORD = "$this->information_schema_builder->pf_record_table_charset( $table_is_temporary, %s, $node ); // pagefeather#5188\n"
RENAMED = "			$this->pf_rename_tables( array( array( $table_name, $pf_to ) ), $table_is_temporary, true );\n"
INDEXES = "			$this->pf_rename_indexes( $table_is_temporary, $table_name, $node );\n"
REBUILD = "			$this->recreate_table_from_information_schema( $table_is_temporary, $table_name, $column_map );\n		}\n"

def patch(text, old, new):
    found = text.count(old)
    if found != 1:
        sys.exit(f"patch-charset: expected 1 of {old!r}, found {found}")
    return text.replace(old, new)


engine = sys.argv[1]
builder = os.path.join(os.path.dirname(engine), "class-wp-sqlite-information-schema-builder.php")
with open(engine, encoding="utf-8") as f:
    e = f.read()
e = patch(e, CALL, CALL + "		$this->pf_charset_refusals( $node ); // pagefeather#5188\n")
e = patch(e, ALTER_CALL, PLANNED)
e = patch(e, KEPT_OLD, KEPT_NEW)
e = patch(e, CREATE_CALL, CREATE_PLANNED)
REFUSAL_ANCHOR = "	/** pagefeather#5188: the MySQL error of an action that cannot be done here. */\n"
e = patch(e, REFUSAL_ANCHOR, REFUSALS + REFUSAL_ANCHOR)
e = patch(e, SHOW_OLD, SHOW_NEW)
e = patch(e, CHARSET_OLD, CHARSET_NEW)
e = patch(e, RENAMED, RENAMED + "			" + RECORD % "$pf_to")
e = patch(e, INDEXES, INDEXES + "			" + RECORD % "$table_name")
e = patch(e, REBUILD, REBUILD[: -len("		}\n")] + "		} else {\n			" + RECORD % "$table_name" + "		}\n")
with open(builder, encoding="utf-8") as f:
    b = f.read()
b = patch(b, ALTER_HEAD, BUILDER + "	private function pf_record_alter_table( WP_Parser_Node $node ): void {\n")
b = patch(b, TABLE_HEAD + TABLE_OLD, TABLE_HEAD + TABLE_NEW)
b = patch(b, COLUMN_OLD, COLUMN_NEW)
b = patch(b, DERIVE_OLD, DERIVE_NEW)
b = patch(b, DEFINED_OLD, DEFINED_NEW)
with open(engine, "w", encoding="utf-8") as f:
    f.write(e)
with open(builder, "w", encoding="utf-8") as f:
    f.write(b)
print("charset patch applied")
