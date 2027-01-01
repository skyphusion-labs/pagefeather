#!/usr/bin/env python3
# pagefeather#5188: ALTER TABLE actions that answered ok and did nothing.
#
# The pinned driver records the actions it knows and skips the rest with no message. This patch answers as MySQL 8.4
# does, and it refuses before the first write, so a statement with other actions changes nothing:
#   - MODIFY or CHANGE of a column that the table does not have: 1054;
#   - an action on a partition, and REMOVE PARTITIONING: 1505, because no table here has partitions. As MySQL,
#     ANALYZE, CHECK, OPTIMIZE and REPAIR PARTITION give that message in result rows and not as an error;
#   - DISCARD and IMPORT TABLESPACE, and ALTER COLUMN ... SET INVISIBLE: 1235;
#   - SECONDARY_LOAD and SECONDARY_UNLOAD: 3889.
# It also records ALTER TABLE ... COMMENT. ALTER INDEX ... INVISIBLE and PARTITION BY stay ok: the rows and the answers
# of queries do not change.
#
# It puts a function around execute_alter_table_statement, so it needs only its first line. It stops the build when
# that line is not there once. A new driver ref then needs a look here.
import sys

HEAD = "\tprivate function execute_alter_table_statement( WP_Parser_Node $node ): void {\n"

