# Build-time patch of the pinned SQLite driver (pagefeather#5292): a hex or bit literal as a column DEFAULT.
#
# The driver recorded such a default as its source text, so an INSERT without the column wrote the text 0x6162 where
# MySQL writes ab. The binary columns were already right. This records what MySQL 8.4 records: the text of the bytes on
# a character, enum or set column, their unsigned value on a number column, and their bits on a bit column. A default
# that MySQL refuses (bytes that are not UTF-8, no bytes on a number, more than 8 bytes on a number) stays as it was,
# and so does a NUL byte on a character column, which the SQLite table cannot hold. A number column also keeps the text
# of a literal with a character set introducer: MySQL reads it as a number in text. A file that loads today still loads.
#
# SQLite holds no integer of 2^63 or more. ADD COLUMN writes the default into each row after the record, so such a
# default on a bit or integer column is refused before the first write when the table has rows.
#
# The argument is the engine file; the record is in the information schema builder next to it. It stops the build when
# a text it expects is not there. A new driver ref then needs a look here.
import io
import os
import sys

engine = sys.argv[1]
builder = os.path.join(os.path.dirname(engine), "class-wp-sqlite-information-schema-builder.php")

OLD = r"""		// DEFAULT TRUE or DEFAULT FALSE
		if ( $literal->has_child_node( 'boolLiteral' ) ) {
			$bool_literal = $literal->get_first_child_node( 'boolLiteral' );
"""
NEW = r"""		$from_bytes = $this->pf_byte_default( $literal, $data_type ); // pagefeather#5292
		if ( null !== $from_bytes ) {
			return $from_bytes;
		}

""" + OLD

METHOD_BEFORE = r"""	/**
	 * Normalize a literal default value for the column data type.
"""
METHOD = r"""	/**
	 * pagefeather#5292: the recorded default of a column from a hex or bit literal. null: not such a literal, or one
	 * that stays as the driver records it. No integer holds the number, because PHP may have 32 bit integers.
	 *
	 * @param  WP_Parser_Node $literal   The "literal" AST node.
	 * @param  string         $data_type The column data type as stored in information schema.
	 * @return string|null               The default value as stored in information schema.
	 */
	private function pf_byte_default( WP_Parser_Node $literal, string $data_type ): ?string {
		$token = $literal->get_first_child_token( WP_MySQL_Lexer::HEX_NUMBER )
			?? $literal->get_first_child_token( WP_MySQL_Lexer::BIN_NUMBER );
		if ( null === $token ) {
			return null;
		}
		$bytes = self::get_binary_default_bytes( $token->get_value() );

		if ( in_array( $data_type, array( 'char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'enum', 'set' ), true ) ) {
			// A NUL byte cannot be in the SQLite text of the CREATE TABLE.
			if ( 1 !== preg_match( '//u', $bytes ) || false !== strpos( $bytes, "\0" ) ) {
				return null;
			}
			return 'char' === $data_type ? rtrim( $bytes, ' ' ) : $bytes;
		}

		// With a character set introducer MySQL reads the bytes as a number in text, not as a binary number.
		if ( '' === $bytes || ( 'bit' !== $data_type && $literal->has_child_token( WP_MySQL_Lexer::UNDERSCORE_CHARSET ) ) ) {
			return null;
		}

		if ( 'bit' === $data_type ) {
			$bits = '';
			foreach ( str_split( $bytes ) as $byte ) {
				$bits .= str_pad( decbin( ord( $byte ) ), 8, '0', STR_PAD_LEFT );
			}
			$bits = ltrim( $bits, '0' );
			return "b'" . ( '' === $bits ? '0' : $bits ) . "'";
		}

		if ( ! in_array( $data_type, array( 'tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'decimal', 'float', 'double' ), true )
			|| strlen( ltrim( $bytes, "\0" ) ) > 8 ) {
			return null;
		}
		$digits = array( 0 ); // the number in base 10, the lowest digit first
		foreach ( str_split( $bytes ) as $byte ) {
			$carry = ord( $byte );
			foreach ( $digits as $i => $digit ) {
				$value        = $digit * 256 + $carry;
				$digits[ $i ] = $value % 10;
				$carry        = intdiv( $value, 10 );
			}
			for ( ; $carry > 0; $carry = intdiv( $carry, 10 ) ) {
				$digits[] = $carry % 10;
			}
		}
		return ltrim( implode( '', array_reverse( $digits ) ), '0' ) ?: '0';
	}

	/**
	 * pagefeather#5292: the name of a column that an ADD of the statement gives a default of 2^63 or more on a bit or
	 * integer type, or null.
	 *
	 * @param  WP_Parser_Node $node The ALTER TABLE statement.
	 * @return string|null
	 */
	public function pf_added_default_past_bigint( WP_Parser_Node $node ): ?string {
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $action ) {
			$first = $action->get_first_child_token();
			if ( null === $first || WP_MySQL_Lexer::ADD_SYMBOL !== $first->id ) {
				continue;
			}
			$columns = array();
			$list    = $action->get_first_child_node( 'tableElementList' );
			$field   = $action->get_first_descendant_node( 'fieldDefinition' );
			if ( null !== $list ) {
				foreach ( $list->get_descendant_nodes( 'columnDefinition' ) as $definition ) {
					$columns[] = array( $this->get_value( $definition->get_first_child_node( 'fieldIdentifier' ) ), $definition );
				}
			} elseif ( null !== $field ) {
				$columns[] = array( $this->get_value( $action->get_first_child_node( 'identifier' ) ), $field );
			}
			foreach ( $columns as list( $name, $definition ) ) {
				list( $data_type ) = $this->get_column_data_types( $definition );
				if ( ! in_array( $data_type, array( 'bit', 'tinyint', 'smallint', 'mediumint', 'int', 'bigint' ), true ) ) {
					continue;
				}
				// Read as a BIGINT column reads it: a BIT column casts a number in base 10 to an integer first.
				try {
					$default = (string) $this->get_column_default( $definition, 'bigint', $name );
				} catch ( Throwable $e ) {
					continue; // the statement gives its own error
				}
				// Without the quotes and parentheses around it. An expression does not match to its end.
				$value = trim( $default, " \t\n\r()'\"" );
				if ( preg_match( "/^(?:0x|x')0*([0-9a-f]*)$/i", $value, $m ) ) {
					$past = strlen( $m[1] ) > 16 || ( 16 === strlen( $m[1] ) && $m[1][0] >= '8' );
				} elseif ( preg_match( "/^(?:0b|b')0*([01]*)$/i", $value, $m ) ) {
					$past = strlen( $m[1] ) > 63;
				} elseif ( preg_match( '/^\+?0*([0-9]+)(?:\.0*)?$/', $value, $m ) ) {
					$past = strlen( $m[1] ) > 19 || ( 19 === strlen( $m[1] ) && strcmp( $m[1], '9223372036854775808' ) >= 0 );
				} else {
					// An exponent or a fraction: SQLite reads a floating number, which rounds.
					$past = is_numeric( $value ) && (float) $value >= 9.2233720368547758E18;
				}
				if ( $past ) {
					return $name;
				}
			}
		}
		return null;
	}

""" + METHOD_BEFORE

