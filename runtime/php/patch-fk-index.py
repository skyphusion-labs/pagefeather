#!/usr/bin/env python3
# pagefeather#5236: DROP INDEX of a key that a foreign key needs is MySQL error 1553, refused before the first write.
#
# The pinned driver removed the catalog rows first. The rebuild then failed in "PRAGMA foreign_key_check" with the key
# gone and foreign keys off, and DROP INDEX ... ON answered ok. A key is needed when it serves a foreign key and no key
# that the statement leaves or adds can serve it: a UNIQUE key on exactly the referenced columns, or, on the table of
# the foreign key, a key that starts with its columns. It also puts foreign keys back on when the check itself fails.
#
# It stops the build when an anchor does not match. It runs after patch-rename.py.
import sys

ALTER = "\t\t\t$this->validate_foreign_key_references( $node );\n"
DROP = "\t\t$this->pf_keep( array( $this->unquote_sqlite_identifier( $this->translate( $table_ref ) ) ) );\n\t\t$this->information_schema_builder->record_drop_index( $node );\n"
CHECK = "\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_key_check' );\n\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = ON' );\n"
BEFORE = "\t/** pagefeather#5188: the table of a RENAME, which must be in the current database. */\n"

IN_ALTER = "\t\t\t$this->pf_fk_index_of_alter( $table_name, $node, $column_map ); // pagefeather#5236\n"

IN_DROP = """\t\t$pf_index = $this->unquote_sqlite_identifier( $this->translate( $drop_index->get_first_child_node( 'indexRef' ) ) );
\t\t$this->pf_fk_index( // pagefeather#5236
\t\t\t$this->unquote_sqlite_identifier( $this->translate( $table_ref ) ),
\t\t\tarray( strtolower( $pf_index ) => $pf_index )
\t\t);
"""

IN_CHECK = """\t\t\ttry {
\t\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_key_check' );
\t\t\t} finally {
\t\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = ON' ); // pagefeather#5236
\t\t\t}
"""

METHODS = """\t/** pagefeather#5236: the keys that an ALTER TABLE drops and adds, for pf_fk_index(). */
\tprivate function pf_fk_index_of_alter( string $table, WP_Parser_Node $node, array $column_map ): void {
\t\t$drops = array(); // lower case name => name
\t\t$gone  = array(); // foreign keys that the statement drops
\t\t$added = array();
\t\tforeach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
\t\t\t$token = $action->get_first_child_token()->id;
\t\t\tif ( WP_MySQL_Lexer::ADD_SYMBOL === $token ) {
\t\t\t\tforeach ( $action->get_descendant_nodes( 'tableConstraintDef' ) as $def ) {
\t\t\t\t\tif ( $def->get_first_descendant_node( 'references' ) || $def->get_first_descendant_node( 'exprWithParentheses' )
\t\t\t\t\t\t|| $def->has_child_token( WP_MySQL_Lexer::FULLTEXT_SYMBOL ) || $def->has_child_token( WP_MySQL_Lexer::SPATIAL_SYMBOL ) ) {
\t\t\t\t\t\tcontinue;
\t\t\t\t\t}
\t\t\t\t\t$columns = array();
\t\t\t\t\tforeach ( $def->get_descendant_nodes( 'keyPart' ) as $part ) {
\t\t\t\t\t\t$columns[] = $part->has_child_node( 'fieldLength' )
\t\t\t\t\t\t\t? null
\t\t\t\t\t\t\t: strtolower( $this->unquote_sqlite_identifier( $this->translate( $part->get_first_child_node( 'identifier' ) ) ) );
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
\t\t\t\t$name                        = $this->unquote_sqlite_identifier( $this->translate( $action->get_first_child_node( 'identifier' ) ) );
\t\t\t\t$gone[ strtolower( $name ) ] = true;
\t\t\t} elseif ( $action->has_child_node( 'indexRef' ) ) {
\t\t\t\t$name = $this->unquote_sqlite_identifier( $this->translate( $action->get_first_child_node( 'indexRef' ) ) );
\t\t\t}
\t\t\tif ( null !== $name ) {
\t\t\t\t$drops[ strtolower( $name ) ] = $name;
\t\t\t}
\t\t}
\t\t$this->pf_fk_index( $table, $drops, $gone, $added, array_map( 'strtolower', $column_map ) );
\t}

\t/**
\t * pagefeather#5236: refuse, before the first write, a drop of the last key that can serve a foreign key.
\t *
\t * @param string $table   The table that loses keys.
\t * @param array  $drops   The keys it loses: lower case name => name.
\t * @param array  $gone    The foreign keys of the table that the statement drops too, lower case.
\t * @param array  $added   The keys that the statement adds: (unique, lower case columns).
\t * @param array  $renamed The new column names: lower case old => lower case new.
\t */
\tprivate function pf_fk_index( string $table, array $drops, array $gone = array(), array $added = array(), array $renamed = array() ): void {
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

\t\t$indexes = array(); // lower case name => (unique, columns)
\t\t$rows    = $this->execute_sqlite_query(
\t\t\t'SELECT index_name, column_name, non_unique, sub_part FROM ' . $catalog( 'statistics' )
\t\t\t\t. ' WHERE table_schema = ? AND table_name = ? ORDER BY seq_in_index',
\t\t\tarray( $schema, $table )
\t\t)->fetchAll( PDO::FETCH_NUM );
\t\tforeach ( $rows as list( $name, $column, $non_unique, $sub_part ) ) {
\t\t\t$indexes[ strtolower( $name ) ][0]   = 0 === (int) $non_unique;
\t\t\t$indexes[ strtolower( $name ) ][1][] = null === $sub_part && null !== $column ? strtolower( $column ) : null;
\t\t}

\t\t$serves = function ( array $index, bool $unique, array $columns ): bool {
\t\t\tif ( ! $unique ) {
\t\t\t\treturn array_slice( $index[1], 0, count( $columns ) ) === $columns;
\t\t\t}
\t\t\treturn $index[0] && count( $index[1] ) === count( $columns ) && ! array_diff( $columns, $index[1] );
\t\t};
\t\t$new_name = function ( $column ) use ( $renamed ) {
\t\t\treturn $renamed[ $column ] ?? $column;
\t\t};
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
    for old, new in [(ALTER, ALTER + IN_ALTER), (DROP, IN_DROP + DROP), (CHECK, IN_CHECK), (BEFORE, METHODS + BEFORE)]:
        if source.count(old) != 1:
            sys.exit("patch-fk-index: anchor not found once: " + old.strip().splitlines()[0])
        source = source.replace(old, new)
    return source


if __name__ == "__main__":
    path = sys.argv[1]
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(patch(text))
