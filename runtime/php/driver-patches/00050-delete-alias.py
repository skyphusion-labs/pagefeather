# Build-time patch of the pinned SQLite driver (pagefeather#4881).
#
# execute_delete_statement() builds the alias map of a multi-table DELETE from the text of the whole tableAlias
# node. With `FROM t AS x` that text is "AS x", so the map has no key "x", and the statement fails with a
# TypeError: no row is deleted. WooCommerce uses this form to remove lines from an order. The fix takes the name
# only, as the driver already does elsewhere for tableAlias.
#
# It stops the build when the text it expects is not there, once. A new driver ref then needs a look here.
import io
import sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()
old = "\t\t\t\t\t$alias = $this->unquote_sqlite_identifier( $this->translate( $alias_node ) );\n"
new = ("\t\t\t\t\t// Build-time patch (pagefeather#4881): the name only, never \"AS name\".\n"
       "\t\t\t\t\t$alias = $this->unquote_sqlite_identifier( $this->translate( $alias_node->get_first_child_node( 'identifier' ) ) );\n")
if s.count(old) != 1:
    sys.exit("patch-delete-alias: the alias line is there %d times, expected 1 (%s)" % (s.count(old), eng))
io.open(eng, "w", encoding="utf-8").write(s.replace(old, new))
print("DELETE alias patch applied")
