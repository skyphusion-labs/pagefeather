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
# A column of the primary key that the statement defines again, or does not: the record and the check of an index of
# its own read its definition, which a kept column does not have.
MADE_OLD = "				'collation' => null === $old ? '' : $this->information_schema_builder->pf_collation_of( $definition ),\n"
MADE_NEW = MADE_OLD + "				'definition' => $definition, // pagefeather#5188\n"
# A column of the primary key that the statement does not define again: CONVERT TO changes its collation too.
KEPT_OLD = "				'collation' => $column['COLLATION_NAME'],\n"
KEPT_NEW = "				'collation' => $this->information_schema_builder->pf_collation_after( $column['COLLATION_NAME'] ), // pagefeather#5188\n				'definition' => null,\n"
# The key columns get the collation that the record gets, then the foreign keys of the table are looked at.
OWN_ANCHOR = "		// No such index; or a new AUTO_INCREMENT column is in the key, and it numbers the rows.\n"
OWN = r"""		if ( $gets_own ) { // pagefeather#5188
			$pf_was = array_column( $columns, 'COLLATION_NAME', 'COLUMN_NAME' );
			foreach ( $parts as &$pf_part ) {
				$pf_part['collation'] = $this->information_schema_builder->pf_key_collation( $pf_part['collation'], null === $pf_part['old'] ? null : $pf_was[ $pf_part['old'] ], $pf_part['definition'] );
			}
			unset( $pf_part );
			$this->pf_require_free_key( $node, $parts );
		}
"""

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
		// Rare forms. MySQL has rules of its own for which part wins, and they are not made here.
		foreach ( $node->get_descendant_nodes( 'createTableOption' ) as $option ) {
			if ( $option->has_child_node( 'defaultCharset' ) || $option->has_child_node( 'defaultCollation' ) ) {
				$error( '42000', 1235, "This version of MySQL doesn't yet support 'CONVERT TO CHARACTER SET with a CHARACTER SET or COLLATE table option'" );
			}
		}
		foreach ( $node->get_descendant_nodes( 'charsetWithOptBinary' ) as $column ) {
			if ( $column->get_first_descendant_token( WP_MySQL_Lexer::BINARY_SYMBOL ) ) {
				$error( '42000', 1235, "This version of MySQL doesn't yet support 'CONVERT TO CHARACTER SET with a BINARY column'" );
			}
		}
	}

	/**
	 * pagefeather#5188: a primary key that is an index of its own must not start to keep the case of the letters while a
	 * foreign key points at it. The table column stays NOCASE, so SQLite would answer "foreign key mismatch" for each
	 * write to the two tables. This runs before the first write.
	 *
	 * @param array[] $parts The key columns after the statement: 'old' is the name before it, 'collation' the one after.
	 */
	private function pf_require_free_key( WP_Parser_Node $node, array $parts ): void {
		$table = $this->unquote_sqlite_identifier( $this->translate( $node->get_first_descendant_node( 'tableRef' ) ) );
		$old   = array_column( $parts, 'old' );
		// A foreign key of this statement that points at this table, against the key that it will have.
		$cased = array();
		foreach ( $parts as $name => $part ) {
			if ( preg_match( '/_(bin|cs)$/i', (string) $part['collation'] ) ) {
				$cased[] = (string) $name;
			}
		}
		$this->pf_require_parent_case( $node, $table, array( array_map( 'strval', array_keys( $parts ) ), $cased ) );
		// A temporary table has no foreign key that points at it. No foreign key points at a column that is not there yet.
		if ( $this->information_schema_builder->temporary_table_exists( $table ) || count( $old ) !== count( $parts ) || in_array( null, $old, true ) ) {
			return;
		}
		$index = (string) $this->execute_sqlite_query(
			"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ? COLLATE NOCASE",
			array( self::RESERVED_PREFIX . $this->get_sqlite_index_name( $table, 'primary' ) )
		)->fetchColumn();
		$more  = false;
		foreach ( $parts as $part ) {
			$more = $more || ( preg_match( '/_(bin|cs)$/i', (string) $part['collation'] ) && false === stripos( $index, $this->quote_sqlite_identifier( $part['old'] ) . ' COLLATE BINARY' ) );
		}
		if ( ! $more ) {
			return;
		}
		$keys = array();
		// pagefeather#5354: by the schema of the child. A key can name its database (wp.p), and the record keeps that word as
		// written; SQLite points each key at the table here.
		$rows = $this->execute_sqlite_query(
			sprintf(
				'SELECT table_name, constraint_name, referenced_column_name FROM %s WHERE table_schema = ? AND referenced_table_name = ? COLLATE NOCASE AND %s',
				$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'key_column_usage' ) ),
				$this->information_schema_builder->pf_live_key_rows( false )
			),
			array( $this->get_saved_db_name(), $table )
		)->fetchAll( PDO::FETCH_NUM );
		foreach ( $rows as list( $child, $constraint, $column ) ) {
			$keys[ $child ][ $constraint ][] = strtolower( $column );
		}
		$key = array_map( 'strtolower', $old );
		sort( $key, SORT_STRING ); // column names such as 1e1 and 10 are not numbers
		foreach ( $keys as $child => $constraints ) {
			foreach ( $constraints as $columns ) {
				sort( $columns, SORT_STRING );
				if ( $columns === $key ) {
					throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'a case-sensitive primary key of $table, which a foreign key of $child points to'" );
				}
			}
		}
	}

	/**
	 * pagefeather#5188: error 1235 for a new foreign key that points at a primary key of its own which keeps the case of
	 * the letters. The column of the table stays NOCASE, so SQLite would answer "foreign key mismatch" for each write to
	 * the two tables. Not when another unique index on just these columns ignores the case: SQLite takes that one. This
	 * runs before the first write, with or without foreign_key_checks.
	 *
	 * @param array|null $own For a foreign key of $table to itself: the columns of its own primary key after the statement,
	 *                        and the ones of them that keep the case. null: the foreign keys to other tables, whose keys
	 *                        are read.
	 */
	private function pf_require_parent_case( WP_Parser_Node $node, string $table, ?array $own ): void {
		if ( $this->information_schema_builder->temporary_table_exists( $table ) ) {
			return;
		}
		$name_of = function ( $item ) {
			return strtolower( $this->unquote_sqlite_identifier( $this->translate( $item ) ) );
		};
		$sorted  = function ( array $names ): array {
			sort( $names, SORT_STRING );
			return $names;
		};
		$added   = array(); // [ parent, its columns ] of each new foreign key
		$uniques = array(); // the columns of each unique key that the statement adds
		$dropped = array(); // lower case names of the indexes that it drops
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$verb = $action->get_first_child_token()->id;
			if ( WP_MySQL_Lexer::DROP_SYMBOL === $verb && $action->has_child_node( 'indexRef' ) ) {
				$dropped[ $name_of( $action->get_first_child_node( 'indexRef' ) ) ] = true;
			}
			if ( WP_MySQL_Lexer::ADD_SYMBOL !== $verb ) {
				continue;
			}
			foreach ( $action->get_descendant_nodes( 'tableConstraintDef' ) as $def ) {
				$reference = $def->get_first_descendant_node( 'references' );
				if ( ! $reference ) {
					if ( $def->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) ) {
						$columns = array();
						foreach ( $def->get_descendant_nodes( 'keyPart' ) as $part ) {
							$columns[] = $name_of( $part->get_first_child_node( 'identifier' ) );
						}
						$uniques[] = $sorted( $columns );
					}
					continue;
				}
				$columns = array();
				$list    = $reference->get_first_child_node( 'identifierListWithParentheses' );
				foreach ( $list ? $list->get_descendant_nodes( 'identifier' ) : array() as $part ) {
					$columns[] = $name_of( $part );
				}
				$names   = $reference->get_first_child_node( 'tableRef' )->get_descendant_nodes( 'identifier' );
				$added[] = array( $name_of( end( $names ) ), $sorted( $columns ) );
			}
		}
		foreach ( $added as list( $parent, $to ) ) {
			$self = 0 === strcasecmp( $parent, $table );
			if ( $self !== ( null !== $own ) ) {
				continue;
			}
			$primary = self::RESERVED_PREFIX . $this->get_sqlite_index_name( $parent, 'primary' );
			$indexes = array(); // index name => lower case column => collation
			$rows    = $this->execute_sqlite_query(
				'SELECT l.name, lower(x.name), upper(x.coll) FROM pragma_index_list(?) AS l, pragma_index_xinfo(l.name) AS x WHERE l."unique" = 1 AND l.partial = 0 AND x."key" = 1',
				array( $parent )
			)->fetchAll( PDO::FETCH_NUM );
			foreach ( $rows as list( $index, $column, $collation ) ) {
				$indexes[ strtolower( $index ) ][ (string) $column ] = $collation;
			}
			if ( $self ) {
				list( $key, $cased ) = $own;
			} else {
				$sql   = (string) $this->execute_sqlite_query(
					"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ? COLLATE NOCASE",
					array( $primary )
				)->fetchColumn();
				$key   = array_map( 'strval', array_keys( $indexes[ strtolower( $primary ) ] ?? array() ) );
				$cased = array();
				foreach ( $key as $column ) {
					if ( false !== stripos( $sql, $this->quote_sqlite_identifier( $column ) . ' COLLATE BINARY' ) ) {
						$cased[] = $column;
					}
				}
			}
			if ( ! $cased || $sorted( $key ) !== $to || ( $self && in_array( $to, $uniques, true ) ) ) {
				continue;
			}
			unset( $indexes[ strtolower( $primary ) ] );
			if ( $self ) {
				$indexes = array_diff_key( $indexes, $dropped );
			}
			foreach ( $indexes as $name => $columns ) {
				if ( $sorted( array_map( 'strval', array_keys( $columns ) ) ) === $to
					&& ! array_intersect_key( array_intersect( $columns, array( 'BINARY' ) ), array_flip( $cased ) ) ) {
					continue 2;
				}
			}
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'a foreign key that points at a case-sensitive primary key of $parent'" );
		}
	}

