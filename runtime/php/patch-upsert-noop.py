# Build-time patch of the pinned SQLite driver (pagefeather#5066). build.sh runs it on the driver it ships.
#
# MySQL answers 0 rows and no insert id when INSERT ... ON DUPLICATE KEY UPDATE finds its row and changes
# nothing. SQLite counts that as a change and keeps last_insert_rowid() from an earlier statement, so the
# driver answered 1 row and the id of another row. Action Scheduler 4.2.0 reads exactly that answer.
#   1. The DO UPDATE clause gets a WHERE: update only when an assigned value differs (byte by byte).
#   2. An INSERT or REPLACE that changes no row leaves the insert id at 0.
import io, sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()


def swap(old, new, count=1):
    global s
    if s.count(old) != count:
        sys.exit("patch-upsert-noop: the driver text changed (%d, not %d, of %r)" % (s.count(old), count, old[:80]))
    s = s.replace(old, new)


swap(
    "\t\t// Collect unassigned ON UPDATE CURRENT_TIMESTAMP columns for automatic updates.\n",
    "\t\t// pagefeather#5066: an upsert that changes nothing must not count as a changed row.\n"
    "\t\t$only_if_changed = '';\n"
    "\t\tif ( 'insertUpdateList' === $parent_node->rule_name ) {\n"
    "\t\t\t$differs = array();\n"
    "\t\t\tforeach ( $assigned_values as $column_name => $value ) {\n"
    "\t\t\t\t$differs[] = sprintf( '%s.%s IS NOT (%s) COLLATE BINARY', $this->quote_sqlite_identifier( $table_alias ?? $table_name ), $this->quote_sqlite_identifier( $column_name ), $value );\n"
    "\t\t\t}\n"
    "\t\t\t$only_if_changed = ' WHERE ' . implode( ' OR ', $differs );\n"
    "\t\t}\n\n"
    "\t\t// Collect unassigned ON UPDATE CURRENT_TIMESTAMP columns for automatic updates.\n",
)
swap(
    "\t\tif ( 0 === count( $on_update_columns ) ) {\n\t\t\treturn $fragment;\n\t\t}\n",
    "\t\tif ( 0 === count( $on_update_columns ) ) {\n\t\t\treturn $fragment . $only_if_changed;\n\t\t}\n",
)
swap(
    "\t\t\timplode( ', ', $value_expressions )\n\t\t);\n",
    "\t\t\timplode( ', ', $value_expressions )\n\t\t) . $only_if_changed;\n",
)
# MySQL's insert id is 0 after a statement that stored no row.
swap(
    "$this->last_insert_id = $this->connection->get_last_insert_id();\n\t\t\treturn;\n",
    "$this->last_insert_id = $this->last_result_statement->rowCount() > 0 ? $this->connection->get_last_insert_id() : '0';\n\t\t\treturn;\n",
)
swap(
    "$this->last_insert_id        = $this->connection->get_last_insert_id();\n",
    "$this->last_insert_id        = $this->last_result_statement->rowCount() > 0 ? $this->connection->get_last_insert_id() : '0';\n",
)
io.open(eng, "w", encoding="utf-8").write(s)
