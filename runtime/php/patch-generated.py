#!/usr/bin/env python3
# pagefeather#5282: a generated column was accepted and read NULL.
#
# The pinned driver records the expression in its catalog and makes a plain SQLite column, so every statement answered
# ok and nothing computed the value. CREATE TABLE and ALTER TABLE ADD, MODIFY and CHANGE with AS (...), with or without
# GENERATED ALWAYS, now fail with 1235 before the first write. CREATE TABLE IF NOT EXISTS on a table that is there
# stays ok.
#
# It stops the build when an anchor does not match. It runs after the other driver patches.
import sys

METHOD = """\t/** pagefeather#5282: throws when the statement defines a generated column. */
\tprivate function pf_refuse_generated( WP_Parser_Node $node ): void {
\t\tforeach ( $node->get_descendant_nodes( 'fieldDefinition' ) as $definition ) {
\t\t\t// The AS of the column itself. An AS inside an expression, as in CAST, is further down.
\t\t\tif ( $definition->has_child_token( WP_MySQL_Lexer::AS_SYMBOL ) ) {
\t\t\t\t$message = "This version of MySQL doesn't yet support 'generated columns'";
\t\t\t\tthrow $this->new_driver_exception( "SQLSTATE[42000]: Syntax error or access violation: 1235 $message", '42000', null, array( '42000', 1235, $message ) );
\t\t\t}
\t\t}
\t}

"""

METHOD_ANCHOR = "\tprivate function execute_create_table_statement( WP_Parser_Node $node ): void {\n"
CREATE = "\t\t$this->validate_foreign_key_references( $node );\n\n\t\t// Save information to information schema tables.\n"
ALTER = "\t\t\tthrow $this->new_table_not_found_exception( sprintf( '%s.%s', $database, $table_name ) );\n\t\t}\n\n\t\t// pagefeather#5188: a new name for the table."

EDITS = [
    (METHOD_ANCHOR, METHOD + METHOD_ANCHOR),
    (CREATE, "\t\t$this->pf_refuse_generated( $node ); // pagefeather#5282\n" + CREATE),
    (ALTER, ALTER.replace("\t\t}\n\n", "\t\t}\n\t\t$this->pf_refuse_generated( $node ); // pagefeather#5282\n\n")),
]

path = sys.argv[1]
source = open(path, encoding="utf-8").read()
for old, new in EDITS:
    if source.count(old) != 1:
        sys.exit("patch-generated: anchor not found once: %r" % old[:80])
    source = source.replace(old, new)
open(path, "w", encoding="utf-8").write(source)
print("patch-generated: patched")
