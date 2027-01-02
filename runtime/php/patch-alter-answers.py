#!/usr/bin/env python3
# pagefeather#5188: ALTER TABLE actions that answered ok and did nothing.
#
# The pinned driver records the actions it knows and skips the rest with no message. This patch refuses before the
# first write, so a statement with other actions changes nothing. The answers are those of MySQL 8.4, except the 1235
# items: MySQL does those actions, and this driver cannot.
#   - MODIFY or CHANGE of a column that the table does not have, or that the statement already took with DROP,
#     CHANGE, MODIFY or RENAME COLUMN: 1054 (the driver stored NULL in each row);
#   - a column name with a table name, such as MODIFY t.b: 1064, as the MySQL grammar;
#   - DROP, TRUNCATE, EXCHANGE, DISCARD and IMPORT PARTITION: 1505, because no table here has partitions. As MySQL,
#     ANALYZE, CHECK, OPTIMIZE and REPAIR PARTITION give that message in result rows and not as an error. The other
#     partition actions change no row and stay ok: PARTITION BY is not recorded;
#   - in a strict SQL mode, a table comment of more than 2048 characters: 1628. In other modes it is cut to 2048;
#   - DISCARD and IMPORT TABLESPACE, and ALTER COLUMN ... SET INVISIBLE: 1235;
#   - SECONDARY_LOAD and SECONDARY_UNLOAD: 3889;
#   - DROP of a column that the table does not have, or of one column twice: 1091;
#   - ALTER INDEX of an index that the table does not have when the statement starts, or that it drops: 1176;
#   - ALTER CHECK or ALTER CONSTRAINT ... [NOT] ENFORCED of a name that is not there: 3821 or 3940, of a key: 3941, and
#     ENFORCED when a row breaks the CHECK: 3819. With MODIFY or CHANGE of a column of that CHECK: 1235;
#   - DROP of a column that an enforced CHECK uses, if the statement does not drop the CHECK: 1235;
#   - CHANGE that renames a column of a CHECK: 3959. CHANGE to the name of a dropped column that a CHECK or a foreign key
#     uses: 1235.
# It does RENAME COLUMN, which always failed, and records ENFORCED and NOT ENFORCED. RENAME COLUMN stands only with other
# RENAME COLUMN parts (1235). It is refused before the first write when a CHECK uses the column (3959), when the new name
# is taken (1060), when a foreign key points to the column (1235), and for a swap or a chain of names where each
# statement commits by itself (1235).
# It also records ALTER TABLE ... COMMENT. ALTER INDEX ... INVISIBLE and PARTITION BY stay ok: the rows and the answers
# of queries do not change.
#
# pagefeather#5267: DROP FOREIGN KEY has a fieldIdentifier, as DROP COLUMN has. The driver's column map took the name
# of the key as a dropped column, and the rebuild did not copy the values of a column with that name.
#
# pagefeather#5278: the rebuild copies the row id of SQLite under the name 'rowid'. A column of that name in the old or
# the new table took its place, and its values were lost. The copy now names the row id with rowid, _rowid_ or oid, the
# first that neither table has as a column.
#
# It puts a function around execute_alter_table_statement, adds a guard to the DROP case of the column map and to the row
# id of the rebuild, and changes record_alter_table of the schema builder. It stops the build when one of the texts is not there once. A new driver
# ref then needs a look here.
import os
import sys

HEAD = "\tprivate function execute_alter_table_statement( WP_Parser_Node $node ): void {\n"

