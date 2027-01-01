<?php
// pagefeather#5091: LAST_INSERT_ID() and LAST_INSERT_ID(expr) for the pinned SQLite driver.
// This file is not loaded. patch-last-insert-id.py copies the text below the BEGIN line into the
// driver class, between the BEGIN and END lines. The class here only lets PHP parse the file. The database that runs the SQL has no PHP functions (Durable Object SQLite, D1,
// Bunny Database), so the driver reads each value back from the rows it writes.
class Pagefeather_Driver_Last_Insert_Id {
// BEGIN

	/** LAST_INSERT_ID() of this connection (pagefeather#5091). Null: the driver cannot know it. */
	private $session_insert_id = 0;

	/** The columns that the driver read for the current INSERT or REPLACE. */
	private $insert_columns = array();

	/** Text to add to the statement that the plain method builds. */
	private $statement_suffix = '';

	/** The LAST_INSERT_ID(expr) calls that the current statement may use. */
	private $allowed_insert_id_calls = array();

	/** The LAST_INSERT_ID() calls that would read the value from before this statement. */
	private $refused_insert_id_calls = array();

	private function translate_last_insert_id( WP_Parser_Node $node, array $args ): string {
		if ( in_array( $node, $this->allowed_insert_id_calls, true ) && 1 === count( $args ) ) {
			return $args[0];
		}
		if ( 0 !== count( $args ) ) {
			throw $this->new_not_supported_exception( 'LAST_INSERT_ID(expr) in this place' );
		}
		if ( in_array( $node, $this->refused_insert_id_calls, true ) ) {
			throw $this->new_not_supported_exception( 'LAST_INSERT_ID() after LAST_INSERT_ID(expr) in one statement' );
		}
		if ( null === $this->session_insert_id ) {
			throw $this->new_not_supported_exception( 'LAST_INSERT_ID() after a statement whose insert id is not certain' );
		}
		return (string) (int) $this->session_insert_id;
	}

	/** The source text of each token of a node, without identifier quotes. */
	private function node_words( WP_Parser_Node $node ): array {
		$words = array();
		foreach ( $node->get_descendant_tokens() as $token ) {
			$words[] = strtolower( trim( $token->get_bytes(), '`' ) );
		}
		return $words;
	}

	/**
	 * The column that a field or a column reference names, in lower case. With ANSI_QUOTES a name can be in double
	 * quotes, so the name comes from the translation (pagefeather#5263).
	 */
	private function column_word( WP_Parser_Node $node ): string {
		$parts = $node->get_descendant_nodes( 'identifier' );
		return strtolower( $this->unquote_sqlite_identifier( $this->translate( $parts ? end( $parts ) : $node ) ) );
	}

	/** The column that the first assignment of a list sets, and its expression. */
	private function first_assignment( ?WP_Parser_Node $update_list ): ?array {
		$element = $update_list ? $update_list->get_first_child_node( 'updateElement' ) : null;
		$expr    = $element ? $element->get_first_child_node( 'expr' ) : null;
		if ( null === $expr ) {
			return null;
		}
		return array( $this->column_word( $element->get_first_child_node( 'columnRef' ) ), $expr );
	}

	/** The number of assignments of a list that set the column. */
	private function count_assignments( WP_Parser_Node $update_list, string $column ): int {
		$count = 0;
		foreach ( $update_list->get_child_nodes( 'updateElement' ) as $element ) {
			$count += $this->column_word( $element->get_first_child_node( 'columnRef' ) ) === $column ? 1 : 0;
		}
		return $count;
	}

	/**
	 * MySQL gives a later assignment the value that the first one set. This driver puts
	 * the value in before the statement runs, so it refuses LAST_INSERT_ID() there.
	 */
	private function later_insert_id_calls( WP_Parser_Node $update_list ): array {
		$calls = array();
		foreach ( array_slice( $update_list->get_child_nodes( 'updateElement' ), 1 ) as $element ) {
			foreach ( $element->get_descendant_nodes( 'functionCall' ) as $call ) {
				if ( array( 'last_insert_id', '(', ')' ) === $this->node_words( $call ) ) {
					$calls[] = $call;
				}
			}
		}
		return $calls;
	}

