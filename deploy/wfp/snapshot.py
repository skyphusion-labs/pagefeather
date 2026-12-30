#!/usr/bin/env python3
"""Snapshots of sites, for the isolation proof of "site add" and "site
remove" (issue #35, slice 3; isolation.sh runs it).

  snapshot.py seed <site>...                put a per-site key _snapshots/seed-<site>.txt in each bucket
  snapshot.py take <out.json> <site>...     record each site
  snapshot.py diff <before.json> <after.json>   exit 1 when a site changed
  snapshot.py fresh [<site>...]             #533: is each site's scheduled snapshot fresh? exit 1 if not

Per site, `take` records:
- its dispatcher wp-<site>: etag and modified_on, from the account's script list;
- its user Worker site-<site>: the hash fields and modified_on, from the namespace list;
- its site map entry: the raw value;
- its media bucket: every key with its ETag and size (R2's S3 API);
- its front page title (a fresh render, ?nocache=).

The dispatcher etag is the same for every site (one script, by design), and
the user Worker etag is the same for every b-dosql site (one bundle; seen
live 2026-11-06). So for scripts, modified_on is what tells one upload from
another: a re-upload of identical code keeps the etag and changes only
modified_on. Both are compared.

A part that cannot be read is recorded as an error, and `diff` fails on it:
an unreadable part is never "unchanged". So is a script with no hash field
and no modified_on (nothing to compare).

Environment: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, NAMESPACE, KV_ID,
SUB. For tests only: WFP_API, WFP_S3_ENDPOINT, WFP_S3_KEY_ID and
WFP_S3_SECRET, and WFP_SITE_URL (a template with {name}). The R2 reads use S3 credentials derived from the API token itself (the
token id as the key id, the SHA-256 of its value as the secret, as R2
documents), so a snapshot makes no key and changes nothing.
"""
import calendar, gzip, hashlib, json, os, random, re, shutil, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request, zlib
from http.client import HTTPException
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
import cf_retry  # noqa: E402  (#2078: one retrying way to call the Cloudflare API)
import engine_tables  # noqa: E402  (#4984)
from http_no_redirect import urlopen_no_redirect

ENV = os.environ
UA = "wp-on-cf-wfp-snapshot"


def http(url, method="GET", data=None, headers=None, cf=False, *, follow_redirects=False):
    """Retry Cloudflare API reads via cf_retry. Site requests follow redirects only on explicit opt-in."""
    req = urllib.request.Request(url, data=data, method=method, headers={"User-Agent": UA, **(headers or {})})
    try:
        if cf:
            r = cf_retry.urlopen(req, timeout=60)
        elif follow_redirects:
            r = urllib.request.urlopen(req, timeout=60)
        else:
            r = urlopen_no_redirect(req, timeout=60)
        return r.status, r.read()
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read()
        except (OSError, HTTPException) as cut:
            return 0, str(cut).encode()
    except (OSError, HTTPException) as e:  # a cut answer is no answer (#4861)
        return 0, str(e).encode()


def api(path):
    base = ENV.get("WFP_API") or "https://api.cloudflare.com/client/v4/accounts/" + ENV["CLOUDFLARE_ACCOUNT_ID"]
    return http(base + path, headers={"Authorization": "Bearer " + ENV["CLOUDFLARE_API_TOKEN"]}, cf=True)


def api_json(path):
    st, b = api(path)
    try:
        return st, json.loads(b)
    except ValueError:
        return st, None


_creds = []


def s3_creds():
    if ENV.get("WFP_S3_KEY_ID"):
        return ENV["WFP_S3_KEY_ID"], ENV["WFP_S3_SECRET"]
    if not _creds:
        # An account-owned token verifies on the account path, a user token on /user.
        st, d = api_json("/tokens/verify")
        if st != 200 or not (d or {}).get("result", {}).get("id"):
            st2, b = http("https://api.cloudflare.com/client/v4/user/tokens/verify", headers={"Authorization": "Bearer " + ENV["CLOUDFLARE_API_TOKEN"]}, cf=True)
            try:
                d = json.loads(b) if st2 == 200 else None
            except ValueError:
                d = None
            if not (d or {}).get("result", {}).get("id"):
                raise SystemExit("cannot read the token id (/tokens/verify: HTTP %s, then %s), so the buckets cannot be read" % (st, st2))
        _creds.extend([d["result"]["id"], hashlib.sha256(ENV["CLOUDFLARE_API_TOKEN"].encode()).hexdigest()])
    return _creds[0], _creds[1]