AROUND = r"""	/** pagefeather#5188: the lower case names of the columns that the ALTER TABLE modifies. */
	private $pf_alter_modified = array();

	/** pagefeather#5188: the refusals before the first write, then the change, then the table comment. */
	private function execute_alter_table_statement( WP_Parser_Node $node ): void {
		$table_ref  = $node->get_first_descendant_node( 'tableRef' );
		$database   = $this->get_database_name( $table_ref );
		$table_name = $this->unquote_sqlite_identifier( $this->translate( $table_ref ) );
		// Another request can have changed the table since this PHP read the catalog.
		$pdo = $this->connection->get_pdo();
		if ( $pdo instanceof D1_PDO ) {
			$pdo->forget_schema();
		}
		if ( $this->pf_alter_refusals( $node, $database, $table_name ) ) {
			return;
		}
		$this->pf_alter_table( $node );
		$this->pf_alter_comment( $node, $database, $table_name );
	}

	/** pagefeather#5188: the MySQL error of an action that cannot be done here. */
	private function pf_alter_error( string $state, int $code, string $message ): WP_MySQL_On_SQLite_Exception {
		$classes = array( '42S22' => 'Column not found', '42S21' => 'Column already exists', '42000' => 'Syntax error or access violation' );
		$class   = $classes[ $state ] ?? 'General error';
		return $this->new_driver_exception( "SQLSTATE[$state]: $class: $code $message", $state, null, array( $state, $code, $message ) );
	}

	/**
	 * pagefeather#5188: throws for the first action of the statement that cannot be done. It writes nothing. A table
	 * that is not there, and information_schema, keep the driver's own errors. True: the answer is there as rows.
	 */
	private function pf_alter_refusals( WP_Parser_Node $node, string $database, string $table ): bool {
		$alone   = $node->get_first_descendant_node( 'standaloneAlterCommands' );
		$comment = $this->pf_alter_comment_of( $node );
		$drops   = array();
		$others  = array();
		$visible = array();
		$hides   = false;
		$actions = $node->get_descendant_nodes( 'alterListItem' );
		$renames = array(); // RENAME COLUMN: array( old name, new name )
		$this->pf_alter_modified = array(); // MODIFY: lower case names
		$changes = array(); // CHANGE: lower case old name => new name
		$enforce = array(); // array( has the word CHECK, name, NOT )
		$indexes = array(); // ALTER INDEX
		$gone_keys   = array(); // lower case names of the keys that the statement drops
		$gone_checks = array(); // lower case names of the CHECKs that it drops
		$gone_any    = array(); // DROP CONSTRAINT: the kind is the one that the table has
		$gone_links  = array(); // lower case names of the foreign keys that DROP FOREIGN KEY names
		$steps       = array(); // DROP and CHANGE in their order: array( lower case old name, lower case new name or null )
		foreach ( $actions as $action ) {
			$verb   = $action->get_first_child_token()->id;
			$column = $action->get_first_child_node( 'fieldIdentifier' );
			$state  = $action->get_first_child_node( 'constraintEnforcement' );
			if ( $state ) {
				$enforce[] = array( $action->has_child_token( WP_MySQL_Lexer::CHECK_SYMBOL ), $this->pf_alter_name( $action->get_first_child_node( 'identifier' ) ), $state->has_child_token( WP_MySQL_Lexer::NOT_SYMBOL ) );
				continue;
			}
			$index = $action->get_first_child_node( 'indexRef' );
			if ( $index && WP_MySQL_Lexer::ALTER_SYMBOL === $verb ) {
				$indexes[] = $this->pf_alter_name( $index );
			} elseif ( WP_MySQL_Lexer::DROP_SYMBOL === $verb && ! $column ) {
				$dropped = $index ?? $action->get_first_child_node( 'identifier' );
				$dropped = $dropped ? strtolower( $this->pf_alter_name( $dropped ) ) : 'primary';
				if ( $action->has_child_token( WP_MySQL_Lexer::CHECK_SYMBOL ) ) {
					$gone_checks[ $dropped ] = true;
				} elseif ( $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) {
					$gone_any[] = $dropped;
				} else {
					$gone_keys[ $dropped ] = true;
				}
			}
			if ( $column && WP_MySQL_Lexer::DROP_SYMBOL === $verb && $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
				$parts = $column->get_descendant_nodes( 'identifier' );
				$gone_links[ strtolower( $this->pf_alter_name( end( $parts ) ) ) ] = true;
			}
			// DROP FOREIGN KEY: the identifier is the name of the key.
			if ( ! $column || $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
				continue;
			}
			if ( $column->get_descendant_tokens( WP_MySQL_Lexer::DOT_SYMBOL ) ) {
				throw $this->pf_alter_error( '42000', 1064, 'You have an error in your SQL syntax; a column name here cannot have a table name' );
			}
			$name = $this->pf_alter_name( $column );
			if ( WP_MySQL_Lexer::RENAME_SYMBOL === $verb ) {
				$renames[] = array( $name, $this->pf_alter_name( $action->get_first_child_node( 'identifier' ) ) );
			} elseif ( WP_MySQL_Lexer::CHANGE_SYMBOL === $verb ) {
				$changes[ strtolower( $name ) ] = $this->pf_alter_name( $action->get_first_child_node( 'identifier' ) );
				$steps[] = array( strtolower( $name ), strtolower( $changes[ strtolower( $name ) ] ) );
			} elseif ( WP_MySQL_Lexer::MODIFY_SYMBOL === $verb ) {
				$this->pf_alter_modified[] = strtolower( $name );
			}
			if ( WP_MySQL_Lexer::DROP_SYMBOL === $verb ) {
				$drops[] = $name;
				$steps[] = array( strtolower( $name ), null );
			} elseif ( WP_MySQL_Lexer::MODIFY_SYMBOL === $verb || WP_MySQL_Lexer::CHANGE_SYMBOL === $verb || WP_MySQL_Lexer::RENAME_SYMBOL === $verb ) {
				$others[] = $name;
			} else {
				$visibility = $action->get_first_child_node( 'visibility' );
				if ( $visibility ) {
					$visible[] = $name;
					$hides     = $hides || $visibility->has_child_token( WP_MySQL_Lexer::INVISIBLE_SYMBOL );
				}
			}
		}
		if ( ( ! $alone && null === $comment && ! $drops && ! $others && ! $visible && ! $enforce && ! $indexes ) || 'information_schema' === strtolower( $database ) ) {
			return false;
		}

		$temporary = $this->information_schema_builder->temporary_table_exists( $table );
		$columns   = $this->execute_sqlite_query(
			sprintf(
				'SELECT LOWER(COLUMN_NAME) FROM %s WHERE table_schema = ? AND table_name = ?',
				$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, 'columns' ) )
			),
			array( $this->get_saved_db_name( $database ), $table )
		)->fetchAll( PDO::FETCH_COLUMN );
		if ( ! $columns ) {
			return false;
		}
		if ( $renames && ( count( $renames ) < count( $actions ) || $node->get_first_descendant_node( 'createTableOption' ) || $node->get_first_descendant_node( 'partitionClause' ) ) ) {
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'RENAME COLUMN with another change in one ALTER TABLE; use separate statements'" );
		}

		$partition = $alone ? $alone->get_first_child_node( 'alterPartition' ) : null;
		if ( $partition ) {
			$verb    = $partition->get_first_child_token();
			$message = 'Partition management on a not partitioned table is not possible';
			if ( in_array( $verb->id, array( WP_MySQL_Lexer::ANALYZE_SYMBOL, WP_MySQL_Lexer::CHECK_SYMBOL, WP_MySQL_Lexer::OPTIMIZE_SYMBOL, WP_MySQL_Lexer::REPAIR_SYMBOL ), true ) ) {
				$this->pf_alter_admin_rows( $database . '.' . $table, strtolower( $verb->get_value() ), $message );
				return true;
			}
			// These remove or move rows. The others change none: PARTITION BY is ok and not recorded.
			if ( in_array( $verb->id, array( WP_MySQL_Lexer::DROP_SYMBOL, WP_MySQL_Lexer::TRUNCATE_SYMBOL, WP_MySQL_Lexer::EXCHANGE_SYMBOL, WP_MySQL_Lexer::DISCARD_SYMBOL, WP_MySQL_Lexer::IMPORT_SYMBOL ), true ) ) {
				throw $this->pf_alter_error( 'HY000', 1505, $message );
			}
		} elseif ( $alone && $alone->has_child_token( WP_MySQL_Lexer::TABLESPACE_SYMBOL ) ) {
			$verb = $alone->has_child_token( WP_MySQL_Lexer::DISCARD_SYMBOL ) ? 'DISCARD' : 'IMPORT';
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support '$verb TABLESPACE'" );
		} elseif ( $alone ) {
			throw $this->pf_alter_error( 'HY000', 3889, 'Secondary engine operation failed. No secondary engine defined.' );
		}
		$checks = $enforce || $renames || $changes || $drops || $gone_any ? $this->pf_alter_constraints( $temporary, $database, $table ) : array();
		foreach ( $gone_any as $name ) {
			foreach ( $checks as $constraint ) {
				if ( 'FOREIGN KEY' === $constraint['type'] || 0 !== strcasecmp( $constraint['name'], $name ) ) {
					continue;
				}
				if ( 'CHECK' === $constraint['type'] ) {
					$gone_checks[ $name ] = true;
				} else {
					$gone_keys[ $name ] = true;
				}
			}
		}
		$turned = $this->pf_alter_enforcement( $enforce, $checks, $gone_keys, $gone_checks, $drops, $changes, $table );
		// MySQL names columns as they are before the statement, and takes the DROPs first, wherever they stand. A
		// column that one action took is not there for the next one.
		$taken = array();
		foreach ( $drops as $column ) {
			$taken[ strtolower( $column ) ] = true;
		}
		foreach ( $others as $column ) {
			$key = strtolower( $column );
			if ( isset( $taken[ $key ] ) || ! in_array( $key, $columns, true ) ) {
				throw $this->pf_alter_error( '42S22', 1054, "Unknown column '$column' in '$table'" );
			}
			$taken[ $key ] = true;
		}
		$seen = array();
		foreach ( $drops as $column ) {
			$key = strtolower( $column );
			if ( isset( $seen[ $key ] ) || ! in_array( $key, $columns, true ) ) {
				throw $this->pf_alter_error( '42000', 1091, "Can't DROP '$column'; check that column/key exists" );
			}
			$seen[ $key ] = true;
		}
		// The new table would name a column that it does not have, after the record is written.
		foreach ( $checks as $check ) {
			if ( 'CHECK' !== $check['type'] || 'YES' !== $check['enforced'] || isset( $gone_checks[ strtolower( $check['name'] ) ] ) ) {
				continue;
			}
			if ( $drops && array_intersect( $this->pf_alter_columns_of( $this->pf_alter_expression( $check['clause'] ) ), array_map( 'strtolower', $drops ) ) ) {
				throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'DROP COLUMN of a column that a CHECK uses; drop the CHECK first'" );
			}
		}
		// pagefeather#5289: MySQL keeps a column of a foreign key, also with foreign_key_checks = 0.
		if ( $drops && ! $temporary ) {
			$keys = $this->execute_sqlite_query(
				sprintf(
					'SELECT table_name, constraint_name, column_name, referenced_table_name, referenced_column_name FROM %s WHERE table_schema = ? AND referenced_table_name IS NOT NULL AND ( table_name = ? COLLATE NOCASE OR referenced_table_name = ? COLLATE NOCASE ) AND %s',
					$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'key_column_usage' ) ),
					$this->information_schema_builder->pf_live_key_rows( false ) // pagefeather#5354
				),
				array( $this->get_saved_db_name( $database ), $table, $table )
			)->fetchAll( PDO::FETCH_NUM );
			foreach ( $drops as $column ) {
				foreach ( $keys as list( $child, $constraint, $from, $parent, $to ) ) {
					$mine = 0 === strcasecmp( $child, $table );
					if ( $mine && ( isset( $gone_links[ strtolower( $constraint ) ] ) || in_array( strtolower( $constraint ), $gone_any, true ) ) ) {
						continue;
					}
					$needed = "Cannot drop column '$column': needed in a foreign key constraint '$constraint'";
					if ( $mine && 0 === strcasecmp( $from, $column ) ) {
						throw $this->pf_alter_error( 'HY000', 1828, $needed );
					}
					if ( 0 === strcasecmp( $parent, $table ) && 0 === strcasecmp( $to, $column ) ) {
						throw $this->pf_alter_error( 'HY000', 1829, "$needed of table '$child'" );
					}
				}
			}
		}
		if ( $renames ) {
			$this->pf_alter_renames( $renames, $columns, $checks, $temporary, $database, $table );
		}
		foreach ( $changes as $old => $new ) {
			if ( 0 === strcasecmp( (string) $old, $new ) ) {
				continue;
			}
			if ( in_array( strtolower( $new ), array_map( 'strtolower', $drops ), true ) ) {
				$this->pf_alter_reused_name( strtolower( $new ), $checks, $temporary, $database, $table );
			}
			foreach ( $checks as $check ) {
				if ( 'CHECK' === $check['type'] && ! isset( $gone_checks[ strtolower( $check['name'] ) ] ) && in_array( (string) $old, $this->pf_alter_columns_of( $this->pf_alter_expression( $check['clause'] ) ), true ) ) {
					throw $this->pf_alter_error( 'HY000', 3959, "Check constraint '{$check['name']}' uses column '$old', hence column cannot be dropped or renamed." );
				}
			}
		}
		// pagefeather#5289: the record takes each CHANGE in turn, and cannot hold one name two times.
		$live    = array_flip( $columns );
		$dropped = array_flip( array_map( 'strtolower', $drops ) );
		foreach ( $steps as list( $old, $new ) ) {
			if ( $old === $new ) {
				continue;
			}
			if ( null !== $new && isset( $live[ $new ] ) ) {
				if ( isset( $dropped[ $new ] ) || ( isset( $changes[ $new ] ) && strtolower( $changes[ $new ] ) !== $new ) ) {
					throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'CHANGE to the name of a column that a later part of the statement renames or drops; use separate statements'" );
				}
				throw $this->pf_alter_error( '42S21', 1060, "Duplicate column name '$new'" );
			}
			unset( $live[ $old ] );
			if ( null !== $new ) {
				$live[ $new ] = true;
			}
		}
		foreach ( $visible as $column ) {
			if ( ! in_array( strtolower( $column ), $columns, true ) ) {
				throw $this->pf_alter_error( '42S22', 1054, "Unknown column '$column' in '$table'" );
			}
		}
		if ( $indexes ) {
			$there = $this->execute_sqlite_query(
				sprintf(
					'SELECT LOWER(INDEX_NAME) FROM %s WHERE table_schema = ? AND table_name = ?',
					$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, 'statistics' ) )
				),
				array( $this->get_saved_db_name( $database ), $table )
			)->fetchAll( PDO::FETCH_COLUMN );
			foreach ( $indexes as $index ) {
				if ( isset( $gone_keys[ strtolower( $index ) ] ) || ! in_array( strtolower( $index ), $there, true ) ) {
					throw $this->pf_alter_error( '42000', 1176, "Key '$index' doesn't exist in table '$table'" );
				}
			}
		}
		if ( $hides ) {
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'SET INVISIBLE'" );
		}
		// UTF-8 characters: the bytes that do not continue one.
		$strict = $this->is_sql_mode_active( 'STRICT_TRANS_TABLES' ) || $this->is_sql_mode_active( 'STRICT_ALL_TABLES' );
		if ( $strict && null !== $comment && strlen( preg_replace( '/[\x80-\xBF]/', '', $comment ) ) > 2048 ) {
			throw $this->pf_alter_error( 'HY000', 1628, "Comment for table '$table' is too long (max = 2048)" );
		}
		// The rows last: a CHECK that now gets enforced. As SQLite and MySQL, a NULL result does not break it.
		foreach ( $turned as list( $name, $clause ) ) {
			$expression = $this->pf_alter_expression( $clause )->get_first_descendant_node( 'selectItem' )->get_first_child_node();
			$broken     = $this->execute_sqlite_query( sprintf( 'SELECT 1 FROM %s WHERE NOT (%s) LIMIT 1', $this->quote_sqlite_identifier( $table ), $this->translate( $expression ) ) )->fetchColumn();
			if ( false !== $broken ) {
				throw $this->pf_alter_error( 'HY000', 3819, "Check constraint '$name' is violated." );
			}
		}
		return false;
	}

	/** pagefeather#5188: the name in an identifier node; the last part of a qualified one. */
	private function pf_alter_name( WP_Parser_Node $node ): string {
		$parts = $node->get_descendant_nodes( 'identifier' );
		return $this->unquote_sqlite_identifier( $this->translate( $parts ? end( $parts ) : $node ) );
	}

	/** pagefeather#5188: the tree of a stored CHECK clause. */
	private function pf_alter_expression( string $clause ): WP_Parser_Node {
		return $this->create_parser( 'SELECT ' . $clause )->parse();
	}

	/** pagefeather#5188: the lower case names of the columns that an expression names. */
	private function pf_alter_columns_of( WP_Parser_Node $node ): array {
		$names = array();
		foreach ( $node->get_descendant_nodes( 'columnRef' ) as $reference ) {
			$names[] = strtolower( $this->pf_alter_name( $reference ) );
		}
		return $names;
	}

	/** pagefeather#5188: the constraints of a table, with the clause of each CHECK. A CHECK with no clause is left out. */
	private function pf_alter_constraints( bool $temporary, string $database, string $table ): array {
		return $this->execute_sqlite_query(
			sprintf(
				"SELECT t.CONSTRAINT_NAME AS name, t.CONSTRAINT_TYPE AS type, t.ENFORCED AS enforced, c.CHECK_CLAUSE AS clause FROM %s t LEFT JOIN %s c ON t.CONSTRAINT_TYPE = 'CHECK' AND c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME WHERE t.table_schema = ? AND t.table_name = ? AND ( t.CONSTRAINT_TYPE <> 'CHECK' OR c.CHECK_CLAUSE IS NOT NULL )",
				$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, 'table_constraints' ) ),
				$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, 'check_constraints' ) )
			),
			array( $this->get_saved_db_name( $database ), $table )
		)->fetchAll( PDO::FETCH_ASSOC );
	}

	/**
	 * pagefeather#5188: the refusals of [NOT] ENFORCED. It returns array( name, clause ) for each CHECK that was not
	 * enforced and is after the statement, whose rows are still to be looked at.
	 */
	private function pf_alter_enforcement( array $enforce, array $constraints, array $gone_keys, array $gone_checks, array $drops, array $changes, string $table ): array {
		$last = array();
		foreach ( $enforce as list( $is_check, $name, $not ) ) {
			$found = null;
			$key   = false;
			foreach ( $constraints as $constraint ) {
				$gone = 'CHECK' === $constraint['type'] ? $gone_checks : $gone_keys;
				if ( 0 !== strcasecmp( $constraint['name'], $name ) || isset( $gone[ strtolower( $name ) ] ) ) {
					continue;
				}
				if ( 'CHECK' === $constraint['type'] ) {
					$found = $constraint;
				} else {
					$key = true;
				}
			}
			$uses = $found ? $this->pf_alter_columns_of( $this->pf_alter_expression( $found['clause'] ) ) : array();
			// MySQL drops a CHECK with its column, before it looks for the name.
			if ( $found && array_intersect( $uses, array_map( 'strtolower', $drops ) ) ) {
				$found = null;
			}
			if ( ! $found ) {
				if ( $is_check ) {
					throw $this->pf_alter_error( 'HY000', 3821, "Check constraint '$name' is not found in the table." );
				}
				if ( $key ) {
					throw $this->pf_alter_error( 'HY000', 3941, "Altering constraint enforcement is not supported for the constraint '$name'. Enforcement state alter is not supported for the PRIMARY, UNIQUE and FOREIGN KEY type constraints." );
				}
				throw $this->pf_alter_error( 'HY000', 3940, "Constraint '$name' does not exist." );
			}
			$last[ strtolower( $name ) ] = array( $found, $uses, $not );
		}
		$turned = array();
		foreach ( $last as list( $check, $uses, $not ) ) {
			foreach ( $changes as $old => $new ) {
				if ( in_array( $old, $uses, true ) && 0 !== strcasecmp( $old, $new ) ) {
					throw $this->pf_alter_error( 'HY000', 3959, "Check constraint '{$check['name']}' uses column '$old', hence column cannot be dropped or renamed." );
				}
			}
			if ( $not || 'YES' === $check['enforced'] ) {
				continue;
			}
			// The rows can only be looked at as they are now.
			if ( array_intersect( $uses, array_keys( $changes ) ) || array_intersect( $uses, $this->pf_alter_modified ) ) {
				$why = "This version of MySQL doesn't yet support 'ENFORCED with a change of a column of the CHECK in one ALTER TABLE; use two statements'";
				throw $this->pf_alter_error( '42000', 1235, $why );
			}
			$turned[] = array( $check['name'], $check['clause'] );
		}
		return $turned;
	}

	/** pagefeather#5188: the refusals of RENAME COLUMN. */
	private function pf_alter_renames( array $renames, array $columns, array $constraints, bool $temporary, string $database, string $table ): void {
		$sources = array();
		foreach ( $renames as list( $old ) ) {
			$sources[ strtolower( $old ) ] = true;
		}
		$targets = array();
		$moved   = false; // a new name is the old name of another column
		foreach ( $renames as list( $old, $new ) ) {
			$from = strtolower( $old );
			$to   = strtolower( $new );
			if ( ' ' === substr( $new, -1 ) ) {
				throw $this->pf_alter_error( '42000', 1166, "Incorrect column name '$new'" );
			}
			if ( isset( $targets[ $to ] ) || ( $from !== $to && in_array( $to, $columns, true ) && ! isset( $sources[ $to ] ) ) ) {
				throw $this->pf_alter_error( '42S21', 1060, "Duplicate column name '$new'" );
			}
			$targets[ $to ] = true;
			if ( $from === $to ) {
				continue;
			}
			$moved = $moved || isset( $sources[ $to ] );
			foreach ( $constraints as $check ) {
				if ( 'CHECK' === $check['type'] && in_array( $from, $this->pf_alter_columns_of( $this->pf_alter_expression( $check['clause'] ) ), true ) ) {
					throw $this->pf_alter_error( 'HY000', 3959, "Check constraint '{$check['name']}' uses column '$old', hence column cannot be dropped or renamed." );
				}
			}
			// The other table keeps the old name in its key. A temporary table has no such key. pagefeather#5354: by the schema
			// of the child, because a key can name its database and the record keeps that word as written.
			$child = $temporary ? false : $this->execute_sqlite_query(
				sprintf(
					'SELECT table_name FROM %s WHERE table_schema = ? AND referenced_table_name = ? COLLATE NOCASE AND referenced_column_name = ? COLLATE NOCASE AND %s LIMIT 1',
					$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'key_column_usage' ) ),
					$this->information_schema_builder->pf_live_key_rows( false )
				),
				array( $this->get_saved_db_name( $database ), $table, $old )
			)->fetchColumn();
			if ( false !== $child ) {
				throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'RENAME of a column of $table that a foreign key of $child points to; drop that foreign key first'" );
			}
		}
		// The record then takes two writes for each name. Where each statement commits by itself, a stop between them
		// leaves a name that no statement can repair.
		$pdo = $this->connection->get_pdo();
		if ( $moved && $pdo instanceof D1_PDO && ! $pdo->takes_list() ) {
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'RENAME COLUMN to the old name of another column; use separate statements and a third name'" );
		}
	}

	/**
	 * pagefeather#5188: CHANGE to the name of a column that the statement drops. A CHECK or a foreign key of the dropped
	 * column would take the new column, also one that the statement drops.
	 */
	private function pf_alter_reused_name( string $name, array $constraints, bool $temporary, string $database, string $table ): void {
		$used = false;
		foreach ( $constraints as $check ) {
			$used = $used || ( 'CHECK' === $check['type'] && in_array( $name, $this->pf_alter_columns_of( $this->pf_alter_expression( $check['clause'] ) ), true ) );
		}
		if ( ! $used && ! $temporary ) {
			$saved = $this->get_saved_db_name( $database );
			$used  = false !== $this->execute_sqlite_query(
				sprintf(
					'SELECT 1 FROM %s WHERE table_schema = ? AND referenced_table_name IS NOT NULL AND ( ( table_name = ? COLLATE NOCASE AND column_name = ? COLLATE NOCASE ) OR ( referenced_table_name = ? COLLATE NOCASE AND referenced_column_name = ? COLLATE NOCASE ) ) AND %s LIMIT 1',
					$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'key_column_usage' ) ),
					$this->information_schema_builder->pf_live_key_rows( false )
				),
				array( $saved, $table, $name, $table, $name )
			)->fetchColumn();
		}
		if ( $used ) {
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'CHANGE to the name of a dropped column with a CHECK or a foreign key; drop them and the column in a statement before this one'" );
		}
	}

	/** pagefeather#5188: the table comment that the statement sets, or null. The last one counts. */
	private function pf_alter_comment_of( WP_Parser_Node $node ): ?string {
		$comment = null;
		foreach ( $node->get_descendant_nodes( 'createTableOption' ) as $option ) {
			if ( $option->has_child_token( WP_MySQL_Lexer::COMMENT_SYMBOL ) ) {
				$comment = $option->get_first_child_node( 'textStringLiteral' )->get_first_child_token()->get_value();
			}
		}
		return $comment;
	}

	/** pagefeather#5188: the two result rows of a table administration statement that failed. */
	private function pf_alter_admin_rows( string $table, string $operation, string $message ): void {
		$this->last_column_meta = array();
		foreach ( array( 'Table', 'Op', 'Msg_type', 'Msg_text' ) as $name ) {
			$this->last_column_meta[] = array( 'native_type' => 'STRING', 'pdo_type' => PDO::PARAM_STR, 'flags' => array(), 'table' => '', 'name' => $name, 'len' => 512, 'precision' => 31 );
		}
		$this->last_result_statement = $this->create_result_statement_from_data(
			array_column( $this->last_column_meta, 'name' ),
			array(
				array( 'Table' => $table, 'Op' => $operation, 'Msg_type' => 'Error', 'Msg_text' => $message ),
				array( 'Table' => $table, 'Op' => $operation, 'Msg_type' => 'status', 'Msg_text' => 'Operation failed' ),
			)
		);
	}

	/** pagefeather#5188: records COMMENT of ALTER TABLE, after the other changes. */
	private function pf_alter_comment( WP_Parser_Node $node, string $database, string $table ): void {
		$comment = $this->pf_alter_comment_of( $node );
		if ( null === $comment ) {
			return;
		}
		// A mode that is not strict: MySQL cuts a long comment.
		$comment = preg_match( '/\A.{0,2048}/su', $comment, $cut ) ? $cut[0] : substr( $comment, 0, 2048 );
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$to = $action->get_first_child_node( 'tableName' );
			if ( $to && WP_MySQL_Lexer::RENAME_SYMBOL === $action->get_first_child_token()->id ) {
				$table = $this->pf_rename_name( $to );
			}
		}
		$temporary = $this->information_schema_builder->temporary_table_exists( $table );
		$this->execute_sqlite_query(
			sprintf(
				'UPDATE %s SET TABLE_COMMENT = ? WHERE table_schema = ? AND table_name = ?',
				$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, 'tables' ) )
			),
			array( $comment, $this->get_saved_db_name( $database ), $table )
		);
	}

	private function pf_alter_table( WP_Parser_Node $node ): void {
"""