	/** Column metadata of a table that is not temporary, by lower-case name. */
	private function insert_id_columns( string $table_name ): array {
		if ( $this->information_schema_builder->temporary_table_exists( $table_name ) ) {
			return array();
		}
		$rows = $this->execute_sqlite_query(
			'SELECT LOWER(column_name) AS COLUMN_NAME, data_type, column_key, extra FROM '
				. $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( false, 'columns' ) )
				. ' WHERE table_schema = ? AND table_name = ?',
			array( $this->get_saved_db_name( $this->main_db_name ), $table_name )
		)->fetchAll( PDO::FETCH_ASSOC );
		return array_column( $rows, null, 'COLUMN_NAME' );
	}

	/** The AUTO_INCREMENT column, or null. It is the INTEGER PRIMARY KEY of the SQLite table, whatever its MySQL key is. */
	private function auto_increment_column( array $columns ): ?string {
		foreach ( $columns as $name => $column ) {
			if ( str_contains( strtolower( $column['EXTRA'] ), 'auto_increment' ) ) {
				return $name;
			}
		}
		return null;
	}

	private function execute_insert_or_replace_statement( WP_Parser_Node $node ): void {
		$table_name = $this->unquote_sqlite_identifier( $this->translate( $node->get_first_child_node( 'tableRef' ) ) );
		$body       = $node->get_first_child_node( 'insertFromConstructor' )
			?? $node->get_first_child_node( 'insertQueryExpression' )
			?? $node->get_first_child_node( 'updateList' );
		$upsert     = $node->get_first_child_node( 'insertUpdateList' );
		$ignore     = $node->has_child_token( WP_MySQL_Lexer::IGNORE_SYMBOL );

		// Only an upsert that names LAST_INSERT_ID costs a read of the columns here.
		if ( null !== $upsert && ! $ignore && null !== $body && 'insertFromConstructor' === $body->rule_name
			&& $this->names_last_insert_id( $upsert ) && 1 === count( $body->get_descendant_nodes( 'values' ) )
		) {
			$auto  = $this->auto_increment_column( $this->insert_id_columns( $table_name ) );
			$shape = null !== $auto && ! $this->insert_lists_column( $body, $auto ) ? $this->upsert_insert_id_shape( $upsert, $auto ) : null;
			if ( null !== $shape ) {
				$this->execute_insert_id_upsert( $node, $table_name, $auto, $shape );
				return;
			}
		}

		// The driver reads the columns to translate the statement. The same rows serve here.
		$this->insert_columns = array();
		$this->execute_insert_or_replace_statement_mysql( $node );
		$columns = $this->insert_columns;
		$auto    = $this->auto_increment_column( $columns );
		// The insert id is certain only when the statement does not give the column a value.
		$listed = null === $auto || null === $body || $this->insert_lists_column( $body, $auto );
		if ( null === $auto ) {
			// MySQL keeps the value when the table has no AUTO_INCREMENT column. A table
			// that has one which the driver does not handle leaves the value unknown.
			foreach ( $columns as $column ) {
				if ( str_contains( strtolower( $column['EXTRA'] ), 'auto_increment' ) ) {
					$this->session_insert_id = null;
				}
			}
			if ( array() === $columns ) {
				$this->session_insert_id = null;
			}
			return;
		}
		$count = $this->last_result_statement->rowCount();
		if ( 0 === $count ) {
			return; // No row is stored or changed: MySQL keeps the value.
		}
		if ( null !== $upsert || $listed ) {
			$this->session_insert_id = null;
		} elseif ( 1 === $count ) {
			$this->session_insert_id = (int) $this->last_insert_id;
		} elseif ( $count > 1 ) {
			// MySQL gives the first id of the statement.
			$this->session_insert_id = $ignore ? null : (int) $this->last_insert_id - $count + 1;
		}
	}

	private function names_last_insert_id( WP_Parser_Node $node ): bool {
		foreach ( $node->get_descendant_nodes( 'functionCall' ) as $call ) {
			if ( 'last_insert_id' === $this->node_words( $call )[0] ) {
				return true;
			}
		}
		return false;
	}

	/** Whether an INSERT gives the column a value: by name, or with no column list. */
	private function insert_lists_column( WP_Parser_Node $body, string $column ): bool {
		$fields = $body->get_first_child_node( 'fields' );
		if ( $fields ) {
			foreach ( $fields->get_child_nodes() as $field ) {
				if ( $this->column_word( $field ) === $column ) {
					return true;
				}
			}
			return false;
		}
		if ( 'updateList' !== $body->rule_name ) {
			return true;
		}
		foreach ( $body->get_child_nodes( 'updateElement' ) as $element ) {
			if ( $this->column_word( $element->get_first_child_node( 'columnRef' ) ) === $column ) {
				return true;
			}
		}
		return false;
	}

	/**
	 * The two upsert forms that the driver can answer. Both set the AUTO_INCREMENT column
	 * to itself in the first assignment:
	 *   id = LAST_INSERT_ID(id)
	 *   id = IF(condition, LAST_INSERT_ID(id), LAST_INSERT_ID(0) + id)
	 */
	private function upsert_insert_id_shape( WP_Parser_Node $upsert, string $auto ): ?array {
		$first = $this->first_assignment( $upsert->get_first_child_node( 'updateList' ) );
		$list  = $upsert->get_first_child_node( 'updateList' );
		if ( null === $first || $first[0] !== $auto || 1 !== $this->count_assignments( $list, $auto ) ) {
			return null;
		}
		$expr  = $first[1];
		$keep  = array( 'last_insert_id', '(', $auto, ')' );
		$calls = $expr->get_descendant_nodes( 'functionCall' );
		if ( $this->node_words( $expr ) === $keep && 1 === count( $calls ) ) {
			return array( 'condition' => null, 'calls' => $calls );
		}
		$if = $expr->get_descendant_nodes( 'runtimeFunctionCall' )[0] ?? null;
		if ( null === $if || $this->node_words( $if ) !== $this->node_words( $expr ) || 'if' !== $this->node_words( $if )[0] ) {
			return null;
		}
		$parts = $if->get_child_nodes( 'expr' );
		if ( 3 !== count( $parts )
			|| $this->node_words( $parts[1] ) !== $keep
			|| $this->node_words( $parts[2] ) !== array( 'last_insert_id', '(', '0', ')', '+', $auto )
		) {
			return null;
		}
		return array(
			'condition' => $parts[0],
			'calls'     => array_merge( $parts[1]->get_descendant_nodes( 'functionCall' ), $parts[2]->get_descendant_nodes( 'functionCall' ) ),
		);
	}

	/**
	 * Run a recognised upsert. A WHERE clause on DO UPDATE binds each statement to one
	 * branch of the condition, so the branch and the change are one atomic step.
	 */
	private function execute_insert_id_upsert( WP_Parser_Node $node, string $table_name, string $auto, array $shape ): void {
		$returning                     = ' RETURNING ' . $this->quote_sqlite_identifier( $auto );
		$condition                     = null === $shape['condition'] ? null : $this->translate( $shape['condition'] );
		$this->allowed_insert_id_calls = $shape['calls'];
		$this->refused_insert_id_calls = $this->later_insert_id_calls( $node->get_first_child_node( 'insertUpdateList' )->get_first_child_node( 'updateList' ) );
		try {
			for ( $attempt = 0; $attempt < 3; $attempt++ ) {
				// The new row, or the old row when the condition is true: the id is the answer.
				$this->statement_suffix = ( null === $condition ? '' : " WHERE ($condition)" ) . $returning;
				$this->execute_insert_or_replace_statement_mysql( $node );
				$rows = $this->last_result_statement->fetchAll( PDO::FETCH_NUM );
				if ( $rows ) {
					$this->finish_insert_id_statement( (int) $rows[0][0], 1 );
					return;
				}
				if ( null === $condition ) {
					break;
				}
				// The old row when the condition is not true: the answer is 0. An id above the
				// sequence says that this statement did not find that row again.
				$sequence               = (int) $this->execute_sqlite_query(
					'SELECT seq FROM sqlite_sequence WHERE name = ? COLLATE NOCASE',
					array( $table_name )
				)->fetchColumn();
				$this->statement_suffix = " WHERE NOT COALESCE(($condition), 0)" . $returning;
				$this->execute_insert_or_replace_statement_mysql( $node );
				$rows = $this->last_result_statement->fetchAll( PDO::FETCH_NUM );
				if ( $rows ) {
					if ( (int) $rows[0][0] > $sequence ) {
						break;
					}
					$this->finish_insert_id_statement( 0, 1 );
					return;
				}
			}
			$this->session_insert_id = null;
			throw $this->new_driver_exception( 'LAST_INSERT_ID(): another request changed the row; the insert id is not certain' );
		} finally {
			$this->statement_suffix        = '';
			$this->allowed_insert_id_calls = array();
			$this->refused_insert_id_calls = array();
		}
	}

	private function finish_insert_id_statement( int $value, int $affected_rows ): void {
		$this->session_insert_id     = $value;
		$this->last_insert_id        = (string) $value;
		$this->last_result_statement = $this->create_result_statement_from_data( array(), array() );
		$this->last_affected_rows    = $affected_rows;
	}

	/** UPDATE one table SET column = LAST_INSERT_ID(expr), ...: an atomic counter. */
	private function execute_update_statement( WP_Parser_Node $node ): void {
		$first  = $this->first_assignment( $node->get_first_child_node( 'updateList' ) );
		$tables = $node->get_first_child_node( 'tableReferenceList' );
		$calls  = $first ? $first[1]->get_descendant_nodes( 'functionCall' ) : array();
		if ( ! $calls || 'last_insert_id' !== $this->node_words( $calls[0] )[0]
			|| $this->node_words( $calls[0] ) !== $this->node_words( $first[1] )
			|| 1 !== count( $tables->get_descendant_nodes( 'singleTable' ) )
		) {
			$this->execute_update_statement_mysql( $node );
			return;
		}
		$table   = $tables->get_descendant_nodes( 'singleTable' )[0]->get_first_child_node( 'tableRef' );
		$columns = $this->insert_id_columns( $this->unquote_sqlite_identifier( $this->translate( $table ) ) );
		$list    = $node->get_first_child_node( 'updateList' );
		$count   = $this->count_assignments( $list, $first[0] );
		// Only an integer column that the statement sets once holds the value of expr.
		if ( 1 !== $count || ! str_ends_with( strtolower( $columns[ $first[0] ]['DATA_TYPE'] ?? '' ), 'int' ) ) {
			$this->execute_update_statement_mysql( $node );
			return;
		}

		$this->allowed_insert_id_calls = array( $calls[0] );
		$this->refused_insert_id_calls = $this->later_insert_id_calls( $list );
		$this->statement_suffix        = ' RETURNING ' . $this->quote_sqlite_identifier( $first[0] );
		try {
			$this->execute_update_statement_mysql( $node );
		} finally {
			$this->statement_suffix        = '';
			$this->allowed_insert_id_calls = array();
			$this->refused_insert_id_calls = array();
		}
		$rows = $this->last_result_statement->fetchAll( PDO::FETCH_NUM );
		if ( 1 === count( $rows ) ) {
			$this->finish_insert_id_statement( (int) $rows[0][0], 1 );
			return;
		}
		if ( $rows ) {
			// MySQL keeps the value of the last row, and SQLite gives no order.
			$this->session_insert_id = null;
		}
		$this->last_result_statement = $this->create_result_statement_from_data( array(), array() );
		$this->last_affected_rows    = count( $rows );
	}
// END
}
