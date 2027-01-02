#!/usr/bin/env python3
# pagefeather#5302: a key that names its column in another letter case. MySQL ignores the case of a column name.
# The pinned driver found the column with SQL, which ignores the case, and then looked it up in a PHP array by the
# exact name: 1072. This patch gives a key the name from the column definition, for A to Z, in the key list, in the
# default name of a key and in key_column_usage of a primary or unique key. The order of the actions of ALTER TABLE is
# not changed: a key written before its new column is refused (1072), as without this patch. Foreign keys are not changed. It takes the engine file and changes the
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
    "\t\t$pf_missing = false; // MySQL checks the key parts in order: 1072 for a part before comes first\n"
    "\t\tforeach ( $key_part_column_names as $i => $pf_name ) {\n"
    "\t\t\tif ( null === $pf_name || ! isset( $pf_defined[ strtolower( $pf_name ) ] ) ) {\n"
    "\t\t\t\t$pf_missing = $pf_missing || null !== $pf_name;\n"
    "\t\t\t\tcontinue;\n"
    "\t\t\t}\n"
    "\t\t\t$pf_column = $pf_defined[ strtolower( $pf_name ) ];\n"
    "\t\t\tif ( ! $pf_missing && isset( $pf_written[ $pf_column ] ) && ( $pf_written[ $pf_column ] !== $pf_column || $pf_name !== $pf_column ) ) {\n"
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

text = io.open(builder, encoding="utf-8").read()
for old, new in ((LOOKUP, NAMED), (FIRST, FIRST_NAMED), (SIGNATURE, SIGNATURE_NAMED), (CALL, CALL_NAMED), (DEFAULT, DEFAULT_NAMED), (SAVE, SAVE_NAMED)):
    found = text.count(old)
    if found != 1:
        sys.exit("patch-key-case: expected 1 of %r in %s, found %d" % (old, builder, found))
    text = text.replace(old, new)
io.open(builder, "w", encoding="utf-8").write(text)