"""

# The new foreign keys to other tables are looked at first, before any check reads rows or writes.
VALIDATE = "			$this->validate_foreign_key_references( $node );\n"
PARENT_CASE = "			$this->pf_require_parent_case( $node, $table_name, null ); // pagefeather#5188\n"
# The key after the statement is also made here, before the first write, for the check of a key to the table itself.
# The values of a key of its own are compared as its record will say.
WRITTEN_OLD = """		$written = function ( string $column, WP_Parser_Node $definition ): string {
			return $this->pf_written_value( $column, $this->information_schema_builder->pf_data_type_of( $definition ), $this->information_schema_builder->pf_collation_of( $definition ) );
		};
"""
WRITTEN_NEW = """		$own     = $this->pf_own_key_collations( $table ); // pagefeather#5188
		$written = function ( string $column, WP_Parser_Node $definition, ?string $was = null ) use ( $own ): string {
			$collation = $this->information_schema_builder->pf_collation_of( $definition );
			if ( null !== $was && array_key_exists( strtolower( $was ), $own ) ) {
				$collation = (string) $this->information_schema_builder->pf_key_collation( $collation, $own[ strtolower( $was ) ], $definition );
			}
			return $this->pf_written_value( $column, $this->information_schema_builder->pf_data_type_of( $definition ), $collation );
		};