def s3(method, path, body=None):
    """curl --aws-sigv4 with the key in a config on stdin (never in argv). Returns (status, body).
    A body goes through a file in a private temp directory (--data-binary @file), never through argv:
    a real site's snapshot is megabytes, and as an argument it failed with "Argument list too long"
    (measured 2026-11-11, a WooCommerce store's export; Linux caps one argument at 128 KiB)."""
    kid, sec = s3_creds()
    ep = ENV.get("WFP_S3_ENDPOINT") or "https://%s.r2.cloudflarestorage.com" % ENV["CLOUDFLARE_ACCOUNT_ID"]
    args = ["curl", "-s", "-m", "300", "-K", "-", "--aws-sigv4", "aws:amz:auto:s3", "-X", method, "-w", "\n%{http_code}", ep + path]
    tmp = None
    try:
        if body is not None:
            tmp = tempfile.mkdtemp(prefix="wfp-s3-")
            f = os.path.join(tmp, "body")
            with open(os.open(f, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as fh:
                fh.write(body)
            args[-1:-1] = ["--data-binary", "@" + f]
        r = subprocess.run(args, input=('user = "%s:%s"\n' % (kid, sec)).encode(), capture_output=True)
    finally:
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)
    if r.returncode:
        return 0, b""  # curl failed (a cut transfer still prints the status 200): a failed read (#4861)
    out, _, code = r.stdout.rpartition(b"\n")
    return (int(code) if code.strip().isdigit() else 0), out


def s3_head(path):
    """HEAD one key over R2's S3 API (the same signing as s3()). Returns (status, {lowercased header: value}).
    #841: R2 returns an object's customMetadata as x-amz-meta-<key> headers."""
    kid, sec = s3_creds()
    ep = ENV.get("WFP_S3_ENDPOINT") or "https://%s.r2.cloudflarestorage.com" % ENV["CLOUDFLARE_ACCOUNT_ID"]
    r = subprocess.run(["curl", "-s", "-m", "60", "-K", "-", "--aws-sigv4", "aws:amz:auto:s3", "-I", ep + path],
                       input=('user = "%s:%s"\n' % (kid, sec)).encode(), capture_output=True)
    if r.returncode:
        return 0, {}
    lines = r.stdout.decode("latin-1").splitlines()
    status = 0
    if lines and lines[0].startswith("HTTP/"):
        parts = lines[0].split()
        status = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
    hdrs = {}
    for l in lines[1:]:
        if ":" in l:
            k, v = l.split(":", 1)
            hdrs[k.strip().lower()] = v.strip()
    return status, hdrs


def alarm_record(hdrs):
    """#841: (state, at) from a snapshot's alarm record, or None for a snapshot from before #841 (no record)."""
    st = hdrs.get("x-amz-meta-alarmstate")
    return None if st is None else (st, hdrs.get("x-amz-meta-alarmat", ""))


def bucket_listing(bucket):
    """Every key of the bucket with its ETag and size, over EVERY page (#525). R2 answers at most
    1000 keys a page; one page made a change past key 1000 invisible, so isolation.sh's diff read
    such a bucket "unchanged". A failed page, a page that cannot be read, or a truncated page with
    no continuation token is an error, never a short listing: diff refuses an unreadable part."""
    items, token, pages = [], None, 0
    while True:
        q = "list-type=2" + ("&continuation-token=" + urllib.parse.quote(token, safe="") if token else "")
        st, b = s3("GET", "/%s?%s" % (bucket, q))
        pages += 1
        if st != 200:
            return {"error": "list HTTP %s on page %d" % (st, pages)}
        try:
            root = ET.fromstring(b)
        except ET.ParseError:
            return {"error": "list page %d is not XML" % pages}
        truncated, token = False, None
        for c in root:
            tag = c.tag.rsplit("}", 1)[-1]
            if tag == "Contents":
                get = lambda t: next((x.text for x in c if x.tag.rsplit("}", 1)[-1] == t), None)
                items.append([get("Key"), get("ETag"), get("Size")])
            elif tag == "IsTruncated":
                truncated = (c.text or "").strip().lower() == "true"
            elif tag == "NextContinuationToken":
                token = c.text
        if not truncated:
            return {"objects": sorted(items)}
        if not token:
            return {"error": "list page %d is truncated but gives no continuation token" % pages}
        if pages >= 10000:
            return {"error": "list did not end after %d pages" % pages}


def prefix_listing(bucket, prefix):
    """Every key under <prefix> with its size and LastModified (epoch s), over every page, like
    bucket_listing (#525). Any unreadable or inconsistent page is an error, never a short list."""
    items, token, pages = [], None, 0
    while True:
        q = "list-type=2&prefix=" + urllib.parse.quote(prefix, safe="") + ("&continuation-token=" + urllib.parse.quote(token, safe="") if token else "")
        st, b = s3("GET", "/%s?%s" % (bucket, q))
        pages += 1
        if st != 200:
            return {"error": "list HTTP %s on page %d" % (st, pages)}
        try:
            root = ET.fromstring(b)
        except ET.ParseError:
            return {"error": "list page %d is not XML" % pages}
        truncated, token = False, None
        for c in root:
            tag = c.tag.rsplit("}", 1)[-1]
            if tag == "Contents":
                get = lambda t: next((x.text for x in c if x.tag.rsplit("}", 1)[-1] == t), None)
                try:
                    lm = calendar.timegm(time.strptime((get("LastModified") or "")[:19], "%Y-%m-%dT%H:%M:%S"))
                    size = int(get("Size"))
                except (ValueError, TypeError):
                    return {"error": "list page %d has a key without a readable size or LastModified" % pages}
                items.append({"key": get("Key"), "size": size, "modified": lm})
            elif tag == "IsTruncated":
                truncated = (c.text or "").strip().lower() == "true"
            elif tag == "NextContinuationToken":
                token = c.text
        if not truncated:
            return {"objects": items}
        if not token:
            return {"error": "list page %d is truncated but gives no continuation token" % pages}
        if pages >= 10000:
            return {"error": "list did not end after %d pages" % pages}


AUTO_PREFIX = "_snapshots/auto/"


def fresh_sites(args):
    """The sites to check: the arguments, else FRESH_SITES (spaces or commas), else the inventory
    file deploy/wfp/snapshot-sites (one name a line; # starts a comment)."""
    if args:
        return list(args)
    if ENV.get("FRESH_SITES", "").strip():
        return [x for x in re.split(r"[\s,]+", ENV["FRESH_SITES"]) if x]
    f = ENV.get("FRESH_SITES_FILE") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "snapshot-sites")
    out = []
    for line in open(f):
        line = line.split("#", 1)[0].strip()
        if line:
            out.append(line)
    return out


