# Build-time patch of the pinned SQLite driver (pagefeather#5300): a column that becomes NOT NULL on a table with rows,
# and a change of type that some row cannot take.
#
# The rebuild copies only the columns that were there, so ADD COLUMN ... NOT NULL with no DEFAULT failed in the copy.
# MySQL writes the implicit default of the type there, and in non-strict mode also in place of a NULL that MODIFY or
# CHANGE makes NOT NULL. A value that an INTEGER or REAL column cannot hold failed in the copy too. The copy comes
# after the first write, and without one list for the whole rebuild (D1, Bunny Database, Deno) the table stayed half
# changed. This patch answers both before the first write.
#
# It runs after patch-orphan-check.py, whose check must see the values that the rebuild writes. It stops the build when
# a text it expects is not there. A new driver ref then needs a look here.
# after: orphan-check
import io
import os
import sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()

METHODS = r"""	/** @var array pagefeather#5300: lower case new name of a column => the SQL that the rebuild writes for no value. */
	private $pf_fill = array();

	/** @var array pagefeather#5300: lower case new name of a column => the rebuild writes its zero as 0. */
	private $pf_whole = array();

	/**
	 * pagefeather#5300: before the first write, MySQL's error for a NOT NULL or a new type that the rows cannot take, and
	 * else the value that the rebuild writes where a row has none for a NOT NULL column.
	 *
	 * @param string         $table      The table.
	 * @param WP_Parser_Node $node       The ALTER TABLE.
	 * @param array          $column_map Lower case name of each column that stays => its name after the statement.
	 */
	private function pf_require_not_null( string $table, WP_Parser_Node $node, array $column_map ): void {
		$this->pf_fill  = array();
		$this->pf_whole = array();
		$name_of        = function ( $item ) {
			return $this->unquote_sqlite_identifier( $this->translate( $item ) );
		};
		$primary       = array(); // lower case names of the columns of a primary key that the statement adds
		foreach ( $node->get_descendant_nodes( 'tableConstraintDef' ) as $def ) {
			if ( $def->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) ) {
				foreach ( $def->get_descendant_nodes( 'keyPart' ) as $part ) {
					$primary[ strtolower( $name_of( $part->get_first_child_node( 'identifier' ) ) ) ] = true;
				}
			}
		}
		$before = array(); // lower case new name => the name that the column has now
		foreach ( $column_map as $old_name => $new_name ) {
			$before[ strtolower( $new_name ) ] = $old_name;
		}
		$unique = array(); // lower case new names of the columns of a unique key, one that is there or one that is added
		foreach ( $this->execute_sqlite_query( 'SELECT lower(i.name) FROM pragma_index_list(?) AS l, pragma_index_info(l.name) AS i WHERE l."unique" = 1', array( $table ) )->fetchAll( PDO::FETCH_COLUMN ) as $indexed ) {
			foreach ( $before as $lower => $old_name ) {
				if ( strtolower( $old_name ) === $indexed ) {
					$unique[ $lower ] = true;
				}
			}
		}
		foreach ( $node->get_descendant_nodes( 'tableConstraintDef' ) as $def ) {
			if ( $def->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) ) {
				foreach ( $def->get_descendant_nodes( 'keyPart' ) as $part ) {
					$unique[ strtolower( $name_of( $part->get_first_child_node( 'identifier' ) ) ) ] = true;
				}
			}
		}
		$numbered = array(); // lower case names of the columns that the statement makes AUTO_INCREMENT
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			foreach ( $this->pf_column_definitions( $action ) as list( $item, $definition ) ) {
				if ( $definition->get_first_descendant_token( WP_MySQL_Lexer::AUTO_INCREMENT_SYMBOL ) || $definition->get_first_descendant_token( WP_MySQL_Lexer::SERIAL_SYMBOL ) ) {
					$numbered[ strtolower( $name_of( $item ) ) ] = true;
				}
			}
		}
		$strict   = $this->is_sql_mode_active( 'STRICT_TRANS_TABLES' ) || $this->is_sql_mode_active( 'STRICT_ALL_TABLES' );
		$source   = $this->quote_sqlite_identifier( $table );
		$nullable = array(); // lower case name of each column that the table has => whether it takes NULL
		foreach ( $this->execute_sqlite_query( 'SELECT lower(name), "notnull" FROM pragma_table_info(?)', array( $table ) )->fetchAll( PDO::FETCH_NUM ) as list( $name, $not_null ) ) {
			$nullable[ $name ] = ! $not_null;
		}
		$types = null; // lower case name => data type, from the catalog
		// A column that a new primary key makes NOT NULL with no new definition: a NULL there stops the statement, as a
		// NULL in a column of the key that is there does (pagefeather#5263). Rows must not get one value in a key.
		foreach ( array_keys( $primary ) as $lower ) {
			$old = $before[ $lower ] ?? null;
			// SQLite numbers the rows of a primary key of one AUTO_INCREMENT column, as MySQL does.
			if ( null === $old || empty( $nullable[ strtolower( $old ) ] ) || ( isset( $numbered[ $lower ] ) && 1 === count( $primary ) ) ) {
				continue;
			}
			$value = $this->quote_sqlite_identifier( $old );
			if ( false !== $this->execute_sqlite_query( "SELECT 1 FROM $source WHERE $value IS NULL LIMIT 1" )->fetchColumn() ) {
				throw $this->pf_alter_error( '22004', 1138, 'Invalid use of NULL value' );
			}
		}
		$keyed = array(); // lower case names of the new columns in a new primary key => whether the rows get one value
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$adds = WP_MySQL_Lexer::ADD_SYMBOL === $action->get_first_child_token()->id;
			foreach ( $this->pf_column_definitions( $action ) as list( $item, $definition ) ) {
				$name  = $name_of( $item );
				$lower = strtolower( $name );
				$old   = $before[ $lower ] ?? null;
				$field = $definition->get_first_child_node( 'fieldDefinition' ) ?? $definition;
				// A generated column and AUTO_INCREMENT make their own values. ADD of a name that is there fails by itself.
				if ( ( $adds && null !== $old ) || $field->has_child_token( WP_MySQL_Lexer::AS_SYMBOL )
					|| $definition->get_first_descendant_token( WP_MySQL_Lexer::AUTO_INCREMENT_SYMBOL )
					|| $definition->get_first_descendant_token( WP_MySQL_Lexer::SERIAL_SYMBOL ) ) {
					continue;
				}
				list( $type, $column_type, $not_null ) = $this->information_schema_builder->pf_column_of( $definition );
				if ( null === $old && WP_SQLite_Information_Schema_Builder::pf_has_primary_attribute( $definition ) ) {
					$primary[ $lower ] = true;
				}
				$not_null = $not_null || isset( $primary[ $lower ] );
				$storage  = self::DATA_TYPE_STRING_MAP[ $type ] ?? null;
				$implicit = self::DATA_TYPE_IMPLICIT_DEFAULT_MAP[ $type ] ?? null;
				// A spatial type has no value for no value.
				$spatial = null === $implicit && array_key_exists( $type, self::DATA_TYPE_IMPLICIT_DEFAULT_MAP );
				if ( null === $old ) {
					// A new column. With a DEFAULT, SQLite fills the rows by itself, but not with DEFAULT NULL.
					foreach ( $definition->get_descendant_nodes( 'columnAttribute' ) as $attribute ) {
						if ( $attribute->has_child_token( WP_MySQL_Lexer::DEFAULT_SYMBOL ) ) {
							$literal = $attribute->get_first_child_node( 'signedLiteral' );
							if ( $not_null && $literal && $literal->get_first_descendant_node( 'nullLiteral' )
								&& false !== $this->execute_sqlite_query( "SELECT 1 FROM $source LIMIT 1" )->fetchColumn() ) {
								throw $this->pf_alter_error( '42000', 1067, "Invalid default value for '$name'" );
							}
							continue 2;
						}
					}
					if ( $not_null && $spatial && false !== $this->execute_sqlite_query( "SELECT 1 FROM $source LIMIT 1" )->fetchColumn() ) {
						throw $this->pf_alter_error( '22004', 1138, 'Invalid use of NULL value' );
					}
					if ( ! $not_null || null === $implicit ) {
						continue;
					}
					if ( isset( $primary[ $lower ] ) ) {
						$keyed[ $lower ] = $implicit;
					}
					// The first member, quoted in the column type as SQL quotes it.
					if ( 'enum' === $type && preg_match( "/^enum\\(('(?:[^']|'')*')/", $column_type, $member ) ) {
						$this->pf_fill[ $lower ] = $member[1];
						continue;
					}
					if ( ( 'date' === $type || 'datetime' === $type ) && $strict && $this->is_sql_mode_active( 'NO_ZERO_DATE' )
						&& false !== $this->execute_sqlite_query( "SELECT 1 FROM $source LIMIT 1" )->fetchColumn() ) {
						throw $this->pf_alter_error( '22007', 1292, "Incorrect $type value: '$implicit' for column '$name'" );
					}
				} else {
					if ( ! isset( $nullable[ strtolower( $old ) ] ) ) {
						continue;
					}
					$value = $this->quote_sqlite_identifier( $old );
					if ( $definition->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || WP_SQLite_Information_Schema_Builder::pf_has_primary_attribute( $definition ) ) {
						$unique[ $lower ] = true;
					}
					// In a unique key, one value in place of each NULL would make rows that are equal.
					if ( $not_null && $nullable[ strtolower( $old ) ] && ( $strict || $spatial || isset( $unique[ $lower ] ) )
						&& false !== $this->execute_sqlite_query( "SELECT 1 FROM $source WHERE $value IS NULL LIMIT 1" )->fetchColumn() ) {
						throw $this->pf_alter_error( '22004', 1138, 'Invalid use of NULL value' );
					}
					if ( 'INTEGER' === $storage || 'REAL' === $storage ) {
						if ( null === $types ) {
							$types = array();
							$rows  = $this->execute_sqlite_query(
								'SELECT lower(column_name), lower(data_type) FROM '
									. $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $this->information_schema_builder->temporary_table_exists( $table ), 'columns' ) )
									. ' WHERE table_schema = ? AND table_name = ? COLLATE NOCASE',
								array( WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME, $table )
							)->fetchAll( PDO::FETCH_NUM );
							foreach ( $rows as list( $column, $of ) ) {
								$types[ $column ] = self::DATA_TYPE_STRING_MAP[ $of ] ?? null;
							}
						}
						$had = $types[ strtolower( $old ) ] ?? null;
						// An INTEGER fits in both, and a REAL in REAL.
						if ( 'INTEGER' !== $had && $had !== $storage ) {
							$this->pf_require_numbers( $source, $value, $storage, $name, $strict );
							// SQLite 3.55 does not take a negative zero into an INTEGER column, and 3.54 writes 0.
							if ( 'INTEGER' === $storage ) {
								$this->pf_whole[ $lower ] = true;
							}
						}
					}
					if ( ! $not_null || null === $implicit ) {
						continue;
					}
					// As MySQL, which writes the time of the statement in place of a NULL of a timestamp.
					if ( 'timestamp' === $type ) {
						$this->pf_fill[ $lower ] = 'CURRENT_TIMESTAMP';
						continue;
					}
				}
				// For a column that is there, the check above refused every NULL in a strict mode and in a unique key.
				// With no fill, a NULL that came after the check fails the copy.
				if ( null !== $old && ( $strict || isset( $unique[ $lower ] ) ) ) {
					continue;
				}
				if ( 'INTEGER' === $storage || 'REAL' === $storage ) {
					$this->pf_fill[ $lower ] = $implicit;
				} else {
					$literal                 = "'" . str_replace( "'", "''", $implicit ) . "'";
					$this->pf_fill[ $lower ] = 'BLOB' === $storage ? "CAST($literal AS BLOB)" : $literal;
				}
			}
		}
		// A primary key of new columns only, on a table that has none: every row gets the same key.
		if ( $keyed && count( $keyed ) === count( $primary ) && ! $this->execute_sqlite_query( 'SELECT 1 FROM pragma_table_info(?) WHERE pk > 0', array( $table ) )->fetchColumn()
			&& false !== $this->execute_sqlite_query( "SELECT 1 FROM $source LIMIT 1 OFFSET 1" )->fetchColumn() ) {
			throw $this->pf_alter_error( '23000', 1062, "Duplicate entry '" . implode( '-', $keyed ) . "' for key 'PRIMARY'" );
		}
	}

	/**
	 * pagefeather#5300: error 1366 or 1235 when a value of the column is not one that the new number column holds. SQLite
	 * takes a text that is a number as a whole, and for INTEGER only a whole number in its range.
	 */
	private function pf_require_numbers( string $source, string $value, string $storage, string $name, bool $strict ): void {
		$number = "CAST($value AS NUMERIC)";
		$bad    = "typeof($value) = 'blob' OR NOT ($number = $value)";
		if ( 'INTEGER' === $storage ) {
			// CAST keeps a number below the range of INTEGER at its lowest value, so the last test is needed too.
			$bad .= " OR CAST($number AS INTEGER) <> $number OR (typeof($number) = 'real' AND $number <= -9223372036854775808.0)";
		}
		// 1: a text that is no number. MySQL refuses it in strict mode too.
		$text = $this->execute_sqlite_query(
			"SELECT max(CASE WHEN typeof($value) = 'text' AND NOT ($number = $value) THEN 1 ELSE 0 END) FROM $source WHERE $value IS NOT NULL AND ($bad)"
		)->fetchColumn();
		if ( null === $text || false === $text ) {
			return;
		}
		$kind = 'INTEGER' === $storage ? 'integer' : 'double';
		if ( $strict && $text ) {
			throw $this->pf_alter_error( 'HY000', 1366, "Incorrect $kind value for column '$name'" );
		}
		throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'the change of column '$name': a row has a value that is not a " . ( 'INTEGER' === $storage ? 'whole number' : 'number' ) . "'" );
	}

"""


