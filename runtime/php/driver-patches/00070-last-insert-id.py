# Build-time patch of the pinned SQLite driver (pagefeather#5091). build.sh runs it on the driver it ships.
#
# The driver had no LAST_INSERT_ID(), so WooCommerce refused each QR login for its mobile app. The
# code is in driver-last-insert-id.php; this file puts it into the driver class.
import io, os, sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()
methods = io.open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "driver-last-insert-id.php"), encoding="utf-8").read()
if methods.count("// BEGIN\n") != 1 or methods.count("// END\n") != 1:
    sys.exit("patch-last-insert-id: driver-last-insert-id.php needs one BEGIN line and one END line")
methods = methods.split("// BEGIN\n")[1].split("// END\n")[0]


def swap(old, new):
    global s
    if s.count(old) != 1:
        sys.exit("patch-last-insert-id: the driver text changed (%d, not 1, of %r)" % (s.count(old), old[:80]))
    s = s.replace(old, new)


# The wrappers in the methods file take the names of the two statement methods.
for name in ("insert_or_replace", "update"):
    swap(
        "private function execute_%s_statement( WP_Parser_Node $node ): void {" % name,
        "private function execute_%s_statement_mysql( WP_Parser_Node $node ): void {" % name,
    )
# The suffix has a WHERE and a RETURNING of its own, and it needs the row also when no value changes: then
# the WHERE that patch-upsert-noop.py (pagefeather#5066, run before this) adds to DO UPDATE stays out.
swap(
    "if ( strlen( $query ) + strlen( (string) $on_conflict_update_list )",
    "if ( '' === $this->statement_suffix && strlen( $query ) + strlen( (string) $on_conflict_update_list )",
)
swap(
    "$on_conflict_update_list .= $this->pf_only_if_changed;\n\t\t\t}\n\t\t}\n",
    "$on_conflict_update_list .= $this->pf_only_if_changed;\n\t\t\t}\n\t\t}\n\t\t$query .= $this->statement_suffix;\n",
)
swap(
    "$query = implode( ' ', array_filter( $parts ) );\n\n\t\t$this->last_result_statement",
    "$query = implode( ' ', array_filter( $parts ) ) . $this->statement_suffix;\n\n\t\t$this->last_result_statement",
)
swap(
    "\t\tswitch ( $name ) {\n\t\t\tcase 'RAND':\n",
    "\t\tswitch ( $name ) {\n\t\t\tcase 'LAST_INSERT_ID':\n\t\t\t\treturn $this->translate_last_insert_id( $node, $args );\n\t\t\tcase 'RAND':\n",
)
# The columns that the driver reads for an INSERT, kept for the wrapper: no read of its own.
swap(
    "SELECT LOWER(column_name) AS COLUMN_NAME, is_nullable, column_default, data_type, extra\n",
    "SELECT LOWER(column_name) AS COLUMN_NAME, is_nullable, column_default, data_type, extra, column_key\n",
)
swap(
    "\t\t// Get a list of columns that are targeted by the INSERT or REPLACE query.\n",
    "\t\t$this->insert_columns = $is_temporary ? array() : array_column( $columns, null, 'COLUMN_NAME' );\n\n\t\t// Get a list of columns that are targeted by the INSERT or REPLACE query.\n",
)
swap(
    "\t/**\n\t * Clear the state of the driver.\n",
    methods + "\t/**\n\t * Clear the state of the driver.\n",
)
io.open(eng, "w", encoding="utf-8").write(s)
print("patch-last-insert-id: applied")
