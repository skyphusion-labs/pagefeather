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
#     ENFORCED when a row breaks the CHECK: 3819. With MODIFY or CHANGE of a column of that CHECK: 1235.
# It does RENAME COLUMN, which always failed, and records ENFORCED and NOT ENFORCED. A rename is refused before the first
# write when a CHECK uses the column (3959), when the new name is taken (1060), and when a foreign key points to the
# column (1235).
# It also records ALTER TABLE ... COMMENT. ALTER INDEX ... INVISIBLE and PARTITION BY stay ok: the rows and the answers
# of queries do not change.
#
# pagefeather#5267: DROP FOREIGN KEY has a fieldIdentifier, as DROP COLUMN has. The driver's column map took the name
# of the key as a dropped column, and the rebuild did not copy the values of a column with that name.
#
# It puts a function around execute_alter_table_statement, adds a guard to the DROP case of the column map, and changes
# record_alter_table of the schema builder. It stops the build when one of the texts is not there once. A new driver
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
		$gone_keys   = array(); // lower case names of the keys that the statement drops, foreign keys also
		$gone_checks = array(); // lower case names of the CHECKs that it drops
		$gone_any    = array(); // DROP CONSTRAINT: the kind is the one that the table has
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
			} elseif ( WP_MySQL_Lexer::DROP_SYMBOL === $verb && ( ! $column || $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) ) {
				$dropped = $index ?? $column ?? $action->get_first_child_node( 'identifier' );
				$dropped = $dropped ? strtolower( $this->pf_alter_name( $dropped ) ) : 'primary';
				if ( $action->has_child_token( WP_MySQL_Lexer::CHECK_SYMBOL ) ) {
					$gone_checks[ $dropped ] = true;
				} elseif ( $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) {
					$gone_any[] = $dropped;
				} else {
					$gone_keys[ $dropped ] = true;
				}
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
			} elseif ( WP_MySQL_Lexer::MODIFY_SYMBOL === $verb ) {
				$this->pf_alter_modified[] = strtolower( $name );
			}
			if ( WP_MySQL_Lexer::DROP_SYMBOL === $verb ) {
				$drops[] = $name;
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
		$checks = $enforce || $renames || $changes || $gone_any ? $this->pf_alter_constraints( $temporary, $database, $table ) : array();
		foreach ( $gone_any as $name ) {
			$is_check = false;
			foreach ( $checks as $constraint ) {
				$is_check = $is_check || ( 'CHECK' === $constraint['type'] && 0 === strcasecmp( $constraint['name'], $name ) );
			}
			if ( $is_check ) {
				$gone_checks[ $name ] = true;
			} else {
				$gone_keys[ $name ] = true;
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
		if ( $renames ) {
			// The column DROPs are recorded before the keys of the statement, which can then be gone.
			if ( $drops && ( $gone_keys || $gone_checks ) ) {
				$why = "This version of MySQL doesn't yet support 'RENAME COLUMN with DROP of a column and DROP of a key or constraint in one ALTER TABLE; use two statements'";
				throw $this->pf_alter_error( '42000', 1235, $why );
			}
			$this->pf_alter_renames( $actions, $renames, $changes, $columns, $seen, $checks, $gone_keys, $gone_checks, $temporary, $database, $table );
		}
		// pagefeather#5278: the rebuild copies the row id of SQLite as 'rowid', and a column of that name takes its place.
		$named = $renames;
		foreach ( $changes as $old => $new ) {
			$named[] = array( (string) $old, $new );
		}
		foreach ( $named as list( $old, $new ) ) {
			if ( 0 !== strcasecmp( $old, $new ) && ( 'rowid' === strtolower( $old ) || 'rowid' === strtolower( $new ) ) ) {
				throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'RENAME or CHANGE of a column to or from the name rowid'" );
			}
		}
		// A new name that a dropped column has: a CHECK or a foreign key of that column must not move to it.
		foreach ( $named as list( $old, $new ) ) {
			if ( 0 !== strcasecmp( $old, $new ) && in_array( strtolower( $new ), array_map( 'strtolower', $drops ), true ) ) {
				$this->pf_alter_reused_name( strtolower( $new ), $checks, $gone_keys, $gone_checks, $temporary, $database, $table );
			}
		}
		foreach ( $changes as $old => $new ) {
			if ( 0 === strcasecmp( (string) $old, $new ) ) {
				continue;
			}
			foreach ( $checks as $check ) {
				if ( 'CHECK' === $check['type'] && ! isset( $gone_checks[ strtolower( $check['name'] ) ] ) && in_array( (string) $old, $this->pf_alter_columns_of( $this->pf_alter_expression( $check['clause'] ) ), true ) ) {
					throw $this->pf_alter_error( 'HY000', 3959, "Check constraint '{$check['name']}' uses column '$old', hence column cannot be dropped or renamed." );
				}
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

	/** pagefeather#5188: the constraints of a table, with the clause of each CHECK. */
	private function pf_alter_constraints( bool $temporary, string $database, string $table ): array {
		return $this->execute_sqlite_query(
			sprintf(
				"SELECT t.CONSTRAINT_NAME AS name, t.CONSTRAINT_TYPE AS type, t.ENFORCED AS enforced, c.CHECK_CLAUSE AS clause FROM %s t LEFT JOIN %s c ON t.CONSTRAINT_TYPE = 'CHECK' AND c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME WHERE t.table_schema = ? AND t.table_name = ?",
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
	private function pf_alter_renames( array $actions, array $renames, array $changes, array $columns, array $dropped, array $constraints, array $gone_keys, array $gone_checks, bool $temporary, string $database, string $table ): void {
		$sources = array();
		foreach ( $renames as list( $old ) ) {
			$sources[ strtolower( $old ) ] = true;
		}
		$targets = array();
		foreach ( $actions as $action ) {
			if ( WP_MySQL_Lexer::ADD_SYMBOL !== $action->get_first_child_token()->id ) {
				continue;
			}
			foreach ( $action->get_descendant_nodes( 'columnDefinition' ) as $definition ) {
				$targets[ strtolower( $this->pf_alter_name( $definition->get_first_child_node( 'fieldIdentifier' ) ) ) ] = true;
			}
			if ( $action->get_first_child_node( 'fieldDefinition' ) ) {
				$targets[ strtolower( $this->pf_alter_name( $action->get_first_child_node( 'identifier' ) ) ) ] = true;
			}
		}
		foreach ( $changes as $old => $new ) {
			if ( 0 !== strcasecmp( $old, $new ) ) {
				$targets[ strtolower( $new ) ] = true;
			}
		}
		foreach ( $renames as list( $old, $new ) ) {
			$from = strtolower( $old );
			$to   = strtolower( $new );
			if ( ' ' === substr( $new, -1 ) ) {
				throw $this->pf_alter_error( '42000', 1166, "Incorrect column name '$new'" );
			}
			$renamed_away = isset( $changes[ $to ] ) && 0 !== strcasecmp( $changes[ $to ], $to );
			if ( isset( $targets[ $to ] ) || ( $from !== $to && in_array( $to, $columns, true ) && ! isset( $dropped[ $to ] ) && ! isset( $sources[ $to ] ) && ! $renamed_away ) ) {
				throw $this->pf_alter_error( '42S21', 1060, "Duplicate column name '$new'" );
			}
			if ( $from !== $to && $renamed_away ) {
				throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'RENAME COLUMN to the old name of a CHANGE in one ALTER TABLE; use two statements'" );
			}
			$targets[ $to ] = true;
			if ( $from === $to ) {
				continue;
			}
			foreach ( $constraints as $check ) {
				if ( 'CHECK' === $check['type'] && ! isset( $gone_checks[ strtolower( $check['name'] ) ] ) && in_array( $from, $this->pf_alter_columns_of( $this->pf_alter_expression( $check['clause'] ) ), true ) ) {
					throw $this->pf_alter_error( 'HY000', 3959, "Check constraint '{$check['name']}' uses column '$old', hence column cannot be dropped or renamed." );
				}
			}
			// The other table keeps the old name in its key. A temporary table has no such key.
			$child = $temporary ? false : $this->execute_sqlite_query(
				sprintf(
					'SELECT table_name FROM %s WHERE referenced_table_schema = ? AND referenced_table_name = ? COLLATE NOCASE AND referenced_column_name = ? COLLATE NOCASE LIMIT 1',
					$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'key_column_usage' ) )
				),
				array( $this->get_saved_db_name( $database ), $table, $old )
			)->fetchColumn();
			if ( false !== $child ) {
				throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'RENAME of a column of $table that a foreign key of $child points to; drop that foreign key first'" );
			}
		}
		// Other actions name a column by its old name or by its new name, as MySQL takes it.
		$away = array_diff_key( $sources, $targets );
		foreach ( $actions as $action ) {
			$verb   = $action->get_first_child_token()->id;
			$column = $action->get_first_child_node( 'fieldIdentifier' );
			if ( WP_MySQL_Lexer::ALTER_SYMBOL === $verb && $column ) {
				$name = $this->pf_alter_name( $column );
				$key  = strtolower( $name );
				if ( isset( $sources[ $key ] ) || ( isset( $targets[ $key ] ) && ! in_array( $key, $columns, true ) ) ) {
					throw $this->pf_alter_error( '42S22', 1054, "Unknown column '$name' in '$table'" );
				}
			}
			$place = $action->get_first_child_node( 'place' );
			$after = $place ? $place->get_first_child_node( 'identifier' ) : null;
			if ( $after && isset( $away[ strtolower( $this->pf_alter_name( $after ) ) ] ) ) {
				throw $this->pf_alter_error( '42S22', 1054, "Unknown column '{$this->pf_alter_name( $after )}' in '$table'" );
			}
			foreach ( WP_MySQL_Lexer::ADD_SYMBOL === $verb ? $action->get_descendant_nodes( 'tableConstraintDef' ) : array() as $definition ) {
				foreach ( $definition->get_child_nodes() as $part ) {
					if ( 'references' === $part->rule_name ) {
						continue;
					}
					foreach ( $this->pf_alter_columns_of( $part ) as $name ) {
						if ( isset( $away[ $name ] ) ) {
							throw $this->pf_alter_error( '42S22', 1054, "Unknown column '$name' in 'check constraint expression'" );
						}
					}
					foreach ( $part->get_descendant_nodes( 'keyPart' ) as $key_part ) {
						$name = $this->pf_alter_name( $key_part->get_first_child_node( 'identifier' ) );
						if ( isset( $away[ strtolower( $name ) ] ) ) {
							throw $this->pf_alter_error( '42000', 1072, "Key column '$name' doesn't exist in table" );
						}
					}
				}
			}
		}
	}

	/**
	 * pagefeather#5188: RENAME COLUMN or CHANGE to the name of a column that the statement drops. A CHECK or a foreign key of the
	 * dropped column would take the new column.
	 */
	private function pf_alter_reused_name( string $name, array $constraints, array $gone_keys, array $gone_checks, bool $temporary, string $database, string $table ): void {
		$why = "This version of MySQL doesn't yet support 'RENAME or CHANGE to the name of a dropped column with a CHECK or a foreign key; use two statements'";
		foreach ( $constraints as $check ) {
			if ( 'CHECK' === $check['type'] && ! isset( $gone_checks[ strtolower( $check['name'] ) ] ) && in_array( $name, $this->pf_alter_columns_of( $this->pf_alter_expression( $check['clause'] ) ), true ) ) {
				throw $this->pf_alter_error( '42000', 1235, $why );
			}
		}
		if ( $temporary ) {
			return;
		}
		$usage = $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'key_column_usage' ) );
		$keys  = $this->execute_sqlite_query(
			"SELECT constraint_name FROM $usage WHERE table_schema = ? AND table_name = ? COLLATE NOCASE AND column_name = ? COLLATE NOCASE AND referenced_table_name IS NOT NULL",
			array( $this->get_saved_db_name( $database ), $table, $name )
		)->fetchAll( PDO::FETCH_COLUMN );
		foreach ( $keys as $key ) {
			if ( ! isset( $gone_keys[ strtolower( $key ) ] ) ) {
				throw $this->pf_alter_error( 'HY000', 1828, "Cannot drop column '$name': needed in a foreign key constraint '$key'" );
			}
		}
		$child = $this->execute_sqlite_query(
			"SELECT 1 FROM $usage WHERE referenced_table_schema = ? AND referenced_table_name = ? COLLATE NOCASE AND referenced_column_name = ? COLLATE NOCASE LIMIT 1",
			array( $this->get_saved_db_name( $database ), $table, $name )
		)->fetchColumn();
		if ( false !== $child ) {
			throw $this->pf_alter_error( '42000', 1235, $why );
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

# record_alter_table: RENAME COLUMN, and before it the column DROPs, so that a name can be used again. The other
# functions of the builder then see only the other actions.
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
	 * pagefeather#5188: does RENAME COLUMN, after the column DROPs of the statement. Each column first gets a name of its
	 * own, so that two columns can swap names. It returns the actions that are left. A statement with no rename is as before.
	 */
	private function pf_rename_columns( bool $table_is_temporary, string $table_name, array $actions ): array {
		$renames = array();
		$drops   = array();
		$rest    = array();
		foreach ( $actions as $action ) {
			$verb   = $action->get_first_child_token()->id;
			$column = $action->get_first_child_node( 'fieldIdentifier' );
			if ( $column && WP_MySQL_Lexer::RENAME_SYMBOL === $verb ) {
				$renames[] = array( $this->get_value( $column ), $this->get_value( $action->get_first_child_node( 'identifier' ) ) );
			} elseif ( $column && WP_MySQL_Lexer::DROP_SYMBOL === $verb && ! $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
				$drops[] = $action;
			} else {
				$rest[] = $action;
			}
		}
		if ( ! $renames ) {
			return $actions;
		}
		foreach ( $drops as $action ) {
			$this->record_drop_column( $table_is_temporary, $table_name, $this->get_value( $action->get_first_child_node( 'fieldIdentifier' ) ) );
		}
		foreach ( array( false, true ) as $last ) {
			foreach ( $renames as $at => list( $old, $new ) ) {
				foreach ( array( 'columns', 'statistics', 'key_column_usage' ) as $catalog ) {
					$this->update_values(
						$this->get_table_name( $table_is_temporary, $catalog ),
						array( 'column_name' => $last ? $new : "_pf_renamed_$at" ),
						array(
							'table_schema' => self::SAVED_DATABASE_NAME,
							'table_name'   => $table_name,
							'column_name'  => $last ? "_pf_renamed_$at" : $old,
						)
					);
				}
			}
		}
		return $rest;
	}

""" + METHOD

engine = sys.argv[1]
builder = os.path.join(os.path.dirname(engine), "class-wp-sqlite-information-schema-builder.php")
texts = {}
for path, old, new in ((engine, HEAD, AROUND), (engine, DROPPED, GUARDED), (builder, ORDER, RENAMED), (builder, ALTERS, ENFORCED), (builder, METHOD, RENAMER)):
    if path not in texts:
        with open(path, encoding="utf-8") as handle:
            texts[path] = handle.read()
    found = texts[path].count(old)
    if found != 1:
        sys.exit("patch-alter-answers: expected 1 of %r, found %d" % (old, found))
    texts[path] = texts[path].replace(old, new, 1)
for path, text in texts.items():
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
print("patch-alter-answers: applied")
