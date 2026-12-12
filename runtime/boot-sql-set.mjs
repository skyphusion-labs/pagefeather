// The fixed boot statements (skyphusion-labs/pagefeather#2201, sprint bq1211, item 3).
//
// A STATIC list, in the order WordPress sends them at the start of a request. Never learned at run time, never built from a
// request value: the only substitution is {P}, the table prefix of the deploy (tablePrefix(env)), checked against a strict
// pattern in boot-prefetch.mjs. Read-only by construction; boot-prefetch.test.mjs runs every entry through sql-read.mjs classify
// (kind read, one statement, no INTO, no lock clause, no user variable, no side-effect function) and fails if one is not.
//
// Source of the list: a traced boot of stock WordPress 7.1.5 (runtime/build.sh WP_VERSION), 2026-12-11, php 8.6 CLI on a local
// MySQL 8.4 with every statement recorded through SAVEQUERIES; the front page, third request on a site that had run twice (so no
// first-run writes). Statements 1 and 2 of 24 were these two. The third was a theme-specific IN list and is NOT here (its text
// holds a hash of the theme files, so it is not fixed). No plugin, no drop-in, no WooCommerce was loaded in that trace: the
// first statements of a real boot can differ. A statement PHP sends that is not the next entry drops the rest of the set, so a
// list that does not match a site costs one statement's worth of work and never a wrong answer. To extend the list, trace a boot
// of the real site (x-pf-qtrace: 1) and add the statements that come first, in order, in this file.
//
// NOT in the list, on purpose (TM-BQ1211-ERNST P2): anything built from the session cookie (the user and user meta rows), anything
// with a value that comes from a request, anything that writes.
export const BOOT_SQL_SET = Object.freeze([
	Object.freeze({ id: 'alloptions', sql: "SELECT option_name, option_value FROM {P}options WHERE autoload IN ( 'yes', 'on', 'auto-on', 'auto' )" }),
	Object.freeze({ id: 'wplang', sql: "SELECT option_value FROM {P}options WHERE option_name = 'WPLANG' LIMIT 1" }),
]);
