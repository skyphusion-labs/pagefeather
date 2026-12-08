# Retry-rate log (#1810)

`wp-woo-queries.sql`: 75 statements, one per line, as wpdb and WooCommerce send them (before the SET_VAR hint). SOURCE: written
by hand on 2026-12-08 from the statement shapes WordPress core and WooCommerce (products, sessions, orders, Action Scheduler,
lookup tables) send. It is NOT a capture: the repo holds no query log, and a live capture was ruled out for this change (the lead,
2026-12-08, #1913: the count is offline). The last 17 lines are cases the classifier must refuse (session state, locks, writes,
`SHOW VARIABLES`, `@@session`), added on purpose; they are not from a log.

`retry-rate.mjs` adds the hint the way `php/hyperdrive-sql-mode.php` does, then counts the statements the classifier would send
again after a connection fault with the packet already written (rule 2 only):

    git show origin/main:runtime/mysql-fault.mjs > /path/old-mysql-fault.mjs
    LIST=1 node runtime/tests/fixtures/retry/retry-rate.mjs /path/old-mysql-fault.mjs

Replace the hand-built file with a real capture (a `general_log` of a sample-store run) when one exists; the count in the test
(`retry-rate.test` in mysql-lean-bridge.test.mjs) then needs the new number.

Limit: the log is hand-built, not a capture; the follow-up that replaces it with a real capture is pagefeather#1927.
