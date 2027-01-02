# Build-time patch of the pinned SQLite driver (pagefeather#5246): a foreign key over a row that has no parent.
#
# Without one list for the whole rebuild (D1, Bunny Database, Deno), the driver turns foreign keys off, copies the
# table and sends PRAGMA foreign_key_check, but does not read its rows. So ALTER TABLE ... ADD FOREIGN KEY, and a
# MODIFY or CHANGE of a column of a key, answered ok and left the key broken. This patch looks for a row with no parent
# before the first write and answers MySQL's error 1452. It compares the values that the rebuild writes
# (pf_written_value of patch-column-keys.py). With foreign_key_checks = 0 nothing is checked, as in MySQL.
#
# pagefeather#5289: a new key to a table that is not there is error 1824. A column of a key that the statement makes
# AUTO_INCREMENT is error 1832, and for a new key over a NULL error 1452: the copy gives that row a number that cannot
# be read before.
#
# It stops the build when a text it expects is not there. A new driver ref then needs a look here.
import io
import os
import sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()

METHODS = r"""	/**
	 * pagefeather#5310: MySQL's errors for a column that ADD or CHANGE gives a second time, and for a new foreign key
	 * over a missing column or to columns with no key, before the first write. Also with foreign_key_checks = 0.
	 *
	 * @param string         $table      The table.
	 * @param WP_Parser_Node $node       The ALTER TABLE.
	 * @param array          $column_map Lower case name of each column that stays => its name after the statement.
	 */
	private function pf_require_key_targets( string $table, WP_Parser_Node $node, array $column_map ): void {
		$name_of = function ( $item ) {
			return strtolower( $this->unquote_sqlite_identifier( $this->translate( $item ) ) );
		};
		$fail    = function ( string $state, int $code, string $message ) {
			return $this->new_driver_exception( "SQLSTATE[$state]: $code $message", $state, null, array( $state, $code, $message ) );
		};
		$after   = array(); // lower case name that the column has now => lower case name after the statement
		foreach ( $column_map as $old => $new ) {
			$after[ strtolower( (string) $old ) ] = strtolower( (string) $new );
		}
		$columns = array_values( $after );
		$unique  = array(); // the column names of each primary and unique key that the statement makes
		$foreign = array(); // [ action, tableConstraintDef, references ]
		$gone    = array(); // lower case names of the keys that the statement drops
		$changes = false;
		$added   = array(); // lower case names that ADD gives, up to the action
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$verb    = $action->get_first_child_token()->id;
			$changes = $changes || WP_MySQL_Lexer::CHANGE_SYMBOL === $verb;
			// The record takes the actions in order, so a name has to be free when ADD comes (pagefeather#5274).
			if ( WP_MySQL_Lexer::CHANGE_SYMBOL === $verb ) {
				$old = $name_of( $action->get_first_child_node( 'fieldIdentifier' ) );
				if ( in_array( $old, $added, true ) && $old !== $name_of( $action->get_first_child_node( 'identifier' ) ) ) {
					throw $fail( '42000', 1235, "This version of MySQL doesn't yet support 'ADD of a column name before the CHANGE that frees it; put the CHANGE first'" );
				}
			}
			// The record takes DROP COLUMN where it stands, so it cannot free a name for an earlier ADD.
			if ( WP_MySQL_Lexer::DROP_SYMBOL === $verb && ! $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
				$dropped = $action->get_first_child_node( 'fieldIdentifier' );
				if ( $dropped && in_array( $name_of( $dropped ), $added, true ) ) {
					throw $fail( '42000', 1235, "This version of MySQL doesn't yet support 'ADD of a column name before the DROP that frees it; put the DROP first'" );
				}
			}
			foreach ( $this->pf_column_definitions( $action ) as list( $item, $definition ) ) {
				$name = $name_of( $item );
				if ( WP_MySQL_Lexer::ADD_SYMBOL === $verb ) {
					if ( in_array( $name, $columns, true ) ) {
						throw $fail( '42S21', 1060, "Duplicate column name '$name'" );
					}
					$columns[] = $name;
					$added[]   = $name;
				}
				foreach ( array( WP_MySQL_Lexer::UNIQUE_SYMBOL, WP_MySQL_Lexer::PRIMARY_SYMBOL, WP_MySQL_Lexer::KEY_SYMBOL, WP_MySQL_Lexer::SERIAL_SYMBOL ) as $word ) {
					if ( $definition->get_first_descendant_token( $word ) ) {
						$unique[] = array( $name );
						break;
					}
				}
			}
			if ( WP_MySQL_Lexer::ADD_SYMBOL === $verb ) {
				foreach ( $action->get_descendant_nodes( 'tableConstraintDef' ) as $def ) {
					$reference = $def->get_first_descendant_node( 'references' );
					if ( $reference ) {
						$foreign[] = array( $action, $def, $reference );
					} elseif ( $def->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || $def->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) ) {
						$parts = array();
						foreach ( $def->get_descendant_nodes( 'keyPart' ) as $part ) {
							$parts[] = $name_of( $part->get_first_child_node( 'identifier' ) );
						}
						$unique[] = $parts;
					}
				}
			} elseif ( WP_MySQL_Lexer::DROP_SYMBOL === $verb && ! $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) && ! $action->has_child_token( WP_MySQL_Lexer::CHECK_SYMBOL ) ) {
				$index = $action->get_first_child_node( 'indexRef' ) ?? $action->get_first_child_node( 'identifier' );
				if ( $action->has_child_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) ) {
					$gone['primary'] = true;
				} elseif ( $index ) {
					$gone[ $name_of( $index ) ] = true;
				}
			}
		}
		// Two columns of one name: a CHANGE to the name that a column has.
		if ( $changes && count( $columns ) !== count( array_unique( $columns ) ) ) {
			$twice = array_keys( array_filter( array_count_values( $columns ), fn( $n ) => $n > 1 ) )[0];
			throw $fail( '42S21', 1060, "Duplicate column name '$twice'" );
		}
		if ( ! $foreign || $this->information_schema_builder->temporary_table_exists( $table ) ) {
			return;
		}
		$catalog = function ( string $name ) {
			return $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, $name ) );
		};
		$schema  = WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME;
		foreach ( $foreign as list( $action, $def, $reference ) ) {
			$from = array();
			foreach ( $def->get_descendant_nodes( 'keyPart' ) as $part ) {
				$from[] = $name_of( $part->get_first_child_node( 'identifier' ) );
			}
			foreach ( $from as $column ) {
				if ( ! in_array( $column, $columns, true ) ) {
					throw $fail( '42000', 1072, "Key column '$column' doesn't exist in table" );
				}
			}
			$names  = $reference->get_first_child_node( 'tableRef' )->get_descendant_nodes( 'identifier' );
			$parent = $this->unquote_sqlite_identifier( $this->translate( end( $names ) ) );
			$self   = 0 === strcasecmp( $parent, $table );
			$there  = $self ? $columns : $this->execute_sqlite_query(
				'SELECT lower(column_name) FROM ' . $catalog( 'columns' ) . ' WHERE table_schema = ? AND table_name = ? COLLATE NOCASE',
				array( $schema, $parent )
			)->fetchAll( PDO::FETCH_COLUMN );
			$list   = $reference->get_first_child_node( 'identifierListWithParentheses' );
			$to     = array_map( $name_of, $list ? $list->get_descendant_nodes( 'identifier' ) : array() );
			// A table that is not there has its own answer (pagefeather#5289).
			if ( ! $there || ! $to ) {
				continue;
			}
			$named = $action->get_first_descendant_node( 'constraintName' );
			$named = $named ? $named->get_first_descendant_node( 'identifier' ) : null;
			$named = $named ? $this->unquote_sqlite_identifier( $this->translate( $named ) ) : $table . '_ibfk';
			foreach ( $to as $column ) {
				if ( ! in_array( $column, $there, true ) ) {
					throw $fail( 'HY000', 3734, "Failed to add the foreign key constraint. Missing column '$column' for constraint '$named' in the referenced table '$parent'" );
				}
			}
			$wanted = $to;
			sort( $wanted );
			if ( $self ) {
				$keys = array();
				foreach ( $this->execute_sqlite_query(
					'SELECT lower(index_name), lower(column_name) FROM ' . $catalog( 'statistics' ) . ' WHERE table_schema = ? AND table_name = ? COLLATE NOCASE AND non_unique = 0',
					array( $schema, $table )
				)->fetchAll( PDO::FETCH_NUM ) as list( $index, $column ) ) {
					// A dropped column leaves the key, as in MySQL.
					if ( ! isset( $gone[ $index ] ) && isset( $after[ $column ] ) ) {
						$keys[ $index ][] = $after[ $column ];
					}
				}
				$found = false;
				foreach ( array_merge( array_values( $keys ), $unique ) as $key ) {
					sort( $key );
					$found = $found || $key === $wanted;
				}
			} else {
				$found = $this->pf_has_unique_key( $parent, $to );
			}
			if ( ! $found ) {
				throw $fail( 'HY000', 6125, "Failed to add the foreign key constraint. Missing unique key for constraint '$named' in the referenced table '$parent'" );
			}
		}
	}

	/**
	 * pagefeather#5246: error 1452 before the first write, when the ALTER TABLE would leave a row with no parent: for a
	 * foreign key that it adds, and for one that is there when it gives a column of the key a new definition.
	 *
	 * @param string         $table      The table.
	 * @param WP_Parser_Node $node       The ALTER TABLE.
	 * @param array          $column_map Lower case name of each column that stays => its name after the statement.
	 */
	private function pf_require_parents( string $table, WP_Parser_Node $node, array $column_map ): void {
		// With a list the object checks the keys itself.
		if ( $this->pf_takes_list() || $this->information_schema_builder->temporary_table_exists( $table )
			|| in_array( $this->session_system_variables['foreign_key_checks'] ?? 1, array( 0, '0', false ), true ) ) {
			return;
		}
		$name_of  = function ( $item ) {
			return $this->unquote_sqlite_identifier( $this->translate( $item ) );
		};
		$keys     = array(); // [ name, child table, child columns, parent table, parent columns, there already ]
		$defs     = array(); // lower case name of a column that the statement defines => [ definition, name ]
		$gone     = array(); // lower case names of the constraints that the statement drops
		$adds_key = false;   // the statement makes a primary or unique key
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$token = $action->get_first_child_token()->id;
			foreach ( $this->pf_column_definitions( $action ) as list( $item, $definition ) ) {
				foreach ( array( WP_MySQL_Lexer::UNIQUE_SYMBOL, WP_MySQL_Lexer::PRIMARY_SYMBOL, WP_MySQL_Lexer::KEY_SYMBOL, WP_MySQL_Lexer::SERIAL_SYMBOL ) as $word ) {
					$adds_key = $adds_key || null !== $definition->get_first_descendant_token( $word );
				}
				$defs[ strtolower( $name_of( $item ) ) ] = array( $definition, $name_of( $item ) );
			}
			if ( WP_MySQL_Lexer::DROP_SYMBOL === $token ) {
				if ( $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
					$parts = $action->get_first_child_node( 'fieldIdentifier' )->get_descendant_nodes( 'identifier' );
					$gone[ strtolower( $name_of( end( $parts ) ) ) ] = true;
				} elseif ( $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) {
					$gone[ strtolower( $name_of( $action->get_first_child_node( 'identifier' ) ) ) ] = true;
				}
			}
			if ( WP_MySQL_Lexer::ADD_SYMBOL !== $token ) {
				continue;
			}
			foreach ( $action->get_descendant_nodes( 'tableConstraintDef' ) as $def ) {
				$reference = $def->get_first_descendant_node( 'references' );
				if ( ! $reference ) {
					$adds_key = $adds_key || $def->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || $def->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL );
					continue;
				}
				$from = array();
				foreach ( $def->get_descendant_nodes( 'keyPart' ) as $part ) {
					$from[] = $name_of( $part->get_first_child_node( 'identifier' ) );
				}
				$to   = array();
				$list = $reference->get_first_child_node( 'identifierListWithParentheses' );
				foreach ( $list ? $list->get_descendant_nodes( 'identifier' ) : array() as $part ) {
					$to[] = $name_of( $part );
				}
				$constraint = $action->get_first_descendant_node( 'constraintName' );
				$names      = $reference->get_first_child_node( 'tableRef' )->get_descendant_nodes( 'identifier' );
				$named      = $constraint ? $constraint->get_first_descendant_node( 'identifier' ) : null;
				$keys[]     = array( $named ? $name_of( $named ) : null, $table, $from, $name_of( end( $names ) ), $to, false );
			}
		}
		$before = array(); // lower case new name => the name that the column has now
		$after  = array(); // lower case name that the column has now => new name
		foreach ( $column_map as $old_name => $new_name ) {
			$before[ strtolower( $new_name ) ] = $old_name;
			$after[ strtolower( $old_name ) ]  = $new_name;
		}
		// The keys that are there, on this table or to it, with a column that the statement defines again.
		$there = array();
		if ( $defs ) {
			$rows = $this->execute_sqlite_query(
				'SELECT table_name, constraint_name, column_name, referenced_table_name, referenced_column_name FROM '
					. $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'key_column_usage' ) )
					. ' WHERE table_schema = ? AND referenced_table_name IS NOT NULL AND (table_name = ? COLLATE NOCASE OR referenced_table_name = ? COLLATE NOCASE) AND ' . $this->information_schema_builder->pf_live_key_rows( false ) . ' ORDER BY ordinal_position',
				array( WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME, $table, $table )
			)->fetchAll( PDO::FETCH_NUM );
			foreach ( $rows as list( $child, $constraint, $column, $parent, $target ) ) {
				$mine = 0 === strcasecmp( $child, $table );
				if ( $mine && isset( $gone[ strtolower( $constraint ) ] ) ) {
					continue;
				}
				$id = "$child $constraint";
				$there[ $id ] ??= array( $constraint, $child, array(), $parent, array(), true );
				// null: a column that the statement drops.
				$there[ $id ][2][] = $mine ? ( $after[ strtolower( $column ) ] ?? null ) : $column;
				$there[ $id ][4][] = 0 === strcasecmp( $parent, $table ) ? ( $after[ strtolower( $target ) ] ?? null ) : $target;
			}
		}
		foreach ( $there as $key ) {
			$changed = array();
			if ( 0 === strcasecmp( $key[1], $table ) ) {
				$changed = $key[2];
			}
			if ( 0 === strcasecmp( $key[3], $table ) ) {
				$changed = array_merge( $changed, $key[4] );
			}
			if ( in_array( null, $key[2], true ) || in_array( null, $key[4], true ) ) {
				continue;
			}
			foreach ( $changed as $column ) {
				if ( isset( $defs[ strtolower( $column ) ] ) ) {
					$keys[] = $key;
					break;
				}
			}
		}
		// A column with a new definition: what the rebuild writes there.
		$written = function ( string $column, WP_Parser_Node $definition ): string {
			return $this->pf_written_value( $column, $this->information_schema_builder->pf_data_type_of( $definition ), $this->information_schema_builder->pf_collation_of( $definition ) );
		};
		// The DEFAULT of a new column as the rebuild writes it: the value of the column record, quoted. null: no constant.
		$default_of = function ( string $column, WP_Parser_Node $definition ): ?string {
			if ( $definition->get_first_descendant_token( WP_MySQL_Lexer::AUTO_INCREMENT_SYMBOL ) || $definition->get_first_descendant_token( WP_MySQL_Lexer::SERIAL_SYMBOL ) ) {
				return null;
			}
			foreach ( $definition->get_descendant_nodes( 'columnAttribute' ) as $attribute ) {
				if ( $attribute->has_child_token( WP_MySQL_Lexer::DEFAULT_SYMBOL ) && ! $attribute->get_first_child_node( 'signedLiteral' ) ) {
					return null;
				}
			}
			list( $type, $value ) = $this->information_schema_builder->pf_default_of( $definition, $column );
			if ( null === $value ) {
				return 'NULL';
			}
			return $this->format_sqlite_column_default(
				array(
					'DATA_TYPE'      => $type,
					'COLUMN_DEFAULT' => $value,
				)
			);
		};
		// SQLite compares a child value with the parent after the affinity of the parent column, with no cast. A new
		// number column is a CASE expression in $parents, which has no affinity, so a text that is a number is read here.
		$as_key = function ( string $value, ?array $pdef ): string {
			$type = $pdef ? self::DATA_TYPE_STRING_MAP[ strtolower( $this->information_schema_builder->pf_data_type_of( $pdef[0] ) ) ] ?? null : null;
			if ( 'INTEGER' !== $type && 'REAL' !== $type ) {
				return $value;
			}
			return "CASE WHEN CAST($value AS NUMERIC) = $value THEN CAST($value AS NUMERIC) ELSE $value END";
		};
		// pagefeather#5289: lower case names of the columns that are AUTO_INCREMENT now.
		$numbers = array();
		if ( $defs ) {
			$numbers = array_flip(
				$this->execute_sqlite_query(
					'SELECT LOWER(column_name) FROM ' . $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'columns' ) )
						. " WHERE table_schema = ? AND table_name = ? COLLATE NOCASE AND extra LIKE '%auto_increment%'",
					array( WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME, $table )
				)->fetchAll( PDO::FETCH_COLUMN )
			);
		}
		foreach ( $keys as list( $constraint, $child, $from, $parent, $to, $old_key ) ) {
			if ( ! $old_key && 0 !== strcasecmp( $parent, $table )
				&& false === $this->execute_sqlite_query( "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE", array( $parent ) )->fetchColumn() ) {
				$message = "Failed to open the referenced table '$parent'";
				throw $this->new_driver_exception( "SQLSTATE[HY000]: General error: 1824 $message", 'HY000', null, array( 'HY000', 1824, $message ) );
			}
			if ( count( $from ) !== count( $to ) || ! $from ) {
				continue;
			}
			$mine     = 0 === strcasecmp( $child, $table );
			$self     = 0 === strcasecmp( $parent, $table );
			$unknown  = false; // a column whose values cannot be read before the statement
			$raw      = array();
			$values   = array();
			$parents  = array();
			$has      = array();
			$same     = array();
			$had      = array();
			$had_same = array();
			$targets  = array(); // the parent columns, with the names that they have now
			$looked   = array(); // the child values, for a parent column with a new definition
			$columns  = array();
			$filled   = array();
			$redone   = false; // a parent column gets a new definition
			foreach ( $from as $i => $column ) {
				$lower = strtolower( $column );
				$old   = $mine ? ( $before[ $lower ] ?? null ) : $column;
				$def   = $mine ? ( $defs[ $lower ] ?? null ) : null;
				$default = null;
				if ( null === $old ) {
					// A new column. Not defined: the statement answers for it. DEFAULT NULL: no row can point anywhere.
					$default = $def ? $default_of( $def[1], $def[0] ) : null;
					if ( null === $def || 'NULL' === $default ) {
						continue 2;
					}
					$unknown = $unknown || null === $default;
				}
				$target = $self ? ( $before[ strtolower( $to[ $i ] ) ] ?? null ) : $to[ $i ];
				$pdef   = $self ? ( $defs[ strtolower( $to[ $i ] ) ] ?? null ) : null;
				if ( null === $target ) {
					if ( null === $pdef ) {
						continue 2;
					}
					$unknown = true;
				} else {
					$targets[] = $target;
				}
				$source    = null === $old ? '(' . ( $default ?? 'NULL' ) . ')' : $this->quote_sqlite_identifier( $old );
				$raw[]     = "$source AS pf_r$i, " . ( null === $old ? 'NULL' : $source ) . " AS pf_o$i";
				$values[]  = ( $def ? $written( "pf_r$i", $def[0] ) : "pf_r$i" ) . " AS pf_k$i, pf_o$i";
				$has[]     = "c.pf_k$i IS NOT NULL";
				$had[]     = "c.pf_o$i IS NOT NULL";
				if ( null !== $target ) {
					$column_now = $this->quote_sqlite_identifier( $target );
					$parents[]  = ( $pdef ? $written( $target, $pdef[0] ) : $column_now ) . " AS pf_p$i, $column_now AS pf_q$i";
					// The + leaves the comparison to the type and collation of the parent column, as SQLite checks a key.
					// pf_k$i is a column of c: the parent rows have no such name.
					$same[]     = "p.pf_p$i = +(" . $as_key( "c.pf_k$i", $pdef ) . ')';
					// coalesce() drops the type and the collation of the child column, so those of the parent count.
					$looked[]   = 'coalesce(' . $as_key( "c.pf_k$i", $pdef ) . ', NULL)';
					$columns[]  = "pf_p$i";
					// NOT IN over a NULL is never true: one would hide every row with no parent.
					$filled[]   = "pf_p$i IS NOT NULL";
					$redone     = $redone || null !== $pdef;
					$had_same[] = "p.pf_q$i = +c.pf_o$i";
				}
			}
			// pagefeather#5289: the columns of the key that the statement makes AUTO_INCREMENT.
			$numbered = array();
			$others   = array();
			foreach ( $mine ? $from : array() as $column ) {
				$lower = strtolower( $column );
				$old   = $before[ $lower ] ?? null;
				if ( null === $old ) {
					continue;
				}
				$definition = $defs[ $lower ][0] ?? null;
				$auto       = $definition && ( $definition->get_first_descendant_token( WP_MySQL_Lexer::AUTO_INCREMENT_SYMBOL ) || $definition->get_first_descendant_token( WP_MySQL_Lexer::SERIAL_SYMBOL ) );
				if ( $auto && ! isset( $numbers[ strtolower( $old ) ] ) ) {
					$numbered[ $old ] = $this->quote_sqlite_identifier( $old ) . ' IS NULL';
				} else {
					$others[] = $this->quote_sqlite_identifier( $old ) . ' IS NOT NULL';
				}
			}
			if ( $numbered && $old_key ) {
				$message = "Cannot change column '" . array_key_first( $numbered ) . "': used in a foreign key constraint '$constraint'";
				throw $this->new_driver_exception( "SQLSTATE[HY000]: General error: 1832 $message", 'HY000', null, array( 'HY000', 1832, $message ) );
			}
			$parent_table = $self ? $table : $parent;
			// With no primary or unique key on just these columns SQLite cannot use the key, and the statement fails by
			// itself. To look for the rows would take one read of the parent for each row.
			$unique = $this->pf_has_unique_key( $parent_table, $targets );
			if ( ! $unique ) {
				if ( ! ( $self && $adds_key ) ) {
					continue;
				}
				// D1 refuses a rebuild of a table with a key to itself: answer that before the rows are read.
				$this->pf_parent_rebuild( $table, $node );
			}
			// main. is the real table: a temporary table of the same name hides it, and a key never points to that one.
			$child_table = 'main.' . $this->quote_sqlite_identifier( $mine ? $table : $child );
			try {
				if ( $unknown ) {
					if ( false !== $this->execute_sqlite_query( "SELECT 1 FROM $child_table LIMIT 1" )->fetchColumn() ) {
						$message = "This version of '$table' cannot check the rows for a foreign key on a column that the same statement adds. Use two statements: add the column first, then the foreign key";
						throw $this->new_driver_exception( "SQLSTATE[42000]: Syntax error or access violation: 1235 $message", '42000', null, array( '42000', 1235, $message ) );
					}
					continue;
				}
				$rows_of = '(SELECT ' . implode( ', ', $parents ) . ' FROM main.' . $this->quote_sqlite_identifier( $parent_table ) . ') AS p';
				// With a new definition, or a key that the statement adds, NOT EXISTS has no index and would read the whole
				// parent for each row. NOT IN reads it once. NOT IN is also true for a NULL on the left: $has leaves those
				// rows out.
				$by_list = $redone || ! $unique;
				$missing = $by_list
					? '(' . implode( ', ', $looked ) . ') NOT IN (SELECT ' . implode( ', ', $columns ) . " FROM $rows_of WHERE " . implode( ' AND ', $filled ) . ')'
					: "NOT EXISTS (SELECT 1 FROM $rows_of WHERE " . implode( ' AND ', $same ) . ')';
				$sql     = 'SELECT 1 FROM (SELECT ' . implode( ', ', $values ) . ' FROM (SELECT ' . implode( ', ', $raw ) . " FROM $child_table)) AS c WHERE "
					. implode( ' AND ', $has ) . " AND $missing";
				if ( $old_key ) {
					// A row that had no parent before does not stop the statement.
					$sql .= ' AND NOT (' . implode( ' AND ', $had ) . " AND NOT EXISTS (SELECT 1 FROM $rows_of WHERE " . implode( ' AND ', $had_same ) . '))';
				}
				$orphan = false !== $this->execute_sqlite_query( "$sql LIMIT 1" )->fetchColumn();
				if ( ! $orphan && $numbered ) {
					// pagefeather#5289: a NULL that gets a number.
					$null   = implode( ' AND ', array_merge( array( '(' . implode( ' OR ', $numbered ) . ')' ), $others ) );
					$orphan = false !== $this->execute_sqlite_query( "SELECT 1 FROM $child_table WHERE $null LIMIT 1" )->fetchColumn();
				}
			} catch ( PDOException $e ) {
				// A table or column that is not there: the statement answers for it as before.
				if ( preg_match( '/no such (table|column)/', $e->getMessage() ) ) {
					continue;
				}
				throw $e;
			}
			if ( $orphan ) {
				$named   = null !== $constraint ? ", CONSTRAINT $constraint" : '';
				$message = "Cannot add or update a child row: a foreign key constraint fails (" . ( $mine ? $table : $child ) . "$named)";
				throw $this->new_driver_exception( "SQLSTATE[23000]: Integrity constraint violation: 1452 $message", '23000', null, array( '23000', 1452, $message ) );
			}
		}
	}

	/** pagefeather#5246: whether the table has a primary or unique key on just these columns. */
	private function pf_has_unique_key( string $table, array $columns ): bool {
		$sorted = function ( array $names ): array {
			$names = array_map( 'strtolower', $names );
			sort( $names );
			return $names;
		};
		$wanted = $sorted( $columns );
		$read   = function ( string $sql, string $name ): array {
			return $this->execute_sqlite_query( $sql, array( $name ) )->fetchAll( PDO::FETCH_COLUMN );
		};
		if ( $sorted( $read( "SELECT name FROM pragma_table_info(?, 'main') WHERE pk > 0", $table ) ) === $wanted ) {
			return true;
		}
		foreach ( $read( "SELECT name FROM pragma_index_list(?, 'main') WHERE \"unique\" = 1 AND partial = 0", $table ) as $index ) {
			if ( $sorted( $read( "SELECT name FROM pragma_index_info(?, 'main')", $index ) ) === $wanted ) {
				return true;
			}
		}
		return false;
	}

"""


