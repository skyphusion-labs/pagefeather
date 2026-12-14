#!/usr/bin/env python3
# preflight fake of seed.py: it needs the same inputs (ADMIN_PASSWORD, B) and writes the creds.env the job reads.
import os, sys
if not os.environ.get("ADMIN_PASSWORD") or not os.environ.get("B"):
    sys.exit("seed: ADMIN_PASSWORD and B are required")
d = sys.argv[1]
os.makedirs(d, exist_ok=True)
p = os.path.join(d, "creds.env")
open(p, "w").write("export WP_USERNAME=admin\nexport WP_PASSWORD=preflightFakeSitePw0123\n")
os.chmod(p, 0o600)
print("seed (preflight fake): wrote creds.env for %s" % os.environ["B"])
