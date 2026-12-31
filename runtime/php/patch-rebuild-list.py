# Build-time patch of the pinned SQLite driver (pagefeather#4863).
#
# The driver rebuilds a table as a copy, DROP and RENAME, one statement at a time. In a Durable Object a PHP fatal or a
# refused statement between them leaves the site without the table. With this patch the write statements of a rebuild,
# CREATE TABLE, DROP TABLE and index change go to the connection as ONE list, when it takes one. The driver names those
# writes itself (pf_write): the connection does not guess them from the SQL text. Reads run as before. A connection
# without the list runs each statement at once, as before. In a rebuild with a list, the object turns foreign keys off
# and checks them, so the driver does not (SQLite ignores its PRAGMA inside a transaction, and its check reads the state
# before the list).
#
# It stops the build when a text it expects is not there, once. A new driver ref then needs a look here.
import io
import re
import sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()


def fail(what):
    sys.exit("patch-rebuild-list: %s (%s)" % (what, eng))


def function(name):
    m = re.search(r"\n\tprivate function %s\(.*?\n\t\}\n" % name, s, re.S)
    if not m:
        fail("no function " + name)
    return m


def patch(name, edits):
    global s
    m = function(name)
    body = m.group(0)
    for old, new, count in edits:
        if body.count(old) != count:
            fail("in %s the text %r is there %d times, expected %d" % (name, old, body.count(old), count))
        body = body.replace(old, new)
    s = s[: m.start()] + body + s[m.end() :]


W = "$this->execute_sqlite_query("
patch("recreate_table_from_information_schema", [
    ("\t\t$pragma_foreign_keys = $this->execute_sqlite_query( 'PRAGMA foreign_keys' )->fetchColumn();\n"
     "\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = OFF' );\n",
     "\t\t// Build-time patch (pagefeather#4863): with a list, the object turns foreign keys off and checks them.\n"
     "\t\t$pf_list             = $this->pf_list_begin();\n"
     "\t\t$pragma_foreign_keys = 0;\n"
     "\t\tif ( ! $pf_list ) {\n"
     "\t\t\t$pragma_foreign_keys = $this->execute_sqlite_query( 'PRAGMA foreign_keys' )->fetchColumn();\n"
     "\t\t\t$this->execute_sqlite_query( 'PRAGMA foreign_keys = OFF' );\n"
     "\t\t}\n", 1),
    (W + " $create_table_query );", "$this->pf_write( $create_table_query );", 1),
    (W + "\n\t\t\tsprintf(\n\t\t\t\t'INSERT INTO", "$this->pf_write(\n\t\t\tsprintf(\n\t\t\t\t'INSERT INTO", 1),
    (W + "\n\t\t\t\tsprintf(\n\t\t\t\t\t'UPDATE", "$this->pf_write(\n\t\t\t\tsprintf(\n\t\t\t\t\t'UPDATE", 1),
    (W + " sprintf( 'DROP TABLE", "$this->pf_write( sprintf( 'DROP TABLE", 1),
    (W + "\n\t\t\tsprintf(\n\t\t\t\t'ALTER TABLE", "$this->pf_write(\n\t\t\tsprintf(\n\t\t\t\t'ALTER TABLE", 1),
    (W + " $query );", "$this->pf_write( $query );", 1),
    ("\t\t// 7. If foreign key", "\t\t$this->pf_list_send( true, $table_name );\n\n\t\t// 7. If foreign key", 1),
])
R = "$this->information_schema_builder->record_"
patch("execute_alter_table_statement", [
    ("\t\t\t" + R + "alter_table( $node );\n",
     "\t\t\t$this->pf_keep( array( $table_name ) );\n\t\t\t" + R + "alter_table( $node );\n", 1),
])
patch("execute_create_table_statement", [
    ("\t\t" + R + "create_table( $node );\n",
     "\t\t$this->pf_keep( array( $table_name ), $table_is_temporary );\n\t\t" + R + "create_table( $node );\n", 1),
    ("\t\t" + W + " $create_table_query );", "\t\t$this->pf_list_begin();\n\t\t$this->pf_write( $create_table_query );", 1),
    (W + " $query );\n\t\t}\n", "$this->pf_write( $query );\n\t\t}\n\t\t$this->pf_list_send( false );\n", 1),
])
patch("execute_drop_table_statement", [
    ("\t\t" + R + "drop_table( $node );\n",
     "\t\t$pf_names = array();\n"
     "\t\tforeach ( $node->get_first_child_node()->get_first_child_node( 'tableRefList' )->get_child_nodes() as $pf_ref ) {\n"
     "\t\t\t$pf_names[] = $this->unquote_sqlite_identifier( $this->translate( $pf_ref ) );\n"
     "\t\t}\n"
     "\t\t// DROP TEMPORARY TABLE: D1_PDO answers it (pagefeather#5165), so no list and no row to keep.\n"
     "\t\t$pf_temporary = $node->get_first_child_node()->has_child_token( WP_MySQL_Lexer::TEMPORARY_SYMBOL );\n"
     "\t\tif ( ! $pf_temporary ) {\n\t\t\t$this->pf_keep( $pf_names );\n\t\t}\n\t\t" + R + "drop_table( $node );\n", 1),
    ("\t\tforeach ( $queries as $query ) {\n\t\t\t" + W + " $query );\n\t\t}\n",
     "\t\tif ( ! $pf_temporary ) {\n\t\t\t$this->pf_list_begin();\n\t\t}\n\t\tforeach ( $queries as $query ) {\n\t\t\t$this->pf_write( $query );\n\t\t}\n\t\t$this->pf_list_send( false );\n", 1),
])
patch("execute_create_index_statement", [
    ("\t\t" + R + "create_index( $node );\n",
     "\t\t$this->pf_keep( array( $table_name ) );\n\t\t" + R + "create_index( $node );\n", 1),
    ("\t\t" + W + "\n\t\t\tsprintf(\n\t\t\t\t'CREATE %sINDEX", "\t\t$this->pf_list_begin();\n\t\t$this->pf_write(\n\t\t\tsprintf(\n\t\t\t\t'CREATE %sINDEX", 1),
    ("implode( ', ', $key_parts )\n\t\t\t)\n\t\t);\n", "implode( ', ', $key_parts )\n\t\t\t)\n\t\t);\n\t\t$this->pf_list_send( false );\n", 1),
])
patch("execute_drop_index_statement", [
    ("\t\t" + R + "drop_index( $node );\n",
     "\t\t$this->pf_keep( array( $this->unquote_sqlite_identifier( $this->translate( $table_ref ) ) ) );\n\t\t" + R + "drop_index( $node );\n", 1),
    ("\t\t" + W + "\n\t\t\tsprintf(\n\t\t\t\t'DROP INDEX", "\t\t$this->pf_list_begin();\n\t\t$this->pf_write(\n\t\t\tsprintf(\n\t\t\t\t'DROP INDEX", 1),
    ("$this->quote_sqlite_identifier( $sqlite_index_name )\n\t\t\t)\n\t\t);\n",
     "$this->quote_sqlite_identifier( $sqlite_index_name )\n\t\t\t)\n\t\t);\n\t\t$this->pf_list_send( false );\n", 1),
])

