#!/usr/bin/env python3
"""The upgrade rows of #2547: a site that an older release built, upgraded to the release under test (epic #2548).

    B=<site origin> ADMIN_PASSWORD=<admin> python3 -I tests/conformance/upgrade-check.py seed  <before.json>
    B=<site origin> ADMIN_PASSWORD=<admin> EXPECT_DB_VERSION=64486 EXPECT_DB_MODE=moved|same python3 -I tests/conformance/upgrade-check.py check <before.json> <after.json>
    B=<site origin> ADMIN_PASSWORD=<admin> EXPECT_DB_VERSION=64486 python3 -I tests/conformance/upgrade-check.py update

`seed` runs on the site the OLD release built. It logs in through the form, adds content over REST (posts, pages, users, media, and a
WooCommerce product; a site where WooCommerce does not answer FAILS), then READS BACK what it wrote: the counts of posts, pages, users and media (and products),
the `db_version` option, the status of the front page and of the product page. Everything goes to <before.json>.
`check` runs after the NEW release was deployed over that site. It logs in, loads wp-admin (a site whose `db_version` is behind the code
redirects to wp-admin/upgrade.php; the check follows it and runs step 1, as an administrator's first load does), then reads the same
things back and compares. It exits 1 and names each failed check:

  db-version-moved   (EXPECT_DB_MODE=moved, the old release builds an older WordPress) `db_version` after is not the one before: a check that
                     cannot see a change proves nothing, so a site that was ALREADY at the new version fails here
  db-version-same    (EXPECT_DB_MODE=same, both releases build the same WordPress) `db_version` after EQUALS the one before; a move fails
  db-version         `db_version` after equals EXPECT_DB_VERSION (the code's $wp_db_version). EXPECT_DB_VERSION and EXPECT_DB_MODE are both
                     required: with either missing the check refuses to run, so neither expectation can pass by default
  counts-equal       the post, page, user and media counts (and the product count) after equal the counts before
  front-page         GET / answers 200
  product-made       (seed) the product was made, status 201; WooCommerce missing FAILS, it is not a skip
  product-page       the product's permalink answers 200; a before file with no product FAILS

`db_version` is read from wp-admin/options.php (the All Settings page lists the option). If that page does not show it the check
FAILS as "could not measure"; it never guesses. WHAT THIS CANNOT SEE: it reads through the site, so a database that answers
wrongly to both reads reads green; it adds a few rows, not a real user's content; the product page is the permalink WooCommerce
reported, not a theme's shop. No password is printed or written: the files hold counts, ids, statuses and paths. Stdlib only."""
import base64, http.cookiejar, json, os, re, secrets, struct, sys, time, urllib.error, urllib.parse, urllib.request, zlib

B = os.environ.get("B", "").rstrip("/")
ADMIN_USER = os.environ.get("ADMIN_USER", "admin")
UA = {"User-Agent": "pagefeather-upgrade-check"}
N_POSTS, N_PAGES, N_USERS, N_MEDIA = 3, 2, 2, 2
COUNTS = (("posts", "/wp/v2/posts&status=any"), ("pages", "/wp/v2/pages&status=any"), ("users", "/wp/v2/users"), ("media", "/wp/v2/media"))
checks = {}


def say(msg):
    print(msg, flush=True)


def check(name, ok, detail="", status=None):
    checks[name] = {"ok": bool(ok), "detail": detail}
    if status is not None:   # #4937: the HTTP status (0 for no answer); the box job prints it in the stream
        checks[name]["status"] = status
    say("%s %s%s" % ("ok  " if ok else "FAIL", name, (": " + detail) if detail else ""))
    return bool(ok)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def jar():
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()), NoRedirect)


def req(o, path, data=None, headers=None, method=None, timeout=180):
    """(status, body, headers). A network failure is status 0, never a pass. Three tries on 0 and 5xx: the site may be warming up after a deploy."""
    url = path if path.startswith("http") else B + path
    for attempt in range(3):
        try:
            r = o.open(urllib.request.Request(url, data=data, headers=dict(UA, **(headers or {})), method=method), timeout=timeout)
            c, b, h = r.status, r.read(), r.headers
        except urllib.error.HTTPError as e:
            c, b, h = e.code, e.read(), e.headers
        except Exception as e:
            c, b, h = 0, repr(e).encode(), {}
        if c and c < 500 or attempt == 2:
            return c, b, h
        time.sleep(float(os.environ.get("UPGRADE_RETRY_S", "5")))


OTHER = "(other host)"


