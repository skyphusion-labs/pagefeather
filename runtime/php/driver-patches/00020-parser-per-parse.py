#!/usr/bin/env python3
"""A new parser for each parse, so that a nested query() cannot change the outer statement (pagefeather#5202).

The pinned driver keeps one WP_MySQL_Parser and hands it new tokens for each query. PHP can collect garbage during a
parse, and a destructor that then runs a query resets the tokens of the parser that is still running: a DELETE answered
ok and deleted nothing. The grammar is read-only and stays shared.

query() also sets state on the driver before the parse, and reads it after it. A nested query changes that state, so
query() sets it again when the parse is done.
"""
import sys


def one(src, old, new):
    count = src.count(old)
    if count != 1:
        sys.exit("patch-parser-per-parse: %d matches, expected 1, for: %r" % (count, old[:70]))
    return src.replace(old, new)


path = sys.argv[1]
src = open(path).read()

src = one(src, """		// Reset the reusable parser with new tokens or create it on first use.
		if ( null === $this->mysql_parser ) {
			$this->mysql_parser = new WP_MySQL_Parser( self::$mysql_grammar, $tokens );
		} else {
			$this->mysql_parser->reset_tokens( $tokens );
		}

		return $this->mysql_parser;
""", """		// Build-time patch (pagefeather#5202): one parser for each parse.
		return new WP_MySQL_Parser( self::$mysql_grammar, $tokens );
""")

src = one(src, """		$this->flush();
		$this->last_mysql_query = $query;
""", """		$this->flush();
		$this->last_mysql_query = $query;
		$pf_found_rows          = $this->found_rows; // Build-time patch (pagefeather#5202).
""")

src = one(src, """			/*
			 * Determine if we need to wrap the translated queries in a transaction.
""", """			// Build-time patch (pagefeather#5202): a destructor can run a query() during the parse.
			$this->flush();
			$this->last_mysql_query = $query;
			$this->found_rows       = $pf_found_rows;

			/*
			 * Determine if we need to wrap the translated queries in a transaction.
""")

open(path, "w").write(src)