DROPPED = """				case WP_MySQL_Lexer::DROP_SYMBOL:
					$name = $this->translate( $action->get_first_child_node( 'fieldIdentifier' ) );
"""
GUARDED = """				case WP_MySQL_Lexer::DROP_SYMBOL:
					// pagefeather#5267: DROP FOREIGN KEY names a key, not a column.
					if ( $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
						break;
					}
					$name = $this->translate( $action->get_first_child_node( 'fieldIdentifier' ) );
"""

# record_alter_table: RENAME COLUMN. The other functions of the builder then see only the other actions.
ORDER = "\t\t$pf_order = $this->pf_column_order( $table_is_temporary, $table_name, $actions ); // Build-time patch (pagefeather#5192).\n"
RENAMED = "\t\t$actions = $this->pf_rename_columns( $table_is_temporary, $table_name, $actions ); // pagefeather#5188\n" + ORDER
ALTERS = """				// SET DEFAULT and DROP DEFAULT
"""
ENFORCED = """				// pagefeather#5188: [NOT] ENFORCED of a CHECK. The rebuild then leaves the CHECK out or puts it in.
				$state = $action->get_first_child_node( 'constraintEnforcement' );
				if ( null !== $state ) {
					$this->update_values(
						$this->get_table_name( $table_is_temporary, 'table_constraints' ),
						array( 'enforced' => $state->has_child_token( WP_MySQL_Lexer::NOT_SYMBOL ) ? 'NO' : 'YES' ),
						array(
							'table_schema'    => self::SAVED_DATABASE_NAME,
							'table_name'      => $table_name,
							'constraint_type' => 'CHECK',
							'constraint_name' => $this->get_value( $action->get_first_child_node( 'identifier' ) ),
						)
					);
				}
""" + ALTERS
METHOD = "\t/**\n\t * The column names in the order that FIRST and AFTER give them"
RENAMER = """	/**
	 * pagefeather#5188: does RENAME COLUMN. The engine patch refuses it beside any other action. Each name is written in
	 * one step. Only a swap or a chain goes by names of their own. It returns the actions that are left.
	 */
	private function pf_rename_columns( bool $table_is_temporary, string $table_name, array $actions ): array {
		$renames = array();
		$rest    = array();
		foreach ( $actions as $action ) {
			$column = $action->get_first_child_node( 'fieldIdentifier' );
			if ( $column && WP_MySQL_Lexer::RENAME_SYMBOL === $action->get_first_child_token()->id ) {
				$renames[] = array( $this->get_value( $column ), $this->get_value( $action->get_first_child_node( 'identifier' ) ) );
			} else {
				$rest[] = $action;
			}
		}
		$moved = false;
		foreach ( $renames as $at => list( , $new ) ) {
			foreach ( $renames as $other => list( $old ) ) {
				$moved = $moved || ( $at !== $other && 0 === strcasecmp( $new, $old ) );
			}
		}
		foreach ( $moved ? array( false, true ) : array( true ) as $last ) {
			foreach ( $renames as $at => list( $old, $new ) ) {
				foreach ( array( 'columns', 'statistics', 'key_column_usage' ) as $catalog ) {
					$this->update_values(
						$this->get_table_name( $table_is_temporary, $catalog ),
						array( 'column_name' => $last ? $new : "_pf_renamed_$at" ),
						array(
							'table_schema' => self::SAVED_DATABASE_NAME,
							'table_name'   => $table_name,
							'column_name'  => $moved && $last ? "_pf_renamed_$at" : $old,
						)
					);
				}
			}
		}
		return $rest;
	}

""" + METHOD

