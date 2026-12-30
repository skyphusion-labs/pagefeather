# Build-time patch of the pinned SQLite driver (pagefeather#5169).
#
# A CHECK has one row in table_constraints, which names its table, and one in check_constraints, which does not. DROP
# TABLE removed the first and left the second, so the same name could not be used again. DROP CHECK removed the second by
# name only, also when the CHECK belonged to another table. With this patch DROP TABLE and DROP CHECK remove the
# table_constraints rows first and then only the check_constraints rows that no CHECK has: a second table can hold a row
# of the same name (a refused statement leaves one). CREATE TABLE and ALTER TABLE first remove the rows that an earlier
# DROP left, and DROP CHECK refuses a CHECK that the table does not have. A table also no longer takes the CHECK of
# another table through a key of the same name.
#
# It stops the build when a text it expects is not there. A new driver ref then needs a look here.
import io
import os
import sys

eng = sys.argv[1]
builder = os.path.join(os.path.dirname(eng), "class-wp-sqlite-information-schema-builder.php")


def edit(path, edits):
    s = io.open(path, encoding="utf-8").read()
    for old, new, count in edits:
        if s.count(old) != count:
            sys.exit("patch-check-rows: the text %r is there %d times, expected %d (%s)" % (old, s.count(old), count, path))
        s = s.replace(old, new)
    return s


MARK = "// Build-time patch (pagefeather#5169)."
DROP_CONSTRAINTS = (
    "\t\t\t$this->delete_values(\n"
    "\t\t\t\t$this->get_table_name( $table_is_temporary, 'table_constraints' ),\n"
    "\t\t\t\tarray(\n"
    "\t\t\t\t\t'table_schema' => self::SAVED_DATABASE_NAME,\n"
    "\t\t\t\t\t'table_name'   => $table_name,\n"
)
ALTER = (
    "\t\t// Check if a temporary table with the given name exists.\n"
    "\t\t$table_is_temporary = $this->temporary_table_exists( $table_name );\n"
)
CREATE = "\t\t// 2. Columns.\n"
DROP_CHECK = (
    "\t\tstring $name\n"
    "\t): void {\n"
    "\t\t$this->delete_values(\n"
    "\t\t\t$this->get_table_name( $table_is_temporary, 'table_constraints' ),\n"
    "\t\t\tarray(\n"
    "\t\t\t\t'CONSTRAINT_SCHEMA' => self::SAVED_DATABASE_NAME,\n"
    "\t\t\t\t'TABLE_NAME'        => $table_name,\n"
    "\t\t\t\t'CONSTRAINT_TYPE'   => 'CHECK',\n"
)
DROP_CHECK_BY_NAME = (
    "\t\t$this->delete_values(\n"
    "\t\t\t$this->get_table_name( $table_is_temporary, 'check_constraints' ),\n"
    "\t\t\tarray(\n"
    "\t\t\t\t'CONSTRAINT_SCHEMA' => self::SAVED_DATABASE_NAME,\n"
    "\t\t\t\t'CONSTRAINT_NAME'   => $name,\n"
    "\t\t\t)\n"
    "\t\t);\n"
)
HELPERS = """
	/** The check_constraints rows that no CHECK in table_constraints has. %(mark)s */
	private function pf_delete_orphan_checks( bool $table_is_temporary ): void {
		$checks = $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'check_constraints' ) );
		$this->connection->query(
			sprintf(
				"DELETE FROM %%s WHERE constraint_schema = ? AND constraint_name NOT IN (SELECT constraint_name FROM %%s WHERE constraint_schema = ? AND constraint_type = 'CHECK')",
				$checks,
				$this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'table_constraints' ) )
			),
			array( self::SAVED_DATABASE_NAME, self::SAVED_DATABASE_NAME )
		);
	}
""" % {"mark": MARK}

b = edit(builder, [
    (DROP_CONSTRAINTS + "\t\t\t\t)\n\t\t\t);\n",
     DROP_CONSTRAINTS + "\t\t\t\t)\n\t\t\t);\n\t\t\t$this->pf_delete_orphan_checks( $table_is_temporary ); " + MARK + "\n", 1),
    (ALTER, ALTER + "\t\t$this->pf_delete_orphan_checks( $table_is_temporary ); " + MARK + "\n", 1),
    # After the insert of the table: its retry makes the temporary catalog again after a rollback.
    (CREATE, "\t\t$this->pf_delete_orphan_checks( $table_is_temporary ); " + MARK + "\n\n" + CREATE, 1),
    (DROP_CHECK,
     "\t\tstring $name\n"
     "\t): void {\n"
     "\t\t" + MARK + "\n"
     "\t\t$found = $this->connection->query(\n"
     "\t\t\tsprintf(\n"
     "\t\t\t\t\"SELECT 1 FROM %s WHERE table_schema = ? AND table_name = ? AND constraint_type = 'CHECK' AND constraint_name = ?\",\n"
     "\t\t\t\t$this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'table_constraints' ) )\n"
     "\t\t\t),\n"
     "\t\t\tarray( self::SAVED_DATABASE_NAME, $table_name, $name )\n"
     "\t\t)->fetchColumn();\n"
     "\t\tif ( false === $found ) {\n"
     "\t\t\tthrow WP_SQLite_Information_Schema_Exception::constraint_does_not_exist( $name );\n"
     "\t\t}\n\n"
     + DROP_CHECK[len("\t\tstring $name\n\t): void {\n"):], 1),
    (DROP_CHECK_BY_NAME, "\t\t$this->pf_delete_orphan_checks( $table_is_temporary ); " + MARK + "\n", 1),
])
end = b.rstrip()
if not end.endswith("}"):
    sys.exit("patch-check-rows: no end of the class (%s)" % builder)
b = end[:-1] + HELPERS + "}\n"

e = edit(eng, [(
    "JOIN %s cc ON cc.constraint_name = tc.constraint_name\n",
    "JOIN %s cc ON cc.constraint_name = tc.constraint_name AND tc.constraint_type = \\'CHECK\\' -- pagefeather#5169\n",
    2,
)])
io.open(builder, "w", encoding="utf-8").write(b)
io.open(eng, "w", encoding="utf-8").write(e)
