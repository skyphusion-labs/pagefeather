# Build-time patch of the pinned SQLite driver (pagefeather#5194). build.sh runs it on the driver it ships.
#
# The driver stores SET FOREIGN_KEY_CHECKS and does nothing with it. Now D1_PDO marks each write it sends while the
# setting is 0, and the database in the object runs it with its keys off. On another PDO nothing changes: the shipped
# driver has no other. Before the first SET, @@FOREIGN_KEY_CHECKS reads 1, as in MySQL: a dump saves the value and sets it again.
import io, sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()
if "$pdo->keys_off = in_array" in s:
    sys.exit("patch-fk-checks: applied before")


def sub(old, new):
    global s
    if s.count(old) != 1:
        sys.exit("patch-fk-checks: the driver text changed (%d, not 1): %s" % (s.count(old), old.strip()[:80]))
    s = s.replace(old, new)


sub(
    "\t\t\t\t$this->session_system_variables[ $name ] = $value;\n",
    """\t\t\t\t$this->session_system_variables[ $name ] = $value;
				// pagefeather#5194.
				$pdo = $this->connection->get_pdo();
				if ( 'foreign_key_checks' === $name && $pdo instanceof D1_PDO ) {
					$pdo->keys_off = in_array( $value, array( 0, '0', false ), true );
				}
""",
)
# pagefeather#5194 (#5259): LOCAL is SESSION, as in MySQL, in SET and in SELECT @@LOCAL.x. It answered ok and did nothing.
sub(
    "\t\tif ( WP_MySQL_Lexer::SESSION_SYMBOL === $type ) {\n\t\t\tif ( 'sql_mode' === $name ) {",
    "\t\tif ( WP_MySQL_Lexer::SESSION_SYMBOL === $type || WP_MySQL_Lexer::LOCAL_SYMBOL === $type ) {\n\t\t\tif ( 'sql_mode' === $name ) {",
)
sub(
    "} elseif ( WP_MySQL_Lexer::SESSION_SYMBOL === $type ) {\n\t\t\t\t\t$value = $this->session_system_variables",
    "} elseif ( WP_MySQL_Lexer::SESSION_SYMBOL === $type || WP_MySQL_Lexer::LOCAL_SYMBOL === $type ) {\n\t\t\t\t\t$value = $this->session_system_variables",
)
sub(
    "$value = $this->session_system_variables[ $name ] ?? null;",
    "$value = $this->session_system_variables[ $name ] ?? ( 'foreign_key_checks' === $name ? 1 : null ); // pagefeather#5194.",
)
io.open(eng, "w", encoding="utf-8").write(s)
print("patch-fk-checks: applied")
