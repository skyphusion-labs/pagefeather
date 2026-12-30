# Build-time patch of the pinned SQLite driver (pagefeather#5066). build.sh runs it on the driver it ships.
#
# MySQL answers 0 rows and no insert id when INSERT ... ON DUPLICATE KEY UPDATE finds its row and changes
# nothing. SQLite counts that as a change and keeps last_insert_rowid() from an earlier statement, so the
# driver answered 1 row and the id of another row. Action Scheduler 4.2.0 reads exactly that answer.
#   1. The DO UPDATE clause gets a WHERE: update only when an assigned value differs (byte by byte).
#      There is no WHERE, and a no-op upsert still answers 1 row and the last insert id, when the statement with it
#      would pass 90000 bytes, or when an assigned value holds RAND, UUID, UUID_SHORT or RANDOM_BYTES.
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
    "\t\t// pagefeather#5066: an upsert that changes nothing must not count as a changed row. The WHERE is kept apart:\n"
    "\t\t// execute_insert_or_replace_statement() adds it when the statement has room. It writes each value again, so\n"
    "\t\t// a value with a volatile function would be drawn twice: then there is no WHERE.\n"
    "\t\tif ( 'insertUpdateList' === $parent_node->rule_name ) {\n"
    "\t\t\t$volatile = false;\n"
    "\t\t\t$tokens   = $node->get_descendant_tokens();\n"
    "\t\t\tforeach ( $tokens as $k => $token ) {\n"
    "\t\t\t\tif ( isset( $tokens[ $k + 1 ] ) && WP_MySQL_Lexer::OPEN_PAR_SYMBOL === $tokens[ $k + 1 ]->id\n"
    "\t\t\t\t\t&& in_array( strtoupper( $token->get_value() ), array( 'RAND', 'UUID', 'UUID_SHORT', 'RANDOM_BYTES' ), true ) ) {\n"
    "\t\t\t\t\t$volatile = true;\n"
    "\t\t\t\t}\n"
    "\t\t\t}\n"
    "\t\t\t$differs = array();\n"
    "\t\t\tforeach ( $assigned_values as $column_name => $value ) {\n"
    "\t\t\t\t$differs[] = sprintf( '%s.%s IS NOT (%s) COLLATE BINARY', $this->quote_sqlite_identifier( $table_alias ?? $table_name ), $this->quote_sqlite_identifier( $column_name ), $value );\n"
    "\t\t\t}\n"
    "\t\t\t// Groups of 16 stay below SQLite's expression depth limit of 100.\n"
    "\t\t\t$groups = array();\n"
    "\t\t\tforeach ( array_chunk( $differs, 16 ) as $group ) {\n"
    "\t\t\t\t$groups[] = '(' . implode( ' OR ', $group ) . ')';\n"
    "\t\t\t}\n"
    "\t\t\t$this->pf_only_if_changed = $volatile ? '' : ' WHERE ' . implode( ' OR ', $groups );\n"
    "\t\t}\n\n"
    "\t\t// Collect unassigned ON UPDATE CURRENT_TIMESTAMP columns for automatic updates.\n",
)
swap(
    "\t/**\n\t * Translate and execute a MySQL INSERT or REPLACE statement in SQLite.\n",
    "\t/** @var string pagefeather#5066: the WHERE of this statement's DO UPDATE, or ''. */\n"
    "\tprivate $pf_only_if_changed = '';\n\n"
    "\t/**\n\t * Translate and execute a MySQL INSERT or REPLACE statement in SQLite.\n",
)
swap(
    "$on_conflict_update_list = null;\n",
    "$on_conflict_update_list = null;\n\t\t$this->pf_only_if_changed = '';\n",
)
# 90000 bytes is D1_Dialect::MAX_STATEMENT_BYTES: at or below it no literal becomes a parameter. A statement that
# would pass it with the WHERE goes without, as before this patch, so it cannot reach a limit it did not reach then.
swap(
    "$query = implode( ' ', $parts );\n\n\t\t/*\n\t\t * Handle ON CONFLICT clause for SQLite < 3.35.0.\n",
    "$query = implode( ' ', $parts );\n\n"
    "\t\t// pagefeather#5066: add the WHERE only when the statement stays within 90000 bytes with it.\n"
    "\t\tif ( strlen( $query ) + strlen( (string) $on_conflict_update_list ) + strlen( $this->pf_only_if_changed ) <= 90000 ) {\n"
    "\t\t\tif ( null === $on_conflict_update_list ) {\n"
    "\t\t\t\t$query .= $this->pf_only_if_changed;\n"
    "\t\t\t} else {\n"
    "\t\t\t\t$on_conflict_update_list .= $this->pf_only_if_changed;\n"
    "\t\t\t}\n"
    "\t\t}\n\n"
    "\t\t/*\n\t\t * Handle ON CONFLICT clause for SQLite < 3.35.0.\n",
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