def fresh(args):
    """#533: the freshness check of the scheduled snapshots. It reads each site's BUCKET (never the
    dispatcher's log), so a cron that stopped, or a run that said ok and stored nothing, goes red.
    Per site, RED when:
      - the bucket listing of _snapshots/auto/ cannot be read (unreadable is never fresh);
      - there is no .ndjson.gz snapshot;
      - the newest is older than FRESH_MAX_AGE_H hours (26);
      - there IS a previous one and the newest is under FRESH_MIN_RATIO (0.5) of its size (a cut
        dump). The FIRST snapshot of a site has nothing to compare against, so this rule does not
        apply to it; the age and presence rules apply from the first day;
      - #841: the newest snapshot's alarm record says the cron alarm was MISSING (none) or long past
        (stale) when the snapshot came, so cron was dead until the snapshot's re-arm; or there was no
        alarm even after it. A snapshot from before #841 has no record: said, not red. The record
        cannot be read: red (unreadable is never fresh).
    Exit 0 all fresh, 1 any red, 2 a bad site name. No site to check is said, and exits 0."""
    sites = fresh_sites(args)
    if not sites:
        print("fresh: NO SITES LISTED (deploy/wfp/snapshot-sites is empty): nothing was checked")
        return 0
    for x in sites:
        if not re.fullmatch(r"[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?", x):
            print("fresh: %r is not a site name" % x)
            return 2
    max_h = float(ENV.get("FRESH_MAX_AGE_H") or 26)
    ratio = float(ENV.get("FRESH_MIN_RATIO") or 0.5)
    now = float(ENV.get("FRESH_NOW") or time.time())
    red = 0
    for s in sites:
        b = "wp-wfp-%s-media" % s
        lst = prefix_listing(b, AUTO_PREFIX)
        if "error" in lst:
            print("RED %s: %s: cannot read the snapshots (%s)" % (s, b, lst["error"])); red += 1; continue
        objs = sorted((o for o in lst["objects"] if (o["key"] or "").startswith(AUTO_PREFIX) and o["key"].endswith(".ndjson.gz")), key=lambda o: o["key"])
        if not objs:
            print("RED %s: no snapshot under %s/%s" % (s, b, AUTO_PREFIX)); red += 1; continue
        n = objs[-1]
        age_h = (now - n["modified"]) / 3600.0
        if age_h > max_h:
            print("RED %s: the newest snapshot %s is %.1f h old (over %g h)" % (s, n["key"], age_h, max_h)); red += 1; continue
        if len(objs) >= 2 and n["size"] < ratio * objs[-2]["size"]:
            print("RED %s: the newest snapshot %s is %d bytes, under %g of the previous one (%d bytes, %s)" % (s, n["key"], n["size"], ratio, objs[-2]["size"], objs[-2]["key"])); red += 1; continue
        hc, hdrs = s3_head("/%s/%s" % (b, n["key"]))
        if hc != 200:
            print("RED %s: cannot read the alarm record of %s (HEAD %s)" % (s, n["key"], hc)); red += 1; continue
        rec = alarm_record(hdrs)
        if rec is not None and rec[0] in ("none", "stale"):
            print("RED %s: the cron alarm was %s when %s was taken: cron was stopped until the snapshot re-armed it (#841)" % (s, rec[0], n["key"])); red += 1; continue
        if rec is not None and rec[1] in ("", "none"):
            print("RED %s: no cron alarm after %s re-armed it (#841)" % (s, n["key"])); red += 1; continue
        alarm_note = " (no alarm record: a build from before #841)" if rec is None else ", alarm ok"
        print("OK %s: %s, %d bytes, %.1f h old%s%s" % (s, n["key"], n["size"], age_h, "" if len(objs) >= 2 else " (the first snapshot: no size comparison)", alarm_note))
    print("fresh: %d of %d site(s) red" % (red, len(sites)))
    return 1 if red else 0