# pagefeather#5278: a column named rowid, _rowid_ or oid takes that name from the row id of SQLite.
ROWID = "\t\t$column_map = array( 'rowid' => 'rowid' ) + $column_map;\n"
NAMED = """\t\t// pagefeather#5278: the copy names the row id with a name that neither table has as a column. A name that the
\t\t// record has and the table does not (a stopped change) is no such column; SQLite would read the row id for it.
\t\t$pf_real = $this->execute_sqlite_query( 'SELECT lower(name) FROM pragma_table_info(?)', array( $table_name ) )->fetchAll( PDO::FETCH_COLUMN );
\t\t$pf_ids  = array( 'rowid', '_rowid_', 'oid' );
\t\tforeach ( array_diff( array_intersect( $pf_ids, array_map( 'strtolower', array_keys( $column_map ) ) ), $pf_real ) as $pf_id ) {
\t\t\t$pf_message = "no such column: $pf_id";
\t\t\tthrow $this->new_driver_exception( "SQLSTATE[HY000]: General error: 1 $pf_message", 'HY000', null, array( 'HY000', 1, $pf_message ) );
\t\t}
\t\tforeach ( array_diff( $pf_ids, $pf_real, array_keys( $column_types ) ) as $pf_id ) {
\t\t\t$column_map = array( $pf_id => $pf_id ) + $column_map;
\t\t\tbreak;
\t\t}
"""

