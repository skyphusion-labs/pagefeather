#!/usr/bin/env python3
"""The preflight's curl. It answers from this file and the repo under test; it never opens a socket (#2546).

It models only what box-job.sh asks of the network, so a job that asks for anything else is a FAILED check, not a
quiet success: an unmodelled host is written to $PF_PREFLIGHT_NETLOG and the preflight reports it.

State it reads (all set by tests/conformance/preflight.py):
  PF_PREFLIGHT_ROOT       the job root; the fake only writes -o files under it
  PF_PREFLIGHT_TOKEN_TTL  seconds the fake token is valid (what the broker would mint)
  PF_PREFLIGHT_FIXTURES   a file with one object per line, <bucket>/<key>: the R2 objects that exist
  PF_PREFLIGHT_PRODUCTS   the product count the fake Store API answers
  PF_PREFLIGHT_NETLOG     where an unmodelled call, or a credential that is not a preflight fake, is recorded
Fake sites live under $PF_PREFLIGHT_ROOT/fake-state/<site> (made by the fake deploy scripts)."""
import datetime, json, os, re, sys, urllib.parse, gzip

ROOT = os.environ.get("PF_PREFLIGHT_ROOT", "")
NETLOG = os.environ.get("PF_PREFLIGHT_NETLOG", "")
VALUE_SHORT = set("oKmAXHdwDu")
VALUE_LONG = {"--retry", "--retry-delay", "--connect-timeout", "--max-time", "--aws-sigv4", "--data", "--data-binary",
              "--header", "--output", "--config", "--write-out", "--dump-header", "--user", "--user-agent", "--request",
              "--max-redirs", "--retry-max-time"}


def netlog(msg):
    if NETLOG:
        with open(NETLOG, "a") as f:
            f.write(msg + "\n")


def parse(argv):
    o = {"urls": [], "headers": [], "out": None, "write": None, "head": False, "dump": None, "method": None, "config": None, "data": None}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a.startswith("--"):
            if a in VALUE_LONG:
                v = argv[i + 1] if i + 1 < len(argv) else ""
                i += 1
                short = {"--output": "o", "--write-out": "w", "--config": "K", "--dump-header": "D", "--request": "X", "--header": "H"}.get(a)
                if short:
                    apply(o, short, v)
            i += 1
            continue
        if a.startswith("-") and len(a) > 1:
            j = 1
            while j < len(a):
                c = a[j]
                if c in VALUE_SHORT:
                    v = a[j + 1:] if j + 1 < len(a) else (argv[i + 1] if i + 1 < len(argv) else "")
                    if j + 1 >= len(a):
                        i += 1
                    apply(o, c, v)
                    break
                if c == "I":
                    o["head"] = True
                j += 1
            i += 1
            continue
        o["urls"].append(a)
        i += 1
    if o["config"]:
        src = sys.stdin.read() if o["config"] == "-" else open(o["config"]).read()
        for line in src.splitlines():
            m = re.match(r'\s*(url|header)\s*=\s*"(.*)"\s*$', line)
            if m:
                (o["urls"] if m.group(1) == "url" else o["headers"]).append(m.group(2))
    return o


def apply(o, c, v):
    if c == "o":
        o["out"] = v
    elif c == "w":
        o["write"] = v
    elif c == "K":
        o["config"] = v
    elif c == "H":
        o["headers"].append(v)
    elif c == "X":
        o["method"] = v
    elif c == "D":
        o["dump"] = v
    elif c == "d":
        o["data"] = v


def reply(o, code, body=b"", headers=None):
    """Writes like curl would: -o file (only under the job root), -D headers, body to stdout, -w the status."""
    head = "HTTP/1.1 %d\r\n%s\r\n" % (code, "".join("%s: %s\r\n" % kv for kv in (headers or {}).items()))
    if o["out"] and o["out"] != "/dev/null":
        p = os.path.abspath(o["out"])
        fresh = os.path.basename(p).startswith("tmp.") and os.path.isfile(p) and os.path.getsize(p) == 0   # a file mktemp just made (macOS ignores TMPDIR for a bare mktemp)
        if ROOT and (p.startswith(os.path.abspath(ROOT) + os.sep) or fresh):
            with open(p, "wb") as f:
                f.write(body)
    elif not o["out"] and not o["head"]:
        sys.stdout.buffer.write(body)
    if o["dump"] == "-" or (o["head"] and not o["out"]):
        sys.stdout.write(head)
    if o["write"]:
        sys.stdout.write(o["write"].replace("\\n", "\n").replace("%{http_code}", "%03d" % code))   # curl reads \n in a -w format as a newline
    sys.stdout.flush()


def bearer(o):
    for h in o["headers"]:
        m = re.match(r"(?i)authorization:\s*bearer\s+(\S+)", h)
        if m:
            return m.group(1)
    return None