def _origin(url):
    """(scheme, hostname, port) of an http(s) URL, or None when it has userinfo, no host, or cannot be parsed. The port is the default of the scheme when absent."""
    try:
        u = urllib.parse.urlsplit(url)
        if u.scheme not in ("http", "https") or not u.hostname or u.username is not None or u.password is not None or "@" in u.netloc:
            return None
        return u.scheme, u.hostname.lower(), u.port or (443 if u.scheme == "https" else 80)
    except ValueError:
        return None


def _tokenish(word):
    """A word that may be a value: over 24 characters, or 12 or more with both a letter and a digit (a reset key, a nonce, a token). The rule of serial-flow.py (#3432)."""
    return len(word) > 24 or (len(word) >= 12 and re.search(r"[A-Za-z]", word) is not None and re.search(r"[0-9]", word) is not None)


def where(path):
    """A path for a log line: the rule of serial-flow.py redirect_where (pagefeather#3432). The path only (no query, no fragment, no userinfo), numeric ids as {id}, a segment that may be a value as {x}, plain characters or '/?', cut at 80."""
    if path == OTHER:
        return OTHER
    try:
        p = urllib.parse.urlsplit(path).path or "/"
    except ValueError:
        return "/?"
    p = re.sub(r"/[0-9]+(?=/|$)", "/{id}", p)
    if not re.fullmatch(r"/[A-Za-z0-9._/{}-]*", p):
        return "/?"
    return "/".join("{x}" if _tokenish(seg) else seg for seg in p.split("/"))[:80]


def follow(o, path, limit=6):
    """GET with redirects followed by hand (the opener never follows): (final status, final path, body). A Location is the site's choice: it is requested only when its scheme, host and port equal B's exactly and it has no userinfo; any other is not requested and the path reads OTHER."""
    mine = _origin(B)
    for _ in range(limit):
        c, b, h = req(o, path)
        loc = h.get("Location") if h else None
        if c in (301, 302, 303, 307, 308) and loc:
            full = urllib.parse.urljoin(B + "/", loc)
            if mine is None or _origin(full) != mine:
                return c, OTHER, b
            u = urllib.parse.urlsplit(full)
            path = (u.path or "/") + ("?" + u.query if u.query else "")
            continue
        return c, path, b
    return 0, path, b"too many redirects"


def login(pw, seen=None):
    """(opener, "") or (None, why). On a failure, a dict given as seen gets the HTTP status."""
    o = jar()
    req(o, "/wp-login.php")
    form = {"log": ADMIN_USER, "pwd": pw, "wp-submit": "Log In", "redirect_to": "/wp-admin/", "testcookie": "1"}
    c, b, h = req(o, "/wp-login.php", urllib.parse.urlencode(form).encode(), {"Content-Type": "application/x-www-form-urlencoded"})
    if c not in (302, 303):
        if seen is not None:
            seen["status"] = c
        return None, "wp-login.php answered %s, not a redirect" % c
    return o, ""


def nonce(o, seen=None):
    c, b, h = req(o, "/wp-admin/admin-ajax.php?action=rest-nonce")
    if seen is not None:
        seen["status"] = c
    n = (b or b"").decode("utf-8", "replace").strip()
    return n if c == 200 and re.fullmatch(r"[0-9a-f]{10}", n) else ""


def rest(o, n, route, data=None, raw=None, headers=None):
    q = route.split("?", 1)
    path = "/?rest_route=" + q[0] + ("&" + q[1] if len(q) > 1 else "")
    hd = {"X-WP-Nonce": n}
    body = raw
    if data is not None:
        body = json.dumps(data).encode()
        hd["Content-Type"] = "application/json"
    hd.update(headers or {})
    c, b, h = req(o, path, body, hd, "POST" if body is not None else "GET")
    try:
        j = json.loads(b or b"null")
    except ValueError:
        j = None
    return c, j, h


def total(o, n, route):
    """The collection total the REST API reports (X-WP-Total), or None when it does not answer 200 with one."""
    c, j, h = rest(o, n, route + ("&" if "&" in route or "?" in route else "?") + "per_page=1")
    v = h.get("X-WP-Total") if h else None
    return int(v) if c == 200 and v and v.isdigit() else None


def counts(o, n):
    out = {k: total(o, n, r) for k, r in COUNTS}
    out["products"] = total(o, n, "/wc/v3/products&status=any")   # None when WooCommerce is not installed (a 404 route)
    return out


def db_version(o):
    c, b, h = req(o, "/wp-admin/options.php")
    page = (b or b"").decode("utf-8", "replace")
    for tag in re.findall(r"<input\b[^>]*>", page):
        if re.search(r'\bname=["\']db_version["\']', tag):
            m = re.search(r'\bvalue=["\'](\d+)["\']', tag)
            if m:
                return int(m.group(1))
    return None


