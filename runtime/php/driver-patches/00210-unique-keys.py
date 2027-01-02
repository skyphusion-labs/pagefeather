# Build-time patch of the pinned SQLite driver (pagefeather#5253): a change that gives a unique or primary key two equal
# values is refused before the first write.
#
# The rebuild makes the unique indexes after the new table has the name, and a primary key of its own last. Without one
# commit for the whole change (D1, Bunny Database, Deno), rows that break a key left a key that was listed and not
# enforced. CREATE UNIQUE INDEX wrote the catalog first. This patch reads for such rows first and answers MySQL's error
# 1062, or 1138 for a NULL in a column that goes into the primary key. It compares as the new index compares: letter
# case counts in a text column only for a primary key that is an index of its own (patch-column-keys.py). The driver
# indexes the whole column also for a prefix length, so this patch compares the whole column too.
#
# Apply it after patch-column-keys.py, whose check it uses. It stops the build when a text it expects is not there. A
# new driver ref then needs a look here.
# after: column-keys
import io
import sys

engine = sys.argv[1]
MARK = "// Build-time patch (pagefeather#5253)."

HELPERS = r"""	/** CREATE UNIQUE INDEX: error 1062 before the first write. pagefeather#5253 */
	private function pf_require_index_rows( string $table, WP_Parser_Node $create ): void {
		if ( ! $create->has_child_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || $create->get_first_descendant_node( 'exprWithParentheses' ) ) {
			return;
		}
		$name = $this->unquote_sqlite_identifier( $this->translate( $create->get_first_child_node( 'indexName' ) ) );
		$keys = $this->pf_table_keys( $this->information_schema_builder->temporary_table_exists( $table ), $table );
		if ( isset( $keys[ strtolower( $name ) ] ) ) {
			return; // the catalog answers 1061
		}
		$real  = $this->execute_sqlite_query( 'SELECT lower(name) FROM pragma_table_info(?)', array( $table ) )->fetchAll( PDO::FETCH_COLUMN );
		$parts = array();
		foreach ( $create->get_descendant_nodes( 'keyPart' ) as $part ) {
			$column = $this->unquote_sqlite_identifier( $this->translate( $part->get_first_child_node( 'identifier' ) ) );
			if ( ! in_array( strtolower( $column ), $real, true ) ) {
				return; // SQLite reads a quoted name that is no column as a text
			}
			$parts[] = $this->quote_sqlite_identifier( $column );
		}
		$this->pf_require_primary_rows( $table, $parts, '', $name );
	}

	/** The keys of a table in the catalog: lower case name => (name, lower case columns, unique). pagefeather#5253 */
	private function pf_table_keys( bool $temporary, string $table ): array {
		$rows = $this->execute_sqlite_query(
			'SELECT index_name, column_name, non_unique FROM ' . $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, 'statistics' ) )
				. ' WHERE table_schema = ? AND table_name = ? ORDER BY seq_in_index',
			array( $this->get_saved_db_name( $this->main_db_name ), $table )
		)->fetchAll( PDO::FETCH_NUM );
		$keys = array();
		foreach ( $rows as list( $name, $column, $non_unique ) ) {
			$keys[ strtolower( $name ) ][0]   = $name;
			$keys[ strtolower( $name ) ][1][] = null === $column ? null : strtolower( $column );
			$keys[ strtolower( $name ) ][2]   = 0 === (int) $non_unique;
		}
		return $keys;
	}

	/** False when the table has no primary key and no unique index on these columns: a change that stopped left it out. */
	private function pf_has_primary_index( string $table, array $columns ): bool {
		$rows = $this->execute_sqlite_query(
			'SELECT \'\' AS i, lower(name) FROM pragma_table_info(?) WHERE pk > 0'
				. ' UNION ALL SELECT l.name, lower(c.name) FROM pragma_index_list(?) AS l, pragma_index_info(l.name) AS c WHERE l."unique" = 1',
			array( $table, $table )
		)->fetchAll( PDO::FETCH_NUM );
		$keys = array();
		foreach ( $rows as list( $index, $column ) ) {
			$keys[ $index ][] = $column;
		}
		foreach ( $keys as $parts ) {
			if ( count( $parts ) === count( $columns ) && ! array_diff( $columns, $parts ) ) {
				return true;
			}
		}
		return false;
	}

	/**
	 * pagefeather#5253: ALTER TABLE. Reads the rows for each unique key, and for a primary key in the table, that the
	 * statement adds or changes. A key that stays as it is, with its index, is not read.
	 *
	 * @param array      $columns The catalog rows of the columns before the statement.
	 * @param string[]   $old_key The primary key columns before the statement.
	 * @param array|null $own     Not null when patch-column-keys.py has read the rows for the primary key.
	 * @param string[]   $real    The columns that the table has.
	 */
	private function pf_require_alter_keys( bool $temporary, string $table, array $columns, array $old_key, ?array $own, array $real, WP_Parser_Node $node ): void {
		$after          = $this->pf_after; // lower case name => the column after the statement
		$this->pf_after = null;
		if ( null === $after ) {
			return;
		}
		$primary = array_filter(
			$after,
			function ( $column ) {
				return $column['key'] || $column['new_key'];
			}
		);
		if ( array_filter( array_column( $primary, 'key' ) ) && array_filter( array_column( $primary, 'new_key' ) ) ) {
			return; // a second primary key: the catalog answers 1068
		}
		$name = function ( $of ) {
			return $this->unquote_sqlite_identifier( $this->translate( $of ) );
		};

		$keys = $this->pf_table_keys( $temporary, $table );
		unset( $keys['primary'] );
		$dropped = array();
		$defined = array(); // lower case name => the new definition of the column
		$added   = array(); // (name or null, lower case columns)
		$absent  = null; // the first column of an added key that the table will not have
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$verb = $action->get_first_child_token()->id;
			if ( WP_MySQL_Lexer::DROP_SYMBOL === $verb ) {
				$key = $action->get_first_child_node( 'indexRef' ) ?? $action->get_first_child_node( 'identifier' );
				if ( null !== $key && ( $action->has_child_node( 'keyOrIndex' ) || $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) ) {
					$dropped[] = strtolower( $name( $key ) );
				}
			} elseif ( WP_MySQL_Lexer::MODIFY_SYMBOL === $verb || WP_MySQL_Lexer::CHANGE_SYMBOL === $verb ) {
				$column = $action->get_first_child_node( WP_MySQL_Lexer::MODIFY_SYMBOL === $verb ? 'fieldIdentifier' : 'identifier' );
				$defined[ strtolower( $name( $column ) ) ] = $action->get_first_descendant_node( 'fieldDefinition' );
			} elseif ( WP_MySQL_Lexer::ADD_SYMBOL === $verb ) {
				$list = $action->get_first_child_node( 'tableElementList' );
				if ( null !== $list ) {
					foreach ( $list->get_descendant_nodes( 'columnDefinition' ) as $definition ) {
						$defined[ strtolower( $name( $definition->get_first_child_node( 'fieldIdentifier' ) ) ) ] = $definition;
					}
				} elseif ( null !== $action->get_first_descendant_node( 'fieldDefinition' ) ) {
					$defined[ strtolower( $name( $action->get_first_child_node( 'identifier' ) ) ) ] = $action->get_first_descendant_node( 'fieldDefinition' );
				}
				foreach ( $action->get_descendant_nodes( 'tableConstraintDef' ) as $constraint ) {
					if ( null === $constraint->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || $constraint->get_first_descendant_node( 'exprWithParentheses' ) ) {
						continue;
					}
					$given = $constraint->get_first_descendant_node( 'indexName' );
					if ( null === $given && $constraint->has_child_node( 'constraintName' ) ) {
						$given = $constraint->get_first_child_node( 'constraintName' )->get_first_child_node( 'identifier' );
					}
					$parts = array();
					foreach ( $constraint->get_descendant_nodes( 'keyPart' ) as $part ) {
						$written = $name( $part->get_first_child_node( 'identifier' ) );
						$parts[] = strtolower( $written );
						$absent  = $absent ?? ( isset( $after[ strtolower( $written ) ] ) ? null : $written );
					}
					$added[] = array( null === $given ? null : $name( $given ), $parts );
				}
			}
		}

		// The catalog does not refuse each form of this, and the others after it has written.
		if ( null !== $absent ) {
			$this->pf_list = null;
			$message       = "Key column '$absent' doesn't exist in table";
			throw $this->new_driver_exception( "SQLSTATE[42000]: Syntax error or access violation: 1072 $message", '42000', null, array( '42000', 1072, $message ) );
		}

		$missing = $old_key && ! $this->pf_has_primary_index( $table, $old_key );
		// Such a column stays NOT NULL in the catalog also when the key goes, until the statement gives it a definition.
		$filled = $primary;
		foreach ( $missing ? $after : array() as $lower => $column ) {
			$old = null === $column['old'] ? null : strtolower( $column['old'] );
			if ( null === $old || ! in_array( $old, $old_key, true ) ) {
				continue;
			}
			$not_null = ! isset( $defined[ $lower ] );
			foreach ( $not_null ? array() : $defined[ $lower ]->get_descendant_nodes( 'columnAttribute' ) as $attribute ) {
				$not_null = $not_null || ( $attribute->has_child_token( WP_MySQL_Lexer::NOT_SYMBOL ) && $attribute->has_child_node( 'nullLiteral' ) );
			}
			if ( $not_null ) {
				$filled[ $lower ] = $column;
			}
		}

		// A column that goes into the primary key, or stays NOT NULL from one that was left out, must hold no NULL. One that gets AUTO_INCREMENT is pagefeather#5289.
		$nullable = null;
		foreach ( $filled as $column ) {
			$old = null === $column['old'] ? null : strtolower( $column['old'] );
			if ( null === $old || $column['auto'] || ( ! $missing && in_array( $old, $old_key, true ) ) || ! in_array( $old, $real, true ) ) {
				continue;
			}
			$nullable = $nullable ?? array_map( 'strtolower', $this->execute_sqlite_query( 'SELECT name FROM pragma_table_info(?) WHERE "notnull" = 0', array( $table ) )->fetchAll( PDO::FETCH_COLUMN ) );
			if ( ! in_array( $old, $nullable, true ) ) {
				continue;
			}
			$sql = sprintf( 'SELECT 1 FROM %s WHERE %s IS NULL LIMIT 1', $this->quote_sqlite_identifier( $table ), $this->quote_sqlite_identifier( $column['old'] ) );
			if ( $this->execute_sqlite_query( $sql )->fetchAll( PDO::FETCH_COLUMN ) ) {
				$this->pf_list = null;
				$message       = "Invalid use of NULL value: a row of table '$table' has NULL in primary key column '{$column['old']}'; change or remove the row first";
				throw $this->new_driver_exception( "SQLSTATE[22004]: Null value not allowed: 1138 $message", '22004', null, array( '22004', 1138, $message ) );
			}
		}

		$types = array_change_key_case( array_column( $columns, 'DATA_TYPE', 'COLUMN_NAME_LOWERCASE' ) );
		$moved = array(); // lower case name before => after
		foreach ( $after as $lower => $column ) {
			if ( null !== $column['old'] ) {
				$moved[ strtolower( $column['old'] ) ] = $lower;
			}
		}
		// True for a column that was there and keeps its type, so the rebuild writes its values as they are.
		$same = function ( array $column ) use ( $types ) {
			$type = self::DATA_TYPE_STRING_MAP[ strtolower( $column['type'] ) ] ?? null;
			return null !== $column['old'] && ( self::DATA_TYPE_STRING_MAP[ $types[ strtolower( $column['old'] ) ] ?? '' ] ?? null ) === $type;
		};
		// The values of a key as the rebuild writes them, or null when no two rows can be equal or it cannot be known.
		$values = function ( array $names, bool $is_primary ) use ( $after, $defined, $real ) {
			$sql = array();
			foreach ( $names as $lower ) {
				$column = $after[ $lower ] ?? null;
				if ( null === $column ) {
					return null; // no such column: the catalog answers
				}
				if ( null !== $column['old'] ) {
					if ( ! in_array( strtolower( $column['old'] ), $real, true ) ) {
						return null;
					}
					$sql[] = $this->pf_written_value( $column['old'], $column['type'], '' );
					continue;
				}
				// A new column. Every row gets the same value, which can be NULL, or each row gets its own.
				$definition = $defined[ $lower ] ?? null;
				if ( null === $definition || $column['auto'] ) {
					return null;
				}
				$constant = false;
				$not_null = $is_primary;
				foreach ( $definition->get_descendant_nodes( 'columnAttribute' ) as $attribute ) {
					if ( $attribute->has_child_token( WP_MySQL_Lexer::NOT_SYMBOL ) && $attribute->has_child_node( 'nullLiteral' ) ) {
						$not_null = true;
					} elseif ( $attribute->has_child_token( WP_MySQL_Lexer::DEFAULT_SYMBOL ) ) {
						if ( $attribute->get_first_descendant_node( 'exprWithParentheses' ) ) {
							return null;
						}
						$constant = null === $attribute->get_first_descendant_node( 'nullLiteral' );
					}
				}
				if ( ! $constant && ! $not_null ) {
					return null;
				}
			}
			return $sql;
		};

		if ( null === $own && $primary ) {
			$names = array_keys( $primary );
			$stays = ! $missing && count( $primary ) === count( $old_key ) && count( $primary ) === count( array_filter( array_map( $same, $primary ) ) )
				&& ! array_diff( array_map( 'strtolower', array_column( $primary, 'old' ) ), $old_key );
			$parts = $stays ? null : $values( $names, true );
			if ( null !== $parts ) {
				$this->pf_require_primary_rows( $table, $parts );
			}
		}

		$check = array(); // (name, lower case columns after the statement, true when it is a key that stays as it is)
		$taken = array();
		foreach ( $keys as $lower => list( $key, $old, $unique ) ) {
			if ( in_array( $lower, $dropped, true ) ) {
				continue;
			}
			$taken[ $lower ] = true; // a new key takes no name that is there
			if ( ! $unique || in_array( null, $old, true ) ) {
				continue; // no unique key, or an expression
			}
			$names = array();
			foreach ( $old as $column ) {
				if ( isset( $moved[ $column ] ) ) {
					$names[] = $moved[ $column ];
				}
			}
			if ( $names ) {
				$stays = count( $names ) === count( $old );
				foreach ( $names as $column ) {
					$stays = $stays && $same( $after[ $column ] );
				}
				$check[] = array( $key, $names, $stays );
			}
		}
		foreach ( $defined as $lower => $definition ) {
			$unique = WP_SQLite_Information_Schema_Builder::pf_is_serial( $definition );
			foreach ( $definition->get_descendant_nodes( 'columnAttribute' ) as $attribute ) {
				$unique = $unique || $attribute->has_child_token( WP_MySQL_Lexer::UNIQUE_SYMBOL );
			}
			if ( $unique ) {
				$added[] = array( null, array( $lower ) );
			}
		}
		foreach ( $added as list( $key, $names ) ) {
			if ( ! $names || ( null !== $key && isset( $taken[ strtolower( $key ) ] ) ) ) {
				continue; // the catalog answers 1061
			}
			if ( null === $key ) { // as the catalog: the first column, then _2, _3
				$key = $names[0];
				for ( $n = 2; isset( $taken[ strtolower( $key ) ] ); $n++ ) {
					$key = $names[0] . '_' . $n;
				}
			}
			$taken[ strtolower( $key ) ] = true;
			$check[]                     = array( $key, $names, false );
		}

		$indexes = null;
		foreach ( $check as list( $key, $names, $stays ) ) {
			if ( $stays ) {
				// A change that failed before this patch can have left a key with no index.
				$indexes = $indexes ?? $this->execute_sqlite_query( 'SELECT lower(name) FROM pragma_index_list(?) WHERE "unique" = 1', array( $table ) )->fetchAll( PDO::FETCH_COLUMN );
				if ( in_array( strtolower( $this->get_sqlite_index_name( $table, $key ) ), $indexes, true ) ) {
					continue;
				}
			}
			$parts = $values( $names, false );
			if ( null !== $parts ) {
				$this->pf_require_primary_rows( $table, $parts, '', $key );
			}
		}
	}

"""

