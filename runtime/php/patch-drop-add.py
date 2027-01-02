# Build-time patch of the pinned SQLite driver (pagefeather#5311).
#
# DROP COLUMN a with ADD COLUMN a in one ALTER TABLE: MySQL keeps the keys of the column. The driver removed the column
# from them, so a PRIMARY or UNIQUE key was lost with no error. With this patch the record keeps the key entries for the
# new column, and the checks that run before the first write count them. An added key on a column that the table will not
# have answers error 1072 before the first write, for each kind of key.
#
# It runs after the patches whose text it changes, and before patch-plan.py. It stops the build when a text it expects is
# not there, once.
import io
import os
import sys

eng = sys.argv[1]
bld = os.path.join(os.path.dirname(eng), "class-wp-sqlite-information-schema-builder.php")


def patch(path, edits):
    s = io.open(path, encoding="utf-8").read()
    for old, new in edits:
        if s.count(old) != 1:
            sys.exit("patch-drop-add: the text %r is there %d times, expected 1 (%s)" % (old, s.count(old), path))
        s = s.replace(old, new)
    io.open(path, "w", encoding="utf-8").write(s)


HELPERS = r'''	/** @var array The columns that the ALTER TABLE drops and adds again: lower case name => the new name. pagefeather#5311 */
	private $pf_again = array();

	/** @var array The character lengths that the string columns had before the statement: lower case name => length. */
	private $pf_old_lengths = array();

	/** The lengths of the string columns, read before DROP COLUMN removes them. */
	private function pf_read_old_lengths( bool $temporary, string $table ): array {
		$rows = $this->connection->query(
			'SELECT column_name, character_maximum_length FROM ' . $this->connection->quote_identifier( $this->get_table_name( $temporary, 'columns' ) )
				. " WHERE table_schema = ? AND table_name = ? AND data_type IN ('char', 'varchar', 'binary', 'varbinary')",
			array( self::SAVED_DATABASE_NAME, $table )
		)->fetchAll( PDO::FETCH_NUM ); // phpcs:ignore WordPress.DB.RestrictedClasses.mysql__PDO
		return array_change_key_case( array_column( $rows, 1, 0 ) );
	}

	/** The character length of a string column that a definition makes. */
	public function pf_char_length( WP_Parser_Node $node ): int {
		list( $data_type ) = $this->get_column_data_types( $node );
		return (int) $this->get_column_lengths( $node, $data_type, 'utf8mb4' )[0];
	}

	/**
	 * The value that each row gets in a new column, as error 1062 writes it: the constant default, or the implicit one of
	 * a NOT NULL number or string. Null when it is not known here.
	 */
	public function pf_new_value( WP_Parser_Node $node, bool $not_null ): ?string {
		list( $data_type ) = $this->get_column_data_types( $node );
		foreach ( $node->get_descendant_nodes( 'columnAttribute' ) as $attribute ) {
			if ( $attribute->has_child_token( WP_MySQL_Lexer::DEFAULT_SYMBOL ) ) {
				if ( $attribute->get_first_descendant_node( 'exprWithParentheses' ) || $attribute->has_child_token( WP_MySQL_Lexer::NOW_SYMBOL ) ) {
					return null;
				}
				$value = $this->get_column_default( $node, $data_type, '' );
				if ( null !== $value ) {
					return $value;
				}
			}
		}
		if ( ! $not_null ) {
			return null;
		}
		if ( in_array( $data_type, array( 'tinyint', 'smallint', 'mediumint', 'int', 'bigint' ), true ) ) {
			return '0';
		}
		return in_array( $data_type, array( 'char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext' ), true ) ? '' : null;
	}

	/** The columns that an ALTER TABLE drops and then adds again: lower case name => the name that ADD gives. */
	public function pf_readded( WP_Parser_Node $node ): array {
		$dropped = array();
		$again   = array();
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$verb = $action->get_first_child_token()->id;
			if ( WP_MySQL_Lexer::DROP_SYMBOL === $verb ) {
				$field = $action->get_first_child_node( 'fieldIdentifier' );
				if ( $field && ! $action->has_child_token( WP_MySQL_Lexer::FOREIGN_SYMBOL ) ) {
					$dropped[ strtolower( $this->get_value( $field ) ) ] = true;
				}
				continue;
			}
			if ( WP_MySQL_Lexer::ADD_SYMBOL !== $verb ) {
				continue;
			}
			$names = array();
			$list  = $action->get_first_child_node( 'tableElementList' );
			if ( $list ) {
				foreach ( $list->get_descendant_nodes( 'columnDefinition' ) as $definition ) {
					$names[] = $this->get_value( $definition->get_first_child_node( 'fieldIdentifier' ) );
				}
			} elseif ( $action->get_first_descendant_node( 'fieldDefinition' ) ) {
				$names[] = $this->get_value( $action->get_first_child_node( 'identifier' ) );
			}
			foreach ( $names as $name ) {
				if ( isset( $dropped[ strtolower( $name ) ] ) ) {
					$again[ strtolower( $name ) ] = $name;
				}
			}
		}
		return $again;
	}

	/** True for DROP PRIMARY KEY, also as DROP KEY or DROP CONSTRAINT `PRIMARY`. */
	public function pf_drops_primary_key( WP_Parser_Node $node ): bool {
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			if ( WP_MySQL_Lexer::DROP_SYMBOL !== $action->get_first_child_token()->id ) {
				continue;
			}
			if ( $action->has_child_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) ) {
				return true;
			}
			if ( $action->has_child_node( 'keyOrIndex' ) || $action->has_child_token( WP_MySQL_Lexer::CONSTRAINT_SYMBOL ) ) {
				$name = $action->get_first_child_node( 'indexRef' ) ?? $action->get_first_child_node( 'identifier' );
				if ( $name && 'primary' === strtolower( $this->get_value( $name ) ) ) {
					return true;
				}
			}
		}
		return false;
	}

	/** The key entries of a column that was dropped now belong to the column that ADD made. pagefeather#5311 */
	private function pf_keep_keys( bool $temporary, string $table, string $column, array $data ): void {
		$nullable   = 'YES' === $data['is_nullable'];
		$where      = array(
			'table_schema' => self::SAVED_DATABASE_NAME,
			'table_name'   => $table,
			'column_name'  => $column,
		);
		$statistics = $this->get_table_name( $temporary, 'statistics' );
		$this->update_values( $statistics, array( 'column_name' => $column, 'nullable' => $nullable ? 'YES' : '' ), $where );
		$this->update_values( $statistics, array( 'nullable' => '' ), $where + array( 'index_name' => 'PRIMARY' ) );
		$this->update_values( $this->get_table_name( $temporary, 'key_column_usage' ), array( 'column_name' => $column ), $where );
		// A prefix that is the whole column is no prefix. A text column needs one: MySQL takes the old length.
		$old = (int) ( $this->pf_old_lengths[ strtolower( $column ) ] ?? 0 );
		if ( in_array( $data['data_type'], array( 'char', 'varchar', 'binary', 'varbinary' ), true ) ) {
			$this->update_values( $statistics, array( 'sub_part' => null ), $where + array( 'sub_part' => (int) $data['character_maximum_length'] ) );
		} elseif ( $old > 0 && preg_match( '/(text|blob)$/', $data['data_type'] ) ) {
			$this->connection->query(
				'UPDATE ' . $this->connection->quote_identifier( $statistics )
					. " SET sub_part = ? WHERE table_schema = ? AND table_name = ? AND column_name = ? AND sub_part IS NULL AND index_type = 'BTREE'",
				array( min( $old, (int) $data['character_maximum_length'] ), self::SAVED_DATABASE_NAME, $table, $column )
			);
		}
		$this->sync_column_key_info( $temporary, $table );
	}

'''

