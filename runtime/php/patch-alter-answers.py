#!/usr/bin/env python3
# pagefeather#5188: ALTER TABLE actions that answered ok and did nothing.
#
# The pinned driver records the actions it knows and skips the rest with no message. This patch refuses before the
# first write, so a statement with other actions changes nothing. The answers are those of MySQL 8.4, except the 1235
# items: MySQL does those actions, and this driver cannot.
#   - MODIFY or CHANGE of a column that the table does not have, or that the statement already took with DROP,
#     CHANGE, MODIFY or RENAME COLUMN: 1054 (the driver stored NULL in each row);
#   - a column name with a table name, such as MODIFY t.b: 1064, as the MySQL grammar;
#   - DROP, TRUNCATE, EXCHANGE, DISCARD and IMPORT PARTITION: 1505, because no table here has partitions. As MySQL,
#     ANALYZE, CHECK, OPTIMIZE and REPAIR PARTITION give that message in result rows and not as an error. The other
#     partition actions change no row and stay ok: PARTITION BY is not recorded;
#   - in a strict SQL mode, a table comment of more than 2048 characters: 1628. In other modes it is cut to 2048;
#   - DISCARD and IMPORT TABLESPACE, and ALTER COLUMN ... SET INVISIBLE: 1235;
#   - SECONDARY_LOAD and SECONDARY_UNLOAD: 3889.
# It also records ALTER TABLE ... COMMENT. ALTER INDEX ... INVISIBLE and PARTITION BY stay ok: the rows and the answers
# of queries do not change.
#
# pagefeather#5267: DROP FOREIGN KEY has a fieldIdentifier, as DROP COLUMN has. The driver's column map took the name
# of the key as a dropped column, and the rebuild did not copy the values of a column with that name.
#
# It puts a function around execute_alter_table_statement, and it adds a guard to the DROP case of the column map. It
# stops the build when one of the two texts is not there once. A new driver ref then needs a look here.
import sys

HEAD = "\tprivate function execute_alter_table_statement( WP_Parser_Node $node ): void {\n"

