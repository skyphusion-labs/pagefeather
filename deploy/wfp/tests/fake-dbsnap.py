#!/usr/bin/env python3
"""A stand-in for a site's DB export/import and its R2 bucket, for
dbsnap-test.sh (issue #35 slice 5).

  fake-dbsnap.py <port-file> <mode>

GET  /_dbexport                 ndjson rows (by mode), or a non-200
POST /_dbimport?replace=1|append=1   records the part; 413 over 2 MiB (the site's MAX_BODY_BYTES)
GET  /_parts                    the parts received: [[query, lines, bytes], ...]
PUT  /<bucket>/_snapshots/<k>   stores the bytes (unless truncate: stores short)
GET  /<bucket>/_snapshots/<k>   the stored bytes (needs an AWS4 header)
GET  /_dbcounts                 per-table row counts of what /_dbimport applied (as the site's)
Modes: ok; big (about 4 MB, a real store's size); export-empty; export-500; readback-truncate; put-500; import-error.
#4861: export-error (200, the last line is {"error"}, as dumpTo writes when it fails part way), export-noend (200, no end line),
extra-row (each applied part also gets one row from a visitor, so the counts after the restore differ).
#515, on the big export, at the 7th part of a pass (index 6; the index counts applied parts, so a
retried part keeps its index): big-502once (502 once, not applied), big-502always (always 502),
big-502applied (applied, then 502 once: a resend would put its rows twice), big-502once-nocounts
(502 once, and /_dbcounts answers 404, as an older build would).
tables-502once and tables-502applied: the export is the site's shape (CREATE TABLE with quoted
names first, then the rows of "wp_a", then of "wp_b"), sized so that the FIRST rows of "wp_b" are
in part 6 (DBIMPORT_PART_BYTES=4096). As on the site, a CREATE makes an empty table that
/_dbcounts reports as 0. The pf512 live run, 2026-11-14, found that case. tables-502once-livewrite:
502 once at part 6, and a visitor's write puts one row in "wp_b" as it answers (neither count).
#5196: big-503ended-once (the 2nd part answers 503 once, not applied) and big-503ended-pass (503 on every try of
the first pass, so the restore starts again from part 0).
Cut answers (the header says the whole length, half is sent, the connection closes): counts-cut (/_dbcounts),
export-cut (/_dbexport), get-cut (every GET of a stored object), import-cut-once (the answer to the first part 0).
get-503: every GET of a stored object answers 503.
"""
import http.server, sys, urllib.parse

mode = sys.argv[2]
store = {}
parts = []
db = {"rows": {}, "applied": 0, "fired": False}
FAULT_PART = 6
# The site's dump shape for the tables-* modes: lines of one length, so a 4096-byte part holds
# exactly PER lines, and "wp_b" starts on the first line of part 6 (part 0 also holds the CREATEs).
import json as _json
def _row(t, i):
    return (_json.dumps({"sql": 'INSERT INTO "%s" ("v") VALUES (?)' % t, "params": ["%s-%06d" % (t, i) + "x" * 40]}) + "\n").encode()
_L = len(_row("wp_a", 0)); PER = 4096 // _L
_CREATES = b"".join((_json.dumps({"sql": 'CREATE TABLE "%s" ("v" TEXT)' % t}) + "\n").encode() for t in ("wp_a", "wp_b"))
_first = PER - (len(_CREATES) + _L - 1) // _L   # rows of wp_a that fit in part 0 beside the CREATEs
TABLES = _CREATES + b"".join(_row("wp_a", i) for i in range(_first + PER * 5)) + b"".join(_row("wp_b", i) for i in range(PER * 3))


def _end(body):
    """The dump's last line, as dumpTo writes it: the number of rows."""
    return (_json.dumps({"end": True, "rows": body.count(b'"sql": "INSERT INTO ') + body.count(b'"sql":"INSERT INTO ')}) + "\n").encode()


TABLES += _end(TABLES)


def apply_part(body):
    import json, re
    for line in body.splitlines():
        try:
            o = json.loads(line)
        except ValueError:
            continue
        sql = str(o.get("sql") or "")
        c = re.match(r'^CREATE TABLE\s+"?([A-Za-z0-9_]+)"?', sql)
        if c:
            db["rows"].setdefault(c.group(1), 0)   # as the site: an empty table counts 0
        m = re.match(r'^INSERT INTO\s+"?([A-Za-z0-9_]+)"?', sql)
        if m:
            db["rows"][m.group(1)] = db["rows"].get(m.group(1), 0) + 1
    db["applied"] += 1
