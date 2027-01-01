#!/usr/bin/env python3
# pagefeather#5302: a key that names its column in another letter case. MySQL ignores the case of a column name.
# The pinned driver found the column with SQL, which ignores the case, and then looked it up in a PHP array by the
# exact name: 1072. This patch gives a key the name from the column definition, for A to Z, in the key list, in the
# default name of a key and in key_column_usage of a primary or unique key. It also records a column before a key of
# the same ALTER TABLE that names it. Foreign keys are not changed. It takes the engine file and changes the
# information schema builder next to it. Every text that it replaces is text of the pinned driver.
import io
import os
import sys

builder = os.path.join(os.path.dirname(sys.argv[1]), "class-wp-sqlite-information-schema-builder.php")

MARK = "// Build-time patch (pagefeather#5302)."

# A key part gets the name of its column. One column two times in different case is an error, as on MySQL.
LOOKUP = (
    "\t\t$column_info_map = array_combine(\n"
    "\t\t\tarray_column( $column_info, 'COLUMN_NAME' ),\n"
    "\t\t\t$column_info\n"
    "\t\t);\n"
)
NAMED = LOOKUP + (
    "\n"
    "\t\t" + MARK + "\n"
    "\t\t$pf_defined = array();\n"
    "\t\tforeach ( array_keys( $column_info_map ) as $pf_name ) {\n"
    "\t\t\t$pf_defined[ strtolower( (string) $pf_name ) ] = (string) $pf_name;\n"
    "\t\t}\n"
    "\t\t$pf_written = array();\n"
    "\t\tforeach ( $key_part_column_names as $i => $pf_name ) {\n"
    "\t\t\tif ( null === $pf_name || ! isset( $pf_defined[ strtolower( $pf_name ) ] ) ) {\n"
    "\t\t\t\tcontinue;\n"
    "\t\t\t}\n"
    "\t\t\t$pf_column = $pf_defined[ strtolower( $pf_name ) ];\n"
    "\t\t\tif ( isset( $pf_written[ $pf_column ] ) && ( $pf_written[ $pf_column ] !== $pf_column || $pf_name !== $pf_column ) ) {\n"
    "\t\t\t\tthrow WP_SQLite_Information_Schema_Exception::duplicate_column_name( $pf_name );\n"
    "\t\t\t}\n"
    "\t\t\t$pf_written[ $pf_column ]     = $pf_name;\n"
    "\t\t\t$key_part_column_names[ $i ] = $pf_column;\n"
    "\t\t}\n"
)

FIRST = "\t\t$first_column_name  = $this->get_index_column_name( $key_parts[0] );\n"
FIRST_NAMED = "\t\t$first_column_name  = $key_part_column_names[0];\n"

# The default name of a key is the name of its first column. The caller passes the name of the column definition: a
# temporary table is not yet in sqlite_temp_master when CREATE TABLE records its keys.
SIGNATURE = "\tprivate function get_index_name( WP_Parser_Node $node, string $table_name ): string {\n"
SIGNATURE_NAMED = "\tprivate function get_index_name( WP_Parser_Node $node, string $table_name, ?string $pf_column = null ): string { " + MARK + "\n"
CALL = "\t\t$index_name      = $this->get_index_name( $node, $table_name );\n"
CALL_NAMED = "\t\t$index_name      = $this->get_index_name( $node, $table_name, $first_column_name ); " + MARK + "\n"
DEFAULT = "\t\t\t\t$name = $this->get_value( $subnode->get_first_descendant_node( 'identifier' ) );\n"
DEFAULT_NAMED = "\t\t\t\t$name = $pf_column ?? $this->get_value( $subnode->get_first_descendant_node( 'identifier' ) ); " + MARK + "\n"

SAVE = "\t\t// Save constraint data.\n"
SAVE_NAMED = (
    "\t\tif ( null !== $index_name ) { " + MARK + "\n"
    "\t\t\tforeach ( $key_column_usage_data as $i => $pf_row ) {\n"
    "\t\t\t\t$key_column_usage_data[ $i ]['column_name'] = $statistics_data[ $i ]['column_name'] ?? $pf_row['column_name'];\n"
    "\t\t\t}\n"
    "\t\t}\n\n"
    + SAVE
)

ACTIONS = (
    "\t\tforeach ( $actions as $action ) {\n"
    "\t\t\t$first_token = $action->get_first_child_token();\n"
    "\n"
    "\t\t\t// ADD\n"
)
ORDERED = "\t\t$actions = $this->pf_columns_before_keys( $table_is_temporary, $table_name, $actions ); " + MARK + "\n" + ACTIONS