KEPT = "\tprivate function pf_kept_primary_key( bool $table_is_temporary, string $table_name, array $actions ): int {\n"
CHECK = "\t\t$this->pf_check_one_primary_key( $node, $this->pf_kept_primary_key("
LEFT = "$left = array_diff( $left, array( strtolower( $this->get_value( $action->get_first_child_node( 'fieldIdentifier' ) ) ) ) );"
BEGIN = "$pf_renames = $this->pf_rename_index_begin( $table_is_temporary, $table_name, $actions ); // pagefeather#5188\n"
DROP = "$this->record_drop_column( $table_is_temporary, $table_name, $name );\n"
ADDED = "$index_data = $this->extract_column_statistics_data( $table_name, $column_name, $node, 'YES' === $column_data['is_nullable'] );\n"

# The helpers go in front of pf_kept_primary_key() and its doc comment.
s = io.open(bld, encoding="utf-8").read()
if s.count(KEPT) != 1:
    sys.exit("patch-drop-add: the text %r is there %d times, expected 1 (%s)" % (KEPT, s.count(KEPT), bld))
at = s.rindex("\n\t/**", 0, s.index(KEPT)) + 1
io.open(bld, "w", encoding="utf-8").write(s[:at] + HELPERS + s[at:])

patch(bld, [
    (CHECK, "\t\t$this->pf_again = $this->pf_readded( $node ); // pagefeather#5311\n"
        "\t\t$this->pf_old_lengths = $this->pf_again ? $this->pf_read_old_lengths( $table_is_temporary, $table_name ) : array(); // pagefeather#5311\n" + CHECK),
    (LEFT, "$left = array_diff( $left, array_diff( array( strtolower( $this->get_value( $action->get_first_child_node( 'fieldIdentifier' ) ) ) ), array_keys( $this->pf_again ) ) ); // pagefeather#5311"),
    # With DROP PRIMARY KEY the old key goes first, so that nothing of it stays on the new column.
    (BEGIN, BEGIN + "\t\tif ( $this->pf_again && $this->pf_drops_primary_key( $node )\n"
        "\t\t\t&& array_intersect( $this->pf_primary_columns( $table_is_temporary, $table_name ), array_keys( $this->pf_again ) ) ) { // pagefeather#5311\n"
        "\t\t\t$this->record_drop_key( $table_is_temporary, $table_name, 'PRIMARY' );\n"
        "\t\t}\n"),
    (DROP, "if ( isset( $this->pf_again[ strtolower( $name ) ] ) ) { // pagefeather#5311: its key entries stay\n"
        "\t\t\t\t\t\t$this->delete_values(\n"
        "\t\t\t\t\t\t\t$this->get_table_name( $table_is_temporary, 'columns' ),\n"
        "\t\t\t\t\t\t\tarray( 'table_schema' => self::SAVED_DATABASE_NAME, 'table_name' => $table_name, 'column_name' => $name )\n"
        "\t\t\t\t\t\t);\n"
        "\t\t\t\t\t} else {\n"
        "\t\t\t\t\t\t$this->record_drop_column( $table_is_temporary, $table_name, $name );\n"
        "\t\t\t\t\t}\n"),
    (ADDED, "if ( isset( $this->pf_again[ strtolower( $column_name ) ] ) ) { // pagefeather#5311\n"
        "\t\t\t$this->pf_keep_keys( $table_is_temporary, $table_name, $column_name, $column_data );\n"
        "\t\t}\n"
        "\t\t" + ADDED),
])