AROUND = r"""	/** pagefeather#5188: the refusals before the first write, then the change, then the table comment. */
	private function execute_alter_table_statement( WP_Parser_Node $node ): void {
		$table_ref  = $node->get_first_descendant_node( 'tableRef' );
		$database   = $this->get_database_name( $table_ref );
		$table_name = $this->unquote_sqlite_identifier( $this->translate( $table_ref ) );
		// Another request can have changed the table since this PHP read the catalog.
		$pdo = $this->connection->get_pdo();
		if ( $pdo instanceof D1_PDO ) {
			$pdo->forget_schema();
		}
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
		$comment = $this->pf_alter_comment_of( $node );
		$drops   = array();
		$others  = array();
		$visible = array();
		$hides   = false;
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$verb   = $action->get_first_child_token()->id;
			$column = $action->get_first_child_node( 'fieldIdentifier' );
			// DROP FOREIGN KEY: the identifier is the name of the key.
			if ( ! $column || $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
				continue;
			}
			if ( $column->get_descendant_tokens( WP_MySQL_Lexer::DOT_SYMBOL ) ) {
				throw $this->pf_alter_error( '42000', 1064, 'You have an error in your SQL syntax; a column name here cannot have a table name' );
			}
			$parts = $column->get_descendant_nodes( 'identifier' );
			$name  = $this->unquote_sqlite_identifier( $this->translate( end( $parts ) ) );
			if ( WP_MySQL_Lexer::DROP_SYMBOL === $verb ) {
				$drops[] = $name;
			} elseif ( WP_MySQL_Lexer::MODIFY_SYMBOL === $verb || WP_MySQL_Lexer::CHANGE_SYMBOL === $verb || WP_MySQL_Lexer::RENAME_SYMBOL === $verb ) {
				$others[] = $name;
			} else {
				$visibility = $action->get_first_child_node( 'visibility' );
				if ( $visibility ) {
					$visible[] = $name;
					$hides     = $hides || $visibility->has_child_token( WP_MySQL_Lexer::INVISIBLE_SYMBOL );
				}
			}
		}
		if ( ( ! $alone && null === $comment && ! $drops && ! $others && ! $visible ) || 'information_schema' === strtolower( $database ) ) {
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
		if ( $partition ) {
			$verb    = $partition->get_first_child_token();
			$message = 'Partition management on a not partitioned table is not possible';
			if ( in_array( $verb->id, array( WP_MySQL_Lexer::ANALYZE_SYMBOL, WP_MySQL_Lexer::CHECK_SYMBOL, WP_MySQL_Lexer::OPTIMIZE_SYMBOL, WP_MySQL_Lexer::REPAIR_SYMBOL ), true ) ) {
				$this->pf_alter_admin_rows( $database . '.' . $table, strtolower( $verb->get_value() ), $message );
				return true;
			}
			// These remove or move rows. The others change none: PARTITION BY is ok and not recorded.
			if ( in_array( $verb->id, array( WP_MySQL_Lexer::DROP_SYMBOL, WP_MySQL_Lexer::TRUNCATE_SYMBOL, WP_MySQL_Lexer::EXCHANGE_SYMBOL, WP_MySQL_Lexer::DISCARD_SYMBOL, WP_MySQL_Lexer::IMPORT_SYMBOL ), true ) ) {
				throw $this->pf_alter_error( 'HY000', 1505, $message );
			}
		} elseif ( $alone && $alone->has_child_token( WP_MySQL_Lexer::TABLESPACE_SYMBOL ) ) {
			$verb = $alone->has_child_token( WP_MySQL_Lexer::DISCARD_SYMBOL ) ? 'DISCARD' : 'IMPORT';
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support '$verb TABLESPACE'" );
		} elseif ( $alone ) {
			throw $this->pf_alter_error( 'HY000', 3889, 'Secondary engine operation failed. No secondary engine defined.' );
		}
		// MySQL names columns as they are before the statement, and takes the DROPs first, wherever they stand. A
		// column that one action took is not there for the next one.
		$taken = array();
		foreach ( $drops as $column ) {
			$taken[ strtolower( $column ) ] = true;
		}
		foreach ( $others as $column ) {
			$key = strtolower( $column );
			if ( isset( $taken[ $key ] ) || ! in_array( $key, $columns, true ) ) {
				throw $this->pf_alter_error( '42S22', 1054, "Unknown column '$column' in '$table'" );
			}
			$taken[ $key ] = true;
		}
		foreach ( $visible as $column ) {
			if ( ! in_array( strtolower( $column ), $columns, true ) ) {
				throw $this->pf_alter_error( '42S22', 1054, "Unknown column '$column' in '$table'" );
			}
		}
		if ( $hides ) {
			throw $this->pf_alter_error( '42000', 1235, "This version of MySQL doesn't yet support 'SET INVISIBLE'" );
		}
		// UTF-8 characters: the bytes that do not continue one.
		$strict = $this->is_sql_mode_active( 'STRICT_TRANS_TABLES' ) || $this->is_sql_mode_active( 'STRICT_ALL_TABLES' );
		if ( $strict && null !== $comment && strlen( preg_replace( '/[\x80-\xBF]/', '', $comment ) ) > 2048 ) {
			throw $this->pf_alter_error( 'HY000', 1628, "Comment for table '$table' is too long (max = 2048)" );
		}
		return false;
	}

	/** pagefeather#5188: the table comment that the statement sets, or null. The last one counts. */
	private function pf_alter_comment_of( WP_Parser_Node $node ): ?string {
		$comment = null;
		foreach ( $node->get_descendant_nodes( 'createTableOption' ) as $option ) {
			if ( $option->has_child_token( WP_MySQL_Lexer::COMMENT_SYMBOL ) ) {
				$comment = $option->get_first_child_node( 'textStringLiteral' )->get_first_child_token()->get_value();
			}
		}
		return $comment;
	}

	/** pagefeather#5188: the two result rows of a table administration statement that failed. */
	private function pf_alter_admin_rows( string $table, string $operation, string $message ): void {
		$this->last_column_meta = array();
		foreach ( array( 'Table', 'Op', 'Msg_type', 'Msg_text' ) as $name ) {
			$this->last_column_meta[] = array( 'native_type' => 'STRING', 'pdo_type' => PDO::PARAM_STR, 'flags' => array(), 'table' => '', 'name' => $name, 'len' => 512, 'precision' => 31 );
		}
		$this->last_result_statement = $this->create_result_statement_from_data(
			array_column( $this->last_column_meta, 'name' ),
			array(
				array( 'Table' => $table, 'Op' => $operation, 'Msg_type' => 'Error', 'Msg_text' => $message ),
				array( 'Table' => $table, 'Op' => $operation, 'Msg_type' => 'status', 'Msg_text' => 'Operation failed' ),
			)
		);
	}

	/** pagefeather#5188: records COMMENT of ALTER TABLE, after the other changes. */
	private function pf_alter_comment( WP_Parser_Node $node, string $database, string $table ): void {
		$comment = $this->pf_alter_comment_of( $node );
		if ( null === $comment ) {
			return;
		}
		// A mode that is not strict: MySQL cuts a long comment.
		$comment = preg_match( '/\A.{0,2048}/su', $comment, $cut ) ? $cut[0] : substr( $comment, 0, 2048 );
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

DROPPED = """				case WP_MySQL_Lexer::DROP_SYMBOL:
					$name = $this->translate( $action->get_first_child_node( 'fieldIdentifier' ) );
"""
GUARDED = """				case WP_MySQL_Lexer::DROP_SYMBOL:
					// pagefeather#5267: DROP FOREIGN KEY names a key, not a column.
					if ( $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
						break;
					}
					$name = $this->translate( $action->get_first_child_node( 'fieldIdentifier' ) );
"""

path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    text = handle.read()
for old, new in ((HEAD, AROUND), (DROPPED, GUARDED)):
    found = text.count(old)
    if found != 1:
        sys.exit("patch-alter-answers: expected 1 of %r, found %d" % (old, found))
    text = text.replace(old, new, 1)
with open(path, "w", encoding="utf-8") as handle:
    handle.write(text)
print("patch-alter-answers: applied")
