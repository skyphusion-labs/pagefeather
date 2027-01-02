#!/usr/bin/env python3
# pagefeather#5188: ALTER TABLE ... RENAME [TO], RENAME TABLE and RENAME INDEX. See patch() for the anchors.
#
# The pinned driver answers ok to both ALTER forms and changes nothing, and refuses RENAME TABLE. SQLite renames a table
# itself (the keys of its children follow), so no row is copied: the catalog is renamed, and the indexes are made again,
# because their SQLite names start with the table name. Every pair of a statement is checked before the first change.
#
# It stops the build when an anchor does not match.
import os
import sys

DROP_CASE = "\t\t\tcase 'dropStatement':\n"
ALTER = "\t\t// Track column renames and removals.\n"
CONVERT = "\t\t\tcase 'foreign-key-does-not-exist': // pagefeather#5182\n"
BEFORE = "\t/**\n\t * Apply the AUTO_INCREMENT table option from a CREATE TABLE or ALTER TABLE\n"
ALTER_COLUMN = "\t\t\t// ALTER [COLUMN]\n"
BUILDER_BEFORE = "\t/** The foreign key rows of one table that no FOREIGN KEY row of it names. pagefeather#5181 */\n"

DISPATCH = """\t\t\tcase 'renameTableStatement': // pagefeather#5188
\t\t\t\t$pf_pairs = array();
\t\t\t\tforeach ( $node->get_child_nodes( 'renamePair' ) as $pf_pair ) {
\t\t\t\t\t$pf_pairs[] = array(
\t\t\t\t\t\t$this->pf_rename_name( $pf_pair->get_first_child_node( 'tableRef' ) ),
\t\t\t\t\t\t$this->pf_rename_name( $pf_pair->get_first_child_node( 'tableName' ) ),
\t\t\t\t\t);
\t\t\t\t}
\t\t\t\t$this->pf_rename_tables( $pf_pairs, false, false );
\t\t\t\tbreak;
"""

IN_ALTER = """\t\t// pagefeather#5188: a new name for the table. It must be the only change, so that nothing is left half done.
\t\t$pf_actions = $node->get_descendant_nodes( 'alterListItem' );
\t\tforeach ( $pf_actions as $pf_action ) {
\t\t\t$pf_to = $pf_action->get_first_child_node( 'tableName' );
\t\t\tif ( null === $pf_to || WP_MySQL_Lexer::RENAME_SYMBOL !== $pf_action->get_first_child_token()->id ) {
\t\t\t\tcontinue;
\t\t\t}
\t\t\tif ( count( $pf_actions ) > 1 ) {
\t\t\t\tthrow $this->new_not_supported_exception( 'RENAME of a table with another change in one ALTER TABLE' );
\t\t\t}
\t\t\t$pf_to = $this->pf_rename_name( $pf_to );
\t\t\t$this->pf_rename_tables( array( array( $table_name, $pf_to ) ), $table_is_temporary, true );
\t\t\t$this->apply_auto_increment_table_option( $table_is_temporary, $pf_to, $node );
\t\t\treturn;
\t\t}
\t\t// New index names need no copy of the rows, so a table that other tables point at takes them on every database.
\t\t$pf_renames = 0;
\t\tforeach ( $pf_actions as $pf_action ) {
\t\t\t$pf_renames += (int) ( $pf_action->has_child_node( 'keyOrIndex' ) && WP_MySQL_Lexer::RENAME_SYMBOL === $pf_action->get_first_child_token()->id );
\t\t}
\t\t$pf_indexes_only = $pf_renames > 0 && count( $pf_actions ) === $pf_renames;
\t\t// Without the list nothing takes a statement back, so another change must not stand beside a new index name.
\t\tif ( $pf_renames && ! $pf_indexes_only && ! $this->pf_takes_list() ) {
\t\t\t$pf_message = "This version of MySQL doesn't yet support 'RENAME INDEX with another change in one ALTER TABLE; use two statements'";
\t\t\tthrow $this->new_driver_exception( "SQLSTATE[42000]: Syntax error or access violation: 1235 $pf_message", '42000', null, array( '42000', 1235, $pf_message ) );
\t\t}
\t\tif ( $pf_indexes_only ) {
\t\t\t$this->pf_rename_indexes( $table_is_temporary, $table_name, $node );
\t\t\t$this->apply_auto_increment_table_option( $table_is_temporary, $table_name, $node );
\t\t\treturn;
\t\t}

"""