NAME = "$this->unquote_sqlite_identifier( $this->translate( %s ) )"
CHANGED = "// pagefeather#5263: look at the primary key that stays before the first write."
DROPPED = "} elseif ( WP_MySQL_Lexer::DROP_SYMBOL === $pf_verb ) {\n"
SELF_IF = "if ( ! isset( $gone[ $index ] ) && isset( $after[ $column ] ) ) {"
SELF_ADD = "$keys[ $index ][] = $after[ $column ];"
FK = "$this->pf_fk_index_of_alter( $table_name, $node, $column_map ); // pagefeather#5236"
FILL = "\t\t$before = array(); // lower case new name => the name that the column has now\n\t\tforeach ( $column_map as $old_name => $new_name ) {\n\t\t\t$before[ strtolower( $new_name ) ] = $old_name;\n\t\t}\n\t\t$unique = array();"
MADE_LIST = "$made( null, $definition, false )"
MADE_ONE = "$made( null, $action->get_first_descendant_node( 'fieldDefinition' ), false )"
MOVED = "$names[] = $moved[ $column ];\n\t\t\t\t}\n"
UNIQUE = "if ( null === $constraint->get_first_descendant_token( WP_MySQL_Lexer::UNIQUE_SYMBOL ) || $constraint->get_first_descendant_node( 'exprWithParentheses' ) ) {"

