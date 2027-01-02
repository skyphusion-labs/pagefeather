# Build-time patch of the pinned SQLite driver (pagefeather#5169, pagefeather#5181, pagefeather#5182).
#
# A CHECK has one row in table_constraints, which names its table, and one in check_constraints, which does not. DROP
# TABLE removed the first and left the second, so the same name could not be used again. DROP CHECK removed the second by
# name only, also when the CHECK belonged to another table. With this patch DROP TABLE and DROP CHECK remove the
# table_constraints rows first and then only the check_constraints rows that no CHECK has: a second table can hold a row
# of the same name (a refused statement leaves one). CREATE TABLE and ALTER TABLE first remove the rows that an earlier
# DROP left, and DROP CHECK refuses a CHECK that the table does not have. A table also no longer takes the CHECK of
# another table through a key of the same name.
#
# A foreign key has a row in table_constraints and rows in referential_constraints and key_column_usage, all of which
# name the table. DROP TABLE left the last two, so the name could not be used again and a table made again without a key
# got the old one back. DROP TABLE and CREATE TABLE now remove them by table. ALTER TABLE first removes the foreign key
# rows of the table that have no FOREIGN KEY row, which repairs such a table. No table that the driver made has a key
# without that row (it refuses REFERENCES on a PRIMARY KEY or UNIQUE column). DROP FOREIGN KEY, DROP
# PRIMARY KEY and DROP CONSTRAINT remove the table_constraints row of their own type only, so a CHECK of the same name
# stays, and DROP FOREIGN KEY of a key that is not there is refused. DROP FOREIGN KEY removes the key_column_usage rows of
# the key also when it names its database (pagefeather#5354).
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
ROW_OF_NAME = (
    "\t\t$this->delete_values(\n"
    "\t\t\t$this->get_table_name( $table_is_temporary, 'table_constraints' ),\n"
    "\t\t\tarray(\n"
    "\t\t\t\t'TABLE_SCHEMA'    => self::SAVED_DATABASE_NAME,\n"
    "\t\t\t\t'TABLE_NAME'      => $table_name,\n"
    "\t\t\t\t'CONSTRAINT_NAME' => $name,\n"
)
ROW_END = "\t\t\t)\n\t\t);\n\n\t\t$this->delete_values(\n\t\t\t$this->get_table_name( $table_is_temporary, '%s' ),\n"
# Only DROP PRIMARY KEY and DROP FOREIGN KEY have these two follow the delete by name.
DROP_KEY = ROW_OF_NAME + ROW_END % "statistics"
DROP_FOREIGN_KEY = ROW_OF_NAME + ROW_END % "referential_constraints"
# pagefeather#5354: the pinned delete takes only the rows with this database as the referenced schema.
FOREIGN_KEY_COLUMNS = (
    "\t\t$this->delete_values(\n"
    "\t\t\t$this->get_table_name( $table_is_temporary, 'key_column_usage' ),\n"
    "\t\t\tarray(\n"
    "\t\t\t\t'TABLE_SCHEMA'            => self::SAVED_DATABASE_NAME,\n"
    "\t\t\t\t'TABLE_NAME'              => $table_name,\n"
    "\t\t\t\t'CONSTRAINT_NAME'         => $name,\n"
    "\n"
    "\t\t\t\t// Remove only FOREIGN KEY records; not PRIMARY/UNIQUE KEY data.\n"
    "\t\t\t\t'REFERENCED_TABLE_SCHEMA' => self::SAVED_DATABASE_NAME,\n"
    "\t\t\t)\n"
    "\t\t);\n"
)
EACH_COLUMN = (
    "\t\t// pagefeather#5354: not by the referenced schema. A key that names its database (wp.p) has that word there.\n"
    "\t\t$this->connection->query(\n"
    "\t\t\tsprintf(\n"
    "\t\t\t\t'DELETE FROM %s WHERE table_schema = ? AND table_name = ? AND constraint_name = ? AND referenced_table_name IS NOT NULL',\n"
    "\t\t\t\t$this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'key_column_usage' ) )\n"
    "\t\t\t),\n"
    "\t\t\tarray( self::SAVED_DATABASE_NAME, $table_name, $name )\n"
    "\t\t);\n"
)
TYPED_KEY = ROW_OF_NAME + "\t\t\t\t'CONSTRAINT_TYPE' => 'PRIMARY' === strtoupper( $name ) ? 'PRIMARY KEY' : 'UNIQUE', // pagefeather#5182\n" + ROW_END % "statistics"
TYPED_FOREIGN_KEY = (
    "\t\t// Build-time patch (pagefeather#5182).\n"
    "\t\t$this->pf_require_foreign_key( $table_is_temporary, $table_name, $name );\n\n"
    + ROW_OF_NAME + "\t\t\t\t'CONSTRAINT_TYPE' => 'FOREIGN KEY',\n" + ROW_END % "referential_constraints"
)
NO_CONSTRAINT = "\t\t\tcase WP_SQLite_Information_Schema_Exception::TYPE_CONSTRAINT_DOES_NOT_EXIST:\n"
NO_KEY = (
    "\t\t\tcase 'foreign-key-does-not-exist': // pagefeather#5182\n"
    "\t\t\t\t$driver_message = sprintf( \"Can't DROP '%s'; check that column/key exists\", $e->get_data()['name'] );\n"
    "\t\t\t\treturn $this->new_driver_exception(\n"
    "\t\t\t\t\t'SQLSTATE[42000]: Syntax error or access violation: 1091 ' . $driver_message,\n"
    "\t\t\t\t\t'42000',\n"
    "\t\t\t\t\tnull,\n"
    "\t\t\t\t\tarray( '42000', 1091, $driver_message )\n"
    "\t\t\t\t);\n"
)
KEY_HELPERS = """
	/**
	 * pagefeather#5354: the condition for a row of key_column_usage of a foreign key that is there. An earlier DROP FOREIGN
	 * KEY left the rows of a key that names its database.
	 */
	public function pf_live_key_rows( bool $table_is_temporary ): string {
		return sprintf(
			"( table_schema, table_name, constraint_name ) IN ( SELECT table_schema, table_name, constraint_name FROM %s WHERE constraint_type = 'FOREIGN KEY' )",
			$this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'table_constraints' ) )
		);
	}

	/** The foreign keys, in lower case, that this ALTER TABLE removed as left-over rows. pagefeather#5181 */
	private $pf_orphan_keys = array();

	/** The rows a foreign key has beside table_constraints, and the column rows of the other keys, of one table. pagefeather#5181 */
	private function pf_delete_key_rows( bool $table_is_temporary, string $table_name ): void {
		$this->delete_values(
			$this->get_table_name( $table_is_temporary, 'referential_constraints' ),
			array(
				'CONSTRAINT_SCHEMA' => self::SAVED_DATABASE_NAME,
				'TABLE_NAME'        => $table_name,
			)
		);
		$this->delete_values(
			$this->get_table_name( $table_is_temporary, 'key_column_usage' ),
			array(
				'TABLE_SCHEMA' => self::SAVED_DATABASE_NAME,
				'TABLE_NAME'   => $table_name,
			)
		);
	}

	/** The foreign key rows of one table that no FOREIGN KEY row of it names. pagefeather#5181 */
	private function pf_delete_orphan_keys( bool $table_is_temporary, string $table_name ): void {
		$rows = array( self::SAVED_DATABASE_NAME, $table_name, self::SAVED_DATABASE_NAME, $table_name );
		$keys = sprintf(
			"SELECT constraint_name FROM %s WHERE table_schema = ? AND table_name = ? AND constraint_type = 'FOREIGN KEY'",
			$this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'table_constraints' ) )
		);
		$referential = $this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'referential_constraints' ) );
		$left        = "FROM $referential WHERE constraint_schema = ? AND table_name = ? AND constraint_name NOT IN ($keys)";

		$this->pf_orphan_keys = array_map( 'strtolower', $this->connection->query( "SELECT constraint_name $left", $rows )->fetchAll( PDO::FETCH_COLUMN ) );
		$this->connection->query( "DELETE $left", $rows );
		$this->connection->query(
			sprintf(
				"DELETE FROM %s WHERE table_schema = ? AND table_name = ? AND referenced_table_schema IS NOT NULL AND constraint_name NOT IN ($keys)",
				$this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'key_column_usage' ) )
			),
			$rows
		);
	}

	/** DROP FOREIGN KEY needs a key of the table: its FOREIGN KEY row, or a row that this ALTER TABLE just removed. pagefeather#5182 */
	private function pf_require_foreign_key( bool $table_is_temporary, string $table_name, string $name ): void {
		if ( in_array( strtolower( $name ), $this->pf_orphan_keys, true ) ) {
			return;
		}
		$found = $this->connection->query(
			sprintf(
				"SELECT 1 FROM %s WHERE table_schema = ? AND table_name = ? AND constraint_type = 'FOREIGN KEY' AND constraint_name = ?",
				$this->connection->quote_identifier( $this->get_table_name( $table_is_temporary, 'table_constraints' ) )
			),
			array( self::SAVED_DATABASE_NAME, $table_name, $name )
		)->fetchColumn();
		if ( false === $found ) {
			throw new WP_SQLite_Information_Schema_Exception( 'foreign-key-does-not-exist', "Can't DROP '$name'", array( 'name' => $name ) );
		}
	}
"""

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
     DROP_CONSTRAINTS + "\t\t\t\t)\n\t\t\t);\n\t\t\t$this->pf_delete_orphan_checks( $table_is_temporary ); " + MARK + "\n\t\t\t$this->pf_delete_key_rows( $table_is_temporary, $table_name ); // pagefeather#5181\n", 1),
    (ALTER, ALTER + "\t\t$this->pf_delete_orphan_checks( $table_is_temporary ); " + MARK + "\n\t\t$this->pf_delete_orphan_keys( $table_is_temporary, $table_name ); // pagefeather#5181\n", 1),
    # After the insert of the table: its retry makes the temporary catalog again after a rollback.
    (CREATE, "\t\t$this->pf_delete_orphan_checks( $table_is_temporary ); " + MARK + "\n\t\t$this->pf_delete_key_rows( $table_is_temporary, $table_name ); // pagefeather#5181\n\n" + CREATE, 1),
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
    (DROP_KEY, TYPED_KEY, 1),
    (DROP_FOREIGN_KEY, TYPED_FOREIGN_KEY, 1),
    (FOREIGN_KEY_COLUMNS, EACH_COLUMN, 1),
])
end = b.rstrip()
if not end.endswith("}"):
    sys.exit("patch-check-rows: no end of the class (%s)" % builder)
b = end[:-1] + HELPERS + KEY_HELPERS + "}\n"

e = edit(eng, [(NO_CONSTRAINT, NO_KEY + NO_CONSTRAINT, 1), (
    "JOIN %s cc ON cc.constraint_name = tc.constraint_name\n",
    "JOIN %s cc ON cc.constraint_name = tc.constraint_name AND tc.constraint_type = \\'CHECK\\' -- pagefeather#5169\n",
    2,
)])
io.open(builder, "w", encoding="utf-8").write(b)
io.open(eng, "w", encoding="utf-8").write(e)
