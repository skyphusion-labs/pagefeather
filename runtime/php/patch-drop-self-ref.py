#!/usr/bin/env python3
# pagefeather#5189: DROP TABLE of a table whose rows its own foreign key points at. See patch() for the anchors.
#
# SQLite deletes the rows before it drops a table, and a RESTRICT key of the table on itself then refuses the drop.
# MySQL drops the table. The driver writes NO ACTION as RESTRICT, so this is every such key without CASCADE. The patch
# first empties the key columns (or points each row at itself where they are NOT NULL), in the same list as the DROP.
# It also drops the children before the parents when one statement names both, as MySQL accepts any order.
#
# It does neither when a table that the statement does not name has a key on a dropped table: the DROP can then fail,
# and on a database with no transaction the rows would stay changed.
#
# It stops the build when an anchor does not match.
import sys

START = "\t\t$this->pf_keep( $pf_names );\n"
ORDER = "\t\t\t$queries[] = 'DROP ' . implode( ' ', $parts );\n"
SEND = "\t\t$this->pf_list_begin();\n\t\tforeach ( $queries as $query ) {\n\t\t\t$this->pf_write( $query );\n\t\t}\n"
END = "\tprivate function execute_drop_table_statement( WP_Parser_Node $node ): void {\n"

METHOD = """\t/**
	 * pagefeather#5189: what a DROP TABLE needs first, read before the catalog rows go.
	 *
	 * @param  string[] $names The tables of the statement.
	 * @return array           The statements to run before the DROP, and each name with its place in the drop order.
	 */
	private function pf_before_drop( array $names ): array {
		$dropped = array();
		foreach ( $names as $name ) {
			if ( ! $this->information_schema_builder->temporary_table_exists( $name ) ) {
				$dropped[ strtolower( $name ) ] = $name;
			}
		}
		if ( ! $dropped ) {
			return array( array(), array() );
		}

		$schema = WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME;
		$keys   = $this->execute_sqlite_query(
			sprintf(
				'SELECT table_name, constraint_name, column_name, referenced_table_name, referenced_column_name FROM %s WHERE table_schema = ? AND referenced_table_name IS NOT NULL ORDER BY ordinal_position',
				$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'key_column_usage' ) )
			),
			array( $schema )
		)->fetchAll( PDO::FETCH_NUM );

		$parents = array();
		$own     = array();
		foreach ( $keys as list( $table, $constraint, $column, $parent, $target ) ) {
			$child = strtolower( $table );
			$to    = strtolower( $parent );
			if ( ! isset( $dropped[ $to ] ) ) {
				continue;
			}
			if ( ! isset( $dropped[ $child ] ) ) {
				return array( array(), array() );
			}
			if ( $child === $to ) {
				$own[ $child ][ $constraint ][ $column ] = $target;
			} else {
				$parents[ $child ][ $to ] = true;
			}
		}

		$before = array();
		foreach ( $own as $table => $constraints ) {
			foreach ( $constraints as $constraint => $columns ) {
				$rule = $this->execute_sqlite_query(
					sprintf(
						'SELECT delete_rule FROM %s WHERE constraint_schema = ? AND constraint_name = ?',
						$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'referential_constraints' ) )
					),
					array( $schema, $constraint )
				)->fetchColumn();
				if ( 'CASCADE' === $rule ) {
					continue;
				}
				$not_null = (int) $this->execute_sqlite_query(
					sprintf(
						'SELECT COUNT(*) FROM %s WHERE table_schema = ? AND table_name = ? AND is_nullable = \\'NO\\' AND column_name IN (%s)',
						$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'columns' ) ),
						implode( ', ', array_fill( 0, count( $columns ), '?' ) )
					),
					array_merge( array( $schema, $dropped[ $table ] ), array_keys( $columns ) )
				)->fetchColumn();
				$set      = array();
				foreach ( $columns as $column => $target ) {
					$set[] = $this->quote_sqlite_identifier( $column ) . ' = ' . ( $not_null ? $this->quote_sqlite_identifier( $target ) : 'NULL' );
				}
				$before[] = 'UPDATE ' . $this->quote_sqlite_identifier( $dropped[ $table ] ) . ' SET ' . implode( ', ', $set );
			}
		}

		// Children first. A circle of keys between two tables keeps the order it came in.
		$order = array();
		$left  = array_keys( $dropped );
		while ( $left ) {
			$free = array_filter(
				$left,
				function ( $table ) use ( $left, $parents ) {
					foreach ( $left as $other ) {
						if ( isset( $parents[ $other ][ $table ] ) ) {
							return false;
						}
					}
					return true;
				}
			);
			$free  = $free ? $free : $left;
			$order = array_merge( $order, array_values( $free ) );
			$left  = array_values( array_diff( $left, $free ) );
		}
		return array( $before, array_flip( $order ) );
	}

"""


def patch(source):
    edits = [
        (START, START + "\t\tlist( $pf_before, $pf_order ) = $this->pf_before_drop( $pf_names ); // pagefeather#5189\n"),
        (ORDER, "\t\t\t$pf_name = strtolower( $this->unquote_sqlite_identifier( $this->translate( $table_ref ) ) );\n\t\t\t$queries[ $pf_order[ $pf_name ] ?? count( $pf_order ) + count( $queries ) ] = 'DROP ' . implode( ' ', $parts );\n"),
        (SEND, "\t\tksort( $queries );\n" + SEND.replace("foreach ( $queries as", "foreach ( array_merge( $pf_before, $queries ) as")),
        (END, END),
    ]
    at = source.rfind("\t/**\n", 0, source.find(END))
    for old, new in edits:
        if source.count(old) != 1:
            sys.exit("patch-drop-self-ref: anchor not found once: " + old.strip().splitlines()[0])
        source = source.replace(old, new)
    return source[:at] + METHOD + source[at:]


if __name__ == "__main__":
    path = sys.argv[1]
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    text = patch(text)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