"""
OWN_READ = r"""	/** pagefeather#5188: lower case column => collation, for the columns of a primary key that is an index of its own. */
	private function pf_own_key_collations( string $table ): array {
		$key  = $this->information_schema_builder->pf_primary_columns( false, $table );
		$rows = $this->execute_sqlite_query(
			sprintf(
				'SELECT LOWER(column_name), collation_name, extra FROM %s WHERE table_schema = ? AND table_name = ?',
				$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'columns' ) )
			),
			array( WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME, $table )
		)->fetchAll( PDO::FETCH_NUM );
		$auto = null;
		$all  = array();
		foreach ( $rows as list( $column, $collation, $extra ) ) {
			$all[ $column ] = $collation;
			$auto           = str_contains( (string) $extra, 'auto_increment' ) ? $column : $auto;
		}
		return ! $key || null === $auto || array( $auto ) === $key ? array() : array_intersect_key( $all, array_flip( $key ) );
	}

"""
# ASCII and UNICODE are child nodes, with a BINARY of their own (ASCII BINARY, BINARY UNICODE).
ASCII_OLD = """			} elseif ( $charset_node->has_child_token( WP_MySQL_Lexer::ASCII_SYMBOL ) ) {
				$charset = 'latin1';
			} elseif ( $charset_node->has_child_token( WP_MySQL_Lexer::UNICODE_SYMBOL ) ) {
"""
ASCII_NEW = """			} elseif ( $charset_node->has_child_node( 'ascii' ) ) { // pagefeather#5188
				$charset = 'latin1';
			} elseif ( $charset_node->has_child_node( 'unicode' ) ) {
"""
IS_BINARY_OLD = "			if ( $charset_node->has_child_token( WP_MySQL_Lexer::BINARY_SYMBOL ) ) {\n				$is_binary = true;\n"
IS_BINARY_NEW = """			$binary_of = $charset_node->get_first_child_node( 'ascii' ) ?? $charset_node->get_first_child_node( 'unicode' ) ?? $charset_node;
			if ( $binary_of->has_child_token( WP_MySQL_Lexer::BINARY_SYMBOL ) ) {
				$is_binary = true;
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

	/** pagefeather#5188: whether a collation keeps the case of the letters. */
	private static function pf_keeps_case( ?string $collation ): bool {
		return 1 === preg_match( '/_(bin|cs)$/i', (string) $collation );
	}

	/**
	 * pagefeather#5188: the collation of a column of a primary key that is an index of its own. It keeps the case of the
	 * letters only if the column did so before, or its own definition says so. The table, its record and CONVERT TO do
	 * not make it do so. The checks and the record both ask here, and the index is made from the record.
	 *
	 * @param string|null         $collation  The collation that the column would have after the statement.
	 * @param string|null         $old        The one that it has now, or null for a new column.
	 * @param WP_Parser_Node|null $definition Its definition in the statement, or null when it has none there.
	 */
	public function pf_key_collation( ?string $collation, ?string $old, ?WP_Parser_Node $definition ): ?string {
		if ( ! self::pf_keeps_case( $collation ) || self::pf_keeps_case( $old ) ) {
			return $collation;
		}
		if ( null === $definition ) {
			if ( null === $old ) {
				return $old;
			}
			// CONVERT TO with another character set: the column takes it, with its default, which ignores the case.
			$set = $this->pf_charset_of_collation( $collation );
			if ( str_replace( 'utf8mb3', 'utf8', $this->pf_charset_of_collation( $old ) ) === $set ) {
				return $old;
			}
			return self::CHARSET_DEFAULT_COLLATION_MAP[ $set ] ?? $set . '_general_ci';
		}
		$binary = $definition->get_first_descendant_node( 'charsetWithOptBinary' );
		$named  = $definition->get_first_descendant_node( 'collationName' );
		if ( ( $binary && $binary->get_first_descendant_token( WP_MySQL_Lexer::BINARY_SYMBOL ) ) || ( $named && self::pf_keeps_case( $this->get_value( $named ) ) ) ) {
			return $collation;
		}
		// The record of an unpatched driver, which takes nothing from the table.
		$table              = $this->pf_collation;
		$this->pf_collation = null;
		list( $data_type )  = $this->get_column_data_types( $definition );
		$collation          = $this->get_column_charset_and_collation( $definition, $data_type )[1];
		$this->pf_collation = $table;
		return $collation;
	}

	/**
	 * pagefeather#5188: the columns that a statement adds, defines again or renames.
	 *
	 * @return array[] Lower case name after the statement => the name before it or null, and the definition or null.
	 */
	private function pf_statement_columns( WP_Parser_Node $node ): array {
		$name    = function ( $of ) {
			return strtolower( $this->get_value( $of ) );
		};
		$columns = array();
		foreach ( $node->get_descendant_nodes( 'columnDefinition' ) as $definition ) {
			$columns[ $name( $definition->get_first_child_node( 'fieldIdentifier' ) ) ] = array( null, $definition );
		}
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$verb       = $action->get_first_child_token()->id;
			$field      = $action->get_first_child_node( 'fieldIdentifier' );
			$new        = $action->get_first_child_node( 'identifier' );
			$definition = $action->get_first_child_node( 'fieldDefinition' );
			if ( WP_MySQL_Lexer::ADD_SYMBOL === $verb ) {
				if ( $new && $definition ) {
					$columns[ $name( $new ) ] = array( null, $definition );
				}
			} elseif ( $field && ( WP_MySQL_Lexer::CHANGE_SYMBOL === $verb || WP_MySQL_Lexer::MODIFY_SYMBOL === $verb || WP_MySQL_Lexer::RENAME_SYMBOL === $verb ) ) {
				$columns[ $name( $new ?? $field ) ] = array( $name( $field ), $definition );
			}
		}
		return $columns;
	}

	/** pagefeather#5188: lower case column name => its collation. */
	private function pf_column_collations( bool $temporary, string $table ): array {
		$rows = $this->connection->query(
			'SELECT LOWER(column_name), collation_name FROM ' . $this->connection->quote_identifier( $this->get_table_name( $temporary, 'columns' ) ) . ' WHERE table_schema = ? AND table_name = ?',
			array( self::SAVED_DATABASE_NAME, $table )
		)->fetchAll( PDO::FETCH_NUM );
		return array_column( $rows, 1, 0 );
	}

	/**
	 * pagefeather#5188: the record of the columns of a primary key that is an index of its own, by pf_key_collation().
	 *
	 * @param array   $before pf_column_collations() from before the statement.
	 * @param array[] $stated pf_statement_columns() of the statement.
	 */
	private function pf_keep_key_collations( bool $temporary, string $table, array $before, array $stated ): void {
		$key     = $this->pf_primary_columns( $temporary, $table );
		$columns = $this->connection->quote_identifier( $this->get_table_name( $temporary, 'columns' ) );
		$auto    = $this->connection->query(
			"SELECT LOWER(column_name) FROM $columns WHERE table_schema = ? AND table_name = ? AND extra LIKE '%auto_increment%'",
			array( self::SAVED_DATABASE_NAME, $table )
		)->fetchColumn();
		if ( ! $key || ! $auto || array( $auto ) === $key ) {
			return;
		}
		$now = $this->pf_column_collations( $temporary, $table );
		foreach ( $key as $column ) {
			list( $old, $definition ) = $stated[ $column ] ?? array( $column, null );
			$collation                = $now[ $column ] ?? null;
			$kept                     = $this->pf_key_collation( $collation, null === $old ? null : ( $before[ $old ] ?? null ), $definition );
			if ( $kept === $collation || null === $kept ) {
				continue;
			}
			$set   = $this->pf_charset_of_collation( $kept );
			$bytes = (int) ( self::CHARSET_MAX_BYTES_MAP[ $set ] ?? 1 );
			$this->connection->query(
				"UPDATE $columns SET character_set_name = ?, collation_name = ?,
					character_octet_length = CASE WHEN data_type IN ('char', 'varchar', 'enum', 'set') THEN character_maximum_length * $bytes ELSE character_octet_length END
					WHERE table_schema = ? AND table_name = ? AND column_name = ? COLLATE NOCASE",
				array( $set, $kept, self::SAVED_DATABASE_NAME, $table, $column )
			);
		}
	}

	/** pagefeather#5188: CREATE TABLE, then the collations of a primary key that is an index of its own. */
	public function record_create_table( WP_Parser_Node $node ): void {
		$this->pf_record_create_table( $node );
		$this->pf_keep_key_collations(
			$node->get_first_child_node()->has_child_token( WP_MySQL_Lexer::TEMPORARY_SYMBOL ),
			$this->get_table_name_from_node( $node->get_first_descendant_node( 'tableName' ) ),
			array(),
			$this->pf_statement_columns( $node )
		);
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
			$before = $this->pf_column_collations( $temporary, $table );
			$this->pf_record_alter_table( $node );
			$this->pf_record_table_charset( $temporary, $table, $node );
			$this->pf_keep_key_collations( $temporary, $table, $before, $this->pf_statement_columns( $node ) );
		} finally {
			if ( $own ) {
				$this->pf_end_collation();
			}
		}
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

# SHOW CREATE TABLE: a column that differs from the table, and each _bin or _cs column (#5298). A primary key of its own
# takes such a collation only when its column names it, so the text of the table must. Not when a foreign key points at
# just the columns of that key: a key that keeps the case fails each write then (#5295), and a table of an older record
# must still load. utf8mb4_0900_ai_ci on a utf8mb4 table is not shown: records made before this patch hold it for every
# column that named none.
SHOW_OLD = """			$sql .= ' ' . $column['COLUMN_TYPE'];
"""
SHOW_NEW = """			$sql .= ' ' . $column['COLUMN_TYPE'];
			// pagefeather#5188
			$pf_col = (string) $column['COLLATION_NAME'];
			$pf_of  = explode( '_', (string) $table_info['TABLE_COLLATION'] )[0];
			$pf_differs = $pf_col !== $table_info['TABLE_COLLATION'] && ! ( 'utf8mb4_0900_ai_ci' === $pf_col && 'utf8mb4' === $pf_of );
			$pf_case    = ! $pf_differs && 1 === preg_match( '/_(bin|cs)$/i', $pf_col ); // pagefeather#5298
			if ( $pf_case && ! isset( $pf_held ) ) {
				// The columns of the primary key, when a foreign key points at just them.
				$pf_held = array();
				$pf_key  = array();
				foreach ( $grouped_constraints['PRIMARY'] ?? array() as $pf_part ) {
					$pf_key[] = strtolower( $pf_part['COLUMN_NAME'] );
				}
				sort( $pf_key, SORT_STRING ); // column names such as 1e1 and 10 are not numbers
				// The keys of this database that name this table. A key can name its database (wp.p), and the record keeps that
				// word as written; SQLite points each key at the table here.
				$pf_rows = ! $pf_key ? array() : $this->execute_sqlite_query(
					sprintf(
						'SELECT table_name, constraint_name, referenced_column_name FROM %s WHERE table_schema = ? AND referenced_table_name = ? COLLATE NOCASE AND %s',
						$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $table_is_temporary, 'key_column_usage' ) ),
						$this->information_schema_builder->pf_live_key_rows( $table_is_temporary )
					),
					array( $database, $table_name )
				)->fetchAll( PDO::FETCH_NUM );
				$pf_keys = array();
				foreach ( $pf_rows as $pf_row ) {
					$pf_keys[ $pf_row[0] ][ $pf_row[1] ][] = strtolower( $pf_row[2] );
				}
				foreach ( $pf_keys as $pf_child ) {
					foreach ( $pf_child as $pf_columns ) {
						sort( $pf_columns, SORT_STRING );
						if ( $pf_columns === $pf_key ) {
							$pf_held = $pf_key;
						}
					}
				}
			}
			if ( '' !== $pf_col && ( $pf_differs || ( $pf_case && ! in_array( strtolower( $column['COLUMN_NAME'] ), $pf_held, true ) ) ) ) {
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

CREATE_HEAD = "	public function record_create_table( WP_Parser_Node $node ): void {\n"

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
e = patch(e, MADE_OLD, MADE_NEW)
e = patch(e, OWN_ANCHOR, OWN + OWN_ANCHOR)
e = patch(e, CREATE_CALL, CREATE_PLANNED)
start = e.index("			$pf_key   = $this->information_schema_builder->pf_primary_columns(")
end = e.index("				$this->pf_require_primary_rows( $table_name, $pf_parts );", start)
end = e.rindex("			if ( null !== $pf_parts ) {", start, end)
parts = e[start:end]
e = e[:start] + e[end:]
e = patch(e, VALIDATE, VALIDATE + PARENT_CASE + parts)
e = patch(e, WRITTEN_OLD, WRITTEN_NEW)
e = patch(e, "$values[]  = ( $def ? $written( \"pf_r$i\", $def[0] ) :", "$values[]  = ( $def ? $written( \"pf_r$i\", $def[0], $old ) :")
e = patch(e, "( $pdef ? $written( $target, $pdef[0] ) :", "( $pdef ? $written( $target, $pdef[0], $target ) :")
REFUSAL_ANCHOR = "	/** pagefeather#5188: the MySQL error of an action that cannot be done here. */\n"
e = patch(e, REFUSAL_ANCHOR, REFUSALS + OWN_READ + REFUSAL_ANCHOR)
e = patch(e, SHOW_OLD, SHOW_NEW)
e = patch(e, CHARSET_OLD, CHARSET_NEW)
e = patch(e, RENAMED, RENAMED + "			" + RECORD % "$pf_to")
e = patch(e, INDEXES, INDEXES + "			" + RECORD % "$table_name")
e = patch(e, REBUILD, REBUILD[: -len("		}\n")] + "		} else {\n			" + RECORD % "$table_name" + "		}\n")
with open(builder, encoding="utf-8") as f:
    b = f.read()
b = patch(b, CREATE_HEAD, CREATE_HEAD.replace("public function record_create_table", "private function pf_record_create_table"))
b = patch(b, ALTER_HEAD, BUILDER + "	private function pf_record_alter_table( WP_Parser_Node $node ): void {\n")
b = patch(b, TABLE_HEAD + TABLE_OLD, TABLE_HEAD + TABLE_NEW)
b = patch(b, COLUMN_OLD, COLUMN_NEW)
b = patch(b, DERIVE_OLD, DERIVE_NEW)
b = patch(b, DEFINED_OLD, DEFINED_NEW)
b = patch(b, ASCII_OLD, ASCII_NEW)
b = patch(b, IS_BINARY_OLD, IS_BINARY_NEW)
with open(engine, "w", encoding="utf-8") as f:
    f.write(e)
with open(builder, "w", encoding="utf-8") as f:
    f.write(b)
print("charset patch applied")
