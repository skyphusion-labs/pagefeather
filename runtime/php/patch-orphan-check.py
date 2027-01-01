# Build-time patch of the pinned SQLite driver (pagefeather#5246): a foreign key over a row that has no parent.
#
# Without one list for the whole rebuild (D1, Bunny Database, Deno), the driver turns foreign keys off, copies the
# table and sends PRAGMA foreign_key_check, but does not read its rows. So ALTER TABLE ... ADD FOREIGN KEY answered ok
# and left the key broken. This patch looks for a row with no parent before the first write and answers MySQL's error
# 1452. With foreign_key_checks = 0 nothing is checked, as in MySQL. A MODIFY that changes the value of a column of a
# key that is there is not checked yet.
#
# It stops the build when a text it expects is not there. A new driver ref then needs a look here.
import io
import sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()

METHODS = r"""	/**
	 * pagefeather#5246: error 1452 before the first write, when a row has no parent for a foreign key that the ALTER
	 * TABLE adds.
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
		$keys     = array(); // [ name, child columns, parent table, parent columns ]
		$defaults = array(); // lower case name of a column that the statement gives a definition => its DEFAULT, as SQL
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			foreach ( $this->pf_column_definitions( $action ) as list( $item, $definition ) ) {
				$default = 'NULL';
				foreach ( $definition->get_descendant_nodes( 'columnAttribute' ) as $attribute ) {
					if ( $attribute->has_child_token( WP_MySQL_Lexer::DEFAULT_SYMBOL ) && $attribute->get_first_child_node() ) {
						$default = $this->translate( $attribute->get_first_child_node() );
					}
				}
				$defaults[ strtolower( $name_of( $item ) ) ] = $default;
			}
			if ( WP_MySQL_Lexer::ADD_SYMBOL !== $action->get_first_child_token()->id ) {
				continue;
			}
			foreach ( $action->get_descendant_nodes( 'tableConstraintDef' ) as $def ) {
				$reference = $def->get_first_descendant_node( 'references' );
				if ( ! $reference ) {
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
				$keys[]     = array( $constraint ? $constraint->get_first_descendant_node( 'identifier' ) : null, $from, $name_of( end( $names ) ), $to );
			}
		}
		$before = array(); // lower case new name => the name that the column has now
		foreach ( $column_map as $old_name => $new_name ) {
			$before[ strtolower( $new_name ) ] = $old_name;
		}
		foreach ( $keys as list( $constraint, $from, $parent, $to ) ) {
			if ( count( $from ) !== count( $to ) || ! $from ) {
				continue;
			}
			$self = 0 === strcasecmp( $parent, $table );
			$has  = array();
			$same = array();
			foreach ( $from as $i => $column ) {
				$lower = strtolower( $column );
				// A new column has its DEFAULT in every row.
				$value = isset( $before[ $lower ] ) ? 'c.' . $this->quote_sqlite_identifier( $before[ $lower ] ) : ( $defaults[ $lower ] ?? 'NULL' );
				$key   = $self ? ( $before[ strtolower( $to[ $i ] ) ] ?? null ) : $to[ $i ];
				if ( null === $key ) {
					continue 2;
				}
				$has[] = "$value IS NOT NULL";
				// The + leaves the comparison to the type and collation of the parent column, as SQLite checks a key.
				$same[] = 'p.' . $this->quote_sqlite_identifier( $key ) . " = +($value)";
			}
			// main. is the real table: a temporary table of the same name hides it, and a key never points to that one.
			$child  = 'main.' . $this->quote_sqlite_identifier( $table );
			$target = 'main.' . $this->quote_sqlite_identifier( $self ? $table : $parent );
			$sql    = "SELECT 1 FROM $child AS c WHERE " . implode( ' AND ', $has )
				. " AND NOT EXISTS (SELECT 1 FROM $target AS p WHERE " . implode( ' AND ', $same ) . ') LIMIT 1';
			try {
				$orphan = false !== $this->execute_sqlite_query( $sql )->fetchColumn();
			} catch ( PDOException $e ) {
				// A table or column that is not there: the statement answers for it as before.
				if ( preg_match( '/no such (table|column)/', $e->getMessage() ) ) {
					continue;
				}
				throw $e;
			}
			if ( $orphan ) {
				$named   = $constraint ? ', CONSTRAINT ' . $name_of( $constraint ) : '';
				$message = "Cannot add or update a child row: a foreign key constraint fails ($table$named)";
				throw $this->new_driver_exception( "SQLSTATE[23000]: Integrity constraint violation: 1452 $message", '23000', null, array( '23000', 1452, $message ) );
			}
		}
	}

"""


def once(old, new):
    global s
    if s.count(old) != 1:
        sys.exit("patch-orphan-check: not there once: " + old.strip())
    s = s.replace(old, new)


VALIDATE = "\t\t\t$this->validate_foreign_key_references( $node );\n"
once(VALIDATE, VALIDATE + "\t\t\t$this->pf_require_parents( $table_name, $node, $column_map ); // pagefeather#5246\n")
AT = "\t/**\n\t * Recreate an existing table using data in the information schema.\n"
once(AT, METHODS + AT)
io.open(eng, "w", encoding="utf-8").write(s)
print("orphan check patch applied")
