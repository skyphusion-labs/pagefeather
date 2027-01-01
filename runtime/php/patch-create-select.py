#!/usr/bin/env python3
# pagefeather#5287: CREATE TABLE with a column list and [AS] SELECT answered ok and ignored the SELECT.
#
# The pinned driver refuses the form without a column list only. This patch refuses both, after IF NOT EXISTS: on a
# table that is there, MySQL 8.4.13 answers ok with a note and adds no row.
#
# It stops the build when an anchor does not match.
import sys

OLD = """		if ( null === $element_list ) {
			/*
			 * While SQLite supports CREATE TABLE ... AS SELECT statements,
			 * we need to somehow implement information schema support for
			 * the tables created in this way.
			 *
			 * TODO: Implement information schema support for CREATE TABLE ... AS SELECT.
			 */
			throw $this->new_not_supported_exception(
				'CREATE TABLE ... [AS] SELECT is currently not supported'
			);
		}

"""
ANCHOR = "\t\t$this->validate_foreign_key_references( $node );\n\n\t\t// Save information to information schema tables.\n"
NEW = """		// pagefeather#5287: no table is made from a SELECT, with or without a column list.
		if ( null === $element_list || $subnode->has_child_node( 'duplicateAsQueryExpression' ) ) {
			throw $this->new_not_supported_exception(
				'CREATE TABLE ... [AS] SELECT is currently not supported'
			);
		}

"""

path = sys.argv[1]
source = open(path, encoding="utf-8").read()
for old in (OLD, ANCHOR):
    if source.count(old) != 1:
        sys.exit("patch-create-select: anchor not found once: %r" % old[:80])
source = source.replace(OLD, "").replace(ANCHOR, NEW + ANCHOR)
open(path, "w", encoding="utf-8").write(source)
print("patch-create-select: patched")