# pagefeather#5274: CHANGE with a new name renames the column in the foreign keys too, as RENAME COLUMN does.
# pagefeather#5274: CHANGE with a new name renames the column in the foreign keys too. The key rows of the record are
# written by the rebuild, when the real table has the new names, so a statement that fails before that leaves them.
# SQLite's own RENAME COLUMN takes the REFERENCES of the child tables along. The rebuild of the table
# then copies from the new names. It is part of the list where there is one.
# patch-unique-keys.py and patch-charset.py need the line before the record and the line of the rebuild with the one after
# it, so both stay next to what they were next to.
KEPT = """			$this->pf_keep( array( $table_name ) );
			$this->information_schema_builder->record_alter_table( $node );
"""
ASKED = """			$pf_renamed = $table_is_temporary ? array() : $this->pf_parent_renames( $table_name, $node, $column_map );
			$pf_plan    = $this->pf_key_plan( $table_is_temporary, $table_name, $node, array_column( $column_names, 'COLUMN_NAME', 'COLUMN_NAME_LOWERCASE' ) );
""" + KEPT
RECORD = """			$this->information_schema_builder->record_alter_table( $node );
			$this->recreate_table_from_information_schema( $table_is_temporary, $table_name, $column_map );
"""
NATIVE = """			$this->information_schema_builder->record_alter_table( $node );
			$this->pf_fk_renames = $pf_renamed;
			$this->pf_key_rows   = $pf_plan;
			$this->recreate_table_from_information_schema( $table_is_temporary, $table_name, $column_map );
"""
# The rebuild takes the renames at its start, so that no later rebuild sees them, also after a failed one. The anchor of
# patch-charset.py stays as it was: the call of the rebuild with the line after it.
START = "\t\t?array $column_map = null\n\t): void {\n"
TAKE = START + """\t\t$pf_renames          = $this->pf_fk_renames; // pagefeather#5274
\t\t$this->pf_fk_renames = array();
\t\t$pf_plan             = $this->pf_key_rows;
\t\t$pf_names            = $pf_plan; // the list saves the key rows later, so CREATE TABLE cannot read them
\t\t$this->pf_key_rows   = array();
"""
COPY = "\t\ttry { // pagefeather#5230: the setting goes back on every exit\n"
NATIVE_COPY = COPY + """
		foreach ( $pf_renames as list( $pf_old, $pf_new ) ) { // pagefeather#5274
			$this->pf_write( sprintf( 'ALTER TABLE %s RENAME COLUMN %s TO %s', $this->quote_sqlite_identifier( $table_name ), $this->quote_sqlite_identifier( $pf_old ), $this->quote_sqlite_identifier( $pf_new ) ) );
			$pf_plan = $this->pf_write_key_rows( $pf_plan, $pf_old );
		}
"""
# The copy then reads each renamed column by its new name.
SELECTS = "\t\t$select_list = array();\n\t\tforeach ( $column_map as $old_name => $new_name ) {\n"
FROM_NEW = """		foreach ( $pf_renames as list( $pf_old, $pf_new ) ) { // pagefeather#5274
			$pf_map = array();
			foreach ( $column_map as $pf_from => $pf_to ) {
				$pf_map[ 0 === strcasecmp( (string) $pf_from, $pf_old ) ? $pf_new : $pf_from ] = $pf_to;
			}
			$column_map = $pf_map;
		}

""" + SELECTS
# The new table is made with the new names of the keys, and the key rows are written when the table is in place.
MADE = "\t\t$queries               = $this->get_sqlite_create_table_statement( $table_is_temporary, $table_name, $tmp_table_name );\n"
MADE_NAMED = """		$this->pf_key_names = $pf_names; // pagefeather#5274
		try {
""" + "\t" + MADE + """		} finally {
			$this->pf_key_names = array();
		}
"""
SWAPPED = """				$quoted_table_name
			)
		);

		// 6. Reconstruct indexes, triggers, and views."""
