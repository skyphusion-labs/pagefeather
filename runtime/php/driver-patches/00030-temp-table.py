# Build-time patch of the pinned SQLite driver (pagefeather#5165). build.sh runs it on the driver it ships.
#
# The database of the built-in option and D1 refuse a temporary table ("not authorized: SQLITE_AUTH"), and
# D1_PDO answers that none exists. So the driver refuses CREATE TEMPORARY TABLE, in each of its forms, where
# it starts the statement: before it reads or writes a catalog table. On another PDO nothing changes.
import io, sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()
old = "// Handle TEMPORARY keyword.\n\t\t$table_is_temporary = $subnode->has_child_token( WP_MySQL_Lexer::TEMPORARY_SYMBOL );\n"
if s.count(old) != 1 or "pagefeather#5165" in s:
    sys.exit("patch-temp-table: the driver text changed (%d, not 1)" % s.count(old))
s = s.replace(old, old + """
		// pagefeather#5165.
		if ( $table_is_temporary && $this->connection->get_pdo() instanceof D1_PDO ) {
			throw $this->new_not_supported_exception( D1_PDO::NO_TEMPORARY_TABLES );
		}
""")
# pagefeather#5219: the DROP TABLE that the driver sends to SQLite. SQLite takes no RESTRICT, CASCADE or TABLES.
# MySQL ignores the first two. Without this, DROP TEMPORARY TABLE in such a form reaches the object.
drop = "\t\t\t\t// Skip the TEMPORARY keyword.\n\t\t\t\tif ( $is_token && WP_MySQL_Lexer::TEMPORARY_SYMBOL === $child->id ) {\n\t\t\t\t\tcontinue;\n\t\t\t\t}\n"
if s.count(drop) != 1:
    sys.exit("patch-temp-table: the DROP TABLE text changed (%d, not 1)" % s.count(drop))
s = s.replace(drop, drop + """
				// pagefeather#5219.
				if ( $is_token && in_array( $child->id, array( WP_MySQL_Lexer::RESTRICT_SYMBOL, WP_MySQL_Lexer::CASCADE_SYMBOL ), true ) ) {
					continue;
				}
				if ( $is_token && WP_MySQL_Lexer::TABLES_SYMBOL === $child->id ) {
					$parts[] = 'TABLE';
					continue;
				}
""")
io.open(eng, "w", encoding="utf-8").write(s)
print("patch-temp-table: applied")
