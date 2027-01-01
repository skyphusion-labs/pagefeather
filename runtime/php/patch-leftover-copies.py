# pagefeather#5245: what a failed table change leaves behind on a connection without the statement list (D1, Bunny
# Database, Deno): the copy table _wp_sqlite_tmp_<table>_<uniqid()>, and a catalog that describes the change.
#
# An EMPTY copy is dropped when its change fails, and by a later change of the same table when it is over an hour old.
# A copy with rows is never dropped. After a failed ALTER TABLE or DROP INDEX, the catalog rows of the table are put back
# while the original table is still there.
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

	/**
	 * Null: the table is not there. The number is its row in sqlite_master: a copy that took the name has another one.
	 * (Not rootpage: with auto_vacuum, the DROP of one table moves another into its page.)
	 */
	private function pf_table_id( string $table ) {
		$id = $this->execute_sqlite_query( "SELECT rowid FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE", array( $table ) )->fetchColumn();
		return false === $id ? null : $id;
	}

	/** Drops a copy that new reads show to be empty beside its table. A failure changes nothing for the caller. */
	private function pf_drop_copy( string $copy, string $table ): void {
		try {
			if ( null === $this->pf_table_id( $table ) ) {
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
		if ( $this->pf_takes_list() ) {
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

	/** The catalog rows of one table, by catalog table, with the CHECK rows of its constraints and of $checks. */
	private function pf_table_catalog( string $table, array $checks = array() ): array {
		$db   = $this->get_saved_db_name();
		$read = function ( string $part, string $where, array $params ) {
			$quoted = $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, $part ) );
			$rows   = $this->execute_sqlite_query( "SELECT rowid AS pf_rowid, * FROM $quoted WHERE $where", $params )->fetchAll( PDO::FETCH_ASSOC );
			return array_map( 'array_change_key_case', $rows );
		};
		$catalog = array();
		foreach ( array( 'tables', 'columns', 'statistics', 'table_constraints', 'referential_constraints', 'key_column_usage' ) as $part ) {
			$schema           = 'referential_constraints' === $part ? 'constraint_schema' : 'table_schema';
			$catalog[ $part ] = $read( $part, "$schema = ? AND table_name = ?", array( $db, $table ) );
		}
		foreach ( $catalog['table_constraints'] as $row ) {
			if ( 'CHECK' === $row['constraint_type'] ) {
				$checks[] = $row['constraint_name'];
			}
		}
		$checks                       = array_values( array_unique( $checks ) );
		$catalog['check_constraints'] = $checks
			? $read( 'check_constraints', 'constraint_schema = ? AND constraint_name IN (' . implode( ', ', array_fill( 0, count( $checks ), '?' ) ) . ')', array_merge( array( $db ), $checks ) )
			: array();
		return $catalog;
	}

	/** A CHECK row is known by its name alone. A change that was refused that name must not remove the other table's row. */
	private function pf_check_of_another_table( string $name, string $table ): bool {
		$quoted = $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'table_constraints' ) );
		return false !== $this->execute_sqlite_query(
			"SELECT 1 FROM $quoted WHERE constraint_schema = ? AND constraint_name = ? AND constraint_type = 'CHECK' AND lower(table_name) <> lower(?)",
			array( $this->get_saved_db_name(), $name, $table )
		)->fetchColumn();
	}

	/**
	 * Writes the rows of $before back, one statement at a time. Each row that is missing is written first, and only then
	 * are the rows removed that the change added: a stop half way leaves each column, key and constraint with its old row
	 * or its new one, never with none.
	 */
	private function pf_restore_catalog( string $table, array $before ): void {
		$checks  = array_column( $before['check_constraints'], 'constraint_name' );
		$content = function ( array $row ) {
			unset( $row['pf_rowid'] );
			return serialize( $row );
		};
		$now     = $this->pf_table_catalog( $table, $checks );
		$wrote   = false;
		foreach ( $before as $part => $rows ) {
			$quoted = $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, $part ) );
			$there  = array_flip( array_map( $content, $now[ $part ] ) );
			$own    = array_flip( array_column( $now[ $part ], 'pf_rowid' ) );
			foreach ( $rows as $row ) {
				if ( isset( $there[ $content( $row ) ] ) ) {
					continue;
				}
				$rowid = $row['pf_rowid'];
				unset( $row['pf_rowid'] );
				$columns = implode( ', ', array_map( array( $this, 'quote_sqlite_identifier' ), array_keys( $row ) ) );
				$marks   = implode( ', ', array_fill( 0, count( $row ), '?' ) );
				$values  = array_values( $row );
				$wrote   = true;
				// The rowid keeps the order of the rows. Another table's row can have taken a free one.
				try {
					$verb = isset( $own[ $rowid ] ) ? 'INSERT OR REPLACE' : 'INSERT';
					$this->execute_sqlite_query( "$verb INTO $quoted (rowid, $columns) VALUES (?, $marks)", array_merge( array( $rowid ), $values ) );
				} catch ( PDOException $e ) {
					$this->execute_sqlite_query( "INSERT OR REPLACE INTO $quoted ($columns) VALUES ($marks)", $values );
				}
			}
		}
		if ( $wrote ) {
			$now = $this->pf_table_catalog( $table, $checks );
		}
		foreach ( $now as $part => $rows ) {
			$quoted = $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, $part ) );
			$old    = array_flip( array_map( $content, $before[ $part ] ) );
			foreach ( $rows as $row ) {
				if ( ! isset( $old[ $content( $row ) ] ) && ( 'check_constraints' !== $part || ! $this->pf_check_of_another_table( $row['constraint_name'], $table ) ) ) {
					$this->execute_sqlite_query( "DELETE FROM $quoted WHERE rowid = ?", array( $row['pf_rowid'] ) );
				}
			}
		}
	}

	/** A change that writes the catalog and then the table. The list (a Durable Object) takes all of it back by itself. */
	private function pf_guard_change( WP_Parser_Node $node, callable $change ): void {
		$table = $this->unquote_sqlite_identifier( $this->translate( $node->get_first_descendant_node( 'tableRef' ) ) );
		if ( $this->pf_takes_list() || $this->information_schema_builder->temporary_table_exists( $table ) ) {
			$change( $node );
			return;
		}
		$this->pf_drop_old_copies( $table );
		$before = null;
		try {
			$id = $this->pf_table_id( $table );
			if ( null !== $id ) {
				$before = $this->pf_table_catalog( $table );
			}
		} catch ( Throwable $e ) {
			error_log( 'pf-leftover-copies: the catalog was not read: ' . $e->getMessage() );
		}
		try {
			$change( $node );
		} catch ( Throwable $e ) {
			if ( null !== $before ) {
				try {
					// A new read: only the original table goes with the old rows.
					if ( $this->pf_table_id( $table ) === $id ) {
						$this->pf_restore_catalog( $table, $before );
					}
				} catch ( Throwable $restore ) {
					error_log( 'pf-leftover-copies: the catalog was not put back: ' . $restore->getMessage() );
				}
			}
			throw $e;
		}
	}

	private function execute_alter_table_statement( WP_Parser_Node $node ): void {
		$this->pf_guard_change(
			$node,
			function ( WP_Parser_Node $node ) {
				$this->pf_alter_table( $node );
			}
		);
	}

	private function execute_drop_index_statement( WP_Parser_Node $node ): void {
		$this->pf_guard_change(
			$node,
			function ( WP_Parser_Node $node ) {
				$this->pf_drop_index( $node );
			}
		);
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
    ("execute_alter_table_statement", "pf_alter_table"),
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