KEYS_WRITTEN = """				$quoted_table_name
			)
		);
		$this->pf_write_key_rows( $pf_plan ); // pagefeather#5274

		// 6. Reconstruct indexes, triggers, and views."""
NATIVE_LIST = r"""	private $pf_fk_renames = array(); // pagefeather#5274: [ old name, new name ] for the next rebuild
	private $pf_key_rows   = array(); // pagefeather#5274: the key rows that the next rebuild writes
	private $pf_key_names  = array(); // pagefeather#5274: the key rows that the CREATE TABLE statement takes as written

	/**
	 * pagefeather#5274: when CHANGE gives a new name to a column that a foreign key points to, the renames of the
	 * statement that SQLite has to do itself, in their order. It runs before the first write.
	 *
	 * @param string         $table      The table.
	 * @param WP_Parser_Node $node       The ALTER TABLE.
	 * @param array          $column_map Lower case name of each column that stays => its name after the statement.
	 */
	private function pf_parent_renames( string $table, WP_Parser_Node $node, array $column_map ): array {
		$renames = array();
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			if ( WP_MySQL_Lexer::CHANGE_SYMBOL !== $action->get_first_child_token()->id ) {
				continue;
			}
			$old = $this->unquote_sqlite_identifier( $this->translate( $action->get_first_child_node( 'fieldIdentifier' ) ) );
			$new = $this->unquote_sqlite_identifier( $this->translate( $action->get_first_child_node( 'identifier' ) ) );
			if ( 0 !== strcasecmp( $old, $new ) ) {
				$renames[] = array( $old, $new );
			}
		}
		if ( ! $renames ) {
			return array();
		}
		$catalog = function ( string $name ) {
			return $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, $name ) );
		};
		$schema  = WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME;
		$pointed = $this->execute_sqlite_query(
			'SELECT lower(referenced_column_name) FROM ' . $catalog( 'key_column_usage' ) . ' WHERE table_schema = ? AND referenced_table_name = ? COLLATE NOCASE',
			array( $schema, $table )
		)->fetchAll( PDO::FETCH_COLUMN );
		if ( ! $pointed ) {
			return array();
		}
		$real   = $this->execute_sqlite_query( 'SELECT lower(name) FROM pragma_table_info(?)', array( $table ) )->fetchAll( PDO::FETCH_COLUMN );
		$listed = $this->execute_sqlite_query(
			'SELECT lower(column_name) FROM ' . $catalog( 'columns' ) . ' WHERE table_schema = ? AND table_name = ? COLLATE NOCASE',
			array( $schema, $table )
		)->fetchAll( PDO::FETCH_COLUMN );
		// A stopped change: the record and the table have other columns, or a key row names a column that is not there.
		$stopped = array_diff( $real, $listed ) || array_diff( $listed, $real ) || array_diff( $pointed, $real );
		$olds    = array_map( 'strtolower', array_column( $renames, 0 ) );
		if ( ! $stopped && ! array_intersect( $olds, $pointed ) ) {
			return array();
		}
		// A name that only the record has (an earlier, stopped change) has nothing to rename. With some names real and
		// others not, a rename can move the values of one column to another.
		$there = count( array_intersect( $olds, $real ) );
		if ( 0 === $there ) {
			return array();
		}
		if ( $there < count( $olds ) ) {
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'CHANGE of several columns after a stopped change; use one CHANGE in each statement'" );
		}
		$done   = array();
		$before = $real; // the columns of the table now: the loop changes $real
		foreach ( $renames as list( $old, $new ) ) {
			if ( in_array( strtolower( $new ), $real, true ) ) {
				// After a stopped change the copy fails for a name that is not there, and the record is repaired.
				if ( array_diff( array_map( 'strtolower', array_keys( $column_map ) ), $before ) ) {
					return array();
				}
				throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'CHANGE of a column that a foreign key points to, to the name of a column that the statement drops; use separate statements'" );
			}
			$real[ array_search( strtolower( $old ), $real, true ) ] = strtolower( $new );
			$done[] = array( $old, $new );
		}
		return $done;
	}

	/**
	 * pagefeather#5274: the foreign key rows that CHANGE renames, of the table and of the tables that point to it, as
	 * they are before the statement. A key that the statement drops is not among them, so a row that ADD writes is never
	 * one. The last entry is for the rows of the other keys: they take the columns of their indexes.
	 */
	private function pf_key_plan( bool $temporary, string $table, WP_Parser_Node $node, array $columns ): array {
		$names   = array(); // lower case old name => new name
		$renamed = false; // a column gets another name, also one of another letter case only
		$gone    = array(); // lower case names of the foreign keys that the statement drops
		$name_of = function ( $item ) {
			return strtolower( $this->unquote_sqlite_identifier( $this->translate( $item ) ) );
		};
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$verb   = $action->get_first_child_token()->id;
			$column = $action->get_first_child_node( 'fieldIdentifier' );
			if ( WP_MySQL_Lexer::CHANGE_SYMBOL === $verb ) {
				$old           = $name_of( $column );
				$names[ $old ] = $this->unquote_sqlite_identifier( $this->translate( $action->get_first_child_node( 'identifier' ) ) );
				$renamed       = $renamed || ( $columns[ $old ] ?? null ) !== $names[ $old ];
			} elseif ( WP_MySQL_Lexer::DROP_SYMBOL !== $verb || $action->has_child_token( WP_MySQL_Lexer::CHECK_SYMBOL ) ) {
				continue;
			} elseif ( $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
				$parts  = $column->get_descendant_nodes( 'identifier' );
				$gone[] = $name_of( end( $parts ) );
			} elseif ( ! $column && ! $action->has_child_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) && ! $action->get_first_child_node( 'indexRef' ) ) {
				$gone[] = $name_of( $action->get_first_child_node( 'identifier' ) ); // DROP CONSTRAINT
			}
		}
		if ( ! $renamed ) {
			return array(); // also CHANGE a a, which dbDelta sends: nothing to read or write
		}
		$keys   = $this->information_schema_builder->get_table_name( $temporary, 'key_column_usage' );
		$schema = WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME;
		$rows   = $this->execute_sqlite_query(
			'SELECT rowid, table_name, constraint_name, ordinal_position, column_name, referenced_table_name, referenced_column_name FROM ' . $this->quote_sqlite_identifier( $keys )
				. ' WHERE table_schema = ? AND referenced_table_name IS NOT NULL AND ( table_name = ? COLLATE NOCASE OR referenced_table_name = ? COLLATE NOCASE )',
			array( $schema, $table, $table )
		)->fetchAll( PDO::FETCH_NUM );
		$taken = array_map( 'strtolower', $names );
		// Where each statement commits by itself, a stop can leave such a record with the old name, which another column
		// then has: nothing shows that it is old, and the way back moves the key to that column.
		$pdo  = $this->connection->get_pdo();
		$each = $pdo instanceof D1_PDO && ! $pdo->takes_list();
		$updates = array();
		foreach ( $rows as list( $id, $of, $constraint, $position, $column, $parent, $to ) ) {
			$mine = 0 === strcasecmp( $of, $table );
			if ( $mine && in_array( strtolower( $constraint ), $gone, true ) ) {
				continue;
			}
			if ( $each ) {
				$used = array_merge( $mine ? array( strtolower( $column ) ) : array(), 0 === strcasecmp( $parent, $table ) ? array( strtolower( $to ) ) : array() );
				foreach ( $used as $old ) {
					if ( isset( $taken[ $old ] ) && $taken[ $old ] !== $old && in_array( $old, $taken, true ) ) {
						throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'CHANGE of a column of a foreign key while another CHANGE takes its old name; use one CHANGE in each statement'" );
					}
				}
			}
			$row  = array( 'id' => $id, 'keys' => $keys, 'table' => $of, 'constraint' => $constraint, 'position' => $position, 'foreign' => true );
			$from = strtolower( $column );
			if ( $mine && isset( $names[ $from ] ) && $names[ $from ] !== $column ) {
				$updates[] = $row + array( 'field' => 'column_name', 'from' => $from, 'to' => $names[ $from ] );
			}
			$from = strtolower( $to );
			if ( 0 === strcasecmp( $parent, $table ) && isset( $names[ $from ] ) && $names[ $from ] !== $to ) {
				$updates[] = $row + array( 'field' => 'referenced_column_name', 'from' => $from, 'to' => $names[ $from ] );
			}
		}
		// The catalog holds each column of a foreign key once. In the order of the parts of the statement, a name is
		// free when a row takes it: a CHANGE to the name of a column that a later part renames is refused before this.
		$order = array_flip( array_keys( $names ) );
		usort(
			$updates,
			function ( $a, $b ) use ( $order ) {
				return $order[ $a['from'] ] <=> $order[ $b['from'] ];
			}
		);
		$updates[] = array( 'keys' => $keys, 'table' => $table, 'foreign' => false, 'field' => null, 'from' => '', 'indexes' => $this->information_schema_builder->get_table_name( $temporary, 'statistics' ) );
		return $updates;
	}

	/** pagefeather#5274: writes the key rows of one old column name, or of all. It gives back the others. */
	private function pf_write_key_rows( array $plan, ?string $from = null ): array {
		$rest = array();
		foreach ( $plan as $row ) {
			if ( null !== $from && 0 !== strcasecmp( $row['from'], $from ) ) {
				$rest[] = $row;
				continue;
			}
			$table = $this->quote_sqlite_identifier( $row['keys'] );
			if ( null !== $row['field'] ) {
				// By the rowid: the statement can drop the key and add one with its name, and that row has to stay.
				$this->pf_write( "UPDATE $table SET {$row['field']} = ? WHERE rowid = ?", array( $row['to'], $row['id'] ) );
				continue;
			}
			// The rows of PRIMARY KEY and UNIQUE are what the record of the indexes says, also after a stopped change.
			$index = 'FROM ' . $this->quote_sqlite_identifier( $row['indexes'] ) . " s WHERE s.table_schema = $table.table_schema AND s.table_name = $table.table_name AND s.index_name = $table.constraint_name AND s.seq_in_index = $table.ordinal_position";
			$where = ' WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NULL';
			$of    = array( WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME, $row['table'] );
			// DROP INDEX leaves the row of the key: of two rows of one position, the newer is the key.
			$newest = "SELECT MAX(rowid) FROM $table$where GROUP BY constraint_name, ordinal_position";
			// RENAME INDEX writes `statistics` and the key rows apart. After a stop between them, one of them has a name
			// on the way, and a key row without a partner in `statistics` is still good.
			$way    = 'table_schema = ? AND table_name = ? AND substr(';
			$moving = $this->execute_sqlite_query(
				'SELECT 1 FROM ' . $this->quote_sqlite_identifier( $row['indexes'] ) . " WHERE {$way}index_name, 1, 14) = '_wp_tmp_index_'"
					. " UNION ALL SELECT 1 FROM $table WHERE {$way}constraint_name, 1, 14) = '_wp_tmp_index_'",
				array_merge( $of, $of )
			)->fetchColumn();
			$alone = $moving ? '' : "NOT EXISTS (SELECT 1 $index) OR ";
			$this->pf_write( "DELETE FROM $table$where AND ( {$alone}rowid NOT IN ($newest) )", array_merge( $of, $of ) );
			$this->pf_write( "UPDATE $table SET column_name = (SELECT s.column_name $index)$where AND EXISTS (SELECT 1 $index)", $of );
		}
		return $rest;
	}

	/** pagefeather#5274: the key rows of a CREATE TABLE statement, with the names that the rebuild will write. */
	private function pf_new_key_names( string $table, array $rows ): array {
		foreach ( $this->pf_key_names as $new ) {
			if ( ! $new['foreign'] || 0 !== strcasecmp( $new['table'], $table ) ) {
				continue;
			}
			foreach ( $rows as $i => $row ) {
				if ( $row['CONSTRAINT_NAME'] === $new['constraint'] && (string) $row['ORDINAL_POSITION'] === (string) $new['position'] ) {
					$rows[ $i ][ strtoupper( $new['field'] ) ] = $new['to'];
				}
			}
		}
		return $rows;
	}

	private function pf_alter_table( WP_Parser_Node $node ): void {
"""