patch(eng, [
    (CHANGED, "$pf_again = $this->information_schema_builder->pf_readded( $node ); // pagefeather#5311\n\n\t\t" + CHANGED),
    # 1171: the new column of a primary key that stays must not say NULL.
    (DROPPED, "} elseif ( WP_MySQL_Lexer::ADD_SYMBOL === $pf_verb && $pf_again ) { // pagefeather#5311\n"
        "\t\t\t\tforeach ( $this->pf_column_definitions( $pf_action ) as list( $pf_item, $pf_definition ) ) {\n"
        "\t\t\t\t\t$pf_name = strtolower( " + NAME % "$pf_item" + " );\n"
        "\t\t\t\t\tif ( isset( $pf_again[ $pf_name ] ) ) {\n"
        "\t\t\t\t\t\t$pf_changes[] = array( $pf_name, 'fieldDefinition' === $pf_definition->rule_name ? $pf_action : $pf_definition );\n"
        "\t\t\t\t\t}\n"
        "\t\t\t\t}\n"
        "\t\t\t" + DROPPED),
    (FK, "$this->pf_fk_index_of_alter( $table_name, $node, $column_map + $pf_again ); // pagefeather#5236, pagefeather#5311"),
    (SELF_IF, "$again = $this->information_schema_builder->pf_readded( $node ); // pagefeather#5311\n"
        "\t\t\t\t\tif ( ! isset( $gone[ $index ] ) && ( isset( $after[ $column ] ) || isset( $again[ $column ] ) ) ) {"),
    (SELF_ADD, "$keys[ $index ][] = $after[ $column ] ?? $column;"),
    # A column of a primary key that stays is NOT NULL, also when its new definition does not say it.
    (FILL, "\t\t$again = $this->information_schema_builder->pf_readded( $node ); // pagefeather#5311\n"
        "\t\tif ( $again && ! $this->information_schema_builder->pf_drops_primary_key( $node ) ) {\n"
        "\t\t\tforeach ( $this->information_schema_builder->pf_primary_columns( $this->information_schema_builder->temporary_table_exists( $table ), $table ) as $lower ) {\n"
        "\t\t\t\tif ( isset( $again[ $lower ] ) ) {\n"
        "\t\t\t\t\t$primary[ $lower ] = true;\n"
        "\t\t\t\t}\n"
        "\t\t\t}\n"
        "\t\t}\n" + FILL),
    (MADE_LIST, "$made( null, $definition, isset( $again[ $name( $definition->get_first_child_node( 'fieldIdentifier' ) ) ] ) && in_array( $name( $definition->get_first_child_node( 'fieldIdentifier' ) ), $old_key, true ) )"),
    (MADE_ONE, "$made( null, $action->get_first_descendant_node( 'fieldDefinition' ), isset( $again[ $name( $action->get_first_child_node( 'identifier' ) ) ] ) && in_array( $name( $action->get_first_child_node( 'identifier' ) ), $old_key, true ) )"),
    (MOVED, "$names[] = $moved[ $column ];\n"
        "\t\t\t\t} elseif ( isset( $again[ $column ], $after[ $column ] ) ) { // pagefeather#5311\n"
        "\t\t\t\t\t$names[] = $column;\n"
        "\t\t\t\t}\n"),
    (UNIQUE, "// pagefeather#5311: 1072 for each kind of key. A foreign key has its check in pf_require_key_targets().\n"
        "\t\t\t\t\tif ( ! $constraint->get_first_descendant_node( 'references' ) ) {\n"
        "\t\t\t\t\t\tforeach ( $constraint->get_descendant_nodes( 'keyPart' ) as $part ) {\n"
        "\t\t\t\t\t\t\t$written = $name( $part->get_first_child_node( 'identifier' ) );\n"
        "\t\t\t\t\t\t\t$absent  = $absent ?? ( isset( $after[ strtolower( $written ) ] ) ? null : $written );\n"
        "\t\t\t\t\t\t}\n"
        "\t\t\t\t\t}\n"
        "\t\t\t\t\t" + UNIQUE),
])