ERRORS = """\t\t\tcase 'pf-duplicate-constraint': // pagefeather#5188
\t\t\t\t$pf_check       = 'CHECK' === $e->get_data()['type'];
\t\t\t\t$pf_code        = $pf_check ? 3822 : 1826;
\t\t\t\t$driver_message = sprintf( $pf_check ? "Duplicate check constraint name '%s'." : "Duplicate foreign key constraint name '%s'", $e->get_data()['name'] );
\t\t\t\treturn $this->new_driver_exception(
\t\t\t\t\t"SQLSTATE[HY000]: General error: $pf_code " . $driver_message,
\t\t\t\t\t'HY000',
\t\t\t\t\tnull,
\t\t\t\t\tarray( 'HY000', $pf_code, $driver_message )
\t\t\t\t);
\t\t\tcase 'pf-cant-drop': // pagefeather#5188
\t\t\t\t$driver_message = sprintf( "Can't DROP '%s'; check that column/key exists", $e->get_data()['name'] );
\t\t\t\treturn $this->new_driver_exception(
\t\t\t\t\t'SQLSTATE[42000]: Syntax error or access violation: 1091 ' . $driver_message,
\t\t\t\t\t'42000',
\t\t\t\t\tnull,
\t\t\t\t\tarray( '42000', 1091, $driver_message )
\t\t\t\t);
\t\t\tcase 'pf-key-does-not-exist': // pagefeather#5188
\t\t\t\t$driver_message = sprintf( "Key '%s' doesn't exist in table '%s'", $e->get_data()['name'], $e->get_data()['table_name'] );
\t\t\t\treturn $this->new_driver_exception(
\t\t\t\t\t'SQLSTATE[42000]: Syntax error or access violation: 1176 ' . $driver_message,
\t\t\t\t\t'42000',
\t\t\t\t\tnull,
\t\t\t\t\tarray( '42000', 1176, $driver_message )
\t\t\t\t);
\t\t\tcase 'pf-wrong-table-name': // pagefeather#5188
\t\t\tcase 'pf-wrong-index-name':
\t\t\t\t$pf_table       = 'pf-wrong-table-name' === $e->get_type();
\t\t\t\t$pf_code        = $pf_table ? 1103 : 1280;
\t\t\t\t$driver_message = sprintf( $pf_table ? "Incorrect table name '%s'" : "Incorrect index name '%s'", $e->get_data()['name'] );
\t\t\t\treturn $this->new_driver_exception(
\t\t\t\t\t"SQLSTATE[42000]: Syntax error or access violation: $pf_code " . $driver_message,
\t\t\t\t\t'42000',
\t\t\t\t\tnull,
\t\t\t\t\tarray( '42000', $pf_code, $driver_message )
\t\t\t\t);
\t\t\tcase 'pf-primary-rename': // pagefeather#5188
\t\t\t\treturn $this->new_not_supported_exception( 'RENAME INDEX of the PRIMARY KEY' );
"""