# query() is public: the one place where every failed statement ends.
CATCH = "\t\t} catch ( Throwable $e ) {\n\t\t\t/*\n\t\t\t * Undo the failed statement."
if s.count(CATCH) != 1:
    fail("the catch of query() is there %d times, expected 1" % s.count(CATCH))
s = s.replace(CATCH, CATCH.replace("{\n", "{\n\t\t\t$this->pf_put_back(); // Build-time patch (pagefeather#4863).\n", 1))

# A statement can run inside another one (an error handler, a destructor). query() then keeps the state of the outer one.
# State that is left with no outer query() on the stack is of a statement that did not end (a fatal, exit).
QUERY = "\tpublic function query( string $query, ?int $fetch_mode = null, ...$fetch_mode_args ) {\n"
if s.count(QUERY) != 1:
    fail("query() is there %d times, expected 1" % s.count(QUERY))
WRAP = """\t/** Build-time patch (pagefeather#4863). The attribute: as on the method it wraps, or PHP 8.1 prints a notice. */
\t#[ReturnTypeWillChange]
\tpublic function query( string $query, ?int $fetch_mode = null, ...$fetch_mode_args ) {
\t\t$args = func_get_args();
\t\tif ( null === $this->pf_kept && null === $this->pf_list ) {
\t\t\treturn $this->pf_query( ...$args );
\t\t}
\t\t$outer = null;
\t\t// A list with no kept rows (OPTIMIZE) is kept without a look: every user of a list begins a new one.
\t\tif ( null === $this->pf_kept || $this->pf_nested() ) {
\t\t\t$outer = array( $this->pf_kept, $this->pf_list );
\t\t} else {
\t\t\t$this->connection->get_pdo()->abort_list();
\t\t}
\t\t$this->pf_kept = null;
\t\t$this->pf_list = null;
\t\ttry {
\t\t\treturn $this->pf_query( ...$args );
\t\t} finally {
\t\t\tif ( null !== $outer ) {
\t\t\t\tlist( $this->pf_kept, $this->pf_list ) = $outer;
\t\t\t\t$this->pf_open( null !== $this->pf_kept );
\t\t\t}
\t\t}
\t}

\t/** A query() of this driver is on the stack below this one. A fatal, exit() and shutdown start a new stack. */
\tprivate function pf_nested(): bool {
\t\t$calls = 0;
\t\tforeach ( debug_backtrace( DEBUG_BACKTRACE_PROVIDE_OBJECT | DEBUG_BACKTRACE_IGNORE_ARGS ) as $frame ) {
\t\t\tif ( 'query' === $frame['function'] && ( $frame['object'] ?? null ) === $this ) {
\t\t\t\t++$calls;
\t\t\t}
\t\t}
\t\treturn $calls > 1;
\t}

"""
i = s.rfind("\n\t/**", 0, s.index(QUERY))
s = s[:i] + "\n" + WRAP + s[i + 1:].replace(QUERY, QUERY.replace("public function query(", "private function pf_query("), 1)