CALL = """					case 'alterTable':
						$this->execute_alter_table_statement( $node );
"""
CALL_NEW = """					case 'alterTable':
						$this->pf_refuse_default_past_bigint( $node ); // pagefeather#5292
						$this->execute_alter_table_statement( $node );
"""

CHECK_BEFORE = r"""	private function execute_mysql_query( WP_Parser_Node $node ): void {
"""
CHECK = r"""	/** pagefeather#5292: error 1235, before the first write, for an added default that the rows cannot take. */
	private function pf_refuse_default_past_bigint( WP_Parser_Node $node ): void {
		$column = $this->information_schema_builder->pf_added_default_past_bigint( $node );
		if ( null === $column ) {
			return;
		}
		$table = $this->unquote_sqlite_identifier( $this->translate( $node->get_first_descendant_node( 'tableRef' ) ) );
		try {
			$row = $this->execute_sqlite_query( 'SELECT 1 FROM ' . $this->quote_sqlite_identifier( $table ) . ' LIMIT 1' )->fetchColumn();
		} catch ( Throwable $e ) {
			return; // no such table: the statement gives its own error
		}
		if ( false === $row ) {
			return;
		}
		$message = "This version of MySQL doesn't yet support 'a default of 2^63 or more for the new column '$column' of a table with rows'";
		throw $this->new_driver_exception( "SQLSTATE[42000]: Syntax error or access violation: 1235 $message", '42000', null, array( '42000', 1235, $message ) );
	}

""" + CHECK_BEFORE

for path, edits in ((builder, ((OLD, NEW), (METHOD_BEFORE, METHOD))), (engine, ((CALL, CALL_NEW), (CHECK_BEFORE, CHECK)))):
    s = io.open(path, encoding="utf-8").read()
    for old, new in edits:
        if s.count(old) != 1:
            sys.exit("patch-hex-default: expected one " + repr(old[:60]))
        s = s.replace(old, new)
    io.open(path, "w", encoding="utf-8").write(s)
print("patch-hex-default: applied")