def png(seed):
    """A valid 8 by 8 PNG, different per seed so no two uploads are the same file."""
    raw = b"".join(b"\x00" + bytes([(seed * 40 + x * 7 + y) % 256 for x in range(8) for _ in range(3)]) for y in range(8))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 8, 8, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def status_of(o, path):
    c, b, h = req(o, path)
    return c


def read_state(o, n):
    return {"counts": counts(o, n), "db_version": db_version(o), "front_page": status_of(jar(), "/")}


def seed(out):
    pw = os.environ.get("ADMIN_PASSWORD", "")
    if not B or not pw:
        sys.exit("upgrade-check: B and ADMIN_PASSWORD are required")
    seen_answer = {}
    o, why = login(pw, seen_answer)
    if not o:
        check("login", False, why, seen_answer.get("status"))
        return finish(out, {})
    n = nonce(o, seen_answer)
    if not check("rest-nonce", bool(n), "" if n else "no REST nonce after the login", None if n else seen_answer.get("status")):
        return finish(out, {})
    tag = secrets.token_hex(3)
    made = {"posts": 0, "pages": 0, "users": 0, "media": 0}
    for i in range(N_POSTS):
        c, j, h = rest(o, n, "/wp/v2/posts", {"title": "upgrade probe post %d %s" % (i, tag), "content": "upgrade probe %s" % tag, "status": "publish"})
        made["posts"] += c == 201
    for i in range(N_PAGES):
        c, j, h = rest(o, n, "/wp/v2/pages", {"title": "upgrade probe page %d %s" % (i, tag), "content": "upgrade probe %s" % tag, "status": "publish"})
        made["pages"] += c == 201
    for i in range(N_USERS):
        c, j, h = rest(o, n, "/wp/v2/users", {"username": "upgprobe%s%d" % (tag, i), "email": "upgprobe%s%d@example.invalid" % (tag, i), "password": secrets.token_urlsafe(24), "roles": ["subscriber"]})
        made["users"] += c == 201
    for i in range(N_MEDIA):
        c, j, h = rest(o, n, "/wp/v2/media", raw=png(i + 1), headers={"Content-Type": "image/png", "Content-Disposition": 'attachment; filename="upgrade-probe-%s-%d.png"' % (tag, i)})
        made["media"] += c == 201
    want = {"posts": N_POSTS, "pages": N_PAGES, "users": N_USERS, "media": N_MEDIA}
    check("content-made", made == want, "made %s of wanted %s" % (made, want))
    product = {}
    c, j, h = rest(o, n, "/wc/v3/products", {"name": "upgrade probe product %s" % tag, "type": "simple", "regular_price": "9.99", "status": "publish"})
    if c == 201 and isinstance(j, dict) and j.get("permalink"):
        product = {"id": j.get("id"), "path": urllib.parse.urlsplit(j["permalink"]).path}
        say("product made: id %s path %s" % (product["id"], product["path"]))
    else:
        check("product-made", False, "wc/v3/products answered %s, not 201: no product, so the product page and the product count cannot be measured" % c)
    st = read_state(o, n)
    check("db-version-read", st["db_version"] is not None, "db_version %s" % st["db_version"] if st["db_version"] is not None else "could not measure: wp-admin/options.php does not show db_version")
    check("counts-read", all(st["counts"][k] is not None for k in ("posts", "pages", "users", "media")), json.dumps(st["counts"], sort_keys=True))
    check("front-page", st["front_page"] == 200, "HTTP %s" % st["front_page"])
    if product:
        st["product"] = dict(product, status=status_of(jar(), product["path"]))
        check("product-page", st["product"]["status"] == 200, "HTTP %s" % st["product"]["status"])
    finish(out, st)


def run_upgrade(o):
    """An administrator's first wp-admin load after the deploy: follow the redirect to upgrade.php and run step 1."""
    c, path, b = follow(o, "/wp-admin/")
    note = "wp-admin/ settled at %s (HTTP %s)" % (where(path), c)
    if "upgrade.php" in path:
        c2, p2, b2 = follow(o, "/wp-admin/upgrade.php?step=1&backto=%2Fwp-admin%2F")
        note += "; upgrade.php step 1 answered HTTP %s" % c2
        return c2 == 200, note
    return c == 200, note + "; no upgrade page was offered"


