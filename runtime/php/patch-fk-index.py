#!/usr/bin/env python3
# pagefeather#5236: DROP INDEX of a key that a foreign key needs is MySQL error 1553, refused before the first write.
#
# The pinned driver removed the catalog rows first. The rebuild then failed in "PRAGMA foreign_key_check" with the key
# gone and foreign keys off, and DROP INDEX ... ON answered ok. A key is needed when it serves a foreign key and no key
# that the statement leaves or adds can serve it: a UNIQUE key on exactly the referenced columns, or, on the table of
# the foreign key, a key that starts with its columns.
#
# pagefeather#5230: D1 ignores "PRAGMA foreign_keys = OFF", so a rebuild there would delete the rows that point at the
# table. Where the setting does not hold, such a rebuild is refused. The setting goes back on every exit of a rebuild.
# A table is a parent when the catalog or the SQLite schema has a key to it, or the statement adds one to itself.
#
# pagefeather#5242: TRUNCATE of such a table is MySQL error 1701.
#
# It stops the build when an anchor does not match. It runs after patch-rename.py.
import sys

ALTER = "\t\t\t$this->validate_foreign_key_references( $node );\n"
DROP = "\t\t$this->pf_keep( array( $this->unquote_sqlite_identifier( $this->translate( $table_ref ) ) ) );\n\t\t$this->information_schema_builder->record_drop_index( $node );\n"
CHECK = "\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_key_check' );\n\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = ON' );\n"
REBUILD = "\t\t\t\t\t\t$this->recreate_table_from_information_schema( $table_is_temporary, $table_name );\n\t\t\t\t\t\t$errors = array();\n"
PRIMARY = "\t\tif ( 'PRIMARY' === strtoupper( $pf_index ) ) {\n\t\t\t$this->pf_parent_rebuild( $this->unquote_sqlite_identifier( $this->translate( $table_ref ) ) ); // pagefeather#5230\n\t\t}\n"
OFF = "\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = OFF' );\n\t\t}\n\n\t\t// 2. Create a new table"
ITEMS = "\t\tif ( count( $node->get_descendant_nodes( 'alterListItem' ) ) > 0 ) {\n"
TRUNCATE = "\t\t$this->execute_sqlite_query(\n\t\t\tsprintf( 'DELETE FROM %s', $this->quote_sqlite_identifier( $table_name ) )\n\t\t);\n"
# TRUNCATE P of table p must start AUTO_INCREMENT again too: sqlite_sequence compares the name as it is written.
SEQUENCE = "'DELETE FROM sqlite_sequence WHERE name = ?',\n\t\t\t\tarray( $table_name )\n"
BEFORE = "\t/** pagefeather#5188: the table of a RENAME, which must be in the current database. */\n"

IN_ALTER = """\t\t\t$this->pf_fk_index_of_alter( $table_name, $node, $column_map ); // pagefeather#5236\n\t\t\t$this->pf_parent_rebuild( $table_name, $node ); // pagefeather#5230\n"""

IN_DROP = """\t\t$pf_index = $this->unquote_sqlite_identifier( $this->translate( $drop_index->get_first_child_node( 'indexRef' ) ) );
\t\t$this->pf_fk_index( // pagefeather#5236
\t\t\t$this->unquote_sqlite_identifier( $this->translate( $table_ref ) ),
\t\t\tarray( strtolower( $pf_index ) => $pf_index )
\t\t);
"""

IN_ITEMS = "\t\tif ( count( $node->get_descendant_nodes( 'alterListItem' ) ) > 0 && ! $this->pf_keys_switch_only( $node ) ) { // pagefeather#5230\n"

IN_OFF = """\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = OFF' );
\t\t}
\t\ttry { // pagefeather#5230: the setting goes back on every exit

\t\t// 2. Create a new table"""

IN_CHECK = """\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_key_check' );
\t\t}
\t\t} finally {
\t\t\tif ( 1 === (int) $pragma_foreign_keys ) {
\t\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = ON' );
\t\t\t}
"""