AROUND = r"""	/** pagefeather#5188: the refusals before the first write, then the change, then the table comment. */
	private function execute_alter_table_statement( WP_Parser_Node $node ): void {
		$table_ref  = $node->get_first_descendant_node( 'tableRef' );
		$database   = $this->get_database_name( $table_ref );
		$table_name = $this->unquote_sqlite_identifier( $this->translate( $table_ref ) );
		if ( $this->pf_alter_refusals( $node, $database, $table_name ) ) {
			return;
		}
		$this->pf_alter_table( $node );
		$this->pf_alter_comment( $node, $database, $table_name );
	}

	/** pagefeather#5188: the MySQL error of an action that cannot be done here. */
	private function pf_alter_error( string $state, int $code, string $message ): WP_MySQL_On_SQLite_Exception {
		$class = '42S22' === $state ? 'Column not found' : ( '42000' === $state ? 'Syntax error or access violation' : 'General error' );
		return $this->new_driver_exception( "SQLSTATE[$state]: $class: $code $message", $state, null, array( $state, $code, $message ) );
	}

	/**
	 * pagefeather#5188: throws for the first action of the statement that cannot be done. It writes nothing. A table
	 * that is not there, and information_schema, keep the driver's own errors. True: the answer is there as rows.
	 */
	private function pf_alter_refusals( WP_Parser_Node $node, string $database, string $table ): bool {
		$alone   = $node->get_first_descendant_node( 'standaloneAlterCommands' );
		$removes = null !== $node->get_first_descendant_node( 'removePartitioning' );
		$actions = array();
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$verb       = $action->get_first_child_token()->id;
			$column     = $action->get_first_child_node( 'fieldIdentifier' );
			$visibility = $action->get_first_child_node( 'visibility' );
			$invisible  = WP_MySQL_Lexer::ALTER_SYMBOL === $verb && $visibility && $visibility->has_child_token( WP_MySQL_Lexer::INVISIBLE_SYMBOL );
			if ( $column && ( WP_MySQL_Lexer::MODIFY_SYMBOL === $verb || WP_MySQL_Lexer::CHANGE_SYMBOL === $verb || $invisible ) ) {
				$parts     = $column->get_descendant_nodes( 'identifier' );
				$actions[] = array( $this->unquote_sqlite_identifier( $this->translate( end( $parts ) ) ), $invisible );
			}
		}
		if ( ( ! $alone && ! $removes && ! $actions ) || 'information_schema' === strtolower( $database ) ) {
			return false;
		}

		$temporary = $this->information_schema_builder->temporary_table_exists( $table );
		$columns   = $this->execute_sqlite_query(
			sprintf(
				'SELECT LOWER(COLUMN_NAME) FROM %s WHERE table_schema = ? AND table_name = ?',
				$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, 'columns' ) )
			),
			array( $this->get_saved_db_name( $database ), $table )
		)->fetchAll( PDO::FETCH_COLUMN );
		if ( ! $columns ) {
			return false;
		}

		$partition = $alone ? $alone->get_first_child_node( 'alterPartition' ) : null;
		if ( $removes || $partition ) {
			$message = 'Partition management on a not partitioned table is not possible';
			$verb    = $partition ? $partition->get_first_child_token() : null;
			if ( $verb && in_array( $verb->id, array( WP_MySQL_Lexer::ANALYZE_SYMBOL, WP_MySQL_Lexer::CHECK_SYMBOL, WP_MySQL_Lexer::OPTIMIZE_SYMBOL, WP_MySQL_Lexer::REPAIR_SYMBOL ), true ) ) {
				$this->pf_alter_admin_rows( $table, strtolower( $verb->get_value() ), $message );
				return true;
			}
			throw $this->pf_alter_error( 'HY000', 1505, $message );
		}
		if ( $alone && $alone->has_child_token( WP_MySQL_Lexer::TABLESPACE_SYMBOL ) ) {
			$verb = $alone->has_child_token( WP_MySQL_Lexer::DISCARD_SYMBOL ) ? 'DISCARD' : 'IMPORT';
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support '$verb TABLESPACE'" );
		}
		if ( $alone ) {
			throw $this->pf_alter_error( 'HY000', 3889, 'Secondary engine operation failed. No secondary engine defined.' );
		}
		// MySQL names columns as they are before the statement, also when the statement adds or renames one.
		foreach ( $actions as list( $column, $invisible ) ) {
			if ( ! in_array( strtolower( $column ), $columns, true ) ) {
				throw $this->pf_alter_error( '42S22', 1054, "Unknown column '$column' in '$table'" );
			}
			if ( $invisible ) {
				throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'SET INVISIBLE'" );
			}
		}
		return false;
	}

	/** pagefeather#5188: the two result rows of a table administration statement that failed. */
	private function pf_alter_admin_rows( string $table, string $operation, string $message ): void {
		$this->last_column_meta = array();
		foreach ( array( 'Table', 'Op', 'Msg_type', 'Msg_text' ) as $name ) {
			$this->last_column_meta[] = array( 'native_type' => 'STRING', 'pdo_type' => PDO::PARAM_STR, 'flags' => array(), 'table' => '', 'name' => $name, 'len' => 512, 'precision' => 31 );
		}
		$table                       = $this->db_name . '.' . $table;
		$this->last_result_statement = $this->create_result_statement_from_data(
			array_column( $this->last_column_meta, 'name' ),
			array(
				array( 'Table' => $table, 'Op' => $operation, 'Msg_type' => 'Error', 'Msg_text' => $message ),
				array( 'Table' => $table, 'Op' => $operation, 'Msg_type' => 'status', 'Msg_text' => 'Operation failed' ),
			)
		);
	}

	/** pagefeather#5188: records COMMENT of ALTER TABLE, after the other changes. The last one counts. */
	private function pf_alter_comment( WP_Parser_Node $node, string $database, string $table ): void {
		$comment = null;
		foreach ( $node->get_descendant_nodes( 'createTableOption' ) as $option ) {
			if ( $option->has_child_token( WP_MySQL_Lexer::COMMENT_SYMBOL ) ) {
				$comment = $option->get_first_child_node( 'textStringLiteral' )->get_first_child_token()->get_value();
			}
		}
		if ( null === $comment ) {
			return;
		}
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$to = $action->get_first_child_node( 'tableName' );
			if ( $to && WP_MySQL_Lexer::RENAME_SYMBOL === $action->get_first_child_token()->id ) {
				$table = $this->pf_rename_name( $to );
			}
		}
		$temporary = $this->information_schema_builder->temporary_table_exists( $table );
		$this->execute_sqlite_query(
			sprintf(
				'UPDATE %s SET TABLE_COMMENT = ? WHERE table_schema = ? AND table_name = ?',
				$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, 'tables' ) )
			),
			array( $comment, $this->get_saved_db_name( $database ), $table )
		);
	}

	private function pf_alter_table( WP_Parser_Node $node ): void {
"""

path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    text = handle.read()
found = text.count(HEAD)
if found != 1:
    sys.exit("patch-alter-answers: expected 1 of %r, found %d" % (HEAD, found))
with open(path, "w", encoding="utf-8") as handle:
    handle.write(text.replace(HEAD, AROUND, 1))
print("patch-alter-answers: applied")
