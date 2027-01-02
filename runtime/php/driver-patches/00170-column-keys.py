# Build-time patch of the pinned SQLite driver (pagefeather#5243): keys written in a column definition.
#
# The driver reads each KEY word in a column definition as PRIMARY KEY, so `UNIQUE KEY` made a primary key, forced the
# column NOT NULL, and failed with a catalog error when the table had a primary key. MySQL reads `UNIQUE KEY` as
# UNIQUE. This patch also:
#   - answers MySQL's error 1068 for a second primary key, before the first write;
#   - records the unique key that SERIAL (BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE) makes;
#   - keeps a primary key when the AUTO_INCREMENT column is a different column. SQLite puts its own primary key on the
#     AUTO_INCREMENT column, so the driver dropped the real one and took the same key two times;
#   - records no prefix length when a CHAR or BINARY prefix is the whole column, as MySQL does.
#
# SQLite keeps the primary key of a table with an AUTO_INCREMENT column as an index of its own, made after the copy of
# the rows. Without one commit for the whole rebuild (D1, Bunny Database, Deno), rows that break that key left the new
# table with no index. This patch reads for such rows before the first write, answers MySQL's error 1062, makes that
# index last, and keeps letter case in it for a _bin or _cs column.
#
# It does not change tables that are there. It stops the build when a text it expects is not there. A new driver ref
# then needs a look here.
import io
import os
import sys

engine = sys.argv[1]
folder = os.path.dirname(engine)
builder = os.path.join(folder, "class-wp-sqlite-information-schema-builder.php")
errors = os.path.join(folder, "class-wp-sqlite-information-schema-exception.php")
MARK = "// Build-time patch (pagefeather#5243)."