def once(old, new):
    global s
    if s.count(old) != 1:
        sys.exit("patch-not-null: not there once: " + old.strip())
    s = s.replace(old, new)


AT = "\t/**\n\t * Recreate an existing table using data in the information schema.\n"
once(AT, METHODS + AT)
# Before the foreign key check, which reads the values that the rebuild writes.
ORPHAN = "\t\t\t$this->pf_require_parents( $table_name, $node, $column_map ); // pagefeather#5246\n"
once(ORPHAN, "\t\t\t$this->pf_require_not_null( $table_name, $node, $column_map ); // pagefeather#5300\n" + ORPHAN)
once("\t\t\t\treturn 'NULL';\n\t\t\t}\n\t\t\treturn $this->format_sqlite_column_default(\n",
     "\t\t\t\treturn $this->pf_fill[ strtolower( $column ) ] ?? 'NULL'; // pagefeather#5300\n\t\t\t}\n\t\t\treturn $this->format_sqlite_column_default(\n")
once('$raw[]     = "$source AS pf_r$i, "',
     '$filled_in = null === $old ? null : ( $this->pf_fill[ $lower ] ?? null ); // pagefeather#5300\n'
     '\t\t\t\t$raw[]     = ( null === $filled_in || ! $mine ? $source : "coalesce($source, $filled_in)" ) . " AS pf_r$i, "')

