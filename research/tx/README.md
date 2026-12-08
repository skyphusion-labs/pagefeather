# tx: SQL transaction gate (research)

Research, not product. `tx_check.py` is the gate for SQL transactions through `$wpdb` (issue #60). `test-tx-route.php` is a test-only route that the gate copies into the built tree; it is never shipped.

Usage: `B=<site> ADMIN_PASSWORD=... [ECHO=<echo base>] python3 research/tx/tx_check.py`. The echo server is `research/http/echo.py`.