HELPERS = """\t/**
\t * True for PRIMARY KEY or KEY in a column definition. UNIQUE KEY is not one. pagefeather#5243
\t */
\tpublic static function pf_has_primary_attribute( WP_Parser_Node $node ): bool {
\t\tforeach ( array( 'columnAttribute', 'gcolAttribute' ) as $rule ) {
\t\t\tforeach ( $node->get_descendant_nodes( $rule ) as $attr ) {
\t\t\t\tif ( $attr->has_child_token( WP_MySQL_Lexer::KEY_SYMBOL ) && ! $attr->has_child_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) ) {
\t\t\t\t\treturn true;
\t\t\t\t}
\t\t\t}
\t\t}
\t\treturn false;
\t}

\tpublic static function pf_is_serial( WP_Parser_Node $node ): bool {
\t\t$type = $node->get_first_descendant_node( 'dataType' );
\t\treturn null !== $type && null !== $type->get_first_descendant_token( WP_MySQL_Lexer::SERIAL_SYMBOL );
\t}

\t/** The data type that a column definition gives. */
\tpublic function pf_data_type_of( WP_Parser_Node $node ): string {
\t\treturn (string) $this->get_column_data_types( $node )[0];
\t}

\t/** The collation that a column definition gives. */
\tpublic function pf_collation_of( WP_Parser_Node $node ): string {
\t\tlist( $data_type ) = $this->get_column_data_types( $node );
\t\treturn (string) $this->get_column_charset_and_collation( $node, $data_type )[1];
\t}

\t/** The lower case names of the keys of a table. A DROP CONSTRAINT can name a foreign key or a check instead. */
\tprivate function pf_index_names( bool $table_is_temporary, string $table_name ): array {
\t\t$names = $this->connection->query(
\t\t\t'SELECT DISTINCT index_name FROM ' . $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'statistics' ) ) . '
\t\t\tWHERE table_schema = ? AND table_name = ?',
\t\t\tarray( self::SAVED_DATABASE_NAME, $table_name )
\t\t)->fetchAll( PDO::FETCH_COLUMN );
\t\treturn array_map( 'strtolower', $names );
\t}

\t/** Do these actions drop a key of the table? A DROP CONSTRAINT can name a foreign key or a check, with a key of the same name. */
\tprivate function pf_drops_an_index( bool $table_is_temporary, string $table_name, array $actions ): bool {
\t\t$keys = array_filter(
\t\t\t$actions,
\t\t\tfunction ( $action ) use ( $table_is_temporary, $table_name ) {
\t\t\t\tif ( WP_MySQL_Lexer::DROP_SYMBOL !== $action->get_first_child_token()->id || ! $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) {
\t\t\t\t\treturn true;
\t\t\t\t}
\t\t\t\t$types = $this->connection->query(
\t\t\t\t\t'SELECT constraint_type FROM ' . $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'table_constraints' ) ) . '
\t\t\t\t\tWHERE table_schema = ? AND table_name = ? AND constraint_name = ?',
\t\t\t\t\tarray( self::SAVED_DATABASE_NAME, $table_name, $this->get_value( $action->get_first_child_node( 'identifier' ) ) )
\t\t\t\t)->fetchAll( PDO::FETCH_COLUMN );
\t\t\t\treturn (bool) array_intersect( array( 'UNIQUE', 'PRIMARY KEY' ), $types );
\t\t\t}
\t\t);
\t\treturn (bool) array_intersect( $this->pf_dropped_keys( $keys ), $this->pf_index_names( $table_is_temporary, $table_name ) );
\t}

\t/** $name, or $name_2 and so on: a free key name, and never PRIMARY. */
\tprivate function pf_free_index_name( string $table_name, string $name ): string {
\t\t$taken   = $this->pf_index_names( $this->temporary_table_exists( $table_name ), $table_name );
\t\t$taken[] = 'primary';
\t\t$free    = $name;
\t\tfor ( $i = 2; in_array( strtolower( $free ), $taken, true ); ++$i ) {
\t\t\t$free = $name . '_' . $i;
\t\t}
\t\treturn $free;
\t}

\t/** The one-column unique keys of a column, without the primary key. */
\tprivate function pf_unique_keys_of( bool $table_is_temporary, string $table_name, string $column_name ): array {
\t\treturn $this->connection->query(
\t\t\t'SELECT index_name FROM ' . $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'statistics' ) ) . "
\t\t\tWHERE table_schema = ? AND table_name = ? AND non_unique = 0 AND index_name != 'PRIMARY' COLLATE BINARY
\t\t\tGROUP BY index_name HAVING COUNT(*) = 1 AND MAX(column_name) = ? COLLATE NOCASE",
\t\t\tarray( self::SAVED_DATABASE_NAME, $table_name, $column_name )
\t\t)->fetchAll( PDO::FETCH_COLUMN );
\t}

\t/**
\t * MODIFY and CHANGE add no second unique key to a column that has one. So a DROP INDEX of that key later in the same
\t * statement would leave the column with none: that is refused before the first write.
\t */
\tprivate function pf_check_unique_drop( bool $table_is_temporary, string $table_name, array $actions ): void {
\t\t// With a column that leaves or gets a new name, the keys of the catalog no longer say what is left.
\t\tif ( $this->pf_drops_an_index( $table_is_temporary, $table_name, $actions ) && $this->pf_has_unique_attribute( $actions ) && $this->pf_drops_or_renames_column( $actions ) ) {
\t\t\tthrow WP_SQLite_Information_Schema_Exception::unique_key_with_column_change();
\t\t}
\t\tforeach ( $actions as $at => $action ) {
\t\t\t$token      = $action->get_first_child_token()->id;
\t\t\t$definition = $action->get_first_descendant_node( 'fieldDefinition' );
\t\t\tif ( ( WP_MySQL_Lexer::MODIFY_SYMBOL !== $token && WP_MySQL_Lexer::CHANGE_SYMBOL !== $token ) || null === $definition
\t\t\t\t|| self::pf_has_primary_attribute( $definition )
\t\t\t\t|| ( null === $definition->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) && ! self::pf_is_serial( $definition ) ) ) {
\t\t\t\tcontinue;
\t\t\t}
\t\t\t$keys = array_map( 'strtolower', $this->pf_unique_keys_of( $table_is_temporary, $table_name, $this->get_value( $action->get_first_child_node( 'fieldIdentifier' ) ) ) );
\t\t\t$left = array_diff( $keys, $this->pf_dropped_keys( $actions ) );
\t\t\tif ( ! $left && array_intersect( $keys, $this->pf_dropped_keys( array_slice( $actions, $at + 1 ) ) ) ) {
\t\t\t\tthrow WP_SQLite_Information_Schema_Exception::unique_key_dropped();
\t\t\t}
\t\t}
\t}

\t/** Does a column definition of these actions say UNIQUE or SERIAL? */
\tprivate function pf_has_unique_attribute( array $actions ): bool {
\t\tforeach ( $actions as $action ) {
\t\t\tforeach ( $action->get_descendant_nodes( 'fieldDefinition' ) as $definition ) {
\t\t\t\tif ( null !== $definition->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || self::pf_is_serial( $definition ) ) {
\t\t\t\t\treturn true;
\t\t\t\t}
\t\t\t}
\t\t}
\t\treturn false;
\t}

\tprivate function pf_drops_or_renames_column( array $actions ): bool {
\t\tforeach ( $actions as $action ) {
\t\t\t$token = $action->get_first_child_token()->id;
\t\t\t$field = $action->get_first_child_node( 'fieldIdentifier' );
\t\t\tif ( null === $field || $action->has_child_node( 'keyOrIndex' ) || $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL )
\t\t\t\t|| $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) {
\t\t\t\tcontinue;
\t\t\t}
\t\t\tif ( WP_MySQL_Lexer::DROP_SYMBOL === $token || WP_MySQL_Lexer::RENAME_SYMBOL === $token ) {
\t\t\t\treturn true;
\t\t\t}
\t\t\tif ( WP_MySQL_Lexer::CHANGE_SYMBOL === $token
\t\t\t\t&& 0 !== strcasecmp( $this->get_value( $field ), $this->get_value( $action->get_first_child_node( 'identifier' ) ) ) ) {
\t\t\t\treturn true;
\t\t\t}
\t\t}
\t\treturn false;
\t}

\t/** The lower case names of the keys that these actions drop. */
\tprivate function pf_dropped_keys( array $actions ): array {
\t\t$names = array();
\t\tforeach ( $actions as $action ) {
\t\t\tif ( WP_MySQL_Lexer::DROP_SYMBOL === $action->get_first_child_token()->id
\t\t\t\t&& ( $action->has_child_node( 'keyOrIndex' ) || $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) ) {
\t\t\t\t$name = $action->get_first_child_node( 'indexRef' ) ?? $action->get_first_child_node( 'identifier' );
\t\t\t\tif ( null !== $name ) {
\t\t\t\t\t$names[] = strtolower( $this->get_value( $name ) );
\t\t\t\t}
\t\t\t}
\t\t}
\t\treturn $names;
\t}

\t/**
\t * MySQL's error 1068. $existing is 1 when the table keeps a primary key that it has now.
\t */
\tprivate function pf_check_one_primary_key( WP_Parser_Node $node, int $existing ): void {
\t\t$added = 0;
\t\tforeach ( $node->get_descendant_nodes( 'fieldDefinition' ) as $field ) {
\t\t\t$added += self::pf_has_primary_attribute( $field ) ? 1 : 0;
\t\t}
\t\tforeach ( $node->get_descendant_nodes( 'tableConstraintDef' ) as $constraint ) {
\t\t\t$added += null !== $constraint->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) ? 1 : 0;
\t\t}
\t\tif ( $added > 0 && $existing + $added > 1 ) {
\t\t\tthrow WP_SQLite_Information_Schema_Exception::multiple_primary_key();
\t\t}
\t}

\t/** The lower case names of the primary key columns. An older version left COLUMN_KEY empty after MODIFY and CHANGE (pagefeather#5263). */
\tpublic function pf_primary_columns( bool $table_is_temporary, string $table_name ): array {
\t\t$columns = $this->connection->query(
\t\t\t'SELECT column_name FROM ' . $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'statistics' ) ) . "
\t\t\tWHERE table_schema = ? AND table_name = ? AND index_name = 'PRIMARY' COLLATE BINARY",
\t\t\tarray( self::SAVED_DATABASE_NAME, $table_name )
\t\t)->fetchAll( PDO::FETCH_COLUMN );
\t\treturn array_map( 'strtolower', $columns );
\t}

\t/**
\t * 1 when the table has a primary key and this ALTER TABLE does not drop it, else 0.
\t */
\tprivate function pf_kept_primary_key( bool $table_is_temporary, string $table_name, array $actions ): int {
\t\t$left = $this->pf_primary_columns( $table_is_temporary, $table_name );
\t\tforeach ( $actions as $action ) {
\t\t\tif ( WP_MySQL_Lexer::DROP_SYMBOL !== $action->get_first_child_token()->id ) {
\t\t\t\tcontinue;
\t\t\t}
\t\t\tif ( $action->has_child_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) ) {
\t\t\t\treturn 0;
\t\t\t}
\t\t\tif ( $action->has_child_node( 'keyOrIndex' ) || $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) {
\t\t\t\t$name = $action->get_first_child_node( 'indexRef' ) ?? $action->get_first_child_node( 'identifier' );
\t\t\t\tif ( null !== $name && 'primary' === strtolower( $this->get_value( $name ) ) ) {
\t\t\t\t\treturn 0;
\t\t\t\t}
\t\t\t} elseif ( ! $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) && null !== $action->get_first_child_node( 'fieldIdentifier' ) ) {
\t\t\t\t$left = array_diff( $left, array( strtolower( $this->get_value( $action->get_first_child_node( 'fieldIdentifier' ) ) ) ) );
\t\t\t}
\t\t}
\t\treturn count( $left ) > 0 ? 1 : 0;
\t}

"""

