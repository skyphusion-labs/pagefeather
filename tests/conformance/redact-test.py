#!/usr/bin/env python3
"""tests/conformance/redact.py (#1291, #1573): URL userinfo, Authorization values and WordPress auth cookies are redacted,
a clean text is unchanged, and the scanner of docs/conformance.md goes red on a leaked cookie and green on the redacted text."""
import os, re, sys
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import redact
fails = 0
def ok(name, cond):
    global fails
    print(("  ok   " if cond else "  FAIL ") + name)
    fails += 0 if cond else 1
SCAN = re.compile(r"://[^/ :@]+:[^@ /*]+@|[Aa]uthorization[\"']?[ \t]*[:=][ \t]*[\"']?[ \t]*(Basic|Bearer)[ \t]+[A-Za-z0-9+/=._~-]{4,}|wordpress_[a-z_]*[0-9a-f]{16,}=[^*;\s\"'<>,]|wp-settings(-time)?-[0-9]+=[^*;\s\"'<>,]|(?i:cookie)[\"']?[ \t]*[:=][\"']?[^\"'\r\n]*?[A-Za-z0-9_.%-]+=[^*;\s\"'<>,]")
dirty = ('cookie: wordpress_test_cookie=WP%20Cookie%20check; wordpress_logged_in_27e2304b6d8f4e1f9d0a1b2c3d4e5f60=admin%7C1796041994%7CTOKENxyz%7Chmacabc123; wp-settings-1=libraryContent%3Dbrowse; wp-settings-time-1=1796041994\n'
         '"set-cookie":"wordpress_sec_27e2304b6d8f4e1f9d0a1b2c3d4e5f60=admin%7C1%7Ctok%7Chm; path=/wp-admin"\n'
         'Authorization: Basic dXNlcjpwYXNz  https://admin:hunter2@host/x\n')
out, n = redact.redact_text(dirty)
ok("the scanner is RED on the leaked text (a leaked cookie is found)", bool(SCAN.search(dirty)))
ok("redact reports matches", n >= 5)
ok("the scanner is GREEN on the redacted text", not SCAN.search(out))
ok("no cookie secret survives", not any(x in out for x in ("TOKENxyz", "hmacabc123", "27e2304b6d8f4e1f9d0a1b2c3d4e5f60=admin", "libraryContent", "dXNlcjpwYXNz", "hunter2")))
ok("the cookie NAMES stay (the shape is still readable)", "wordpress_logged_in_27e2304b6d8f4e1f9d0a1b2c3d4e5f60=***" in out)
clean = "GET /wp-json/ 200 in 123 ms; the test title says Cookie check passes; wordpress_logged_in is a name"
ok("a clean text is unchanged", redact.redact_text(clean) == (clean, 0))
cook = "\n".join(l for l in dirty.splitlines() if "ookie" in l)
c1, _ = redact.redact_text(cook); c2, m = redact.redact_text(c1)
ok("redacting a cookie line twice changes nothing more", c2 == c1 and m == 0)
print("%d failing case(s)" % fails); sys.exit(1 if fails else 0)