# Only a key that names a column that is not there yet moves, and only behind the actions that add it. Such a
# statement failed before, so the order of every other statement is the same as before.
HELPERS = (
    "\t// The columns of a table: the name in small letters => the name of the column definition. pagefeather#5302\n"
    "\tprivate function pf_columns_of( bool $table_is_temporary, string $table_name ): array {\n"
    "\t\t$names = $this->connection->query(\n"
    "\t\t\t'SELECT column_name FROM ' . $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'columns' ) ) . '\n"
    "\t\t\t\tWHERE table_schema = ? AND table_name = ?',\n"
    "\t\t\tarray( self::SAVED_DATABASE_NAME, $table_name )\n"
    "\t\t)->fetchAll(\n"
    "\t\t\tPDO::FETCH_COLUMN // phpcs:ignore WordPress.DB.RestrictedClasses.mysql__PDO\n"
    "\t\t);\n"
    "\t\treturn array_combine( array_map( 'strtolower', $names ), $names );\n"
    "\t}\n\n"
    "\t// The actions of one ALTER TABLE, with a key behind the columns that the same statement adds. pagefeather#5302\n"
    "\tprivate function pf_columns_before_keys( bool $table_is_temporary, string $table_name, array $actions ): array {\n"
    "\t\t$there = null;\n"
    "\t\t$added = array(); // names that a later action adds\n"
    "\t\t$now   = array();\n"
    "\t\t$later = array();\n"
    "\t\tforeach ( array_reverse( $actions ) as $action ) {\n"
    "\t\t\t$token = $action->get_first_child_token();\n"
    "\t\t\tif ( null === $token || WP_MySQL_Lexer::ADD_SYMBOL !== $token->id ) {\n"
    "\t\t\t\tarray_unshift( $now, $action );\n"
    "\t\t\t\tcontinue;\n"
    "\t\t\t}\n"
    "\t\t\t$list = $action->get_first_child_node( 'tableElementList' );\n"
    "\t\t\tif ( null !== $list ) {\n"
    "\t\t\t\tforeach ( $list->get_descendant_nodes( 'columnDefinition' ) as $column ) {\n"
    "\t\t\t\t\t$added[ strtolower( $this->get_value( $column->get_first_child_node( 'fieldIdentifier' ) ) ) ] = true;\n"
    "\t\t\t\t}\n"
    "\t\t\t} elseif ( null !== $action->get_first_descendant_node( 'fieldDefinition' ) ) {\n"
    "\t\t\t\t$added[ strtolower( $this->get_value( $action->get_first_child_node( 'identifier' ) ) ) ] = true;\n"
    "\t\t\t} elseif ( $added && null === $action->get_first_descendant_node( 'references' ) ) {\n"
    "\t\t\t\t$there = $there ?? $this->pf_columns_of( $table_is_temporary, $table_name );\n"
    "\t\t\t\tforeach ( $action->get_descendant_nodes( 'keyPart' ) as $part ) {\n"
    "\t\t\t\t\t$name = strtolower( (string) $this->get_index_column_name( $part ) );\n"
    "\t\t\t\t\tif ( isset( $added[ $name ] ) && ! isset( $there[ $name ] ) ) {\n"
    "\t\t\t\t\t\tarray_unshift( $later, $action );\n"
    "\t\t\t\t\t\tcontinue 2;\n"
    "\t\t\t\t\t}\n"
    "\t\t\t\t}\n"
    "\t\t\t}\n"
    "\t\t\tarray_unshift( $now, $action );\n"
    "\t\t}\n"
    "\t\treturn array_merge( $now, $later );\n"
    "\t}\n\n"
)
END = "\t/**\n\t * Analyze DROP TABLE statement"

text = io.open(builder, encoding="utf-8").read()
for old, new in ((LOOKUP, NAMED), (FIRST, FIRST_NAMED), (SIGNATURE, SIGNATURE_NAMED), (CALL, CALL_NAMED), (DEFAULT, DEFAULT_NAMED), (SAVE, SAVE_NAMED), (ACTIONS, ORDERED), (END, HELPERS + END)):
    found = text.count(old)
    if found != 1:
        sys.exit("patch-key-case: expected 1 of %r in %s, found %d" % (old, builder, found))
    text = text.replace(old, new)
io.open(builder, "w", encoding="utf-8").write(text)