ENGINE_HELPERS = """\t/** @var array|null The columns of the primary key that the last CREATE statement makes as an index of its own. */
\tprivate $pf_primary_parts = null;

	/** @var array|null The columns after the ALTER TABLE, from pf_alter_primary_parts(). pagefeather#5253 */
	private $pf_after = null;

\t/** A key column as SQL. It keeps letter case for a _bin or _cs column. */
\tprivate function pf_key_part( string $column, ?string $collation ): string {
\t\treturn $this->quote_sqlite_identifier( $column ) . ( preg_match( '/_(bin|cs)$/i', (string) $collation ) ? ' COLLATE BINARY' : '' );
\t}

\t/** A key column as the rebuild writes it: with the affinity of the new type, and compared with the new collation. */
\tprivate function pf_written_value( string $column, string $type, ?string $collation ): string {
\t\t$sqlite = self::DATA_TYPE_STRING_MAP[ strtolower( $type ) ] ?? null;
\t\tif ( null === $sqlite ) {
\t\t\treturn $this->pf_key_part( $column, $collation );
\t\t}
\t\t$old   = $this->quote_sqlite_identifier( $column );
\t\t$value = "CAST($old AS $sqlite)";
\t\t// A number column converts only a text that is a number as a whole ('1e3' is 1000, '1a' stays text). A
\t\t// comparison with a number converts the same way. An integer column stores 1.0 as 1, which a text column compares
\t\t// as '1' (pagefeather#5289).
\t\tif ( 'INTEGER' === $sqlite || 'REAL' === $sqlite ) {
\t\t\t$number = "CAST($old AS NUMERIC)";
\t\t\t$value  = "CASE WHEN $number = $old THEN " . ( 'REAL' === $sqlite ? $value : "CASE WHEN CAST($number AS INTEGER) = $number THEN CAST($number AS INTEGER) ELSE $number END" ) . " ELSE $old END";
\t\t}
\t\tif ( 'TEXT' === $sqlite ) {
\t\t\t$value .= preg_match( '/_(bin|cs)$/i', (string) $collation ) ? ' COLLATE BINARY' : ' COLLATE NOCASE';
\t\t}
\t\treturn $value;
\t}

\t/**
\t * MySQL's error 1062 when rows of the table break the key that the rebuild adds. $parts are its columns that the
\t * table has now; a new column has one value for every row, so it is not in them.
\t */
\tprivate function pf_require_primary_rows( string $table, array $parts, string $in = '', string $key = 'PRIMARY' ): void {
\t\t$from = $in . $this->quote_sqlite_identifier( $table );
\t\t$list = implode( ', ', $parts );
\t\t$sql  = "SELECT '' FROM $from LIMIT 1 OFFSET 1";
\t\tif ( $parts ) {
\t\t\t$where = implode( ' IS NOT NULL AND ', $parts ) . ' IS NOT NULL';
\t\t\t$sql   = "SELECT $list FROM $from WHERE $where GROUP BY $list HAVING COUNT(*) > 1 LIMIT 1";
\t\t}
\t\t$row = $this->execute_sqlite_query( $sql )->fetch( PDO::FETCH_NUM );
\t\tif ( false === $row ) {
\t\t\treturn;
\t\t}
\t\t$this->pf_list = null;
\t\t// As MySQL, at most 64 characters of a value. Bytes that are not UTF-8 are written in hex.
\t\t$row = array_map(
\t\t\tfunction ( $value ) {
\t\t\t\t$text = (string) $value;
\t\t\t\tif ( ! preg_match( '//u', $text ) ) {
\t\t\t\t\t$text = '0x' . bin2hex( substr( $text, 0, 31 ) );
\t\t\t\t}
\t\t\t\tpreg_match( '/^.{0,64}/us', $text, $cut );
\t\t\t\treturn $cut[0];
\t\t\t},
\t\t\t$row
\t\t);
\t\t$message       = "Duplicate entry '" . implode( '-', $row ) . "' for key '$key'";
\t\tthrow $this->new_driver_exception( "SQLSTATE[23000]: Integrity constraint violation: 1062 $message", '23000', null, array( '23000', 1062, $message ) );
\t}

\t/**
\t * The same columns for the table that an ALTER TABLE makes, read from the statement, or null when that table has no
\t * such index. $columns are the catalog rows from before the statement, and $old_key the primary key columns.
\t */
\tprivate function pf_alter_primary_parts( array $columns, array $old_key, WP_Parser_Node $node ): ?array {
\t\t$name = function ( $of ) {
\t\t\treturn strtolower( $this->unquote_sqlite_identifier( $this->translate( $of ) ) );
\t\t};
\t\t$made = function ( $old, WP_Parser_Node $definition, bool $key ) {
\t\t\treturn array(
\t\t\t\t'old'       => $old,
\t\t\t\t'key'       => $key,
\t\t\t\t'new_key'   => WP_SQLite_Information_Schema_Builder::pf_has_primary_attribute( $definition ),
\t\t\t\t'auto'      => null !== $definition->get_first_descendant_token( WP_MySQL_Lexer::AUTO_INCREMENT_SYMBOL ) || WP_SQLite_Information_Schema_Builder::pf_is_serial( $definition ),
\t\t\t\t'collation' => null === $old ? '' : $this->information_schema_builder->pf_collation_of( $definition ),
\t\t\t\t'type'      => $this->information_schema_builder->pf_data_type_of( $definition ),
\t\t\t);
\t\t};
\t\t$actions = $node->get_descendant_nodes( 'alterListItem' );
\t\t$after   = array(); // lower case name => the column after the statement
\t\tforeach ( $columns as $column ) {
\t\t\t$after[ $column['COLUMN_NAME_LOWERCASE'] ] = array(
\t\t\t\t'old'       => $column['COLUMN_NAME'],
\t\t\t\t'key'       => in_array( $column['COLUMN_NAME_LOWERCASE'], $old_key, true ),
\t\t\t\t'new_key'   => false,
\t\t\t\t'auto'      => str_contains( $column['EXTRA'], 'auto_increment' ),
\t\t\t\t'collation' => $column['COLLATION_NAME'],
\t\t\t\t'type'      => $column['DATA_TYPE'],
\t\t\t);
\t\t}
\t\t$added  = array(); // the columns of ADD PRIMARY KEY (...)
\t\t$before = $after; // CHANGE, MODIFY and RENAME name a column as it was before the statement,
\t\t$moved  = array(); // so RENAME b TO c and RENAME c TO b in one statement move each column one time
\t\t$unkey  = false; // DROP PRIMARY KEY
\t\tforeach ( $actions as $action ) {
\t\t\t$token = $action->get_first_child_token()->id;
\t\t\t$field = $action->get_first_child_node( 'fieldIdentifier' );
\t\t\tif ( WP_MySQL_Lexer::DROP_SYMBOL === $token ) {
\t\t\t\t$key = $action->get_first_child_node( 'indexRef' ) ?? $action->get_first_child_node( 'identifier' );
\t\t\t\tif ( $action->has_child_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) || ( null !== $key && 'primary' === $name( $key )
\t\t\t\t\t&& ( $action->has_child_node( 'keyOrIndex' ) || $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) ) ) {
\t\t\t\t\t$unkey = true;
\t\t\t\t} elseif ( null !== $field && ! $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
\t\t\t\t\tunset( $after[ $name( $field ) ] );
\t\t\t\t}
\t\t\t} elseif ( WP_MySQL_Lexer::CHANGE_SYMBOL === $token || WP_MySQL_Lexer::MODIFY_SYMBOL === $token || WP_MySQL_Lexer::RENAME_SYMBOL === $token ) {
\t\t\t\t$old = null === $field ? null : $name( $field );
\t\t\t\tif ( null === $old || ! isset( $before[ $old ] ) ) {
\t\t\t\t\tcontinue;
\t\t\t\t}
\t\t\t\t$column = $before[ $old ];
\t\t\t\t$new    = WP_MySQL_Lexer::MODIFY_SYMBOL === $token ? $old : $name( $action->get_first_child_node( 'identifier' ) );
\t\t\t\tunset( $after[ $old ] );
\t\t\t\t$definition    = $action->get_first_descendant_node( 'fieldDefinition' );
\t\t\t\t$moved[ $new ] = null === $definition ? $column : $made( $column['old'], $definition, $column['key'] );
\t\t\t} elseif ( WP_MySQL_Lexer::ADD_SYMBOL === $token ) {
\t\t\t\t$list = $action->get_first_child_node( 'tableElementList' );
\t\t\t\tif ( null !== $list ) {
\t\t\t\t\tforeach ( $list->get_descendant_nodes( 'columnDefinition' ) as $definition ) {
\t\t\t\t\t\t$after[ $name( $definition->get_first_child_node( 'fieldIdentifier' ) ) ] = $made( null, $definition, false );
\t\t\t\t\t}
\t\t\t\t} elseif ( null !== $action->get_first_descendant_node( 'fieldDefinition' ) ) {
\t\t\t\t\t$after[ $name( $action->get_first_child_node( 'identifier' ) ) ] = $made( null, $action->get_first_descendant_node( 'fieldDefinition' ), false );
\t\t\t\t}
\t\t\t\tforeach ( $action->get_descendant_nodes( 'tableConstraintDef' ) as $constraint ) {
\t\t\t\t\tif ( null !== $constraint->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) ) {
\t\t\t\t\t\tforeach ( $constraint->get_descendant_nodes( 'keyPart' ) as $part ) {
\t\t\t\t\t\t\t$added[] = $name( $part->get_first_child_node( 'identifier' ) );
\t\t\t\t\t\t}
\t\t\t\t\t}
\t\t\t\t}
\t\t\t}
\t\t}
\t\t$after = array_diff_key( $after, $moved ) + $moved;
\t\tif ( $unkey ) {
\t\t\tforeach ( $after as &$column ) {
\t\t\t\t$column['key'] = false;
\t\t\t}
\t\t\tunset( $column );
\t\t}
\t\tforeach ( $added as $column ) {
\t\t\tif ( isset( $after[ $column ] ) ) {
\t\t\t\t$after[ $column ]['new_key'] = true;
\t\t\t}
\t\t}
\t\t$this->pf_after = $after; // for patch-unique-keys.py
\t\t$kept = array_filter( array_column( $after, 'key' ) );
\t\tif ( $kept && array_filter( array_column( $after, 'new_key' ) ) ) {
\t\t\treturn null; // a second primary key: record_alter_table() answers 1068
\t\t}
\t\t$auto  = null;
\t\t$parts = array();
\t\tforeach ( $after as $lower => $column ) {
\t\t\t$auto = $column['auto'] ? $lower : $auto;
\t\t\tif ( $column['key'] || $column['new_key'] ) {
\t\t\t\t$parts[ $lower ] = $column;
\t\t\t}
\t\t}
\t\t// Is the primary key an index of its own now? Then rows can hold it two times, and a rebuild that puts it in the
\t\t// table again fails too.
\t\t$old_auto = array();
\t\tforeach ( $columns as $column ) {
\t\t\tif ( str_contains( $column['EXTRA'], 'auto_increment' ) ) {
\t\t\t\t$old_auto[] = $column['COLUMN_NAME_LOWERCASE'];
\t\t\t}
\t\t}
\t\t$had_own  = $old_auto && $old_key && ( 1 !== count( $old_key ) || $old_auto !== array_values( $old_key ) );
\t\t$gets_own = null !== $auto && array( $auto ) !== array_keys( $parts );
\t\t// No such index; or a new AUTO_INCREMENT column is in the key, and it numbers the rows.
\t\tif ( ! $parts || ( ! $had_own && ! $gets_own ) || ( null !== $auto && isset( $parts[ $auto ] ) && null === $parts[ $auto ]['old'] ) ) {
\t\t\treturn null;
\t\t}
\t\t$sql = array();
\t\tforeach ( $parts as $column ) {
\t\t\tif ( null !== $column['old'] ) {
\t\t\t\t// A key that goes back into the table compares with the collation of its column, also for a _bin one.
\t\t\t\t$sql[] = $this->pf_written_value( $column['old'], $column['type'], $gets_own ? $column['collation'] : '' );
\t\t\t}
\t\t}
\t\treturn $sql;
\t}

"""