METHODS = """\t/** pagefeather#5188: the table of a RENAME, which must be in the current database. */
\tprivate function pf_rename_name( WP_Parser_Node $node ): string {
\t\t$parts = $node->get_descendant_nodes( 'identifier' );
\t\t$name  = $this->unquote_sqlite_identifier( $this->translate( end( $parts ) ) );
\t\t$database = $this->get_database_name( $node );
\t\tif ( 'information_schema' === strtolower( $database ) ) {
\t\t\tthrow $this->new_access_denied_to_information_schema_exception();
\t\t}
\t\tif ( 0 !== strcasecmp( $database, $this->main_db_name ) ) {
\t\t\tthrow $this->new_not_supported_exception( 'RENAME in another database' );
\t\t}
\t\t// SQLite refuses its own prefix, and only at the ALTER, after the catalog writes.\n\t\tif ( 0 === strncasecmp( $name, 'sqlite_', 7 ) || 0 === strncasecmp( $name, self::RESERVED_PREFIX, strlen( self::RESERVED_PREFIX ) ) ) {
\t\t\tthrow $this->new_not_supported_exception( 'a table name with the reserved prefix' );
\t\t}
\t\treturn $name;
\t}

\t/** pagefeather#5188: ALTER TABLE with nothing but RENAME INDEX: the indexes that changed are dropped and made again. */
\tprivate function pf_rename_indexes( bool $temporary, string $table, WP_Parser_Node $node ): void {
\t\t$this->pf_keep( array( $table ), $temporary );
\t\t$before = array_slice( $this->get_sqlite_create_table_statement( $temporary, $table ), 1 );
\t\t$this->information_schema_builder->record_alter_table( $node );
\t\t$after = array_slice( $this->get_sqlite_create_table_statement( $temporary, $table ), 1 );
\t\t$in    = $temporary ? 'temp.' : ( $this->information_schema_builder->temporary_table_exists( $table ) ? 'main.' : '' );
\t\t$this->pf_list_begin();
\t\tforeach ( array_diff( $before, $after ) as $query ) {
\t\t\tif ( preg_match( '/^CREATE (?:UNIQUE )?INDEX ((["`])(?:(?!\\2).|\\2\\2)*\\2)/', $query, $match ) ) {
\t\t\t\t$this->pf_write( 'DROP INDEX IF EXISTS ' . $in . $match[1] );
\t\t\t}
\t\t}
\t\tforeach ( array_diff( $after, $before ) as $query ) {
\t\t\t$this->pf_write( '' === $in ? $query : preg_replace( '/^(CREATE (?:UNIQUE )?INDEX )/', '$1' . $in, $query ) );
\t\t}
\t\t$this->pf_list_send( false );
\t}

\t/**
\t * pagefeather#5188: rename tables, one pair after the other, as MySQL reads RENAME TABLE.
\t *
\t * @param array $pairs     The (old name, new name) pairs.
\t * @param bool  $temporary The tables are temporary (ALTER TABLE only: RENAME TABLE does not see them).
\t * @param bool  $alter     ALTER TABLE: the same name again is no error.
\t */
\tprivate function pf_rename_tables( array $pairs, bool $temporary, bool $alter ): void {
\t\t$schema  = WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME;
\t\t$catalog = function ( $part ) use ( $temporary ) {
\t\t\treturn $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, $part ) );
\t\t};

\t\t// 1. Check every pair against the names that the pairs before it leave.
\t\t$tables = array();
\t\tforeach ( $this->execute_sqlite_query( 'SELECT table_name FROM ' . $catalog( 'tables' ) . ' WHERE table_schema = ?', array( $schema ) )->fetchAll( PDO::FETCH_COLUMN ) as $name ) {
\t\t\t$tables[ strtolower( $name ) ] = $name;
\t\t}
\t\t// FOREIGN KEY names and CHECK names are two sets, each unique in the database.
\t\t$constraints = array(); // table => type => lower case name => name
\t\tforeach ( $this->execute_sqlite_query( 'SELECT table_name, constraint_type, constraint_name FROM ' . $catalog( 'table_constraints' ) . " WHERE table_schema = ? AND constraint_type IN ('FOREIGN KEY', 'CHECK')", array( $schema ) )->fetchAll( PDO::FETCH_NUM ) as list( $table, $type, $name ) ) {
\t\t\t$constraints[ strtolower( $table ) ][ $type ][ strtolower( $name ) ] = $name;
\t\t}
\t\t$steps = array();
\t\t$names = array();
\t\tforeach ( $pairs as list( $from, $to ) ) {
\t\t\t$old = strtolower( $from );
\t\t\t$new = strtolower( $to );
\t\t\tif ( ! isset( $tables[ $old ] ) ) {
\t\t\t\tthrow $this->new_table_not_found_exception( sprintf( '%s.%s', $this->db_name, $from ) );
\t\t\t}
\t\t\t$from = $tables[ $old ];
\t\t\t// The names that MySQL refuses: an empty one and one that ends in a space.
\t\t\tif ( '' === $to || ' ' === substr( $to, -1 ) ) {
\t\t\t\tthrow new WP_SQLite_Information_Schema_Exception( 'pf-wrong-table-name', "Incorrect table name '$to'", array( 'name' => $to ) );
\t\t\t}
\t\t\tif ( $alter && $from === $to ) {
\t\t\t\tcontinue;
\t\t\t}
\t\t\tif ( isset( $tables[ $new ] ) && ( $old !== $new || $from === $to ) ) {
\t\t\t\tthrow new WP_SQLite_Information_Schema_Exception( WP_SQLite_Information_Schema_Exception::TYPE_DUPLICATE_TABLE_NAME, "Table '$to' already exists", array( 'table_name' => $to ) );
\t\t\t}
\t\t\t// A generated name (t_ibfk_1, t_chk_1) follows the table, as in MySQL. A name that was given stays.
\t\t\t$renamed = array();
\t\t\t$after   = array();
\t\t\tforeach ( array( 'FOREIGN KEY' => '_ibfk_.+', 'CHECK' => '_chk_[0-9]+' ) as $type => $form ) {
\t\t\t\t$own     = $constraints[ $old ][ $type ] ?? array();
\t\t\t\t$pattern = '/^' . preg_quote( $from, '/' ) . '(' . $form . ')$/is';
\t\t\t\t$stay    = array_filter(
\t\t\t\t\t$own,
\t\t\t\t\tfunction ( $name ) use ( $pattern ) {
\t\t\t\t\t\treturn ! preg_match( $pattern, $name );
\t\t\t\t\t}
\t\t\t\t);
\t\t\t\t$after[ $type ] = $stay;
\t\t\t\tforeach ( $own as $name ) {
\t\t\t\t\tif ( ! preg_match( $pattern, $name, $match ) ) {
\t\t\t\t\t\tcontinue;
\t\t\t\t\t}
\t\t\t\t\t$next  = $to . $match[1];
\t\t\t\t\t$taken = isset( $stay[ strtolower( $next ) ] );
\t\t\t\t\tforeach ( $constraints as $table => $other ) {
\t\t\t\t\t\t$taken = $taken || ( (string) $table !== $old && isset( $other[ $type ][ strtolower( $next ) ] ) );
\t\t\t\t\t}
\t\t\t\t\tif ( $taken ) {
\t\t\t\t\t\tthrow new WP_SQLite_Information_Schema_Exception( 'pf-duplicate-constraint', "Duplicate constraint name '$next'", array( 'name' => $next, 'type' => $type ) );
\t\t\t\t\t}
\t\t\t\t\t$renamed[]                              = array( $type, $name, $next );
\t\t\t\t\t$after[ $type ][ strtolower( $next ) ] = $next;
\t\t\t\t}
\t\t\t}
\t\t\tunset( $constraints[ $old ], $tables[ $old ] );
\t\t\t$constraints[ $new ] = $after;
\t\t\t$tables[ $new ]      = $to;
\t\t\t$steps[]             = array( $from, $to, $renamed );
\t\t\t$names[ $old ]       = $from;
\t\t\t$names[ $new ]       = $names[ $new ] ?? $to;
\t\t}
\t\tif ( ! $steps ) {
\t\t\treturn;
\t\t}

\t\t// 2. The catalog rows of these tables and of the children of their keys are kept until the change is saved.
\t\t$children = $this->execute_sqlite_query(
\t\t\t'SELECT table_name FROM ' . $catalog( 'referential_constraints' ) . ' WHERE constraint_schema = ? AND referenced_table_name IN (' . implode( ', ', array_fill( 0, count( $names ), '?' ) ) . ')',
\t\t\tarray_merge( array( $schema ), array_values( $names ) )
\t\t)->fetchAll( PDO::FETCH_COLUMN );
\t\tforeach ( $children as $child ) {
\t\t\t$names[ strtolower( $child ) ] = $names[ strtolower( $child ) ] ?? $child;
\t\t}
\t\t$this->pf_keep( array_values( $names ), $temporary );
\t\t$this->pf_list_begin();

\t\tforeach ( $steps as list( $from, $to, $renamed ) ) {
\t\t\t$indexes = $this->execute_sqlite_query( 'SELECT DISTINCT index_name FROM ' . $catalog( 'statistics' ) . " WHERE table_schema = ? AND table_name = ? AND index_name != 'PRIMARY'", array( $schema, $from ) )->fetchAll( PDO::FETCH_COLUMN );

\t\t\tforeach ( array( 'tables', 'columns', 'statistics', 'table_constraints', 'key_column_usage' ) as $part ) {
\t\t\t\t$this->execute_sqlite_query( 'UPDATE ' . $catalog( $part ) . ' SET table_name = ? WHERE table_schema = ? AND table_name = ?', array( $to, $schema, $from ) );
\t\t\t}
\t\t\t$this->execute_sqlite_query( 'UPDATE ' . $catalog( 'referential_constraints' ) . ' SET table_name = ? WHERE constraint_schema = ? AND table_name = ?', array( $to, $schema, $from ) );
\t\t\tforeach ( array( 'referential_constraints' => 'constraint_schema', 'key_column_usage' => 'table_schema' ) as $part => $column ) {
\t\t\t\t$this->execute_sqlite_query( 'UPDATE ' . $catalog( $part ) . " SET referenced_table_name = ? WHERE $column = ? AND referenced_table_name = ?", array( $to, $schema, $from ) );
\t\t\t}
\t\t\tforeach ( $renamed as list( $type, $name, $next ) ) {
\t\t\t\t// Only the rows of this table: another one can hold the name as a key of another kind.
\t\t\t\t$mine = ' SET constraint_name = ? WHERE constraint_schema = ? AND table_name = ? AND constraint_name = ?';
\t\t\t\t$this->execute_sqlite_query( 'UPDATE ' . $catalog( 'table_constraints' ) . $mine . ' AND constraint_type = ?', array( $next, $schema, $to, $name, $type ) );
\t\t\t\tif ( 'CHECK' === $type ) { // this catalog names no table, and the CHECK names are unique
\t\t\t\t\t$this->execute_sqlite_query( 'UPDATE ' . $catalog( 'check_constraints' ) . ' SET constraint_name = ? WHERE constraint_schema = ? AND constraint_name = ?', array( $next, $schema, $name ) );
\t\t\t\t\tcontinue;
\t\t\t\t}
\t\t\t\t$this->execute_sqlite_query( 'UPDATE ' . $catalog( 'referential_constraints' ) . $mine, array( $next, $schema, $to, $name ) );
\t\t\t\t$this->execute_sqlite_query( 'UPDATE ' . $catalog( 'key_column_usage' ) . $mine . ' AND referenced_table_name IS NOT NULL', array( $next, $schema, $to, $name ) );
\t\t\t}

\t\t\t// A temporary table of the same name hides the other one from a statement that names no schema.
\t\t\t$in = $temporary ? 'temp.' : ( $this->information_schema_builder->temporary_table_exists( $from ) ? 'main.' : '' );
\t\t\t$renames = array( array( $from, $to ) );
\t\t\tif ( 0 === strcasecmp( $from, $to ) ) { // SQLite takes the two names for one
\t\t\t\t$via     = self::RESERVED_PREFIX . 'tmp_' . uniqid();
\t\t\t\t$renames = array( array( $from, $via ), array( $via, $to ) );
\t\t\t}
\t\t\tforeach ( $renames as $k => list( $old, $new ) ) {
\t\t\t\t$renames[ $k ] = 'ALTER TABLE ' . $in . $this->quote_sqlite_identifier( $old ) . ' RENAME TO ' . $this->quote_sqlite_identifier( $new );
\t\t\t}
\t\t\t$drops = array( 'DROP INDEX IF EXISTS ' . $in . $this->quote_sqlite_identifier( self::RESERVED_PREFIX . $this->get_sqlite_index_name( $from, 'primary' ) ) );
\t\t\tforeach ( $indexes as $index ) {
\t\t\t\t$drops[] = 'DROP INDEX IF EXISTS ' . $in . $this->quote_sqlite_identifier( $this->get_sqlite_index_name( $from, $index ) );
\t\t\t}
\t\t\t// SQLite before 3.55 cannot rename main.x while temp.x exists and main.x has an index, so the indexes go first there.
\t\t\t// In other cases they go after: a database that saves each statement alone keeps its keys when the rename fails.
\t\t\tforeach ( 'main.' === $in ? array_merge( $drops, $renames ) : array_merge( $renames, $drops ) as $query ) {
\t\t\t\t$this->pf_write( $query );
\t\t\t}
\t\t\tforeach ( array_slice( $this->get_sqlite_create_table_statement( $temporary, $to ), 1 ) as $query ) {
\t\t\t\t$this->pf_write( '' === $in ? $query : preg_replace( '/^(CREATE (?:UNIQUE )?INDEX )/', '$1' . $in, $query ) );
\t\t\t}
\t\t}
\t\t$this->pf_list_send( false );
\t}

"""

