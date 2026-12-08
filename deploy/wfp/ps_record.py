#!/usr/bin/env python3
"""The PlanetScale record of one site (#1749): which organization and database deploy/onboard MADE for it.

    ps_record.py put <bucket> <org> <database>   write <bucket>/_build/planetscale.json, read it back
    ps_record.py get <bucket> <out.json>         exit 0 with the record, 3 when there is none, 1 when it cannot be read
    ps_record.py mark-deleted <bucket>           set "deleted": true (the database was deleted and read back gone)

The record is a CLAIM that `deploy/wfp/site remove` proves again before any delete (ps-db.sh): the live Hyperdrive
config's host and database, the config's login in the database's password list, and no other user of the database.
No secret is in it. A site with no record (made before #1749, or on a database the owner brought) never has its
database deleted. Same R2 S3 path and credentials as site_settings.py."""
import json
import os
import re
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
import snapshot  # noqa: E402

KEY = "_build/planetscale.json"
NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,62}")
BUCKET = re.compile(r"wp-wfp-[a-z0-9-]{1,40}-media")


def main(argv):
    cmd = argv[1] if len(argv) > 1 else ""
    if cmd in ("put", "get", "mark-deleted") and (len(argv) < 3 or not BUCKET.fullmatch(argv[2])):
        print("ps_record: bad bucket name", file=sys.stderr); return 2
    if cmd == "put" and len(argv) == 5:
        org, db = argv[3], argv[4]
        if not NAME.fullmatch(org) or not NAME.fullmatch(db):
            print("ps_record: the organization and database must be plain names", file=sys.stderr); return 2
        body = json.dumps({"v": 1, "org": org, "database": db, "made_by": "onboard"}, sort_keys=True).encode()
        st, _ = snapshot.s3("PUT", "/%s/%s" % (argv[2], KEY), body)
        g, b = snapshot.s3("GET", "/%s/%s" % (argv[2], KEY))
        if st not in (200, 201) or g != 200 or b != body:
            print("ps_record: the record did not store (PUT %s, read back %s)" % (st, g), file=sys.stderr); return 1
        return 0
    if cmd == "get" and len(argv) == 4:
        st, b = snapshot.s3("GET", "/%s/%s" % (argv[2], KEY))
        if st == 404:
            return 3
        if st != 200:
            print("ps_record: cannot read the record (HTTP %s)" % st, file=sys.stderr); return 1
        try:
            d = json.loads(b)
        except ValueError:
            print("ps_record: the record is not JSON", file=sys.stderr); return 1
        if not isinstance(d, dict):
            print("ps_record: the record is not an object", file=sys.stderr); return 1
        json.dump(d, open(argv[3], "w")); return 0
    if cmd == "mark-deleted" and len(argv) == 3:
        st, b = snapshot.s3("GET", "/%s/%s" % (argv[2], KEY))
        try:
            d = json.loads(b) if st == 200 else None
        except ValueError:
            d = None
        if not isinstance(d, dict):
            print("ps_record: no readable record to mark", file=sys.stderr); return 1
        d["deleted"] = True
        body = json.dumps(d, sort_keys=True).encode()
        st, _ = snapshot.s3("PUT", "/%s/%s" % (argv[2], KEY), body)
        g, b2 = snapshot.s3("GET", "/%s/%s" % (argv[2], KEY))
        if st not in (200, 201) or g != 200 or b2 != body:
            print("ps_record: the mark did not store", file=sys.stderr); return 1
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