def check_after(before_path, out):
    pw = os.environ.get("ADMIN_PASSWORD", "")
    if not B or not pw:
        sys.exit("upgrade-check: B and ADMIN_PASSWORD are required")
    mode = os.environ.get("EXPECT_DB_MODE", "")
    if mode not in ("moved", "same") or not re.fullmatch(r"[1-9][0-9]{4,6}", os.environ.get("EXPECT_DB_VERSION", "")):
        sys.exit("upgrade-check: EXPECT_DB_MODE (moved or same) and EXPECT_DB_VERSION (a whole number) are required")
    expect = int(os.environ["EXPECT_DB_VERSION"])
    before = json.load(open(before_path))
    seen_answer = {}
    o, why = login(pw, seen_answer)
    if not o:
        check("login", False, why, seen_answer.get("status"))
        return finish(out, {})
    ok, note = run_upgrade(o)
    check("wp-admin-load", ok, note)
    n = nonce(o, seen_answer)
    if not check("rest-nonce", bool(n), "" if n else "no REST nonce after the upgrade", None if n else seen_answer.get("status")):
        return finish(out, {})
    st = read_state(o, n)
    b_ver, a_ver = before.get("db_version"), st["db_version"]
    if mode == "moved":
        check("db-version-moved", a_ver is not None and b_ver is not None and a_ver != b_ver, "before %s, after %s" % (b_ver, a_ver))
    else:
        check("db-version-same", a_ver is not None and b_ver is not None and a_ver == b_ver, "before %s, after %s" % (b_ver, a_ver))
    check("db-version", a_ver == expect, "after %s, expected %s%s" % (a_ver, expect, "" if a_ver is not None else " (could not measure: wp-admin/options.php does not show db_version)"))
    bc, ac = before.get("counts", {}), st["counts"]
    keys = ["posts", "pages", "users", "media", "products"]   # a count that is None on either side is could-not-measure: it FAILS
    diff = [k for k in keys if bc.get(k) is None or ac.get(k) is None or bc.get(k) != ac.get(k)]
    check("counts-equal", bool(keys) and not diff, "before %s, after %s%s" % (json.dumps(bc, sort_keys=True), json.dumps(ac, sort_keys=True), ("; differs or unreadable: " + ",".join(diff)) if diff else ""))
    check("front-page", st["front_page"] == 200, "HTTP %s" % st["front_page"])
    prod = before.get("product")
    if prod:
        st["product"] = dict(prod, status=status_of(jar(), prod["path"]))
        check("product-page", st["product"]["status"] == 200, "HTTP %s" % st["product"]["status"])
    else:
        check("product-page", False, "the before file has no product: could not measure, never a pass")
    finish(out, st)


def update_store():
    """`update`: the operator step after a store dumped on an older WordPress is loaded (docs/guide/adopt-existing-site.md, "Update the database if
    WordPress asks"): log in, load wp-admin, run upgrade.php step 1 when WordPress offers it, then PIN the result: wp-admin/ answers 200 and the
    stored db_version equals EXPECT_DB_VERSION (the wp_db_version of the WordPress this build ships). Exit 0 only when both hold."""
    pw = os.environ.get("ADMIN_PASSWORD", "")
    if not B or not pw:
        sys.exit("upgrade-check: B and ADMIN_PASSWORD are required")
    if not re.fullmatch(r"[1-9][0-9]{4,6}", os.environ.get("EXPECT_DB_VERSION", "")):
        sys.exit("upgrade-check: EXPECT_DB_VERSION (a whole number) is required")
    expect = int(os.environ["EXPECT_DB_VERSION"])
    seen_answer = {}
    o, why = login(pw, seen_answer)
    if not o:
        check("login", False, why, seen_answer.get("status"))
        sys.exit(1)
    ok, note = run_upgrade(o)
    check("wp-admin-load", ok, note)
    c, path, _ = follow(o, "/wp-admin/")
    check("wp-admin-settled", c == 200 and "upgrade.php" not in path, "HTTP %s at %s" % (c, where(path)))
    v = db_version(o)
    check("db-version", v == expect, "stored %s, expected %d" % (v if v is not None else "unreadable", expect))
    ok_all = all(x["ok"] for x in checks.values())
    say("db-update: %s" % ("PASS" if ok_all else "FAIL"))
    sys.exit(0 if ok_all else 1)


def finish(out, state):
    ok = bool(checks) and all(c["ok"] for c in checks.values())
    doc = dict(state, ok=ok, checks=checks, at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    open(out, "w").write(json.dumps(doc, indent=1, sort_keys=True) + "\n")
    say("upgrade-check: %s" % ("PASS" if ok else "FAIL"))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) == 2 and a[0] == "seed":
        seed(a[1])
    elif len(a) == 3 and a[0] == "check":
        check_after(a[1], a[2])
    elif len(a) == 1 and a[0] == "update":
        update_store()
    else:
        sys.exit("usage: upgrade-check.py seed <before.json> | check <before.json> <after.json> | update")
