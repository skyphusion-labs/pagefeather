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

path = os.path.join(os.path.dirname(sys.argv[1]), "class-wp-sqlite-information-schema-builder.php")
with open(path, encoding="utf-8") as handle:
    text = handle.read()
found = text.count(OLD)
if found != 1:
    sys.exit("patch-key-marks: expected 1 of %r, found %d" % (OLD, found))
with open(path, "w", encoding="utf-8") as handle:
    handle.write(text.replace(OLD, NEW, 1))
print("patch-key-marks: applied")