def once(old, new):
    global s
    if s.count(old) != 1:
        sys.exit("patch-orphan-check: not there once: " + old.strip())
    s = s.replace(old, new)


VALIDATE = "\t\t\t$this->validate_foreign_key_references( $node );\n"
once(VALIDATE, "\t\t\t$this->pf_require_key_targets( $table_name, $node, $column_map ); // pagefeather#5310\n" + VALIDATE + "\t\t\t$this->pf_require_parents( $table_name, $node, $column_map ); // pagefeather#5246\n")
AT = "\t/**\n\t * Recreate an existing table using data in the information schema.\n"
once(AT, METHODS + AT)
io.open(eng, "w", encoding="utf-8").write(s)

builder = os.path.join(os.path.dirname(eng), "class-wp-sqlite-information-schema-builder.php")
s = io.open(builder, encoding="utf-8").read()
DEFAULT = "\tprivate function get_column_default( WP_Parser_Node $node, string $data_type, string $column_name ): ?string {\n"
PUBLIC = """\t/** pagefeather#5246: the data type and the DEFAULT that the record of a column definition gets. */
\tpublic function pf_default_of( WP_Parser_Node $node, string $column_name ): array {
\t\t$data_type = (string) $this->get_column_data_types( $node )[0];
\t\treturn array( $data_type, $this->get_column_default( $node, $data_type, $column_name ) );
\t}

"""
START = "\t/**\n\t * Extract column default value from the \"columnDefinition\" or \"fieldDefinition\" AST node.\n"
once(START, PUBLIC + START)
once(DEFAULT, DEFAULT)
io.open(builder, "w", encoding="utf-8").write(s)
print("orphan check patch applied")