# Only a rebuild that comes with a column map is the ALTER TABLE that pf_require_not_null() read.
MAP = "\t\tif ( null === $column_map ) {\n\t\t\t$column_names = array_keys( $column_types );\n"
once(MAP, "\t\t$pf_fill  = null === $column_map ? array() : $this->pf_fill; // pagefeather#5300\n"
     "\t\t$pf_whole = null === $column_map ? array() : $this->pf_whole;\n" + MAP)

# The copy: the value for no value, in a column that was there and in a new one.
INSERT = "\t\t// 3. Copy data from the original table to the new table.\n"
once(INSERT, INSERT + """		// pagefeather#5300: the value for no value, and the columns that the copy fills.
		$pf_into = array_values( $column_map );
		foreach ( $pf_into as $pf_at => $pf_new ) {
			$pf_lower = strtolower( $pf_new );
			if ( isset( $pf_whole[ $pf_lower ] ) ) {
				// Only a zero is rewritten. A value that came after the check still fails the copy.
				$pf_from                = $select_list[ $pf_at ];
				$select_list[ $pf_at ] = "CASE WHEN typeof($pf_from) <> 'blob' AND CAST($pf_from AS NUMERIC) = $pf_from AND CAST($pf_from AS NUMERIC) = 0 THEN 0 ELSE $pf_from END";
			}
			if ( isset( $pf_fill[ $pf_lower ] ) ) {
				$select_list[ $pf_at ] = "coalesce({$select_list[ $pf_at ]}, {$pf_fill[ $pf_lower ]})";
				unset( $pf_fill[ $pf_lower ] );
			}
		}
		foreach ( $pf_fill as $pf_new => $pf_value ) {
			$pf_into[]     = (string) $pf_new;
			$select_list[] = $pf_value;
		}
""")
once("array_map( array( $this, 'quote_sqlite_identifier' ), $column_map )\n",
     "array_map( array( $this, 'quote_sqlite_identifier' ), $pf_into )\n")
io.open(eng, "w", encoding="utf-8").write(s)

builder = os.path.join(os.path.dirname(eng), "class-wp-sqlite-information-schema-builder.php")
s = io.open(builder, encoding="utf-8").read()
START = "\t/**\n\t * Extract column default value from the \"columnDefinition\" or \"fieldDefinition\" AST node.\n"
once(START, """\t/** pagefeather#5300: the data type, the column type and whether the record of a column definition says NOT NULL. */
\tpublic function pf_column_of( WP_Parser_Node $node ): array {
\t\tlist( $data_type, $column_type ) = $this->get_column_data_types( $node );
\t\treturn array( $data_type, $column_type, 'NO' === $this->get_column_nullable( $node ) );
\t}

""" + START)
io.open(builder, "w", encoding="utf-8").write(s)
print("not null patch applied")
