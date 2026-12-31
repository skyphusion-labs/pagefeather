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
\tprivate static function pf_has_primary_attribute( WP_Parser_Node $node ): bool {
\t\tforeach ( array( 'columnAttribute', 'gcolAttribute' ) as $rule ) {
\t\t\tforeach ( $node->get_descendant_nodes( $rule ) as $attr ) {
\t\t\t\tif ( $attr->has_child_token( WP_MySQL_Lexer::KEY_SYMBOL ) && ! $attr->has_child_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) ) {
\t\t\t\t\treturn true;
\t\t\t\t}
\t\t\t}
\t\t}
\t\treturn false;
\t}

\tprivate static function pf_is_serial( WP_Parser_Node $node ): bool {
\t\t$type = $node->get_first_descendant_node( 'dataType' );
\t\treturn null !== $type && null !== $type->get_first_descendant_token( WP_MySQL_Lexer::SERIAL_SYMBOL );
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

\t/**
\t * 1 when the table has a primary key and this ALTER TABLE does not drop it, else 0.
\t */
\tprivate function pf_kept_primary_key( bool $table_is_temporary, string $table_name, array $actions ): int {
\t\t$columns = $this->connection->query(
\t\t\t'SELECT column_name FROM ' . $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'statistics' ) ) . "
\t\t\tWHERE table_schema = ? AND table_name = ? AND index_name = 'PRIMARY'",
\t\t\tarray( self::SAVED_DATABASE_NAME, $table_name )
\t\t)->fetchAll( PDO::FETCH_COLUMN );
\t\t$left    = array_map( 'strtolower', $columns );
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

# file -> (old, new)
PATCHES = {
    builder: [
        ("\t/**\n\t * Analyze DROP TABLE statement", HELPERS + "\t/**\n\t * Analyze DROP TABLE statement"),
        (
            "\t\t// 1. Table.\n",
            "\t\t" + MARK + "\n\t\t$this->pf_check_one_primary_key( $node, 0 );\n\n\t\t// 1. Table.\n",
        ),
        (
            "\t\t$table_is_temporary = $this->temporary_table_exists( $table_name );\n\t\t$pf_order",
            "\t\t$table_is_temporary = $this->temporary_table_exists( $table_name );\n"
            "\t\t$this->pf_check_one_primary_key( $node, $this->pf_kept_primary_key( $table_is_temporary, $table_name, $actions ) ); "
            + MARK + "\n\t\t$pf_order",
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
            "\t\t\t$this->insert_values(\n"
            "\t\t\t\t$this->get_table_name( $table_is_temporary, 'statistics' ),\n"
            "\t\t\t\t$index_data\n"
            "\t\t\t);\n"
            "\t\t\t$this->sync_column_key_info( $table_is_temporary, $table_name ); " + MARK + "\n",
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
            "\tconst TYPE_MULTIPLE_PRIMARY_KEY           = 'multiple-primary-key'; " + MARK + "\n",
        ),
        (
            "\t/**\n\t * Create a duplicate key name exception.\n",
            "\tpublic static function multiple_primary_key(): WP_SQLite_Information_Schema_Exception {\n"
            "\t\treturn new self( self::TYPE_MULTIPLE_PRIMARY_KEY, 'Multiple primary key defined', array() );\n"
            "\t}\n\n"
            "\t/**\n\t * Create a duplicate key name exception.\n",
        ),
    ],
    engine: [
        (
            "\t\t\tcase WP_SQLite_Information_Schema_Exception::TYPE_DUPLICATE_KEY_NAME:\n",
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
            "\t\t$has_autoincrement = false;\n\t\t$pf_auto_column    = ''; " + MARK + "\n",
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