REBUILD_DOC = "\t/**\n\t * Recreate an existing table using data in the information schema.\n"
REAL = "\t\t\t$pf_real  = "
KEEP = "\t\t\t$this->pf_keep( array( $table_name ) );\n\t\t\t$this->information_schema_builder->record_alter_table( $node );\n"
INDEX = "\t\t$this->pf_keep( array( $table_name ) );\n\t\t$this->information_schema_builder->record_create_index( $node );\n"

with io.open(engine, encoding="utf-8") as f:
    text = f.read()
if MARK in text:
    sys.exit(0)
for old, new in [
    (REBUILD_DOC, HELPERS + REBUILD_DOC),
    (REAL, "\t\t\t$this->pf_after = null; " + MARK + "\n" + REAL),
    (KEEP, "\t\t\t$this->pf_require_alter_keys( $table_is_temporary, $table_name, $column_names, $pf_key, $pf_parts, $pf_real, $node );\n" + KEEP),
    (INDEX, "\t\t$this->pf_require_index_rows( $table_name, $create_index ); " + MARK + "\n" + INDEX),
]:
    if text.count(old) != 1:
        sys.exit("patch-unique-keys.py: expected one match for: " + old)
    text = text.replace(old, new)
with io.open(engine, "w", encoding="utf-8") as f:
    f.write(text)