# The new columns are not in the rows that error 1062 reads: their values come from the definitions.
patch(eng, [
    ("string $key = 'PRIMARY' ): void {\n", "string $key = 'PRIMARY', array $fixed = array() ): void {\n"),
    ("$this->pf_list = null;\n\t\t// As MySQL, at most 64 characters",
        "if ( $fixed ) { // pagefeather#5311: $fixed has the key positions of the new columns; null is a value that is not known\n"
        "\t\t\t$read = $row;\n"
        "\t\t\t$row  = array();\n"
        "\t\t\tfor ( $i = 0, $n = count( $parts ) + count( $fixed ); $i < $n; $i++ ) {\n"
        "\t\t\t\tif ( ! array_key_exists( $i, $fixed ) ) {\n"
        "\t\t\t\t\t$row[] = array_shift( $read );\n"
        "\t\t\t\t} elseif ( null !== $fixed[ $i ] ) {\n"
        "\t\t\t\t\t$row[] = $fixed[ $i ];\n"
        "\t\t\t\t}\n"
        "\t\t\t}\n"
        "\t\t}\n"
        "\t\t$this->pf_list = null;\n\t\t// As MySQL, at most 64 characters"),
    # The primary key of pf_alter_primary_parts().
    ("$sql = array();\n\t\tforeach ( $parts as $column ) {\n",
        "$sql = array();\n"
        "\t\t$this->pf_fixed = array(); // pagefeather#5311\n"
        "\t\tforeach ( array_keys( $parts ) as $i => $lower ) {\n"
        "\t\t\tif ( null === $parts[ $lower ]['old'] && isset( $again[ $lower ] ) ) {\n"
        "\t\t\t\t$this->pf_fixed[ $i ] = $this->information_schema_builder->pf_new_value( $parts[ $lower ]['definition'], true );\n"
        "\t\t\t}\n"
        "\t\t}\n"
        "\t\tforeach ( $parts as $column ) {\n"),
    ("$this->pf_require_primary_rows( $table_name, $pf_parts );", "$this->pf_require_primary_rows( $table_name, $pf_parts, '', 'PRIMARY', $this->pf_fixed );"),
    ("/**\n\t * The same columns for the table that an ALTER TABLE makes",
        "/** @var array The values of the new columns of the primary key that pf_alter_primary_parts() read. pagefeather#5311 */\n"
        "\tprivate $pf_fixed = array();\n\n"
        "\t/**\n\t * The same columns for the table that an ALTER TABLE makes"),
    # The keys of pf_require_alter_keys().
    ("$values = function ( array $names, bool $is_primary ) use ( $after, $defined, $real ) {\n\t\t\t$sql = array();\n\t\t\tforeach ( $names as $lower ) {\n",
        "$fixed  = array(); // pagefeather#5311\n"
        "\t\t$values = function ( array $names, bool $is_primary ) use ( $after, $defined, $real, $again, &$fixed ) {\n"
        "\t\t\t$sql   = array();\n"
        "\t\t\t$fixed = array();\n"
        "\t\t\tforeach ( array_values( $names ) as $i => $lower ) {\n"),
    # pagefeather#5311: a column of the final primary key is NOT NULL, so a unique key sees its implicit default too.
    ("$not_null = $is_primary;\n", "$not_null = $is_primary || $column['key'] || $column['new_key'];\n"),
    ("if ( ! $constant && ! $not_null ) {\n\t\t\t\t\treturn null;\n\t\t\t\t}\n",
        "if ( ! $constant && ! $not_null ) {\n\t\t\t\t\treturn null;\n\t\t\t\t}\n"
        "\t\t\t\tif ( isset( $again[ $lower ] ) ) { // pagefeather#5311\n"
        "\t\t\t\t\t$fixed[ $i ] = $this->information_schema_builder->pf_new_value( $definition, $not_null );\n"
        "\t\t\t\t}\n"),
    ("$this->pf_require_primary_rows( $table, $parts );", "$this->pf_require_primary_rows( $table, $parts, '', 'PRIMARY', $fixed );"),
    ("if ( null === $own && $primary ) {",
        "// pagefeather#5311: with one statement for each write, a copy that stops on a key leaves a part of it behind. The\n"
        "		// values of an expression default are not known here, so rows that the other columns of the key cannot tell apart\n"
        "		// are refused. A literal NULL stops the copy into a primary key already with one row.\n"
        "		$pdo             = $this->connection->get_pdo();\n"
        "		$plain           = $pdo instanceof D1_PDO && ! $pdo->takes_list() && null === $this->connection->pf_plan;\n"
        "		$refuse_computed = function ( array $names, bool $is_primary ) use ( $plain, $table, $defined, $again, $values ) {\n"
        "			$computed = array();\n"
        "			$null     = false;\n"
        "			foreach ( $names as $column ) {\n"
        "				if ( ! isset( $again[ $column ], $defined[ $column ] ) ) {\n"
        "					continue;\n"
        "				}\n"
        "				foreach ( $defined[ $column ]->get_descendant_nodes( 'columnAttribute' ) as $attribute ) {\n"
        "					$expression = $attribute->has_child_token( WP_MySQL_Lexer::DEFAULT_SYMBOL ) ? $attribute->get_first_descendant_node( 'exprWithParentheses' ) : null;\n"
        "					if ( null === $expression ) {\n"
        "						continue;\n"
        "					}\n"
        "					$computed[] = $column;\n"
        "					$words      = array();\n"
        "					foreach ( $expression->get_descendant_tokens() as $token ) {\n"
        "						if ( WP_MySQL_Lexer::OPEN_PAR_SYMBOL !== $token->id && WP_MySQL_Lexer::CLOSE_PAR_SYMBOL !== $token->id ) {\n"
        "							$words[] = $token->id;\n"
        "						}\n"
        "					}\n"
        "					$null = $null || array( WP_MySQL_Lexer::NULL_SYMBOL ) === $words || array( WP_MySQL_Lexer::NULL2_SYMBOL ) === $words;\n"
        "				}\n"
        "			}\n"
        "			if ( ! $plain || ! $computed ) {\n"
        "				return;\n"
        "			}\n"
        "			$from = $this->quote_sqlite_identifier( $table );\n"
        "			$sql  = \"SELECT 1 FROM $from LIMIT 1\";\n"
        "			if ( ! $is_primary || ! $null ) {\n"
        "				$others = $values( array_values( array_diff( $names, $computed ) ), false );\n"
        "				if ( null === $others ) {\n"
        "					return;\n"
        "				}\n"
        "				$list = implode( ', ', $others );\n"
        "				$sql  = $others\n"
        "					? \"SELECT 1 FROM $from WHERE \" . implode( ' IS NOT NULL AND ', $others ) . \" IS NOT NULL GROUP BY $list HAVING COUNT(*) > 1 LIMIT 1\"\n"
        "					: \"SELECT 1 FROM $from LIMIT 1 OFFSET 1\";\n"
        "			}\n"
        "			if ( $this->execute_sqlite_query( $sql )->fetchAll( PDO::FETCH_COLUMN ) ) {\n"
        "				$this->pf_list = null;\n"
        "				$message       = \"This version of MySQL doesn't yet support 'a column with an expression default, added again under a primary or unique key, for the rows of this table'\";\n"
        "				throw $this->new_driver_exception( \"SQLSTATE[42000]: Syntax error or access violation: 1235 $message\", '42000', null, array( '42000', 1235, $message ) );\n"
        "			}\n"
        "		};\n"
        "		// The primary key that the statement keeps.\n"
        "		$refuse_computed(\n"
        "			array_keys(\n"
        "				array_filter(\n"
        "					$after,\n"
        "					function ( $column ) {\n"
        "						return $column['key'];\n"
        "					}\n"
        "				)\n"
        "			),\n"
        "			true\n"
        "		);\n"
        "\n"
        "		if ( null === $own && $primary ) {"),
    ("$this->pf_require_primary_rows( $table, $parts, '', $key );", "$this->pf_require_primary_rows( $table, $parts, '', $key, $fixed );"),
])