MAX_BODY = 2 * 1024 * 1024
DATA = b"".join(b'{"sql":"INSERT INTO wp_options VALUES (?)","params":["%d"]}\n' % i for i in (1, 2, 3))
ROWS = DATA + _end(DATA)
BIG = b"".join(b'{"sql":"INSERT INTO wp_postmeta VALUES (?)","params":["%s"]}\n' % (b"x" * 64 + str(i).encode()) for i in range(40000))
BIG += _end(BIG)


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body=b"", ctype="application/x-ndjson"):
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def cut(self, body):
        self.send_response(200)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body[: len(body) // 2])
        self.close_connection = True

    def do_GET(self):
        p = urllib.parse.urlsplit(self.path).path
        if p == "/_parts":
            import json
            return self.send(200, json.dumps(parts).encode(), "application/json")
        if p == "/_dbcounts":
            import json
            if mode == "big-502once-nocounts":
                return self.send(404, b"no")
            if mode == "counts-cut":
                return self.cut(json.dumps({"rows": db["rows"]}).encode())
            return self.send(200, json.dumps({"rows": db["rows"]}).encode(), "application/json")
        if p == "/_dbexport":
            if mode == "export-cut":
                return self.cut(ROWS)
            if mode == "export-500":
                return self.send(500, b"err")
            if mode == "export-empty":
                return self.send(200, b"\n  \n")
            if mode == "export-error":
                return self.send(200, DATA + b'{"error":"SQLITE_NOMEM"}\n')
            if mode == "export-noend":
                return self.send(200, DATA)
            if mode.startswith("big"):
                return self.send(200, BIG)
            if mode.startswith("tables"):
                return self.send(200, TABLES)
            return self.send(200, ROWS)
        if "/_snapshots/" in p:
            if not self.headers.get("authorization", "").startswith("AWS4-HMAC-SHA256"):
                return self.send(403, b"<Error/>", "application/xml")
            v = store.get(p)
            if mode == "get-503":
                return self.send(503)
            if mode == "get-cut" and v is not None:
                return self.cut(v)
            return self.send(200 if v is not None else 404, v or b"")
        return self.send(404, b"no")

    def do_PUT(self):
        p = urllib.parse.urlsplit(self.path).path
        n = int(self.headers.get("content-length", "0"))
        body = self.rfile.read(n)
        if not self.headers.get("authorization", "").startswith("AWS4-HMAC-SHA256"):
            return self.send(403, b"<Error/>", "application/xml")
        if mode == "put-500":
            return self.send(500, b"<Error/>", "application/xml")
        store[p] = body[:-10] if mode == "readback-truncate" else body
        self.send(200, b"")

    def do_POST(self):
        p = urllib.parse.urlsplit(self.path).path
        n = int(self.headers.get("content-length", "0"))
        body = self.rfile.read(n)
        if p == "/_dbimport":
            if n > MAX_BODY:
                return self.send(413, b"request body too large", "text/plain")
            parts.append([urllib.parse.urlsplit(self.path).query, body.count(b"\n"), n])
            if mode == "import-error":
                return self.send(400, b'{"ok": false, "error": "bad"}', "application/json")
            if "replace=1" in urllib.parse.urlsplit(self.path).query:
                db["rows"], db["applied"] = {}, 0
            at = db["applied"] == FAULT_PART
            # pagefeather#5196: the site ended the run of part 1 and loaded nothing: 503, not 400.
            ended = {"big-503ended-once": 1, "big-503ended-pass": 4}.get(mode, 0)
            if db["applied"] == 1 and db.get("ended", 0) < ended:
                db["ended"] = db.get("ended", 0) + 1
                return self.send(503, b'{"ok": false, "error": "the run of this import ended, so nothing was imported"}', "application/json")
            if at and mode == "big-502always":
                return self.send(502, b"error code: 502\n", "text/plain")
            if at and mode in ("big-502once", "big-502once-nocounts", "tables-502once", "tables-502once-livewrite") and not db["fired"]:
                db["fired"] = True
                if mode == "tables-502once-livewrite":
                    db["rows"]["wp_b"] = db["rows"].get("wp_b", 0) + 1
                return self.send(502, b"error code: 502\n", "text/plain")
            apply_part(body)
            if mode == "import-cut-once" and not db["fired"]:
                db["fired"] = True
                return self.cut(b'{"ok": true, "rows": 3}')
            if mode == "extra-row":
                db["rows"]["wp_options"] = db["rows"].get("wp_options", 0) + 1
            if at and mode in ("big-502applied", "tables-502applied") and not db["fired"]:
                db["fired"] = True
                return self.send(502, b"error code: 502\n", "text/plain")
            return self.send(200, b'{"ok": true, "rows": 3}', "application/json")
        self.send(404, b"no")


s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(s.server_port))
s.serve_forever()
