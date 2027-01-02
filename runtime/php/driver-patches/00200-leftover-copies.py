# pagefeather#5245: what a failed table change leaves behind on a connection without the statement list (D1, Bunny
# Database, Deno): the copy table _wp_sqlite_tmp_<table>_<uniqid()>, and a catalog that describes the change.
#
# An EMPTY copy is dropped when its change fails, and by a later change of the same table when it is over an hour old.
# A copy with rows is never dropped. The catalog stays as the failed change left it.
#
# It runs after every other patch of the engine. It stops the build when a text it expects is not there, once.
import io
import sys

eng = sys.argv[1]
s = io.open(eng, encoding="utf-8").read()


def once(old, new):
    global s
    if s.count(old) != 1:
        sys.exit("patch-leftover-copies: anchor not found once: " + old.strip().splitlines()[0])
    s = s.replace(old, new)


METHODS = r"""
	/** @var string|null The copy table of the rebuild that runs (pagefeather#5245). */
	private $pf_copy = null;

	private function pf_table_there( string $table ): bool {
		return false !== $this->execute_sqlite_query( "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE", array( $table ) )->fetchColumn();
	}

	/** Drops a copy that new reads show to be empty beside its table. A failure changes nothing for the caller. */
	private function pf_drop_copy( string $copy, string $table ): void {
		try {
			// A failure after the RENAME leaves no copy.
			if ( ! $this->pf_table_there( $table ) || ! $this->pf_table_there( $copy ) ) {
				return;
			}
			$quoted = $this->quote_sqlite_identifier( $copy );
			if ( false === $this->execute_sqlite_query( "SELECT 1 FROM $quoted LIMIT 1" )->fetchColumn() ) {
				$this->execute_sqlite_query( "DROP TABLE $quoted" );
			}
		} catch ( Throwable $e ) {
			error_log( 'pf-leftover-copies: a copy was not removed: ' . $e->getMessage() );
		}
	}

	/**
	 * The empty copies that earlier changes of this table left. Another request can be at work with a copy, and an empty
	 * table has an empty copy between its DROP and its RENAME. So only a copy that is over an hour old: uniqid() starts
	 * with the time.
	 */
	private function pf_drop_old_copies( string $table ): void {
		// A change of a temporary table leaves the copies of the real table of that name.
		if ( $this->pf_takes_list() || $this->information_schema_builder->temporary_table_exists( $table ) ) {
			return;
		}
		try {
			$names = $this->execute_sqlite_query( "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 15) = '_wp_sqlite_tmp_'" )->fetchAll( PDO::FETCH_COLUMN );
		} catch ( Throwable $e ) {
			return;
		}
		foreach ( $names as $name ) {
			if (
				preg_match( '/^_wp_sqlite_tmp_(.+)_([0-9a-f]{13})$/Ds', $name, $part )
				&& 0 === strcasecmp( $part[1], $table )
				&& hexdec( substr( $part[2], 0, 8 ) ) + 3600 < time()
			) {
				$this->pf_drop_copy( $name, $table );
			}
		}
	}

	private function execute_alter_table_statement( WP_Parser_Node $node ): void {
		$this->pf_drop_old_copies( $this->unquote_sqlite_identifier( $this->translate( $node->get_first_descendant_node( 'tableRef' ) ) ) );
		$this->pf_alter_checked( $node );
	}

	private function execute_drop_index_statement( WP_Parser_Node $node ): void {
		$this->pf_drop_old_copies( $this->unquote_sqlite_identifier( $this->translate( $node->get_first_descendant_node( 'tableRef' ) ) ) );
		$this->pf_drop_index( $node );
	}

	private function execute_create_index_statement( WP_Parser_Node $node ): void {
		$table_ref = $node->get_first_descendant_node( 'tableRef' );
		$this->pf_drop_old_copies( $this->unquote_sqlite_identifier( $this->translate( $table_ref ) ) );
		$this->pf_create_index( $node );
	}

	private function execute_drop_table_statement( WP_Parser_Node $node ): void {
		$drop = $node->get_first_child_node();
		if ( ! $drop->has_child_token( WP_MySQL_Lexer::TEMPORARY_SYMBOL ) ) {
			foreach ( $drop->get_first_child_node( 'tableRefList' )->get_child_nodes() as $table_ref ) {
				$this->pf_drop_old_copies( $this->unquote_sqlite_identifier( $this->translate( $table_ref ) ) );
			}
		}
		$this->pf_drop_table( $node );
	}

	private function recreate_table_from_information_schema( bool $table_is_temporary, string $table_name, ?array $column_map = null ): void {
		$this->pf_copy = null;
		try {
			$this->pf_recreate_table( $table_is_temporary, $table_name, $column_map );
		} catch ( Throwable $e ) {
			if ( null !== $this->pf_copy && ! $this->pf_takes_list() ) {
				$this->pf_drop_copy( $this->pf_copy, $table_name );
			}
			throw $e;
		}
	}
"""

# The name of the copy, for the failure of this rebuild.
once(
    '$tmp_table_name        = self::RESERVED_PREFIX . "tmp_{$table_name}_" . uniqid();\n',
    '$tmp_table_name        = self::RESERVED_PREFIX . "tmp_{$table_name}_" . uniqid();\n\t\t$this->pf_copy         = $tmp_table_name;\n',
)
# OPTIMIZE TABLE reports its failure as a result row, so it is no change that pf_guard_change() sees.
OPTIMIZE = "$this->recreate_table_from_information_schema( $table_is_temporary, $table_name );\n\t\t\t\t\t\t$errors = array();\n"
once(OPTIMIZE, "$this->pf_drop_old_copies( $table_name );\n\t\t\t\t\t\t" + OPTIMIZE)
for old, new in (
    ("execute_alter_table_statement", "pf_alter_checked"),
    ("execute_drop_index_statement", "pf_drop_index"),
    ("execute_create_index_statement", "pf_create_index"),
    ("execute_drop_table_statement", "pf_drop_table"),
    ("recreate_table_from_information_schema", "pf_recreate_table"),
):
    once("\tprivate function %s(" % old, "\tprivate function %s(" % new)
END = "\n}\n"
if not s.endswith(END):
    sys.exit("patch-leftover-copies: the class does not end the file")
s = s[: -len(END)] + "\n" + METHODS.rstrip("\n") + END

io.open(eng, "w", encoding="utf-8").write(s)
print("leftover copies patch applied")