# A kept prefix that the new column cannot have: 1089. A kept unique key over an expression default: see below.
patch(eng, [
    ("$missing = $old_key && ! $this->pf_has_primary_index( $table, $old_key );\n",
        "// pagefeather#5311: the key keeps its prefix length. MySQL refuses one that the new column cannot have.\n"
        "\t\tif ( $again ) {\n"
        "\t\t\t$prefixes = $this->execute_sqlite_query(\n"
        "\t\t\t\t'SELECT lower(index_name), lower(column_name), sub_part FROM ' . $this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $temporary, 'statistics' ) )\n"
        "\t\t\t\t\t. \" WHERE table_schema = ? AND table_name = ? AND sub_part IS NOT NULL AND index_type = 'BTREE'\",\n"
        "\t\t\t\tarray( WP_SQLite_Information_Schema_Builder::SAVED_DATABASE_NAME, $table )\n"
        "\t\t\t)->fetchAll( PDO::FETCH_NUM );\n"
        "\t\t\tforeach ( $prefixes as list( $index, $column, $length ) ) {\n"
        "\t\t\t\tif ( ! isset( $again[ $column ], $defined[ $column ] ) || in_array( $index, $dropped, true )\n"
        "\t\t\t\t\t|| ( 'primary' === $index && $this->information_schema_builder->pf_drops_primary_key( $node ) ) ) {\n"
        "\t\t\t\t\tcontinue;\n"
        "\t\t\t\t}\n"
        "\t\t\t\t$type = $this->information_schema_builder->pf_data_type_of( $defined[ $column ] );\n"
        "\t\t\t\t$fits = preg_match( '/(text|blob)$/', $type )\n"
        "\t\t\t\t\t|| ( in_array( $type, array( 'char', 'varchar', 'binary', 'varbinary' ), true ) && (int) $length <= $this->information_schema_builder->pf_char_length( $defined[ $column ] ) );\n"
        "\t\t\t\tif ( ! $fits ) {\n"
        "\t\t\t\t\t$this->pf_list = null;\n"
        "\t\t\t\t\t$message       = \"Incorrect prefix key; the used key part isn't a string, the used length is longer than the key part, or the storage engine doesn't support unique prefix keys\";\n"
        "\t\t\t\t\tthrow $this->new_driver_exception( \"SQLSTATE[HY000]: General error: 1089 $message\", 'HY000', null, array( 'HY000', 1089, $message ) );\n"
        "\t\t\t\t}\n"
        "\t\t\t}\n"
        "\t\t}\n\n"
        "\t\t$missing = $old_key && ! $this->pf_has_primary_index( $table, $old_key );\n"),
    # With one statement for each write, a copy that stops on the unique index leaves a part of it behind. The values of an
    # expression default are not known here, so rows that the other columns of the key cannot tell apart are refused.
    ("if ( $names ) {\n\t\t\t\t$stays = count( $names ) === count( $old );",
        "$refuse_computed( $names, false ); // pagefeather#5311\n"
        "\t\t\tif ( $names ) {\n\t\t\t\t$stays = count( $names ) === count( $old );"),
])

