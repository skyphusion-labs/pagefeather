# http: HTTP bridge gate (research)

Research, not product. `http_bridge_check.py` checks the PHP to Worker HTTP bridge against an httpbin-like server; `echo.py` is that server for local runs; `test-http-route.php` is a test-only route that the gate copies into the built tree and is never shipped.

Usage: `python3 research/http/echo.py [port]`, then `B=<site> ADMIN_PASSWORD=... ECHO=<echo base> python3 research/http/http_bridge_check.py`.
