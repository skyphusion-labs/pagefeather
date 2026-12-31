# Build-time patch of the pinned SQLite driver (pagefeather#5192): ALTER TABLE ... FIRST and AFTER.
#
# The driver records an added column last and leaves a changed column where it is, also with FIRST or AFTER. It answers
# ok, and an INSERT with no column list then puts values in the wrong columns. The driver builds the table, SHOW COLUMNS
# and INSERT from ORDINAL_POSITION in the columns record, and it copies rows by column name, so this patch only writes
# that position. It reads the whole order before the first write, so an AFTER of a column that is not there changes
# nothing. The order follows MySQL 8.4: all drops and new names first, with each column in its place, then each added or
# moved column takes its place in the order of the statement. So an AFTER can name a column by its new name before that
# column moves.
#
# It stops the build when a text it expects is not there. A new driver ref then needs a look here.
import io
import os
import sys

builder = os.path.join(os.path.dirname(sys.argv[1]), "class-wp-sqlite-information-schema-builder.php")
MARK = "// Build-time patch (pagefeather#5192)."

START = (
    "\t\t$actions    = $node->get_descendant_nodes( 'alterListItem' );\n\n"
    "\t\t// Check if a temporary table with the given name exists.\n"
    "\t\t$table_is_temporary = $this->temporary_table_exists( $table_name );\n"
)
END = "\t\t\t}\n\t\t}\n\t}\n\n\t/**\n\t * Analyze DROP TABLE statement"

HELPERS = """\t/**
\t * The column names in the order that FIRST and AFTER give them, or null for a statement with neither. pagefeather#5192
\t */
\tprivate function pf_column_order( bool $table_is_temporary, string $table_name, array $actions ): ?array {
\t\t$placed = false;
\t\tforeach ( $actions as $action ) {
\t\t\t$placed = $placed || null !== $action->get_first_child_node( 'place' );
\t\t}
\t\tif ( ! $placed ) {
\t\t\treturn null;
\t\t}
\t\t$order = $this->connection->query(
\t\t\t'SELECT column_name FROM ' . $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'columns' ) ) . '
\t\t\tWHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
\t\t\tarray( self::SAVED_DATABASE_NAME, $table_name )
\t\t)->fetchAll( PDO::FETCH_COLUMN );
\t\t$find  = static function ( array $names, string $name ) {
\t\t\treturn array_search( strtolower( $name ), array_map( 'strtolower', $names ), true );
\t\t};
\t\t$moved = array();
\t\tforeach ( $actions as $action ) {
\t\t\t$verb  = $action->get_first_child_token()->id;
\t\t\t$place = $action->get_first_child_node( 'place' );
\t\t\t$ref   = $action->get_first_child_node( 'fieldIdentifier' );
\t\t\tif ( WP_MySQL_Lexer::ADD_SYMBOL === $verb ) {
\t\t\t\t$list = $action->get_first_child_node( 'tableElementList' );
\t\t\t\tif ( null !== $list ) {
\t\t\t\t\tforeach ( $list->get_descendant_nodes( 'columnDefinition' ) as $column ) {
\t\t\t\t\t\t$moved[] = array( $this->get_value( $column->get_first_child_node( 'fieldIdentifier' ) ), null, false );
\t\t\t\t\t}
\t\t\t\t} elseif ( null !== $action->get_first_descendant_node( 'fieldDefinition' ) ) {
\t\t\t\t\t$moved[] = array( $this->get_value( $action->get_first_child_node( 'identifier' ) ), $place, false );
\t\t\t\t}
\t\t\t\tcontinue;
\t\t\t}
\t\t\tif ( null === $ref || $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
\t\t\t\tcontinue;
\t\t\t}
\t\t\t$at = $find( $order, $this->get_value( $ref ) );
\t\t\tif ( false === $at ) {
\t\t\t\tcontinue;
\t\t\t}
\t\t\tif ( WP_MySQL_Lexer::DROP_SYMBOL === $verb ) {
\t\t\t\tarray_splice( $order, $at, 1 );
\t\t\t} elseif ( WP_MySQL_Lexer::CHANGE_SYMBOL === $verb || WP_MySQL_Lexer::MODIFY_SYMBOL === $verb ) {
\t\t\t\tif ( WP_MySQL_Lexer::CHANGE_SYMBOL === $verb ) {
\t\t\t\t\t$order[ $at ] = $this->get_value( $action->get_first_child_node( 'identifier' ) );
\t\t\t\t}
\t\t\t\tif ( null !== $place ) {
\t\t\t\t\t$moved[] = array( $order[ $at ], $place, true );
\t\t\t\t}
\t\t\t}
\t\t}
\t\tforeach ( $moved as list( $name, $place, $is_move ) ) {
\t\t\tif ( $is_move ) {
\t\t\t\tarray_splice( $order, $find( $order, $name ), 1 );
\t\t\t}
\t\t\tif ( null === $place ) {
\t\t\t\t$order[] = $name;
\t\t\t} elseif ( $place->has_child_token( WP_MySQL_Lexer::FIRST_SYMBOL ) ) {
\t\t\t\tarray_unshift( $order, $name );
\t\t\t} else {
\t\t\t\t$after = $this->get_value( $place->get_first_child_node( 'identifier' ) );
\t\t\t\t$at    = $find( $order, $after );
\t\t\t\tif ( false === $at ) {
\t\t\t\t\tthrow WP_SQLite_Information_Schema_Exception::column_not_found( $after, $table_name );
\t\t\t\t}
\t\t\t\tarray_splice( $order, $at + 1, 0, array( $name ) );
\t\t\t}
\t\t}
\t\treturn $order;
\t}

"""

APPLY = (
    "\t\tforeach ( $pf_order ?? array() as $pf_at => $pf_name ) { " + MARK + "\n"
    "\t\t\t$this->update_values(\n"
    "\t\t\t\t$this->get_table_name( $table_is_temporary, 'columns' ),\n"
    "\t\t\t\tarray( 'ordinal_position' => $pf_at + 1 ),\n"
    "\t\t\t\tarray(\n"
    "\t\t\t\t\t'table_schema' => self::SAVED_DATABASE_NAME,\n"
    "\t\t\t\t\t'table_name'   => $table_name,\n"
    "\t\t\t\t\t'column_name'  => $pf_name,\n"
    "\t\t\t\t)\n"
    "\t\t\t);\n"
    "\t\t}\n"
)

s = io.open(builder, encoding="utf-8").read()
for old, new in (
    (START, START + "\t\t$pf_order = $this->pf_column_order( $table_is_temporary, $table_name, $actions ); " + MARK + "\n"),
    (END, END.replace("\t\t}\n\t}\n\n", "\t\t}\n" + APPLY + "\t}\n\n" + HELPERS, 1)),
):
    found = s.count(old)
    if found != 1:
        sys.exit("patch-column-order: expected 1 of %r in %s, found %d" % (old, builder, found))
    s = s.replace(old, new)
io.open(builder, "w", encoding="utf-8").write(s)