REAL_KEYS = r"""\t/** pagefeather#5230: the tables that SQLite has a foreign key from, to the table of the parameter. */
\tprivate const PF_REAL_KEYS = <<<'SQL'
SELECT m.name, f."table" FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
WHERE m.type = 'table' AND m.name NOT LIKE '\_cf\_%' ESCAPE '\' AND f."table" = ? COLLATE NOCASE
SQL;

""".replace("\\t", "\t")

METHODS = """\t/** pagefeather#5230: DISABLE KEYS and ENABLE KEYS change nothing, so they need no rebuild. The list mode stays. */
\tprivate function pf_keys_switch_only( WP_Parser_Node $node ): bool {
\t\tforeach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
\t\t\tif ( ! $action->has_child_token( WP_MySQL_Lexer::KEYS_SYMBOL ) ) {
\t\t\t\treturn false;
\t\t\t}
\t\t}
\t\treturn ! $this->pf_takes_list();
\t}

\t/**
\t * pagefeather#5230: a rebuild drops the old table. When foreign keys cannot be turned off for that, SQLite deletes or
\t * changes the rows of the tables that point to it, so the statement is refused before the first write. With a list
\t * (the Durable Object) the object turns them off itself.
\t *
\t * @param string              $table The table that the rebuild drops.
\t * @param WP_Parser_Node|null $node  The ALTER TABLE, which can add a foreign key from the table to itself.
\t */
\tprivate function pf_parent_rebuild( string $table, ?WP_Parser_Node $node = null ): void {
\t\tif ( $this->pf_takes_list() || $this->information_schema_builder->temporary_table_exists( $table ) ) {
\t\t\treturn;
\t\t}
\t\t$parent = null;
\t\t// A REFERENCES on a column makes no key. The database name is not read: this lookup refuses nothing by itself.
\t\tforeach ( $node ? $node->get_descendant_nodes( 'tableConstraintDef' ) : array() as $def ) {
\t\t\t$reference = $def->get_first_descendant_node( 'references' );
\t\t\tif ( $reference ) {
\t\t\t\t$names = $reference->get_first_child_node( 'tableRef' )->get_descendant_nodes( 'identifier' );
\t\t\t\tif ( 0 === strcasecmp( $this->unquote_sqlite_identifier( $this->translate( end( $names ) ) ), $table ) ) {
\t\t\t\t\t$parent = $table;
\t\t\t\t}
\t\t\t}
\t\t}
\t\t$parent = $parent ?? $this->pf_catalog_children( $table )[0] ?? null;
\t\t$copy   = false;
\t\tif ( null === $parent ) {
\t\t\tforeach ( $this->pf_real_children( $table ) as list( $child, $copy ) ) {
\t\t\t\t$parent = $child;
\t\t\t\tif ( ! $copy ) {
\t\t\t\t\tbreak;
\t\t\t\t}
\t\t\t}
\t\t}
\t\tif ( null === $parent || ! $this->execute_sqlite_query( 'PRAGMA foreign_keys' )->fetchColumn() ) {
\t\t\treturn;
\t\t}
\t\t// Ask the database, not the backend's name: SQLite ignores the setting inside a transaction.
\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = OFF' );
\t\ttry {
\t\t\t$held = $this->execute_sqlite_query( 'PRAGMA foreign_keys' )->fetchColumn();
\t\t} finally {
\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = ON' );
\t\t}
\t\tif ( $held ) {
\t\t\t// A key of the table on itself cannot be dropped first: that is a change of the same table.
\t\t\t$why     = 0 === strcasecmp( $parent, $table ) ? 'which has a foreign key to itself' : "which a foreign key of $parent points to; drop that foreign key first";
\t\t\tif ( $copy ) {
\t\t\t\t$why = "which a copy of an earlier, stopped table change ($parent) points to";
\t\t\t}
\t\t\t$message = "This version of MySQL doesn't yet support 'a table change of $table, $why'";
\t\t\tthrow $this->new_driver_exception( "SQLSTATE[42000]: Syntax error or access violation: 1235 $message", '42000', null, array( '42000', 1235, $message ) );
\t\t}
\t}

\t/**
\t * The tables that the catalog has a key from, to the table. The catalog can name a table that is not there (a refused CREATE,
\t * a change that stopped), so only a table counts. NOCASE is A to Z, as SQLite names tables. The table itself stays in the
\t * answer also when SQLite has lost its key to itself: a rebuild makes the copy from the catalog with that key, and the drop
\t * of the table then deletes rows.
\t */
\tprivate function pf_catalog_children( string $table ): array {
\t\treturn $this->execute_sqlite_query(
\t\t\tsprintf(
\t\t\t\t"SELECT r.table_name FROM %s r WHERE r.constraint_schema = ? AND r.referenced_table_name = ? COLLATE NOCASE AND EXISTS (SELECT 1 FROM sqlite_master m WHERE m.type = 'table' AND m.name = r.table_name COLLATE NOCASE)",
\t\t\t\t$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'referential_constraints' ) )
\t\t\t),
\t\t\tarray( WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME, $table )
\t\t)->fetchAll( PDO::FETCH_COLUMN );
\t}

\t/**
\t * The tables that SQLite has a key from, to the table, as (name, is the copy of a stopped table change). A statement that
\t * failed half way can leave such a key that the catalog has lost. D1 refuses to read its _cf_ tables. An empty copy has no
\t * row to lose and does not count; one with rows can be the only copy.
\t */
\tprivate function pf_real_children( string $table ): array {
\t\t$children = array();
\t\tforeach ( $this->execute_sqlite_query( self::PF_REAL_KEYS, array( $table ) )->fetchAll( PDO::FETCH_COLUMN ) as $child ) {
\t\t\t$copy = 0 === strpos( $child, '_wp_sqlite_tmp_' );
\t\t\tif ( ! $copy || $this->pf_has_rows( $child ) ) {
\t\t\t\t$children[] = array( $child, $copy );
\t\t\t}
\t\t}
\t\treturn $children;
\t}

\t/** pagefeather#5194: true when a DELETE of all rows runs with the keys on: no key of the table, and each key to it is on a unique key. */
\tprivate function pf_delete_needs_no_key( string $table, array $children ): bool {
\t\tif ( false !== $this->execute_sqlite_query( 'SELECT 1 FROM pragma_foreign_key_list(?) LIMIT 1', array( $table ) )->fetchColumn() ) {
\t\t\treturn false;
\t\t}
\t\tif ( ! $children ) {
\t\t\treturn true;
\t\t}
\t\t$names  = function ( string $sql, array $params ): array {
\t\t\t$names = array_map( 'strtolower', $this->execute_sqlite_query( $sql, $params )->fetchAll( PDO::FETCH_COLUMN ) );
\t\t\tsort( $names );
\t\t\treturn $names;
\t\t};
\t\t$pk     = $names( 'SELECT name FROM pragma_table_info(?) WHERE pk > 0', array( $table ) );
\t\t$unique = array( $pk );
\t\tforeach ( $this->execute_sqlite_query( 'SELECT name FROM pragma_index_list(?) WHERE "unique" = 1 AND partial = 0', array( $table ) )->fetchAll( PDO::FETCH_COLUMN ) as $index ) {
\t\t\t$unique[] = $names( 'SELECT name FROM pragma_index_info(?)', array( $index ) );
\t\t}
\t\tforeach ( $children as list( $child ) ) {
\t\t\t$keys = array();
\t\t\tforeach ( $this->execute_sqlite_query( 'SELECT id, "to" AS col FROM pragma_foreign_key_list(?) WHERE "table" = ? COLLATE NOCASE', array( $child, $table ) )->fetchAll( PDO::FETCH_ASSOC ) as $row ) {
\t\t\t\t$keys[ $row['id'] ][] = strtolower( (string) $row['col'] ); // '' is a key to the primary key
\t\t\t}
\t\t\tforeach ( $keys as $columns ) {
\t\t\t\tsort( $columns );
\t\t\t\tif ( '' === $columns[0] ? ! $pk : ! in_array( $columns, $unique, true ) ) {
\t\t\t\t\treturn false;
\t\t\t\t}
\t\t\t}
\t\t}
\t\treturn true;
\t}

\tprivate function pf_has_rows( string $table ): bool {
\t\treturn false !== $this->execute_sqlite_query( 'SELECT 1 FROM main.' . $this->quote_sqlite_identifier( $table ) . ' LIMIT 1' )->fetchColumn();
\t}

\t/**
\t * pagefeather#5242: TRUNCATE is a DELETE here, so SQLite would run the action of each key that points to the table. MySQL
\t * answers 1701 instead. With FOREIGN_KEY_CHECKS = 0 it empties the table and leaves the other rows, which needs the keys
\t * off: where they cannot be, the statement runs only when no table that points to this one has a row.
\t */
\tprivate function pf_truncate( string $table ): void {
\t\t$delete   = 'DELETE FROM ' . $this->quote_sqlite_identifier( $table );
\t\t$children = array(); // lower case name => (name, is a copy)
\t\tif ( ! $this->information_schema_builder->temporary_table_exists( $table ) ) {
\t\t\tforeach ( $this->pf_catalog_children( $table ) as $child ) {
\t\t\t\t$children[ strtolower( $child ) ] = array( $child, false );
\t\t\t}
\t\t\tforeach ( $this->pf_real_children( $table ) as list( $child, $copy ) ) {
\t\t\t\t$children[ strtolower( $child ) ] = array( $child, $copy );
\t\t\t}
\t\t}
\t\t// A key can name a table that is not there: then the DELETE answers for the missing table, as it does with no key.
\t\tif ( $children && false === $this->execute_sqlite_query( "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE", array( $table ) )->fetchColumn() ) {
\t\t\t$children = array();
\t\t}
\t\t$self = isset( $children[ strtolower( $table ) ] );
\t\tunset( $children[ strtolower( $table ) ] );
\t\t$unchecked = in_array( $this->session_system_variables['foreign_key_checks'] ?? 1, array( 0, '0', false ), true );
\t\t$full      = null; // the first other table that points here and has rows
\t\tforeach ( $unchecked ? $children : array() as $child ) {
\t\t\tif ( $this->pf_has_rows( $child[0] ) ) {
\t\t\t\t$full = $child;
\t\t\t\tbreak;
\t\t\t}
\t\t}
\t\t$refused = $children && ( ! $unchecked || null !== $full );
\t\tif ( ! $refused && ! $self && null === $full ) {
\t\t\t// pagefeather#5194: no row can be lost here, so this DELETE runs with the keys on, also under FOREIGN_KEY_CHECKS = 0.
\t\t\t$pdo  = $this->connection->get_pdo();
\t\t\t// Not where SQLite refuses the DELETE itself with the keys on: a key of this table, or one to it with no unique key.
\t\t\t$mark = $pdo instanceof D1_PDO && $pdo->keys_off && $this->pf_delete_needs_no_key( $table, $children );
\t\t\tif ( $mark ) {
\t\t\t\t$pdo->keys_off = false;
\t\t\t}
\t\t\ttry {
\t\t\t\t$this->execute_sqlite_query( $delete );
\t\t\t} finally {
\t\t\t\tif ( $mark ) {
\t\t\t\t\t$pdo->keys_off = true;
\t\t\t\t}
\t\t\t}
\t\t\treturn;
\t\t}
\t\t// The keys must be off: a key of the table to itself stops a DELETE of all rows where its action is RESTRICT.
\t\tif ( ! $children || $unchecked ) {
\t\t\tif ( $this->pf_delete_unchecked( $delete ) ) {
\t\t\t\treturn;
\t\t\t}
\t\t\tif ( null === $full ) {
\t\t\t\t$this->execute_sqlite_query( $delete ); // no other table can lose a row: SQLite runs its own keys
\t\t\t\treturn;
\t\t\t}
\t\t}
\t\tlist( $child, $copy ) = $full ?? reset( $children );
\t\t$why     = $copy ? "a copy of an earlier, stopped table change ($child) points to $table" : "a foreign key of $child points to $table";
\t\t$message = "Cannot truncate a table referenced in a foreign key constraint ($why)";
\t\tthrow $this->new_driver_exception( "SQLSTATE[42000]: Syntax error or access violation: 1701 $message", '42000', null, array( '42000', 1701, $message ) );
\t}

\t/** pagefeather#5242: runs the DELETE with foreign keys off. False: they cannot be turned off here, and nothing ran. */
\tprivate function pf_delete_unchecked( string $delete ): bool {
\t\tif ( $this->pf_takes_list() ) {
\t\t\t// The way of a table rebuild: the object turns the keys off. No table name: no row is checked after it.
\t\t\t$this->pf_list_begin();
\t\t\t$this->pf_write( $delete );
\t\t\ttry {
\t\t\t\t$this->pf_list_send( true, '' );
\t\t\t} catch ( PDOException $e ) {
\t\t\t\tif ( false === strpos( $e->getMessage(), 'foreign keys could not be turned off' ) ) {
\t\t\t\t\tthrow $e;
\t\t\t\t}
\t\t\t\treturn false;
\t\t\t}
\t\t\treturn true;
\t\t}
\t\t$on = $this->execute_sqlite_query( 'PRAGMA foreign_keys' )->fetchColumn();
\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = OFF' );
\t\ttry {
\t\t\tif ( $this->execute_sqlite_query( 'PRAGMA foreign_keys' )->fetchColumn() ) {
\t\t\t\treturn false;
\t\t\t}
\t\t\t$this->execute_sqlite_query( $delete );
\t\t\treturn true;
\t\t} finally {
\t\t\tif ( $on ) {
\t\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = ON' );
\t\t\t}
\t\t}
\t}

\t/** pagefeather#5236: the keys that an ALTER TABLE drops and adds, for pf_fk_index(). */
\tprivate function pf_fk_index_of_alter( string $table, WP_Parser_Node $node, array $column_map ): void {
\t\t$drops = array(); // lower case name => name
\t\t$gone  = array(); // foreign keys that the statement drops
\t\t$added = array();
\t\t$sizes = array(); // lower case new column name => the length in its new definition, or null
\t\t$name_of = function ( $item ) {
\t\t\treturn $this->unquote_sqlite_identifier( $this->translate( $item ) );
\t\t};
\t\tforeach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
\t\t\t$token = $action->get_first_child_token()->id;
\t\t\tforeach ( $this->pf_column_definitions( $action ) as list( $item, $definition ) ) {
\t\t\t\t$column           = strtolower( $name_of( $item ) );
\t\t\t\t$type             = $definition->get_first_descendant_node( 'dataType' );
\t\t\t\t$length           = $type->get_first_descendant_node( 'fieldLength' );
\t\t\t\t$sizes[ $column ] = $length ? (int) preg_replace( '/\\D/', '', $this->translate( $length ) ) : null;
\t\t\t\t// CHAR and BINARY with no length have length 1.
\t\t\t\t$one = array( WP_MySQL_Lexer::CHAR_SYMBOL, WP_MySQL_Lexer::BINARY_SYMBOL, WP_MySQL_Lexer::NCHAR_SYMBOL, WP_MySQL_Lexer::NATIONAL_SYMBOL );
\t\t\t\tif ( ! $length && in_array( $type->get_first_descendant_token()->id, $one, true ) ) {
\t\t\t\t\t$sizes[ $column ] = 1;
\t\t\t\t}
\t\t\t\t// Only a plain UNIQUE counts: from KEY, UNIQUE KEY, PRIMARY KEY and SERIAL the driver does not make the right key.
\t\t\t\tif ( $definition->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) && ! $definition->get_first_descendant_token( WP_MySQL_Lexer::KEY_SYMBOL )
\t\t\t\t\t&& ! $type->get_first_descendant_token( WP_MySQL_Lexer::SERIAL_SYMBOL ) ) {
\t\t\t\t\t$added[] = array( true, array( array( $column, null ) ) );
\t\t\t\t}
\t\t\t}
\t\t\tif ( WP_MySQL_Lexer::ADD_SYMBOL === $token ) {
\t\t\t\tforeach ( $action->get_descendant_nodes( 'tableConstraintDef' ) as $def ) {
\t\t\t\t\tif ( $def->get_first_descendant_node( 'references' ) || $def->get_first_descendant_node( 'exprWithParentheses' )
\t\t\t\t\t\t|| $def->has_child_token( WP_MySQL_Lexer::FULLTEXT_SYMBOL ) || $def->has_child_token( WP_MySQL_Lexer::SPATIAL_SYMBOL ) ) {
\t\t\t\t\t\tcontinue;
\t\t\t\t\t}
\t\t\t\t\t$columns = array();
\t\t\t\t\tforeach ( $def->get_descendant_nodes( 'keyPart' ) as $part ) {
\t\t\t\t\t\t$length    = $part->get_first_child_node( 'fieldLength' );
\t\t\t\t\t\t$columns[] = array(
\t\t\t\t\t\t\tstrtolower( $name_of( $part->get_first_child_node( 'identifier' ) ) ),
\t\t\t\t\t\t\t$length ? (int) preg_replace( '/\\D/', '', $this->translate( $length ) ) : null,
\t\t\t\t\t\t);
\t\t\t\t\t}
\t\t\t\t\t$added[] = array(
\t\t\t\t\t\t$def->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || $def->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ),
\t\t\t\t\t\t$columns,
\t\t\t\t\t);
\t\t\t\t}
\t\t\t\tcontinue;
\t\t\t}
\t\t\tif ( WP_MySQL_Lexer::DROP_SYMBOL !== $token ) {
\t\t\t\tcontinue;
\t\t\t}
\t\t\t$name = null;
\t\t\tif ( $action->has_child_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) ) {
\t\t\t\t$name = 'PRIMARY';
\t\t\t} elseif ( $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
\t\t\t\t$parts = $action->get_first_child_node( 'fieldIdentifier' )->get_descendant_nodes( 'identifier' );
\t\t\t\t$gone[ strtolower( $this->unquote_sqlite_identifier( $this->translate( end( $parts ) ) ) ) ] = true;
\t\t\t} elseif ( $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) {
\t\t\t\t// Only a UNIQUE or PRIMARY KEY constraint is an index. An index can have the name of another constraint.
\t\t\t\t$constraint = $name_of( $action->get_first_child_node( 'identifier' ) );
\t\t\t\t$types      = $this->execute_sqlite_query(
\t\t\t\t\tsprintf(
\t\t\t\t\t\t'SELECT constraint_type FROM %s WHERE table_schema = ? AND table_name = ? AND constraint_name = ?',
\t\t\t\t\t\t$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'table_constraints' ) )
\t\t\t\t\t),
\t\t\t\t\tarray( WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME, $table, $constraint )
\t\t\t\t)->fetchAll( PDO::FETCH_COLUMN );
\t\t\t\tif ( array( 'FOREIGN KEY' ) === $types ) {
\t\t\t\t\t$gone[ strtolower( $constraint ) ] = true;
\t\t\t\t} elseif ( in_array( 'UNIQUE', $types, true ) ) {
\t\t\t\t\t$name = $constraint;
\t\t\t\t} elseif ( in_array( 'PRIMARY KEY', $types, true ) ) {
\t\t\t\t\t$name = 'PRIMARY';
\t\t\t\t}
\t\t\t} elseif ( $action->has_child_node( 'indexRef' ) ) {
\t\t\t\t$name = $this->unquote_sqlite_identifier( $this->translate( $action->get_first_child_node( 'indexRef' ) ) );
\t\t\t}
\t\t\tif ( null !== $name ) {
\t\t\t\t$drops[ strtolower( $name ) ] = $name;
\t\t\t}
\t\t}
\t\t$this->pf_fk_index( $table, $drops, $gone, $added, array_map( 'strtolower', $column_map ), $sizes );
\t}

\t/** pagefeather#5236: the columns that an action of ALTER TABLE defines: (name node, definition node). */
\tprivate function pf_column_definitions( WP_Parser_Node $action ): array {
\t\t$token = $action->get_first_child_token()->id;
\t\tif ( WP_MySQL_Lexer::ADD_SYMBOL !== $token && WP_MySQL_Lexer::CHANGE_SYMBOL !== $token && WP_MySQL_Lexer::MODIFY_SYMBOL !== $token ) {
\t\t\treturn array();
\t\t}
\t\t$list = array();
\t\tforeach ( $action->get_descendant_nodes( 'columnDefinition' ) as $column ) {
\t\t\t$list[] = array( $column->get_first_child_node( 'fieldIdentifier' ), $column );
\t\t}
\t\t$field = $action->get_first_child_node( 'fieldDefinition' );
\t\tif ( $field ) {
\t\t\t$list[] = array( $action->get_first_child_node( 'identifier' ) ?? $action->get_first_child_node( 'fieldIdentifier' ), $field );
\t\t}
\t\treturn $list;
\t}

\t/**
\t * pagefeather#5236: refuse, before the first write, a drop of the last key that can serve a foreign key.
\t *
\t * @param string $table   The table that loses keys.
\t * @param array  $drops   The keys it loses: lower case name => name.
\t * @param array  $gone    The foreign keys of the table that the statement drops too, lower case.
\t * @param array  $added   The keys that the statement adds: (unique, list of (lower case column, prefix or null)).
\t * @param array  $renamed The new column names: lower case old => lower case new.
\t * @param array  $sizes   The lengths of the columns that the statement defines: lower case new name => length.
\t */
\tprivate function pf_fk_index( string $table, array $drops, array $gone = array(), array $added = array(), array $renamed = array(), array $sizes = array() ): void {
\t\tif ( ! $drops || $this->information_schema_builder->temporary_table_exists( $table ) ) {
\t\t\treturn;
\t\t}
\t\t$schema  = WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME;
\t\t$catalog = function ( $part ) {
\t\t\treturn $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, $part ) );
\t\t};
\t\t$keys = $this->execute_sqlite_query(
\t\t\t'SELECT table_name, constraint_name, column_name, referenced_table_name, referenced_column_name FROM ' . $catalog( 'key_column_usage' )
\t\t\t\t. ' WHERE table_schema = ? AND referenced_table_name IS NOT NULL ORDER BY ordinal_position',
\t\t\tarray( $schema )
\t\t)->fetchAll( PDO::FETCH_NUM );

\t\t$needs = array(); // one for each side of a foreign key on this table: (needs UNIQUE, columns)
\t\tforeach ( $keys as list( $child, $constraint, $column, $parent, $target ) ) {
\t\t\tif ( 0 === strcasecmp( $child, $table ) ) {
\t\t\t\tif ( isset( $gone[ strtolower( $constraint ) ] ) ) {
\t\t\t\t\tcontinue;
\t\t\t\t}
\t\t\t\t$needs[ "c $constraint" ][0]   = false;
\t\t\t\t$needs[ "c $constraint" ][1][] = strtolower( $column );
\t\t\t}
\t\t\tif ( 0 === strcasecmp( $parent, $table ) ) {
\t\t\t\t$needs[ "p $child $constraint" ][0]   = true;
\t\t\t\t$needs[ "p $child $constraint" ][1][] = strtolower( $target );
\t\t\t}
\t\t}
\t\tif ( ! $needs ) {
\t\t\treturn;
\t\t}

\t\t// A prefix as long as the column is the whole column.
\t\t$lengths = array();
\t\tforeach ( $this->execute_sqlite_query(
\t\t\t'SELECT column_name, character_maximum_length FROM ' . $catalog( 'columns' ) . ' WHERE table_schema = ? AND table_name = ?',
\t\t\tarray( $schema, $table )
\t\t)->fetchAll( PDO::FETCH_NUM ) as list( $column, $length ) ) {
\t\t\t$lengths[ strtolower( $column ) ] = null === $length ? null : (int) $length;
\t\t}
\t\t$whole = function ( $column, $prefix, $length ) {
\t\t\treturn null === $prefix || ( null !== $length && (int) $prefix >= $length ) ? $column : null;
\t\t};

\t\t$indexes = array(); // lower case name => (unique, columns)
\t\t$rows    = $this->execute_sqlite_query(
\t\t\t'SELECT index_name, column_name, non_unique, sub_part FROM ' . $catalog( 'statistics' )
\t\t\t\t. ' WHERE table_schema = ? AND table_name = ? ORDER BY seq_in_index',
\t\t\tarray( $schema, $table )
\t\t)->fetchAll( PDO::FETCH_NUM );
\t\tforeach ( $rows as list( $name, $column, $non_unique, $sub_part ) ) {
\t\t\t$indexes[ strtolower( $name ) ][0]   = 0 === (int) $non_unique;
\t\t\t$column                              = null === $column ? null : strtolower( $column );
\t\t\t$indexes[ strtolower( $name ) ][1][] = null === $column ? null : $whole( $column, $sub_part, $lengths[ $column ] ?? null );
\t\t}

\t\t$serves = function ( array $index, bool $unique, array $columns ): bool {
\t\t\tif ( ! $unique ) {
\t\t\t\treturn array_slice( $index[1], 0, count( $columns ) ) === $columns;
\t\t\t}
\t\t\treturn $index[0] && count( $index[1] ) === count( $columns ) && ! array_diff( $columns, $index[1] );
\t\t};
\t\t$new_name = function ( $column ) use ( $renamed ) {
\t\t\treturn null === $column ? null : $renamed[ $column ] ?? $column;
\t\t};
\t\t$after_lengths = array();
\t\tforeach ( $lengths as $column => $length ) {
\t\t\t$after_lengths[ $new_name( $column ) ] = $length;
\t\t}
\t\t$after_lengths = $sizes + $after_lengths; // array_merge renumbers a column name such as 2024
\t\tforeach ( $added as $at => list( , $parts ) ) {
\t\t\t$added[ $at ][1] = array();
\t\t\tforeach ( $parts as list( $column, $prefix ) ) {
\t\t\t\t$added[ $at ][1][] = $whole( $column, $prefix, $after_lengths[ $column ] ?? null );
\t\t\t}
\t\t}
\t\tforeach ( $needs as list( $unique, $columns ) ) {
\t\t\t$lost = null;
\t\t\tforeach ( $drops as $lower => $name ) {
\t\t\t\tif ( isset( $indexes[ $lower ] ) && $serves( $indexes[ $lower ], $unique, $columns ) ) {
\t\t\t\t\t$lost = $name;
\t\t\t\t\tbreak;
\t\t\t\t}
\t\t\t}
\t\t\tif ( null === $lost ) {
\t\t\t\tcontinue;
\t\t\t}
\t\t\t$after = $added;
\t\t\tforeach ( array_diff_key( $indexes, $drops ) as $index ) {
\t\t\t\t$after[] = array( $index[0], array_map( $new_name, $index[1] ) );
\t\t\t}
\t\t\t$wanted = array_map( $new_name, $columns );
\t\t\tforeach ( $after as $index ) {
\t\t\t\tif ( $serves( $index, $unique, $wanted ) ) {
\t\t\t\t\tcontinue 2;
\t\t\t\t}
\t\t\t}
\t\t\t$message = "Cannot drop index '$lost': needed in a foreign key constraint";
\t\t\tthrow $this->new_driver_exception( "SQLSTATE[HY000]: General error: 1553 $message", 'HY000', null, array( 'HY000', 1553, $message ) );
\t\t}
\t}

"""


def patch(source):
    for old, new in [(ALTER, ALTER + IN_ALTER), (DROP, IN_DROP + PRIMARY + DROP), (REBUILD, "\t\t\t\t\t\t$this->pf_parent_rebuild( $table_name ); // pagefeather#5230\n" + REBUILD), (OFF, IN_OFF), (CHECK, IN_CHECK), (ITEMS, IN_ITEMS), (TRUNCATE, "\t\t$this->pf_truncate( $table_name ); // pagefeather#5242\n"), (SEQUENCE, SEQUENCE.replace("name = ?", "name = ? COLLATE NOCASE")), (BEFORE, REAL_KEYS + METHODS + BEFORE)]:
        if source.count(old) != 1:
            sys.exit("patch-fk-index: anchor not found once: " + old.strip().splitlines()[0])
        source = source.replace(old, new)
    return source


if __name__ == "__main__":
    path = sys.argv[1]
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    text = patch(text)  # before the file is opened for writing, so that a failed patch leaves it as it was
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