IN_BUILDER = """\t\t\t// RENAME {INDEX | KEY} (pagefeather#5188): pf_rename_index_begin() and _end() do it.
\t\t\tif ( WP_MySQL_Lexer::RENAME_SYMBOL === $first_token->id && $action->has_child_node( 'keyOrIndex' ) ) {
\t\t\t\tcontinue;
\t\t\t}

"""

LOOP = "\t\tforeach ( $actions as $action ) {\n\t\t\t$first_token = $action->get_first_child_token();\n\n\t\t\t// ADD\n"
LOOP_WITH = "\t\t$pf_renames = $this->pf_rename_index_begin( $table_is_temporary, $table_name, $actions ); // pagefeather#5188\n\n\t\ttry {\n" + LOOP
END = "\t\t\t\t\t$this->record_alter_column_default( $table_is_temporary, $table_name, $name, $action );\n\t\t\t\t}\n\t\t\t}\n\t\t}\n"
END_CALL = ("\t\t$this->pf_rename_index_end( $table_is_temporary, $table_name, $pf_renames ); // pagefeather#5188\n"
            "\t\t} catch ( Throwable $e ) { // pagefeather#5188: without the list nothing puts the catalog back\n"
            "\t\t\t$this->pf_rename_index_undo( $table_is_temporary, $table_name, $pf_renames );\n\t\t\tthrow $e;\n\t\t}\n")

