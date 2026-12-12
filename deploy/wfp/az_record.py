#!/usr/bin/env python3
"""The Azure record of one site (#2305): which database and user deploy/azure-mysql/site_db.py MADE for it.

    az_record.py put <bucket> <host> <database> <user>   write <bucket>/_build/azure-mysql.json, read it back
    az_record.py get <bucket> <out.json>                 exit 0 with the record, 3 when there is none, 1 when it cannot be read
    az_record.py mark-deleted <bucket>                   set "deleted": true (the database was dropped and read back gone)

The record is a CLAIM that `deploy/wfp/site remove` proves again before any drop (az-db.sh; ernst F10): the site can write
its own bucket, so the record never selects the drop target alone. The live Hyperdrive config (host with the exact suffix
.mysql.database.azure.com, database, user) and the server's own grants must agree with it. No secret is in it. A site with
no record (made before #2305, or on a database the owner brought) never has its database dropped. Same R2 S3 path and
credentials as ps_record.py."""
import json
import os
import re
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
import snapshot  # noqa: E402

KEY = "_build/azure-mysql.json"
NAME = re.compile(r"[a-z][a-z0-9]{2,31}")
HOST = re.compile(r"[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.mysql\.database\.azure\.com")
BUCKET = re.compile(r"wp-wfp-[a-z0-9-]{1,40}-media")


def main(argv):
    cmd = argv[1] if len(argv) > 1 else ""
    if cmd in ("put", "get", "mark-deleted") and (len(argv) < 3 or not BUCKET.fullmatch(argv[2])):
        print("az_record: bad bucket name", file=sys.stderr); return 2
    if cmd == "put" and len(argv) == 6:
        host, db, user = argv[3], argv[4], argv[5]
        if not HOST.fullmatch(host) or not NAME.fullmatch(db) or not NAME.fullmatch(user):
            print("az_record: the host must be <server>.mysql.database.azure.com and the database and user plain names", file=sys.stderr); return 2
        body = json.dumps({"v": 1, "host": host, "database": db, "user": user, "made_by": "onboard"}, sort_keys=True).encode()
        st, _ = snapshot.s3("PUT", "/%s/%s" % (argv[2], KEY), body)
        g, b = snapshot.s3("GET", "/%s/%s" % (argv[2], KEY))
        if st not in (200, 201) or g != 200 or b != body:
            print("az_record: the record did not store (PUT %s, read back %s)" % (st, g), file=sys.stderr); return 1
        return 0
    if cmd == "get" and len(argv) == 4:
        st, b = snapshot.s3("GET", "/%s/%s" % (argv[2], KEY))
        if st == 404:
            return 3
        if st != 200:
            print("az_record: cannot read the record (HTTP %s)" % st, file=sys.stderr); return 1
        try:
            d = json.loads(b)
        except ValueError:
            print("az_record: the record is not JSON", file=sys.stderr); return 1
        if not isinstance(d, dict):
            print("az_record: the record is not an object", file=sys.stderr); return 1
        json.dump(d, open(argv[3], "w")); return 0
    if cmd == "mark-deleted" and len(argv) == 3:
        st, b = snapshot.s3("GET", "/%s/%s" % (argv[2], KEY))
        try:
            d = json.loads(b) if st == 200 else None
        except ValueError:
            d = None
        if not isinstance(d, dict):
            print("az_record: no readable record to mark", file=sys.stderr); return 1
        d["deleted"] = True
        body = json.dumps(d, sort_keys=True).encode()
        st, _ = snapshot.s3("PUT", "/%s/%s" % (argv[2], KEY), body)
        g, b2 = snapshot.s3("GET", "/%s/%s" % (argv[2], KEY))
        if st not in (200, 201) or g != 200 or b2 != body:
            print("az_record: the mark did not store", file=sys.stderr); return 1
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