def main():
    o = parse(sys.argv[1:])
    if not o["urls"]:
        sys.exit(2)
    url = o["urls"][-1]
    u = urllib.parse.urlsplit(url)
    host, path = u.hostname or "", urllib.parse.unquote(u.path)
    fail_on_http = any(a.startswith("-") and not a.startswith("--") and "f" in a for a in sys.argv[1:])

    def done(code, body=b"", headers=None):
        reply(o, code, body, headers)
        sys.exit(22 if (fail_on_http and code >= 400) else 0)

    if host == "api.cloudflare.com":
        tok = bearer(o)
        if not tok or not tok.startswith("pfpreflight-"):
            netlog("a credential that is not a preflight fake reached the fake Cloudflare API")
            done(401, b'{"success":false}')
        if path.endswith("/tokens/verify"):
            ttl = int(os.environ.get("PF_PREFLIGHT_TOKEN_TTL", "0") or 0)
            res = {"id": "0123456789abcdef0123456789abcdef", "status": "active"}
            if ttl > 0:
                res["expires_on"] = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=ttl)).strftime("%Y-%m-%dT%H:%M:%SZ")
            done(200, json.dumps({"success": True, "result": res}).encode())
        if path.endswith("/workers/subdomain"):
            done(200, b'{"success":true,"result":{"subdomain":"pfpreflight"}}')
        # mr1214 #2548: the box's own state bucket and shared stack (box-job.sh box_stack_make and box_stack_drop). State is a marker under the job root; every
        # create and delete is recorded in calls.log for the owned-names and box-stack checks.
        am = re.match(r"^/client/v4/accounts/[0-9a-f]+/(.*)$", path)
        ap = am.group(1) if am else ""
        method = o["method"] or "GET"
        stk = os.path.join(ROOT, "fake-stack")
        os.makedirs(stk, exist_ok=True)
        bm = re.match(r"^r2/buckets/([a-z0-9-]+)$", ap)
        if ap == "r2/buckets" and method == "POST":
            name = json.loads(o["data"] or "{}").get("name", "")
            if not name or os.path.exists(os.path.join(stk, "bucket-" + name)):
                done(409, b'{"success":false}')
            open(os.path.join(stk, "bucket-" + name), "w").close()
            with open(os.path.join(ROOT, "calls.log"), "a") as f:
                f.write("create r2-bucket %s\n" % name)
            done(200, b'{"success":true}')
        if bm and method == "GET":
            here = os.path.exists(os.path.join(stk, "bucket-" + bm.group(1)))
            done(200 if here else 404, b'{"success":true}' if here else b'{"success":false}')
        if bm and method == "DELETE":
            if os.path.exists(os.path.join(stk, "bucket-" + bm.group(1))):
                os.remove(os.path.join(stk, "bucket-" + bm.group(1)))
                with open(os.path.join(ROOT, "calls.log"), "a") as f:
                    f.write("delete r2-bucket %s\n" % bm.group(1))
            done(200, b'{"success":true}')
        if method == "GET" and re.match(r"^(workers/dispatch/namespaces/[a-z0-9-]+|workers/scripts/[a-z0-9-]+|storage/kv/namespaces/[0-9a-f]+)$", ap):
            here = os.path.exists(os.path.join(stk, "shared"))
            done(200 if here else 404, b'{"success":true}' if here else b'{"success":false}')
        netlog("unmodelled Cloudflare API path: " + path)
        done(404, b"{}")
    if host == "deb.nodesource.com":   # the fake setup script writes the source file the real one writes (box-job.sh checks it), under the job's own NODESOURCE_SRC_DIR, never under /etc
        done(200, b'[ -z "$NODESOURCE_SRC_DIR" ] || { mkdir -p "$NODESOURCE_SRC_DIR" && : > "$NODESOURCE_SRC_DIR/nodesource.list"; }\n')
    if host == "releases.hashicorp.com":
        done(200, b"true\n")
    if host.endswith(".r2.cloudflarestorage.com"):
        bucket_key = path.lstrip("/")
        if o["head"] and "terraform.tfstate" in bucket_key:
            m = re.search(r"env:/([^/]+)/", bucket_key)
            ok = bool(m) and os.path.exists(os.path.join(ROOT, "fake-state", m.group(1)))
            done(200 if ok else 404)
        have = set()
        fx = os.environ.get("PF_PREFLIGHT_FIXTURES")
        if fx and os.path.exists(fx):
            have = {l.strip() for l in open(fx) if l.strip()}
        if (o["method"] or "GET") == "GET" and bucket_key in have:
            done(200, gzip.compress(b"-- preflight fake sample store --\n"))
        done(404, b"<Error><Code>NoSuchKey</Code></Error>")
    if host.endswith(".workers.dev"):
        site = host.split(".")[0]
        if site.startswith("wp-"):
            site = site[3:]
        state = os.path.join(ROOT, "fake-state", site)
        if not os.path.exists(state):
            done(404, b"no such fake site")
        if path == "/_sqlimport":
            db = ""
            try:
                db = open(os.path.join(ROOT, "fake-state", "db-" + site)).read().strip()
            except OSError:
                pass
            grants = ["GRANT USAGE ON *.* TO `u`@`%`",
                      "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES ON `%s`.* TO `u`@`%%`" % db]
            done(200, json.dumps({"grants": grants, "database": db}).encode())
        if path == "/_admin-password":
            done(200, b'{"ok":true}')
        if "rest_route" in u.query:
            done(200, b"[]", {"x-wp-total": os.environ.get("PF_PREFLIGHT_PRODUCTS", "2609")})
        done(200, b"ok")
    netlog("unmodelled host: " + host)
    done(200, b"")


if __name__ == "__main__":
    main()