# ADD KEY (a), CHANGE a b, ADD a: MySQL puts the key on the new column. The record takes the actions in order, so it would
# go to b.
patch(eng, [
    ("$added   = array(); // lower case names that ADD gives, up to the action\n",
        "$added   = array(); // lower case names that ADD gives, up to the action\n"
        "\t\t$keyed   = array(); // lower case names that an added key uses, up to the action. pagefeather#5311\n"
        "\t\t$freed   = array(); // those of them that a later CHANGE takes away\n"),
    ("if ( in_array( $old, $added, true ) && $old !== $name_of( $action->get_first_child_node( 'identifier' ) ) ) {",
        "if ( isset( $keyed[ $old ] ) && $old !== $name_of( $action->get_first_child_node( 'identifier' ) ) ) {\n"
        "\t\t\t\t\t$freed[] = $old; // pagefeather#5311\n"
        "\t\t\t\t}\n"
        "\t\t\t\tif ( in_array( $old, $added, true ) && $old !== $name_of( $action->get_first_child_node( 'identifier' ) ) ) {"),
    ("$reference = $def->get_first_descendant_node( 'references' );\n\t\t\t\t\tif ( $reference ) {\n\t\t\t\t\t\t$foreign[]",
        "$reference = $def->get_first_descendant_node( 'references' );\n"
        "\t\t\t\t\tforeach ( $reference ? array() : $def->get_descendant_nodes( 'keyPart' ) as $part ) { // pagefeather#5311\n"
        "\t\t\t\t\t\t$keyed[ $name_of( $part->get_first_child_node( 'identifier' ) ) ] = true;\n"
        "\t\t\t\t\t}\n"
        "\t\t\t\t\tif ( $reference ) {\n\t\t\t\t\t\t$foreign[]"),
    ("// Two columns of one name: a CHANGE to the name that a column has.",
        "if ( array_intersect( $freed, $added ) ) { // pagefeather#5311\n"
        "\t\t\tthrow $fail( '42000', 1235, \"This version of MySQL doesn't yet support 'ADD of a key before the CHANGE of its column, with a new column of that name; put the key last'\" );\n"
        "\t\t}\n"
        "\t\t// Two columns of one name: a CHANGE to the name that a column has."),
])

# pf_alter_primary_parts() and pf_require_alter_keys() each need the list.
s = io.open(eng, encoding="utf-8").read()
for head in ("\tprivate function pf_alter_primary_parts(", "\tprivate function pf_require_alter_keys("):
    if s.count(head) != 1:
        sys.exit("patch-drop-add: the text %r is there %d times, expected 1 (%s)" % (head, s.count(head), eng))
    at = s.index("{\n", s.index(head)) + 2
    s = s[:at] + "\t\t$again = $this->information_schema_builder->pf_readded( $node ); // pagefeather#5311\n" + s[at:]
io.open(eng, "w", encoding="utf-8").write(s)
