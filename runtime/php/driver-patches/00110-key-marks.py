#!/usr/bin/env python3
# pagefeather#5263: MODIFY and CHANGE of a key column emptied its Key mark.
#
# The pinned driver writes the catalog row of the column again from the new definition, and it computes COLUMN_KEY and
# IS_NULLABLE from the keys only when the definition has an inline key. So the row lost PRI, UNI or MUL, and a primary
# key column without the words NOT NULL became nullable, in the catalog and in the table that the rebuild makes.
#
# This patch computes both again at the end of ALTER TABLE, when all actions are recorded and the keys are known. At
# the end, and not in each action, so that DROP PRIMARY KEY in the same statement leaves the column as it says. It
# takes the engine file, and it changes the catalog builder next to it. It stops the build when its text is not there
# once. A new driver ref then needs a look here.
#
# It also refuses, before the first write, a MODIFY or CHANGE while the primary key stays when the statement says NULL
# for a primary key column (MySQL 1171, pagefeather#5271), or when a row has NULL in such a column (1138). An older
# version could make the column nullable. The row copy would fail there, and in one-statement mode the catalog had the
# change by then.
import os
import sys

OLD = """					$this->record_alter_column_default( $table_is_temporary, $table_name, $name, $action );
				}
			}
		}
"""
NEW = """					$this->record_alter_column_default( $table_is_temporary, $table_name, $name, $action );
				}
			}
		}

		// pagefeather#5263: the Key mark and NOT NULL of a primary key come from the keys, not from a new definition.
		foreach ( $actions as $action ) {
			$verb = $action->get_first_child_token()->id;
			if ( WP_MySQL_Lexer::MODIFY_SYMBOL === $verb || WP_MySQL_Lexer::CHANGE_SYMBOL === $verb ) {
				$this->sync_column_key_info( $table_is_temporary, $table_name );
				break;
			}
		}
"""

CHECK_OLD = """		/*
		 * Skip the expensive table rebuild when the statement only carries
"""
CHECK_NEW = """		// pagefeather#5263: look at the primary key that stays before the first write.
		$pf_changes = array();
		$pf_stays   = true;
		foreach ( $node->get_descendant_nodes( 'alterListItem' ) as $pf_action ) {
			$pf_verb = $pf_action->get_first_child_token()->id;
			if ( WP_MySQL_Lexer::MODIFY_SYMBOL === $pf_verb || WP_MySQL_Lexer::CHANGE_SYMBOL === $pf_verb ) {
				$pf_name      = $this->unquote_sqlite_identifier( $this->translate( $pf_action->get_first_child_node( 'fieldIdentifier' ) ) );
				$pf_changes[] = array( strtolower( $pf_name ), $pf_action );
			} elseif ( WP_MySQL_Lexer::DROP_SYMBOL === $pf_verb ) {
				$pf_parts = $pf_action->get_descendant_nodes( 'identifier' );
				if ( $pf_action->has_child_token( WP_MySQL_Lexer::PRIMARY_SYMBOL ) || ( $pf_action->has_child_node( 'keyOrIndex' ) && $pf_parts && 'primary' === strtolower( $this->unquote_sqlite_identifier( $this->translate( end( $pf_parts ) ) ) ) ) ) {
					$pf_stays = false;
				}
			}
		}
		if ( $pf_changes && $pf_stays ) {
			$pf_primary = $this->execute_sqlite_query(
				sprintf(
					"SELECT column_name FROM %s WHERE table_schema = ? AND table_name = ? AND index_name = 'PRIMARY' COLLATE BINARY",
					$this->quote_sqlite_identifier( $this->information_schema_builder->get_table_name( $table_is_temporary, 'statistics' ) )
				),
				array( $this->get_saved_db_name( $database ), $table_name )
			)->fetchAll( PDO::FETCH_COLUMN );
			$pf_keys    = array_map( 'strtolower', $pf_primary );

			// MySQL 1171: the new definition of a primary key column says NULL or DEFAULT NULL.
			foreach ( $pf_changes as list( $pf_name, $pf_action ) ) {
				if ( ! in_array( $pf_name, $pf_keys, true ) ) {
					continue;
				}
				foreach ( $pf_action->get_first_descendant_node( 'fieldDefinition' )->get_descendant_nodes( 'columnAttribute' ) as $pf_attribute ) {
					$pf_default = $pf_attribute->get_first_child_node( 'signedLiteral' );
					if ( ( $pf_attribute->has_child_node( 'nullLiteral' ) && ! $pf_attribute->has_child_token( WP_MySQL_Lexer::NOT_SYMBOL ) ) || ( $pf_default && $pf_default->get_first_descendant_node( 'nullLiteral' ) ) ) {
						$pf_message = 'All parts of a PRIMARY KEY must be NOT NULL; if you need NULL in a key, use UNIQUE instead';
						throw $this->new_driver_exception( "SQLSTATE[42000]: Syntax error or access violation: 1171 $pf_message", '42000', null, array( '42000', 1171, $pf_message ) );
					}
				}
			}

			// A healthy table has no nullable primary key column, and its rows are not read.
			$pf_nullable = $pf_primary ? $this->execute_sqlite_query( 'SELECT name FROM pragma_table_info(?) WHERE "notnull" = 0', array( $table_name ) )->fetchAll( PDO::FETCH_COLUMN ) : array();
			foreach ( $pf_nullable as $pf_column ) {
				// A column that the statement drops needs no value.
				if ( ! in_array( strtolower( $pf_column ), $pf_keys, true ) || ! isset( $column_map[ strtolower( $pf_column ) ] ) ) {
					continue;
				}
				$pf_null = $this->execute_sqlite_query(
					sprintf( 'SELECT 1 FROM %s WHERE %s IS NULL LIMIT 1', $this->quote_sqlite_identifier( $table_name ), $this->quote_sqlite_identifier( $pf_column ) )
				)->fetchAll( PDO::FETCH_COLUMN );
				if ( $pf_null ) {
					$pf_message = "Invalid use of NULL value: a row of table '$table_name' has NULL in primary key column '$pf_column'; change or remove the row first";
					throw $this->new_driver_exception( "SQLSTATE[22004]: Null value not allowed: 1138 $pf_message", '22004', null, array( '22004', 1138, $pf_message ) );
				}
			}
		}

""" + CHECK_OLD

found = []
for path, old, new in (
    (os.path.join(os.path.dirname(sys.argv[1]), "class-wp-sqlite-information-schema-builder.php"), OLD, NEW),
    (sys.argv[1], CHECK_OLD, CHECK_NEW),
):
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    count = text.count(old)
    if count != 1:
        sys.exit("patch-key-marks: expected 1 of %r, found %d" % (old, count))
    found.append((path, text.replace(old, new, 1)))
for path, text in found:
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
print("patch-key-marks: applied")