helpers = """
\t/** @var array|null The writes of the list being built (pagefeather#4863), or null: each runs at once. */
\tprivate $pf_list = null;

\tprivate function pf_open( bool $open ) {
\t\tif ( $this->pf_takes_list() ) {
\t\t\t$this->connection->get_pdo()->statement_open( $open );
\t\t}
\t}

\tprivate function pf_takes_list(): bool {
\t\t$pdo = $this->connection->get_pdo();
\t\treturn method_exists( $pdo, 'takes_list' ) && $pdo->takes_list();
\t}

\tprivate function pf_list_begin(): bool {
\t\t$this->pf_list = $this->pf_takes_list() ? array() : null;
\t\treturn null !== $this->pf_list;
\t}

\t/** @var array|null The catalog rows of the tables of this statement, from before it wrote them. */
\tprivate $pf_kept = null;

\t/** The rows of the catalog that belong to one table: (catalog, condition, parameters). */
\tprivate function pf_catalog( bool $temporary, string $name ): array {
\t\t$db      = $this->get_saved_db_name();
\t\t$quoted  = function ( $catalog ) use ( $temporary ) {
\t\t\treturn $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, $catalog ) );
\t\t};
\t\t// A CHECK row names no table, and rows that an earlier DROP left can still be there. So all of them, not this table's.
\t\t$catalog = array( array( $quoted( 'check_constraints' ), 'constraint_schema = ?', array( $db ) ) );
\t\tforeach ( array( 'tables', 'columns', 'statistics', 'table_constraints', 'referential_constraints', 'key_column_usage' ) as $part ) {
\t\t\t$catalog[] = array( $quoted( $part ), 'table_schema = ? AND table_name = ?', array( $db, $name ) );
\t\t}
\t\t// referential_constraints names its schema as the constraint's. The rows of the child tables are there too: an index
\t\t// or a table that takes a new name changes them (pagefeather#5188).
\t\t$catalog[5] = array( $catalog[5][0], 'constraint_schema = ? AND (table_name = ? OR referenced_table_name = ?)', array( $db, $name, $name ) );
\t\treturn $catalog;
\t}

\tprivate function pf_keep( array $names, bool $temporary_statement = false ): void {
\t\t$this->pf_kept = null;
\t\tif ( ! $this->pf_takes_list() ) {
\t\t\treturn;
\t\t}
\t\t$this->connection->get_pdo()->catalog_undone = false;
\t\t$kept = array();
\t\tforeach ( $names as $name ) {
\t\t\t$exists    = $this->information_schema_builder->temporary_table_exists( $name );
\t\t\t$temporary = $temporary_statement || $exists;
\t\t\t$rows      = array();
\t\t\t// The temporary catalog tables come with the first temporary table: before it, there is no row to keep.
\t\t\tif ( ! $temporary || $exists ) {
\t\t\t\tforeach ( $this->pf_catalog( $temporary, $name ) as list( $table, $where, $params ) ) {
\t\t\t\t\t$rows[ $table ] = $this->execute_sqlite_query( \"SELECT rowid AS pf_rowid, * FROM $table WHERE $where\", $params )->fetchAll( PDO::FETCH_ASSOC );
\t\t\t\t}
\t\t\t}
\t\t\t$kept[] = array( $temporary, $name, $rows );
\t\t}
\t\t$this->pf_kept = $kept;
\t\t$this->pf_open( true );
\t}

\t/** After a failed statement, the catalog must again say what the table is. */
\tprivate function pf_put_back(): void {
\t\t$kept          = $this->pf_kept;
\t\t$this->pf_kept = null;
\t\t$this->pf_list = null;
\t\tif ( null === $kept || $this->connection->get_pdo()->catalog_undone ) {
\t\t\t$this->pf_open( false );
\t\t\treturn;
\t\t}
\t\ttry {
\t\t\t// Every DELETE comes before the first INSERT: after a rename, a row of one kept name holds the rowid that a row of
\t\t\t// another kept name goes back to (pagefeather#5188).
\t\t\t$list    = array();
\t\t\t$inserts = array();
\t\t\t$done    = array(); // the CHECK rows are the same for every table of the statement
\t\t\tforeach ( $kept as list( $temporary, $name, $rows ) ) {
\t\t\t\tforeach ( $this->pf_catalog( $temporary, $name ) as list( $table, $where, $params ) ) {
\t\t\t\t\t$key = $table . implode( \"\\0\", $params );
\t\t\t\t\tif ( isset( $done[ $key ] ) ) {
\t\t\t\t\t\tcontinue;
\t\t\t\t\t}
\t\t\t\t\t$done[ $key ] = true;
\t\t\t\t\t$list[]       = array( \"DELETE FROM $table WHERE $where\", $params );
\t\t\t\t\tforeach ( $rows[ $table ] ?? array() as $row ) {
\t\t\t\t\t\t// A foreign key between two kept tables is a row of both.
\t\t\t\t\t\tif ( isset( $inserted[ $table ][ $row['pf_rowid'] ] ) ) {
\t\t\t\t\t\t\tcontinue;
\t\t\t\t\t\t}
\t\t\t\t\t\t$inserted[ $table ][ $row['pf_rowid'] ] = true;
\t\t\t\t\t\t$columns = array( 'rowid' );
\t\t\t\t\t\tforeach ( array_slice( array_keys( $row ), 1 ) as $column ) {
\t\t\t\t\t\t\t$columns[] = $this->quote_sqlite_identifier( $column );
\t\t\t\t\t\t}
\t\t\t\t\t\t$marks  = implode( ', ', array_fill( 0, count( $columns ), '?' ) );
\t\t\t\t\t\t$inserts[] = array( \"INSERT INTO $table (\" . implode( ', ', $columns ) . \") VALUES ($marks)\", array_values( $row ) );
\t\t\t\t\t}
\t\t\t\t}
\t\t\t}
\t\t\t$this->connection->get_pdo()->run_list( array_merge( $list, $inserts ), false, '' );
\t\t} catch ( Throwable $e ) {
\t\t\terror_log( 'pf-rebuild-list: the catalog was not put back: ' . $e->getMessage() );
\t\t}
\t\t$this->pf_open( false );
\t}

\tprivate function pf_write( string $sql, array $params = array() ): void {
\t\tif ( null === $this->pf_list ) {
\t\t\t$this->execute_sqlite_query( $sql, $params );
\t\t\treturn;
\t\t}
\t\t$this->pf_list[] = array( $sql, $params );
\t}

\tprivate function pf_list_send( bool $rebuild, string $table = '' ): void {
\t\t$list          = $this->pf_list;
\t\t$this->pf_list = null;
\t\tif ( $list ) {
\t\t\t$this->connection->get_pdo()->run_list( $list, $rebuild, $table ); // throws: query() puts the catalog back
\t\t}
\t\t$this->pf_kept = null; // the list is saved: a later failure must not put the old catalog over the new table
\t\t$this->pf_open( false );
\t}
"""
i = function("recreate_table_from_information_schema").start()
i = s.rfind("\n\t/**", 0, i)
s = s[:i] + helpers + s[i:]
io.open(eng, "w", encoding="utf-8").write(s)
print("rebuild list patch applied")
