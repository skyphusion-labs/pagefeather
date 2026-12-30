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
patch("execute_create_table_statement", [
    ("\t\t" + W + " $create_table_query );", "\t\t$this->pf_list_begin();\n\t\t$this->pf_write( $create_table_query );", 1),
    (W + " $query );\n\t\t}\n", "$this->pf_write( $query );\n\t\t}\n\t\t$this->pf_list_send( false );\n", 1),
])
patch("execute_drop_table_statement", [
    ("\t\tforeach ( $queries as $query ) {\n\t\t\t" + W + " $query );\n\t\t}\n",
     "\t\t$this->pf_list_begin();\n\t\tforeach ( $queries as $query ) {\n\t\t\t$this->pf_write( $query );\n\t\t}\n\t\t$this->pf_list_send( false );\n", 1),
])
patch("execute_create_index_statement", [
    ("\t\t" + W + "\n\t\t\tsprintf(\n\t\t\t\t'CREATE %sINDEX", "\t\t$this->pf_list_begin();\n\t\t$this->pf_write(\n\t\t\tsprintf(\n\t\t\t\t'CREATE %sINDEX", 1),
    ("implode( ', ', $key_parts )\n\t\t\t)\n\t\t);\n", "implode( ', ', $key_parts )\n\t\t\t)\n\t\t);\n\t\t$this->pf_list_send( false );\n", 1),
])
patch("execute_drop_index_statement", [
    ("\t\t" + W + "\n\t\t\tsprintf(\n\t\t\t\t'DROP INDEX", "\t\t$this->pf_list_begin();\n\t\t$this->pf_write(\n\t\t\tsprintf(\n\t\t\t\t'DROP INDEX", 1),
    ("$this->quote_sqlite_identifier( $sqlite_index_name )\n\t\t\t)\n\t\t);\n",
     "$this->quote_sqlite_identifier( $sqlite_index_name )\n\t\t\t)\n\t\t);\n\t\t$this->pf_list_send( false );\n", 1),
])

helpers = """
\t/** @var array|null The writes of the list being built (pagefeather#4863), or null: each runs at once. */
\tprivate $pf_list = null;

\tprivate function pf_list_begin(): bool {
\t\t$pdo           = $this->connection->get_pdo();
\t\t$this->pf_list = method_exists( $pdo, 'takes_list' ) && $pdo->takes_list() ? array() : null;
\t\treturn null !== $this->pf_list;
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
\t\t\t$this->connection->get_pdo()->run_list( $list, $rebuild, $table );
\t\t}
\t}
"""
i = function("recreate_table_from_information_schema").start()
i = s.rfind("\n\t/**", 0, i)
s = s[:i] + helpers + s[i:]
io.open(eng, "w", encoding="utf-8").write(s)
print("rebuild list patch applied")