def script_record(item):
    if not isinstance(item, dict):
        return None
    sc = item.get("script") if isinstance(item.get("script"), dict) else {}
    rec = {k: (item.get(k) or sc.get(k)) for k in ("etag", "modified_on", "id")}
    return rec


def take(out, sites):
    snap = {"utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "sites": {}}
    st, acct = api_json("/workers/scripts")
    acct_items = {x.get("id"): x for x in (acct or {}).get("result") or [] if isinstance(x, dict)} if st == 200 else None
    st, nsl = api_json("/workers/dispatch/namespaces/%s/scripts?per_page=1000" % ENV["NAMESPACE"])
    ns_items = {}
    if st == 200 and isinstance((nsl or {}).get("result"), list):
        for x in nsl["result"]:
            r = script_record(x)
            if r and r.get("id"):
                ns_items[r["id"]] = r
    else:
        ns_items = None
    for s in sites:
        rec = {}
        d = "wp-" + s
        if acct_items is None:
            rec["dispatcher"] = {"error": "script list unreadable"}
        elif d in acct_items:
            rec["dispatcher"] = {"etag": acct_items[d].get("etag"), "modified_on": acct_items[d].get("modified_on")}
        else:
            rec["dispatcher"] = {"error": "absent"}
        u = "site-" + s
        if ns_items is None:
            rec["user_script"] = {"error": "namespace list unreadable"}
        elif u in ns_items:
            r = ns_items[u]
            rec["user_script"] = {"etag": r.get("etag"), "modified_on": r.get("modified_on")}
            if not r.get("etag") and not r.get("modified_on"):
                rec["user_script"]["error"] = "no hash and no modified_on in the namespace list: nothing to compare"
        else:
            rec["user_script"] = {"error": "absent"}
        host = "%s.%s.workers.dev" % (d, ENV["SUB"])
        stc, b = api("/storage/kv/namespaces/%s/values/%s" % (ENV["KV_ID"], host))
        rec["entry"] = b.decode("utf-8", "replace") if stc == 200 else {"error": "HTTP %s" % stc}
        rec["bucket"] = bucket_listing("wp-wfp-%s-media" % s)
        site_url = ENV["WFP_SITE_URL"].format(name=d) if ENV.get("WFP_SITE_URL") else "https://" + host
        stc, b = http("%s/?nocache=%d" % (site_url, random.randrange(10 ** 9)), follow_redirects=True)
        m = re.search(rb"<title>([^<]*)</title>", b)
        rec["title"] = m.group(1).decode("utf-8", "replace") if (stc == 200 and m) else {"error": "HTTP %s, title %s" % (stc, "found" if m else "none")}
        snap["sites"][s] = rec
    json.dump(snap, open(out, "w"), indent=1)
    print(json.dumps(snap, indent=1))


def has_error(v):
    if isinstance(v, dict):
        return "error" in v or any(has_error(x) for x in v.values())
    return False


def diff(a_path, b_path):
    a, b = json.load(open(a_path)), json.load(open(b_path))
    bad = []
    for s in a["sites"]:
        if s not in b["sites"]:
            bad.append("%s: not in the second snapshot" % s)
            continue
        for part in ("dispatcher", "user_script", "entry", "bucket", "title"):
            va, vb = a["sites"][s].get(part), b["sites"][s].get(part)
            if has_error(va) or has_error(vb):
                bad.append("%s %s: cannot compare (%s / %s)" % (s, part, va, vb))
            elif va != vb:
                bad.append("%s %s CHANGED: %s -> %s" % (s, part, json.dumps(va)[:200], json.dumps(vb)[:200]))
            else:
                print("unchanged %s %s" % (s, part))
    for x in bad:
        print("FAIL " + x)
    print("%d difference(s) or unreadable part(s)" % len(bad))
    return 1 if bad else 0


def _dbexport(origin, token):
    st, b = http(origin + "/_dbexport", headers={"x-spike-token": token})
    rows = sum(1 for line in b.splitlines() if line.strip())
    return st, b, rows


def dump_check(body):
    """(rows, None) when `body` is a whole dump, else (None, why). A whole dump (runtime/index/db-bridge.mjs
    dumpTo): every line is a JSON object with SQL, there is no error line, and the last line is
    {"end":true,"rows":N} with N the number of INSERT lines. `why` is a fixed text with line numbers and
    counts only, never a line: dump lines hold password hashes and addresses (#4861)."""
    rows, end, last = 0, None, 0
    for n, line in enumerate(body.split(b"\n"), 1):
        if not line.strip():
            continue
        if end is not None:
            return None, "line %d is an end line before the last line" % last
        last = n
        try:
            o = json.loads(line)
        except (ValueError, RecursionError):
            o = None
        if not isinstance(o, dict):
            return None, "line %d is not a JSON object" % n
        if "error" in o:
            return None, "line %d is an error line" % n
        if "end" in o:
            if o["end"] is not True:
                return None, "line %d is an end line that does not say true" % n
            end = o
        elif not isinstance(o.get("sql"), str):
            return None, "line %d has no SQL" % n
        elif o["sql"].startswith("INSERT INTO "):
            rows += 1
    if end is None:
        return None, "no end line: the last line is line %d" % last
    said = end.get("rows")
    if type(said) is not int:
        return None, "the end line (line %d) has no row count" % last
    if said != rows:
        return None, "the end line (line %d) says %d rows, the dump has %d INSERT lines" % (last, said, rows)
    return rows, None


def dbsnapshot(origin, token, bucket, key):
    """GET the object's SQLite export, check that it is whole (dump_check), PUT it to R2 under
    _snapshots/, and read it back (size and rows). Prints JSON; nonzero on any
    failure, so a rollback is never trusted to a snapshot that did not store."""
    st, body, lines = _dbexport(origin, token)
    if st != 200 or lines == 0:
        print(json.dumps({"ok": False, "stage": "export", "status": st, "rows": lines})); return 1
    # The export reports a failure part way in its last line, not in the status (#4861).
    rows, why = dump_check(body)
    if why:
        print(json.dumps({"ok": False, "stage": "check", "error": why})); return 1
    full = "_snapshots/" + key
    pst, _ = s3("PUT", "/%s/%s" % (bucket, full), body)
    if pst not in (200, 201):
        print(json.dumps({"ok": False, "stage": "put", "status": pst})); return 1
    # Read it back: the stored object must have the bytes we sent (condition c).
    gst, gb = s3("GET", "/%s/%s" % (bucket, full))
    grows = sum(1 for line in gb.splitlines() if line.strip())
    if gst != 200 or len(gb) != len(body) or grows != lines:
        out = {"ok": False, "stage": "readback", "status": gst, "want_bytes": len(body), "got_bytes": len(gb), "want_rows": lines, "got_rows": grows}
        if gst == 0:
            out["next"] = "the read from R2 failed, which says nothing about the stored object: run it again"
        print(json.dumps(out)); return 1
    print(json.dumps({"ok": True, "key": full, "bytes": len(body), "rows": rows}))
    return 0


# The site refuses a request body over MAX_BODY_BYTES (2 MiB by default) with 413, so a
# store-sized snapshot (3.4 MB measured, #287) cannot go in one request. Parts stay under this.
PART_BYTES = int(ENV.get("DBIMPORT_PART_BYTES") or 1536 * 1024)


def unique_first(body):
    """The bytes to import: in a dump made before #5135, the UNIQUE indexes after the rows move to
    after the last CREATE TABLE, because a child row whose foreign key points at one is refused
    without it. The stored object is not changed. `body` has passed dump_check."""
    lines = body.splitlines(keepends=True)
    first_row, last_table, late = None, -1, []
    for i, line in enumerate(lines):
        if not line.strip():
            continue
        sql = str(json.loads(line).get("sql") or "")
        if re.match(r"CREATE\s+TABLE\b", sql, re.I):
            last_table = i
        elif first_row is None and re.match(r"INSERT\s+INTO\b", sql, re.I):
            first_row = i
        elif first_row is not None and re.match(r"CREATE\s+UNIQUE\s+INDEX\b", sql, re.I):
            late.append(i)
    if not late or last_table < 0 or last_table >= first_row:
        return body  # nothing to move, no table to put it after, or not the order of a dump
    moved = set(late)
    return b"".join(lines[:last_table + 1] + [lines[i] for i in late]
                    + [line for i, line in enumerate(lines) if i > last_table and i not in moved])


def parts_of(body, limit=PART_BYTES):
    """Split NDJSON into parts of whole lines, each at most `limit` bytes. Raises ValueError on a
    single line over the limit: it could never be sent, and a partial restore must not start."""
    out, cur, size = [], [], 0
    for line in body.splitlines(keepends=True):
        if not line.strip():
            continue
        if not line.endswith(b"\n"):
            line += b"\n"
        if len(line) > limit:
            raise ValueError("one statement is %d bytes, over the %d byte part limit" % (len(line), limit))
        if cur and size + len(line) > limit:
            out.append(b"".join(cur)); cur, size = [], 0
        cur.append(line); size += len(line)
    if cur:
        out.append(b"".join(cur))
    return out


# A transient answer from the site or the edge (#515): the part is tried again, or the restore is
# started again from part 0. 0 is no answer at all (a connection error). Anything else (a 400 with
# "ok": false, a 413) is the dump or the site saying no, and stops the attempt at once.
TRANSIENT = (0, 429, 502, 503, 504)
INSERT_TABLE_RE = re.compile(r'^INSERT INTO\s+("(?:[^"]|"")+"|`[^`]+`|[A-Za-z0-9_]+)')


def _delays(name, default):
    try:
        return [max(0.0, float(x)) for x in (ENV.get(name) or default).split(",") if x.strip()]
    except ValueError:
        return [float(x) for x in default.split(",")]


def part_inserts(part):
    """{table: rows} for the INSERT lines of one part (dumpTo writes one row per INSERT). The request-frame
    tables are left out: the site does not load them (#4984)."""
    out = {}
    for line in part.splitlines():
        try:
            o = json.loads(line)
        except ValueError:
            continue
        m = INSERT_TABLE_RE.match(str(o.get("sql") or "")) if isinstance(o, dict) else None
        if m:
            t = m.group(1)
            if t[0] in '"`':
                t = t[1:-1].replace('""', '"')
            if engine_tables.skipped(t):
                continue
            out[t] = out.get(t, 0) + 1
    return out


def _dbcounts(origin, token):
    """The site's per-table row counts (/_dbcounts, bounded), or None when it cannot say."""
    st, b = http(origin + "/_dbcounts", headers={"x-spike-token": token})
    if st != 200:
        return None
    try:
        rows = json.loads(b).get("rows")
    except (ValueError, AttributeError):
        return None
    return rows if isinstance(rows, dict) else None


def _post_part(origin, token, i, part):
    q = "replace=1" if i == 0 else "append=1"
    st, rb = http(origin + "/_dbimport?" + q, method="POST", data=part, headers={"x-spike-token": token, "content-type": "application/x-ndjson"})
    return st, rb, st == 200 and _part_ok(rb)


def _answer(rb):
    try:
        j = json.loads(rb)
    except ValueError:
        return None
    return j if isinstance(j, dict) else None


def _part_ok(rb):
    """The answer of one part. The last one carries row counts by table name (#4984), so a table
    named "error" must not read as a failure: the answer is parsed."""
    j = _answer(rb)
    if j is None:
        return b'"ok": false' not in rb and b'"error"' not in rb
    return j.get("ok") is not False and "error" not in j


def _restore_once(origin, token, parts, before, after, log, last=None):
    """One pass from part 0. Returns None when every part is in, else a dict naming the failure.
    A part that fails with a TRANSIENT status is tried again after each of DBIMPORT_RETRY_DELAYS
    (default 2,5,10 s). Before a part other than 0 is sent again, /_dbcounts says whether the
    failed try was applied: each part is one transaction in the site, so its tables hold either
    the counts expected before it or the counts expected after it. Applied: go on, do not send
    it twice (a table with no primary key would get its rows twice). Not applied: send it again.
    Neither, or no /_dbcounts: the attempt stops, and the caller starts over from part 0."""
    delays = _delays("DBIMPORT_RETRY_DELAYS", "2,5,10")
    for i, part in enumerate(parts):
        tries = 0
        while True:
            st, rb, ok = _post_part(origin, token, i, part)
            tries += 1
            if ok:
                if last is not None and i == len(parts) - 1:
                    rows = (_answer(rb) or {}).get("rows")
                    if isinstance(rows, dict):
                        last.update(rows)
                break
            fail = {"part": i, "parts": len(parts), "status": st, "tries": tries, "body": rb[:160].decode("utf-8", "replace")}
            if st not in TRANSIENT or tries > len(delays):
                return fail
            log("part %d of %d answered %s (try %d); trying again in %g s" % (i, len(parts), st, tries, delays[tries - 1]))
            time.sleep(delays[tries - 1])
            if i == 0:
                continue  # replace=1 drops every table first: sending it again is safe
            tabs = part_inserts(part)
            c = _dbcounts(origin, token)
            if c is None or not tabs:
                fail["why"] = "cannot tell whether the failed part was applied (/_dbcounts: %s)" % ("no answer" if c is None else "the part has no rows that are counted")
                return fail
            # A table with no rows before this part has no key in before[i]: the site counts it 0
            # (part 0 made it, empty). Missing a 0 here read "neither" on pf512, 2026-11-14, for a
            # part that starts a table, and the pass started over for no reason (#517 follow-up).
            live = {t: c.get(t) for t in tabs}
            want_after = {t: after[i].get(t, 0) for t in tabs}
            want_before = {t: before[i].get(t, 0) for t in tabs}
            if live == want_after:
                log("part %d was applied before the %s answer (/_dbcounts): not sent again" % (i, st))
                break
            if live != want_before:
                fail["why"] = "the part's tables hold neither the counts before it nor after it"
                # Every table of the part (up to 5): tables can disagree among themselves.
                fail["tables"] = [[t, live[t], want_before[t], want_after[t]] for t in sorted(tabs)][:5]
                log("part %d: /_dbcounts holds neither the counts before nor after it: %s" % (
                    i, "; ".join("%s live %s, before %s, after %s" % tuple(x) for x in fail["tables"])))
                return fail
            log("part %d was not applied (/_dbcounts): sending it again" % i)
    return None


NOT_SENT = 4  # dbrestore: it stopped before part 0, so the database is as it was. `site` reads this code (#4861).
NO_SUCH_SNAPSHOT = 5  # the same, and running it again cannot help: there is no object, or it is empty
RESTORE_GONE_NEXT = ("nothing was sent, so the site database was not changed. There is no such key: check the name against the _snapshots/ "
                     "listing.")
RESTORE_GET_NEXT = ("nothing was sent, so the site database was not changed. Run the same key again: the read from R2 failed, which says nothing "
                    "about the snapshot.")
RESTORE_REFUSED_NEXT = ("nothing was sent, so the site database was not changed. First run the same key again: a download can be cut. "
                        "If it is refused again, restore an older _snapshots/auto/ key, or use Cloudflare "
                        "point-in-time recovery. A site update rollback can still deploy the old code, on the data as it is now.")


def counts_after(origin, token, want, log, read=None):
    """Compares /_dbcounts with the dump after the last part: "same", "differ" or "not-checked". Only a
    warning: a live site writes again as soon as the last part is in, and a new pass would drop those writes."""
    try:
        c = read or _dbcounts(origin, token)  # #4984: the counts of the last part, when it gave them
        bad = None if c is None else sum(1 for t, n in want.items() if c.get(t, 0) != n)
    except Exception:  # every part is in: no error here may change the result (#4861)
        bad = None
    if bad is None:
        log("the row counts after the restore could not be read: not checked")
        return "not-checked"
    if not bad:
        return "same"
    log("warning: %d of %d table(s) with rows differ from the dump after the restore (a live site writes again after the last part)" % (bad, len(want)))
    return "differ"


def rounded_tables(body):
    """The tables of a dump made before #5084 whose rows hold a whole number beyond 2^53 - 1: JavaScript may have
    rounded it, and the dump cannot say. A new dump is marked ints "exact". `body` has passed dump_check."""
    lines = [line for line in body.split(b"\n") if line.strip()]
    if json.loads(lines[-1]).get("ints") == "exact":
        return []
    found = set()
    for line in lines:
        o = json.loads(line)
        m = INSERT_TABLE_RE.match(str(o.get("sql") or ""))
        params = o.get("params")
        if m and isinstance(params, list) and any(type(v) is int and abs(v) > 2 ** 53 - 1 for v in params):
            t = m.group(1)
            if t[0] in '"`':
                t = t[1:-1].replace('""', '"')
            if not engine_tables.skipped(t):
                found.add(t)
    return sorted(found)


def _restore_load(bucket, key):
    """Everything before part 0: (body, parts), or the refusal to print. Nothing is sent from here."""
    full = key if key.startswith("_snapshots/") else "_snapshots/" + key
    gst, body = s3("GET", "/%s/%s" % (bucket, full))
    if gst == 404:
        return {"ok": False, "stage": "get", "status": gst, "next": RESTORE_GONE_NEXT}
    if gst == 200 and not body.strip():
        return {"ok": False, "stage": "get", "status": gst, "next": RESTORE_REFUSED_NEXT}
    if gst != 200:
        return {"ok": False, "stage": "get", "status": gst, "next": RESTORE_GET_NEXT if gst in (0, 429) or gst >= 500 else
                "nothing was sent, so the site database was not changed. R2 refused the read: check the key and the Cloudflare token."}
    # A scheduled snapshot (#533, _snapshots/auto/*.ndjson.gz) is gzipped; a hand-taken one is not.
    if body[:2] == b"\x1f\x8b":
        try:
            body = gzip.decompress(body)
        except (OSError, EOFError, zlib.error) as e:
            return {"ok": False, "stage": "gunzip", "error": str(e)[:200], "next": RESTORE_REFUSED_NEXT}
    # Before part 0, which drops every table: a dump that is not whole is never sent (#4861).
    _, why = dump_check(body)
    if why:
        return {"ok": False, "stage": "check", "error": why, "next": RESTORE_REFUSED_NEXT}
    for t in rounded_tables(body):
        print("dbrestore: warning: table %s: this backup is older than the exact integer format, and a whole number "
              "above 2^53 in it may be rounded. Check the table after the restore." % json.dumps(t), file=sys.stderr)
    try:
        return body, parts_of(unique_first(body))
    except ValueError as e:
        return {"ok": False, "stage": "split", "error": str(e)}


def dbrestore(origin, token, bucket, key):
    """GET the snapshot from R2 and POST it to /_dbimport in parts: replace=1 for the first,
    append=1 for the rest (#287), the way deploy/import/sqlimport.py sends a dump.

    #515: a part that fails with a transient status (429, 502, 503, 504, no answer) is tried
    again (_restore_once). If the pass still fails, the WHOLE restore starts again from part 0,
    up to DBRESTORE_ATTEMPTS (3) passes, DBRESTORE_RESTART_S (10) s apart: replace=1 on part 0
    drops every table, so a full restart is safe. Only then does it fail. A failed restore leaves
    the parts before the failed one: the database is PARTIAL until a restore runs through (exit 1).
    A stop before part 0 sends nothing and ends with NOT_SENT, or NO_SUCH_SNAPSHOT (#4861)."""
    try:
        ready = _restore_load(bucket, key)
    except (Exception, SystemExit) as e:  # SystemExit: s3_creds could not read the token id
        ready = {"ok": False, "stage": "get", "error": str(e)[:200] if isinstance(e, SystemExit) else type(e).__name__, "next": RESTORE_GET_NEXT}
    if isinstance(ready, dict):
        print(json.dumps(ready))
        gone = ready["stage"] == "get" and ready.get("status") in (200, 404)
        return NO_SUCH_SNAPSHOT if gone else NOT_SENT
    body, parts = ready
    # The counts each part's tables hold before it and after it, from an empty database.
    before, after, run = [], [], {}
    for part in parts:
        before.append(dict(run))
        for t, n in part_inserts(part).items():
            run[t] = run.get(t, 0) + n
        after.append(dict(run))
    log = lambda m: print("dbrestore: " + m, file=sys.stderr)
    attempts = max(1, int(ENV.get("DBRESTORE_ATTEMPTS") or 3))
    fail = None
    for a in range(1, attempts + 1):
        last = {}
        fail = _restore_once(origin, token, parts, before, after, log, last)
        if fail is None:
            counts = counts_after(origin, token, run, log, last)
            print(json.dumps({"ok": True, "stage": "import", "parts": len(parts), "bytes": len(body), "attempts": a, "counts": counts}))
            return 0
        if fail["status"] not in TRANSIENT and "why" not in fail:
            attempts = a  # the dump or the site said no: a new pass would get the same answer
            break
        if a < attempts:
            wait = float(ENV.get("DBRESTORE_RESTART_S") or 10)
            log("pass %d of %d failed at part %s (%s%s): starting again from part 0 in %g s" % (
                a, attempts, fail["part"], fail["status"], ("; " + fail["why"]) if fail.get("why") else "", wait))
            time.sleep(wait)
    print(json.dumps(dict({"ok": False, "stage": "import", "attempts": attempts}, **fail)))
    return 1


def seed(sites):
    for s in sites:
        # A DISTINCT key per site under a prefix the Worker never serves
        # (_snapshots/, not uploads/): so one site listing its own bucket can
        # never be mistaken for seeing another site's object (issue #35).
        st, _ = s3("PUT", "/wp-wfp-%s-media/_snapshots/seed-%s.txt" % (s, s), ("seed of site %s, %s\n" % (s, time.time())).encode())
        print("seed %s: HTTP %s" % (s, st))
        if st != 200:
            raise SystemExit(1)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "take":
        take(sys.argv[2], sys.argv[3:])
    elif cmd == "diff":
        sys.exit(diff(sys.argv[2], sys.argv[3]))
    elif cmd == "seed":
        seed(sys.argv[2:])
    elif cmd in ("dbsnapshot", "dbrestore"):
        if len(sys.argv) != 5:
            sys.exit(f"usage: snapshot.py {cmd} ORIGIN BUCKET KEY (set SPIKE_TOKEN)")
        token = os.environ.get("SPIKE_TOKEN")
        if not token:
            sys.exit("SPIKE_TOKEN is required")
        action = dbsnapshot if cmd == "dbsnapshot" else dbrestore
        sys.exit(action(sys.argv[2], token, sys.argv[3], sys.argv[4]))
    elif cmd == "fresh":
        sys.exit(fresh(sys.argv[2:]))
    else:
        sys.exit(__doc__)