# file -> (old, new)
PATCHES = {
    builder: [
        # A unique key that an older driver named `primary` is not the primary key.
        ("WHEN MAX(s.index_name = 'PRIMARY') THEN 'PRI'\n", "WHEN MAX(s.index_name = 'PRIMARY' COLLATE BINARY) THEN 'PRI'\n"),
        ("WHEN MAX(s.index_name = 'PRIMARY') THEN 'NO'\n", "WHEN MAX(s.index_name = 'PRIMARY' COLLATE BINARY) THEN 'NO'\n"),
        ("\t/**\n\t * Analyze DROP TABLE statement", HELPERS + "\t/**\n\t * Analyze DROP TABLE statement"),
        (
            "\t\t// 1. Table.\n",
            "\t\t" + MARK + "\n\t\t$this->pf_check_one_primary_key( $node, 0 );\n\n\t\t// 1. Table.\n",
        ),
        (
            "\t\t$table_is_temporary = $this->temporary_table_exists( $table_name );\n\t\t$pf_order",
            "\t\t$table_is_temporary = $this->temporary_table_exists( $table_name );\n"
            "\t\t$this->pf_check_one_primary_key( $node, $this->pf_kept_primary_key( $table_is_temporary, $table_name, $actions ) ); "
            + MARK + "\n"
            "\t\t$this->pf_check_unique_drop( $table_is_temporary, $table_name, $actions );\n\t\t$pf_order",
        ),
        (
            "\t\t$index_data = $this->extract_column_statistics_data( $table_name, $column_name, $node, true );\n"
            "\t\tif ( null !== $index_data ) {\n"
            "\t\t\t$this->insert_values(\n"
            "\t\t\t\t$this->get_table_name( $table_is_temporary, 'statistics' ),\n"
            "\t\t\t\t$index_data\n"
            "\t\t\t);\n",
            "\t\t$index_data = $this->extract_column_statistics_data( $table_name, $column_name, $node, 'YES' === $column_data['is_nullable'] );\n"
            "\t\tif ( null !== $index_data ) {\n"
            "\t\t\tif ( 'PRIMARY' !== $index_data['index_name'] ) {\n"
            "\t\t\t\t$index_data['index_name'] = $this->pf_free_index_name( $table_name, $index_data['index_name'] );\n"
            "\t\t\t}\n"
            "\t\t\t$this->insert_values(\n"
            "\t\t\t\t$this->get_table_name( $table_is_temporary, 'statistics' ),\n"
            "\t\t\t\t$index_data\n"
            "\t\t\t);\n"
            "\t\t\t$this->sync_column_key_info( $table_is_temporary, $table_name ); " + MARK + "\n",
        ),
        (
            "\t\t\t'YES' === $column_data['is_nullable']\n\t\t);\n\t\tif ( null !== $index_data ) {\n",
            "\t\t\t'YES' === $column_data['is_nullable']\n\t\t);\n"
            "\t\tif ( null !== $index_data && 'PRIMARY' !== $index_data['index_name'] ) { " + MARK + "\n"
            "\t\t\tif ( $this->pf_unique_keys_of( $table_is_temporary, $table_name, $new_column_name ) ) {\n"
            "\t\t\t\t$this->sync_column_key_info( $table_is_temporary, $table_name );\n"
            "\t\t\t\treturn;\n"
            "\t\t\t}\n"
            "\t\t\t$index_data['index_name'] = $this->pf_free_index_name( $table_name, $index_data['index_name'] );\n"
            "\t\t}\n"
            "\t\tif ( null !== $index_data ) {\n",
        ),
        (
            "\t\t\t$index_name = $has_inline_primary_key ? 'PRIMARY' : $column_name;\n",
            "\t\t\t$index_name = $has_inline_primary_key ? 'PRIMARY' : $column_name;\n"
            "\t\t\tif ( ! $has_inline_primary_key && 0 === stripos( $column_name, 'primary' ) ) { " + MARK + "\n"
            "\t\t\t\t$index_name = $this->pf_free_index_name( $table_name, $column_name );\n"
            "\t\t\t}\n",
        ),
        (
            "\t\t\twhile ( in_array( $new_name, $existing_indices, true ) ) {\n",
            "\t\t\twhile ( in_array( strtolower( $new_name ), array_map( 'strtolower', $existing_indices ), true ) ) { " + MARK + "\n",
        ),
        (
            "\t\t\t// The name is not used - we can use it as-is.\n",
            "\t\t\tif ( 'primary' === strtolower( $name ) ) { " + MARK + "\n"
            "\t\t\t\t$existing_indices[] = $name;\n"
            "\t\t\t}\n\n"
            "\t\t\t// The name is not used - we can use it as-is.\n",
        ),
        (
            "\t\t$has_inline_primary_key = null !== $node->get_first_descendant_token( WP_MySQL_Lexer::KEY_SYMBOL );\n"
            "\t\t$has_inline_unique_key  = null !== $node->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL );\n",
            "\t\t$has_inline_primary_key = self::pf_has_primary_attribute( $node ); " + MARK + "\n"
            "\t\t$has_inline_unique_key  = null !== $node->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || self::pf_is_serial( $node );\n",
        ),
        (
            "\t\t$is_primary = $node->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL );\n"
            "\t\t$is_unique  = $node->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL );\n",
            "\t\t$is_primary = $node->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) || self::pf_has_primary_attribute( $node ); " + MARK + "\n"
            "\t\t$is_unique  = $node->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || self::pf_is_serial( $node );\n",
        ),
        (
            "\t\t\tif ( $attr->has_child_token( WP_MySQL_Lexer::KEY_SYMBOL ) ) {\n\t\t\t\treturn 'NO';\n",
            "\t\t\tif ( $attr->has_child_token( WP_MySQL_Lexer::KEY_SYMBOL ) && ! $attr->has_child_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) ) {\n\t\t\t\treturn 'NO';\n",
        ),
        (
            "\t\tif (\n\t\t\tnull !== $node->get_first_descendant_token( WP_MySQL_Lexer::KEY_SYMBOL )\n\t\t) {\n",
            "\t\tif ( self::pf_has_primary_attribute( $node ) ) { " + MARK + "\n",
        ),
        (
            "\t\tif ( $node->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) ) {\n\t\t\treturn 'PRIMARY KEY';\n\t\t}\n"
            "\t\tif ( $node->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) ) {\n",
            "\t\tif ( $node->get_first_descendant_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) || self::pf_has_primary_attribute( $node ) ) {\n\t\t\treturn 'PRIMARY KEY';\n\t\t}\n"
            "\t\tif ( $node->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || self::pf_is_serial( $node ) ) {\n",
        ),
        (
            "\t\t\t$statistics_data[] = array(\n",
            "\t\t\t// MySQL stores no prefix length for a prefix that is the whole column. pagefeather#5243\n"
            "\t\t\tif ( null !== $sub_part && (int) $column_info_map[ $column_name ]['CHARACTER_MAXIMUM_LENGTH'] === $sub_part\n"
            "\t\t\t\t&& in_array( $column_info_map[ $column_name ]['DATA_TYPE'], array( 'char', 'varchar', 'binary', 'varbinary' ), true ) ) {\n"
            "\t\t\t\t$sub_part = null;\n"
            "\t\t\t}\n\n"
            "\t\t\t$statistics_data[] = array(\n",
        ),
    ],
    errors: [
        (
            "\tconst TYPE_DUPLICATE_KEY_NAME             = 'duplicate-key-name';\n",
            "\tconst TYPE_DUPLICATE_KEY_NAME             = 'duplicate-key-name';\n"
            "\tconst TYPE_MULTIPLE_PRIMARY_KEY           = 'multiple-primary-key'; " + MARK + "\n"
            "\tconst TYPE_UNIQUE_KEY_DROPPED             = 'unique-key-dropped';\n"
            "\tconst TYPE_UNIQUE_KEY_WITH_COLUMN_CHANGE  = 'unique-key-with-column-change';\n",
        ),
        (
            "\t/**\n\t * Create a duplicate key name exception.\n",
            "\tpublic static function multiple_primary_key(): WP_SQLite_Information_Schema_Exception {\n"
            "\t\treturn new self( self::TYPE_MULTIPLE_PRIMARY_KEY, 'Multiple primary key defined', array() );\n"
            "\t}\n\n"
            "\tpublic static function unique_key_dropped(): WP_SQLite_Information_Schema_Exception {\n"
            "\t\treturn new self( self::TYPE_UNIQUE_KEY_DROPPED, 'Unique key dropped', array() );\n"
            "\t}\n\n"
            "\tpublic static function unique_key_with_column_change(): WP_SQLite_Information_Schema_Exception {\n"
            "\t\treturn new self( self::TYPE_UNIQUE_KEY_WITH_COLUMN_CHANGE, 'Unique key with column change', array() );\n"
            "\t}\n\n"
            "\t/**\n\t * Create a duplicate key name exception.\n",
        ),
    ],
    engine: [
        (
            "\t/**\n\t * Recreate an existing table using data in the information schema.\n",
            ENGINE_HELPERS + "\t/**\n\t * Recreate an existing table using data in the information schema.\n",
        ),
        (
            "\t\t\t\t\tLOWER(COLUMN_NAME) AS COLUMN_NAME_LOWERCASE\n",
            "\t\t\t\t\tLOWER(COLUMN_NAME) AS COLUMN_NAME_LOWERCASE,\n\t\t\t\t\tEXTRA, COLLATION_NAME, DATA_TYPE\n",
        ),
        (
            "\t\t\t$this->pf_keep( array( $table_name ) );\n\t\t\t$this->information_schema_builder->record_alter_table( $node );\n",
            # The rows are read only when the record and the table agree on the key columns. After a stopped change they
            # do not: the rebuild then answers "no such column", and the record is repaired.
            "\t\t\t$pf_key   = $this->information_schema_builder->pf_primary_columns( $table_is_temporary, $table_name ); " + MARK + "\n"
            "\t\t\t$pf_real  = $this->execute_sqlite_query( 'SELECT lower(name) FROM pragma_table_info(?)', array( $table_name ) )->fetchAll( PDO::FETCH_COLUMN );\n"
            "\t\t\t$pf_there = array_intersect( array_column( $column_names, 'COLUMN_NAME_LOWERCASE' ), $pf_real );\n"
            "\t\t\t$pf_parts = array_diff( $pf_key, $pf_there ) ? null : $this->pf_alter_primary_parts( $column_names, $pf_key, $node );\n"
            "\t\t\tif ( null !== $pf_parts ) {\n"
            "\t\t\t\t$this->pf_require_primary_rows( $table_name, $pf_parts );\n"
            "\t\t\t}\n"
            "\t\t\t$this->pf_keep( array( $table_name ) );\n\t\t\t$this->information_schema_builder->record_alter_table( $node );\n",
        ),
        (
            "\t\tif ( null === $column_map ) {\n\t\t\t$column_names = array_keys( $column_types );\n",
            "\t\t$pf_unchecked = null === $column_map; // ALTER TABLE has read the rows before its first write. " + MARK + "\n"
            "\t\tif ( null === $column_map ) {\n\t\t\t$column_names = array_keys( $column_types );\n",
        ),
        (
            "\t\t$constraint_queries    = array_slice( $queries, 1 );\n",
            "\t\t$constraint_queries    = array_slice( $queries, 1 );\n"
            "\t\tif ( $pf_unchecked && null !== $this->pf_primary_parts ) {\n"
            "\t\t\t$this->pf_require_primary_rows( $table_name, $this->pf_primary_parts );\n"
            "\t\t}\n",
        ),
        (
            "\t\tforeach ( $this->execute_sqlite_query( 'SELECT table_name FROM ' . $catalog( 'tables' ) . ' WHERE table_schema = ?', array( $schema ) )->fetchAll( PDO::FETCH_COLUMN ) as $name ) {\n"
            "\t\t\t$tables[ strtolower( $name ) ] = $name;\n"
            "\t\t}\n",
            "\t\t$pf_own   = array(); // tables whose primary key is an index of its own. " + MARK + "\n"
            "\t\t$pf_check = array();\n"
            "\t\t$pf_sql   = 'SELECT t.table_name, EXISTS (SELECT 1 FROM ' . $catalog( 'columns' ) . ' c JOIN ' . $catalog( 'statistics' ) . \" s ON s.table_schema = c.table_schema AND s.table_name = c.table_name\n"
            "\t\t\tWHERE c.table_schema = t.table_schema AND c.table_name = t.table_name AND c.extra LIKE '%auto_increment%' AND s.index_name = 'PRIMARY' COLLATE BINARY AND s.column_name != c.column_name)\n"
            "\t\t\tFROM \" . $catalog( 'tables' ) . ' t WHERE t.table_schema = ?';\n"
            "\t\tforeach ( $this->execute_sqlite_query( $pf_sql, array( $schema ) )->fetchAll( PDO::FETCH_NUM ) as list( $name, $own ) ) {\n"
            "\t\t\t$tables[ strtolower( $name ) ] = $name;\n"
            "\t\t\tif ( $own ) {\n"
            "\t\t\t\t$pf_own[ strtolower( $name ) ] = $name;\n"
            "\t\t\t}\n"
            "\t\t}\n",
        ),
        (
            "\t\t\tunset( $constraints[ $old ], $tables[ $old ] );\n",
            "\t\t\tif ( isset( $pf_own[ $old ] ) ) {\n"
            "\t\t\t\t$pf_check[ $old ] = $pf_own[ $old ];\n"
            "\t\t\t}\n"
            "\t\t\tunset( $constraints[ $old ], $tables[ $old ] );\n",
        ),
        (
            "\t\t$this->pf_keep( array_values( $names ), $temporary );\n",
            "\t\tforeach ( $pf_check as $name ) { " + MARK + "\n"
            "\t\t\t$this->get_sqlite_create_table_statement( $temporary, $name );\n"
            "\t\t\tif ( null !== $this->pf_primary_parts ) {\n"
            "\t\t\t\t// A temporary table of the same name hides the other one from a statement that names no schema.\n"
            "\t\t\t\t$pf_in = $temporary ? 'temp.' : ( $this->information_schema_builder->temporary_table_exists( $name ) ? 'main.' : '' );\n"
            "\t\t\t\t$this->pf_require_primary_rows( $name, $this->pf_primary_parts, $pf_in );\n"
            "\t\t\t}\n"
            "\t\t}\n"
            "\t\t$this->pf_keep( array_values( $names ), $temporary );\n",
        ),
        (
            "\t\t\t\t\t\t$create_index_queries[] = sprintf(\n"
            "\t\t\t\t\t\t\t'CREATE UNIQUE INDEX %s ON %s (%s)',\n",
            "\t\t\t\t\t\t$pf_list = array(); " + MARK + "\n"
            "\t\t\t\t\t\t$pf_collations         = array_change_key_case( array_column( $column_info, 'COLLATION_NAME', 'COLUMN_NAME' ) );\n"
            "\t\t\t\t\t\t$this->pf_primary_parts = array();\n"
            "\t\t\t\t\t\tforeach ( $constraint as $column ) {\n"
            "\t\t\t\t\t\t\t$part                     = $this->pf_key_part( $column['COLUMN_NAME'], $pf_collations[ strtolower( $column['COLUMN_NAME'] ) ] ?? '' );\n"
            "\t\t\t\t\t\t\t$this->pf_primary_parts[] = $part;\n"
            "\t\t\t\t\t\t\t$pf_list[]                = $part . ( 'D' === $column['COLLATION'] ? ' DESC' : '' );\n"
            "\t\t\t\t\t\t}\n"
            "\t\t\t\t\t\t$pf_primary_index[]     = sprintf(\n"
            "\t\t\t\t\t\t\t'CREATE UNIQUE INDEX %s ON %s (%s)',\n",
        ),
        (
            "\t\t\t\t\t\t\t$this->quote_sqlite_identifier( self::RESERVED_PREFIX . $sqlite_index_name ),\n"
            "\t\t\t\t\t\t\t$this->quote_sqlite_identifier( $table_name ),\n"
            "\t\t\t\t\t\t\timplode( ', ', $column_list )\n",
            "\t\t\t\t\t\t\t$this->quote_sqlite_identifier( self::RESERVED_PREFIX . $sqlite_index_name ),\n"
            "\t\t\t\t\t\t\t$this->quote_sqlite_identifier( $table_name ),\n"
            "\t\t\t\t\t\t\timplode( ', ', $pf_list )\n",
        ),
        (
            "\t\treturn array_merge( array( $create_table_query ), $create_index_queries );\n",
            "\t\t// The primary key index is last: if rows break it, the other indexes are there. " + MARK + "\n"
            "\t\treturn array_merge( array( $create_table_query ), $create_index_queries, $pf_primary_index );\n",
        ),
        (
            "\t\t\tcase WP_SQLite_Information_Schema_Exception::TYPE_DUPLICATE_KEY_NAME:\n",
            "\t\t\tcase WP_SQLite_Information_Schema_Exception::TYPE_UNIQUE_KEY_DROPPED: " + MARK + "\n"
            "\t\t\t\t$pf_message = \"This version of MySQL doesn't yet support 'MODIFY or CHANGE of a UNIQUE column before DROP INDEX of its key; put the DROP INDEX first'\";\n"
            "\t\t\t\treturn $this->new_driver_exception( \"SQLSTATE[42000]: Syntax error or access violation: 1235 $pf_message\", '42000', null, array( '42000', 1235, $pf_message ) );\n"
            "\t\t\tcase WP_SQLite_Information_Schema_Exception::TYPE_UNIQUE_KEY_WITH_COLUMN_CHANGE: " + MARK + "\n"
            "\t\t\t\t$pf_message = \"This version of MySQL doesn't yet support 'a UNIQUE column, DROP INDEX, and a column drop or rename in one ALTER TABLE; use separate statements'\";\n"
            "\t\t\t\treturn $this->new_driver_exception( \"SQLSTATE[42000]: Syntax error or access violation: 1235 $pf_message\", '42000', null, array( '42000', 1235, $pf_message ) );\n"
            "\t\t\tcase WP_SQLite_Information_Schema_Exception::TYPE_MULTIPLE_PRIMARY_KEY: " + MARK + "\n"
            "\t\t\t\treturn $this->new_driver_exception(\n"
            "\t\t\t\t\t'SQLSTATE[42000]: Syntax error or access violation: 1068 Multiple primary key defined',\n"
            "\t\t\t\t\t'42000',\n"
            "\t\t\t\t\tnull,\n"
            "\t\t\t\t\tarray( '42000', 1068, 'Multiple primary key defined' )\n"
            "\t\t\t\t);\n"
            "\t\t\tcase WP_SQLite_Information_Schema_Exception::TYPE_DUPLICATE_KEY_NAME:\n",
        ),
        (
            "\t\t$has_autoincrement = false;\n",
            "\t\t$has_autoincrement = false;\n\t\t$pf_auto_column    = ''; " + MARK + "\n"
            "\t\t$pf_primary_index       = array();\n\t\t$this->pf_primary_parts = null;\n",
        ),
        (
            "\t\t\t\t$has_autoincrement = true;\n",
            "\t\t\t\t$has_autoincrement = true;\n\t\t\t\t$pf_auto_column    = $column['COLUMN_NAME'];\n",
        ),
        (
            "\t\t\t\t\tif ( count( $constraint ) > 1 ) {\n",
            "\t\t\t\t\tif ( count( $constraint ) > 1 || 0 !== strcasecmp( $info['COLUMN_NAME'], $pf_auto_column ) ) {\n",
        ),
    ],
}

for path, edits in PATCHES.items():
    with io.open(path, encoding="utf-8") as f:
        text = f.read()
    if MARK in text:
        sys.exit("patch-column-keys: already applied: " + path)
    for old, new in edits:
        if text.count(old) != 1:
            sys.exit("patch-column-keys: anchor not found once: " + old.strip().splitlines()[0])
        text = text.replace(old, new)
    with io.open(path, "w", encoding="utf-8") as f:
        f.write(text)
print("column keys patch applied")