BUILDER_METHOD = r"""	/**
	 * pagefeather#5188: the RENAME INDEX clauses of one ALTER TABLE. As in MySQL, they name the indexes as they were before
	 * the statement, and every one is checked before the first write. The old names are moved aside here, so that the
	 * other clauses and a swap work; pf_rename_index_end() gives the new names.
	 *
	 * @return array (temporary name, new name, non_unique, old name) of each.
	 */
	private function pf_rename_index_begin( bool $table_is_temporary, string $table_name, array $actions ): array {
		$renames = array();
		$drops   = array();
		$adds    = array(); // names that an ADD, CHANGE or MODIFY clause gives
		$gone    = array(); // lower case columns of DROP [COLUMN]
		$freed   = array(); // names of DROP CONSTRAINT
		$named   = array(); // lower case columns of ADD and MODIFY, and the old name of CHANGE
		$bases   = array(); // the names that it makes up: the name itself, or with _2, _3 and so on
		foreach ( $actions as $action ) {
			$first = $action->get_first_child_token()->id;
			if ( WP_MySQL_Lexer::ADD_SYMBOL === $first || WP_MySQL_Lexer::CHANGE_SYMBOL === $first || WP_MySQL_Lexer::MODIFY_SYMBOL === $first ) {
				list( $given, $made ) = $this->pf_added_index_names( $action );
				$adds                 = array_merge( $adds, $given );
				$bases                = array_merge( $bases, $made );
				// The new name of a CHANGE does not keep the index of a dropped column of that name.
				$columns              = array_merge( array( WP_MySQL_Lexer::CHANGE_SYMBOL === $first ? null : $action->get_first_child_node( 'identifier' ), $action->get_first_child_node( 'fieldIdentifier' ) ), array_map( fn( $column ) => $column->get_first_child_node( 'fieldIdentifier' ), $action->get_descendant_nodes( 'columnDefinition' ) ) );
				foreach ( array_filter( $columns ) as $column ) {
					$named[] = strtolower( $this->get_value( $column ) );
				}
			} elseif ( WP_MySQL_Lexer::DROP_SYMBOL === $first && $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) {
				$freed[] = strtolower( $this->get_value( $action->get_first_child_node( 'identifier' ) ) );
			} elseif ( WP_MySQL_Lexer::DROP_SYMBOL === $first && ! $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) && $action->has_child_node( 'fieldIdentifier' ) ) {
				$gone[] = strtolower( $this->get_value( $action->get_first_child_node( 'fieldIdentifier' ) ) );
			} elseif ( ! $action->has_child_node( 'keyOrIndex' ) ) {
				continue;
			} elseif ( WP_MySQL_Lexer::RENAME_SYMBOL === $first ) {
				$renames[] = array( $this->get_value( $action->get_first_child_node( 'indexRef' ) ), $this->get_value( $action->get_first_child_node( 'indexName' ) ) );
			} elseif ( WP_MySQL_Lexer::DROP_SYMBOL === $first ) {
				$drops[] = $this->get_value( $action->get_first_child_node( 'indexRef' ) );
			}
		}
		if ( ! $renames ) {
			return array();
		}
		$statistics = $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'statistics' ) );
		$left       = array(); // lower case name => (non_unique, name, lower case columns)
		foreach ( $this->connection->query( 'SELECT index_name, non_unique, column_name FROM ' . $statistics . ' WHERE table_schema = ? AND table_name = ?', array( self::SAVED_DATABASE_NAME, $table_name ) )->fetchAll( PDO::FETCH_NUM ) as list( $name, $non_unique, $column ) ) {
			$key              = strtolower( $name );
			$columns          = $left[ $key ][2] ?? array();
			$columns[]        = strtolower( (string) $column );
			$left[ $key ]     = array( (int) $non_unique, $name, $columns );
		}
		foreach ( $drops as $name ) {
			if ( ! isset( $left[ strtolower( $name ) ] ) ) {
				throw new WP_SQLite_Information_Schema_Exception( 'pf-cant-drop', "Can't DROP '$name'", array( 'name' => $name ) );
			}
			unset( $left[ strtolower( $name ) ] );
		}
		// An index keeps a column that DROP takes and another clause of the statement names again.
		$gone  = array_diff( $gone, $named );
		$moves = array();
		foreach ( $renames as list( $from, $to ) ) {
			if ( 0 === strcasecmp( $from, 'PRIMARY' ) || 0 === strcasecmp( $to, 'PRIMARY' ) ) {
				throw new WP_SQLite_Information_Schema_Exception( 'pf-primary-rename', 'RENAME INDEX of the PRIMARY KEY', array() );
			}
			// An index of which every column is dropped goes with them.
			if ( ! isset( $left[ strtolower( $from ) ] ) || ! array_diff( $left[ strtolower( $from ) ][2], $gone ) ) {
				throw new WP_SQLite_Information_Schema_Exception( 'pf-key-does-not-exist', "Key '$from' doesn't exist", array( 'name' => $from, 'table_name' => $table_name ) );
			}
			if ( '' === $to || ' ' === substr( $to, -1 ) ) {
				throw new WP_SQLite_Information_Schema_Exception( 'pf-wrong-index-name', "Incorrect index name '$to'", array( 'name' => $to ) );
			}
			list( $non_unique, $name ) = $left[ strtolower( $from ) ];
			$moves[]                   = array( $name, null, $to, $non_unique );
			unset( $left[ strtolower( $from ) ] );
		}
		// DROP CONSTRAINT reads the names from before the statement: the moves above must not hide a second one.
		$constraints = $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'table_constraints' ) );
		foreach ( $freed as $name ) {
			if ( $this->connection->query( 'SELECT COUNT(*) FROM ' . $constraints . ' WHERE table_schema = ? AND table_name = ? AND constraint_name = ?', array( self::SAVED_DATABASE_NAME, $table_name, $name ) )->fetchColumn() > 1 ) {
				throw WP_SQLite_Information_Schema_Exception::multiple_constraints_with_name( $name );
			}
		}
		// A name is also free when DROP CONSTRAINT takes its UNIQUE key, or DROP COLUMN takes every column of it.
		foreach ( $left as $key => list( $non_unique, , $columns ) ) {
			if ( ( 0 === $non_unique && in_array( (string) $key, $freed, true ) ) || ! array_diff( $columns, $gone ) ) {
				unset( $left[ $key ] );
			}
		}
		$taken = $left + array_fill_keys( array_map( 'strtolower', $adds ), 0 );
		foreach ( $renames as list( , $to ) ) {
			$made = array_filter( $bases, fn( $base ) => 1 === preg_match( '/^' . preg_quote( $base, '/' ) . '(_[0-9]+)?$/i', $to ) );
			if ( isset( $taken[ strtolower( $to ) ] ) || $made ) {
				throw WP_SQLite_Information_Schema_Exception::duplicate_key_name( $to );
			}
			$taken[ strtolower( $to ) ] = 0;
		}
		// A temporary name that no catalog table holds: a request that stopped here can have left one.
		$in   = fn( $part ) => $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, $part ) );
		$used = $this->connection->query(
			'SELECT lower(index_name) FROM ' . $in( 'statistics' ) . ' WHERE table_schema = ? AND table_name = ?'
				. ' UNION SELECT lower(constraint_name) FROM ' . $in( 'table_constraints' ) . ' WHERE table_schema = ? AND table_name = ?'
				. ' UNION SELECT lower(constraint_name) FROM ' . $in( 'key_column_usage' ) . ' WHERE table_schema = ? AND table_name = ?'
				. ' UNION SELECT lower(unique_constraint_name) FROM ' . $in( 'referential_constraints' ) . ' WHERE constraint_schema = ? AND referenced_table_name = ?',
			array_merge( ...array_fill( 0, 4, array( self::SAVED_DATABASE_NAME, $table_name ) ) )
		)->fetchAll( PDO::FETCH_COLUMN );
		$ends = array();
		$n    = 0;
		try {
			foreach ( $moves as list( $from, , $to, $non_unique ) ) {
				do {
					$via = '_wp_tmp_index_' . $n++;
				} while ( in_array( $via, $used, true ) );
				$ends[] = array( $via, $to, $non_unique, $from, false ); // the last: its new name is being written
				$this->pf_move_index( $table_is_temporary, $table_name, $from, $via, $non_unique );
			}
		} catch ( Throwable $e ) {
			$this->pf_rename_index_undo( $table_is_temporary, $table_name, $ends );
			throw $e;
		}
		return $ends;
	}

	/** pagefeather#5188: the second half of pf_rename_index_begin(). */
	private function pf_rename_index_end( bool $table_is_temporary, string $table_name, array &$ends ): void {
		foreach ( array_keys( $ends ) as $i ) {
			list( $via, $to, $non_unique ) = $ends[ $i ];
			$ends[ $i ][4]                 = true;
			$this->pf_move_index( $table_is_temporary, $table_name, $via, $to, $non_unique );
		}
	}

	/**
	 * pagefeather#5188: the statement failed. Every old name goes back. With the list, pf_put_back() writes the catalog
	 * rows again after this. Without it the statement has RENAME INDEX clauses only, so no old name is taken again.
	 */
	private function pf_rename_index_undo( bool $table_is_temporary, string $table_name, array $ends ): void {
		$statistics = $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'statistics' ) );
		// First the new names that were written go back to the temporary ones: in a swap, a new name is another old one.
		// An index whose temporary name still has its rows did not take the new name, which is then not its own.
		foreach ( array_reverse( $ends ) as list( $via, $to, $non_unique, , $started ) ) {
			if ( $started && $this->pf_has_left( $statistics, $table_name, $via ) ) {
				$this->pf_move_back( $table_is_temporary, $table_name, $to, $via, $non_unique );
			}
		}
		foreach ( $ends as list( $via, , $non_unique, $from ) ) {
			$this->pf_move_back( $table_is_temporary, $table_name, $via, $from, $non_unique );
		}
	}

	/**
	 * pagefeather#5188: whether no row has the temporary name any more. A lost read is tried once more. When it is lost
	 * again, the answer is no: the undo goes on, and does not move a name that may not be this index's.
	 */
	private function pf_has_left( string $statistics, string $table_name, string $via ): bool {
		for ( $try = 1; $try <= 2; $try++ ) {
			try {
				return ! $this->connection->query( 'SELECT COUNT(*) FROM ' . $statistics . ' WHERE table_schema = ? AND table_name = ? AND index_name = ?', array( self::SAVED_DATABASE_NAME, $table_name, $via ) )->fetchColumn();
			} catch ( Throwable $e ) {
				if ( 2 === $try ) {
					error_log( 'pf-rename: the name of an index was not read: ' . $e->getMessage() );
				}
			}
		}
		return false;
	}

	/** pagefeather#5188: one move of the undo. A write that was lost is tried once more. */
	private function pf_move_back( bool $table_is_temporary, string $table_name, string $from, string $to, int $non_unique ): void {
		for ( $try = 1; $try <= 2; $try++ ) {
			try {
				$this->pf_move_index( $table_is_temporary, $table_name, $from, $to, $non_unique );
				return;
			} catch ( Throwable $e ) {
				if ( 2 === $try ) {
					error_log( 'pf-rename: the name of an index was not put back: ' . $e->getMessage() );
				}
			}
		}
	}

	/**
	 * pagefeather#5188: the index names that an ADD, CHANGE or MODIFY clause gives, and those that it makes up from a
	 * column name.
	 *
	 * @return array (given names, base names of made up ones).
	 */
	private function pf_added_index_names( WP_Parser_Node $action ): array {
		$given = array();
		$made  = array();
		foreach ( $action->get_descendant_nodes( 'tableConstraintDef' ) as $constraint ) {
			$parts = $constraint->get_children();
			$word  = $parts[0] instanceof WP_Parser_Node && 'constraintName' === $parts[0]->rule_name ? $parts[1] : $parts[0];
			$word  = $word instanceof WP_Parser_Node ? $word->get_first_child_token() : $word;
			$keys  = array( WP_MySQL_Lexer::KEY_SYMBOL, WP_MySQL_Lexer::INDEX_SYMBOL, WP_MySQL_Lexer::FULLTEXT_SYMBOL, WP_MySQL_Lexer::SPATIAL_SYMBOL, WP_MySQL_Lexer::UNIQUE_SYMBOL );
			if ( ! in_array( $word->id, $keys, true ) ) {
				continue; // a CHECK or a foreign key makes no index here
			}
			$name = $constraint->get_first_descendant_node( 'indexName' );
			if ( null === $name && $constraint->has_child_node( 'constraintName' ) ) {
				$name = $constraint->get_first_child_node( 'constraintName' )->get_first_child_node( 'identifier' );
			}
			if ( null !== $name ) {
				$given[] = $this->get_value( $name );
				continue;
			}
			$part   = $constraint->get_first_child_node( 'keyListVariants' )->get_first_child_node();
			$made[] = null !== $part->get_first_descendant_node( 'exprWithParentheses' ) ? 'functional_index' : $this->get_value( $part->get_first_descendant_node( 'identifier' ) );
		}
		// A column that is UNIQUE makes a key with its own name.
		$unique = fn( $node ) => null !== $node->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || null !== $node->get_first_descendant_token( WP_MySQL_Lexer::SERIAL_SYMBOL );
		foreach ( $action->get_descendant_nodes( 'columnDefinition' ) as $column ) {
			if ( $unique( $column ) ) {
				$made[] = $this->get_value( $column->get_first_child_node( 'fieldIdentifier' ) );
			}
		}
		$column = $action->get_first_child_node( 'identifier' ) ?? $action->get_first_child_node( 'fieldIdentifier' ); // CHANGE and ADD, or MODIFY
		$field  = $action->get_first_descendant_node( 'fieldDefinition' );
		if ( null !== $column && null !== $field && $unique( $field ) ) { // a list in parentheses has no name here
			$made[] = $this->get_value( $column );
		}
		return array( $given, $made );
	}

	/** pagefeather#5188: the new name of an index, and of the UNIQUE constraint that it is. */
	private function pf_move_index( bool $table_is_temporary, string $table_name, string $from, string $to, int $non_unique ): void {
		$catalog = function ( $part ) use ( $table_is_temporary ) {
			return $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, $part ) );
		};
		$set     = array( $to, self::SAVED_DATABASE_NAME, $table_name, $from );
		$this->connection->query( 'UPDATE ' . $catalog( 'statistics' ) . ' SET index_name = ? WHERE table_schema = ? AND table_name = ? AND index_name = ?', $set );
		if ( 0 === $non_unique ) {
			$this->connection->query( 'UPDATE ' . $catalog( 'table_constraints' ) . " SET constraint_name = ? WHERE table_schema = ? AND table_name = ? AND constraint_name = ? AND constraint_type = 'UNIQUE'", $set );
			$this->connection->query( 'UPDATE ' . $catalog( 'key_column_usage' ) . ' SET constraint_name = ? WHERE table_schema = ? AND table_name = ? AND constraint_name = ? AND referenced_table_name IS NULL', $set );
			$this->connection->query( 'UPDATE ' . $catalog( 'referential_constraints' ) . ' SET unique_constraint_name = ? WHERE constraint_schema = ? AND referenced_table_name = ? AND unique_constraint_name = ?', $set );
		}
	}

"""


def once(source, old, new):
    if source.count(old) != 1:
        sys.exit("patch-rename: anchor not found once: " + old.strip().splitlines()[0])
    return source.replace(old, new)


def patch(engine, builder):
    engine = once(engine, DROP_CASE, DISPATCH + DROP_CASE)
    engine = once(engine, ALTER, IN_ALTER + ALTER)
    engine = once(engine, CONVERT, ERRORS + CONVERT)
    engine = once(engine, BEFORE, METHODS + BEFORE)
    builder = once(builder, ALTER_COLUMN, IN_BUILDER + ALTER_COLUMN)
    builder = once(builder, LOOP, LOOP_WITH)
    builder = once(builder, END, END + END_CALL)
    builder = once(builder, BUILDER_BEFORE, BUILDER_METHOD + BUILDER_BEFORE)
    return engine, builder


if __name__ == "__main__":
    paths = [sys.argv[1], os.path.join(os.path.dirname(sys.argv[1]), "class-wp-sqlite-information-schema-builder.php")]
    texts = []
    for path in paths:
        with open(path, encoding="utf-8") as handle:
            texts.append(handle.read())
    for path, text in zip(paths, patch(*texts)):
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
    print("rename patch applied")
