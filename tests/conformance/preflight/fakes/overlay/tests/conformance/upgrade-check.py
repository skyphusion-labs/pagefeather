#!/usr/bin/env python3
# preflight fake of upgrade-check.py: it needs the same inputs and writes the files the job ships. It reads no site.
import json, os, sys
a = sys.argv[1:]
if not os.environ.get("B") or not os.environ.get("ADMIN_PASSWORD"):
    sys.exit("upgrade-check: B and ADMIN_PASSWORD are required")
if len(a) == 2 and a[0] == "seed":
    out, doc = a[1], {"ok": True, "counts": {"posts": 4, "pages": 3, "users": 3, "media": 2, "products": 1}, "db_version": 61833}
elif len(a) == 3 and a[0] == "check":
    json.load(open(a[1]))
    out, doc = a[2], {"ok": True, "counts": {"posts": 4, "pages": 3, "users": 3, "media": 2, "products": 1}, "db_version": int(os.environ.get("EXPECT_DB_VERSION", "0"))}
elif len(a) == 1 and a[0] == "update":
    if not os.environ.get("EXPECT_DB_VERSION"):
        sys.exit("upgrade-check: EXPECT_DB_VERSION (a whole number) is required")
    print("db-update (preflight fake): wp-admin settled, db_version %s" % os.environ["EXPECT_DB_VERSION"])
    print("db-update: PASS")
    sys.exit(0)
else:
    sys.exit("usage: upgrade-check.py seed <before.json> | check <before.json> <after.json> | update")
open(out, "w").write(json.dumps(doc) + "\n")
print("upgrade-check (preflight fake): wrote %s for %s" % (out, os.environ["B"]))