engine = sys.argv[1]
builder = os.path.join(os.path.dirname(engine), "class-wp-sqlite-information-schema-builder.php")
texts = {}
for path, old, new in ((engine, HEAD, AROUND), (engine, DROPPED, GUARDED), (engine, ROWID, NAMED), (builder, ORDER, RENAMED), (builder, ALTERS, ENFORCED), (builder, METHOD, RENAMER), (engine, KEPT, ASKED), (engine, RECORD, NATIVE), (engine, START, TAKE), (engine, COPY, NATIVE_COPY), (engine, MADE, MADE_NAMED), (engine, SWAPPED, KEYS_WRITTEN), (engine, SELECTS, FROM_NEW), (engine, "\tprivate function pf_alter_table( WP_Parser_Node $node ): void {\n", NATIVE_LIST)):
    if path not in texts:
        with open(path, encoding="utf-8") as handle:
            texts[path] = handle.read()
    found = texts[path].count(old)
    if found != 1:
        sys.exit("patch-alter-answers: expected 1 of %r, found %d" % (old, found))
    texts[path] = texts[path].replace(old, new, 1)
# The function that makes the CREATE TABLE statement: the first of the two loops of this text after its start.
NEW_NAMES = "\t\t\t$key_column_usage_info = $this->pf_new_key_names( $table_name, $key_column_usage_info ); // pagefeather#5274\n"
LOOP = "\t\t\tforeach ( $key_column_usage_info as $key_column_usage ) {\n"
try:
    at = texts[engine].index("private function get_sqlite_create_table_statement(")
    at = texts[engine].index(LOOP, at)
except ValueError:
    sys.exit("patch-alter-answers: the key rows of CREATE TABLE are not there")
texts[engine] = texts[engine][:at] + NEW_NAMES + texts[engine][at:]
for path, text in texts.items():
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
print("patch-alter-answers: applied")
