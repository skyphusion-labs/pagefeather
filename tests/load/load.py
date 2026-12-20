#!/usr/bin/env python3
"""Concurrent load on a WooCommerce site: shoppers browse, buyers check out.

Usage: B=<site url> ADMIN_PASSWORD=... python3 tests/load/load.py
Options (environment): LEVELS (concurrent users per step, default "1,5,10,25,50,100"),
SECONDS (per step, default 60), BUYERS (fraction of loops that buy, default 0.2),
SETUP=0 (skip the admin setup: payment method, store launch, products),
ADMINS (fraction of loops that are an ADMIN loop, default 0: logged in once per user as ADMIN_USER,
default "admin", each loop one of the dashboard, post-new.php, or a REST draft page create, #394),
CLEANUP=1 (after the run: delete the orders the run's checkouts made, cancel their queued
order emails, put the stock of the products it read back as it was, and delete its REST
draft pages; prints counts only),
WOO=0 or 1 (default: 1 when the site's Store API answers). WOO=0 is plain
WordPress: browse only, over home, a post, a page, search, a
category and the feed; no setup and no buyers. Those paths are class post.

Each user loops until the step ends. A browse loop is one fresh GET (home, shop,
or a product page). A buy loop is three Store API requests: cart, add item,
checkout (cash on delivery, nothing charged).

LOAD_MODE (default "nocache"): what a browse request looks like.
- nocache: every page has a unique ?nocache= parameter, so it bypasses any page
  cache: this measures the site's own render.
- cached: no nocache parameter, so a page cache can answer: this measures what
  a shopper with no cart gets.
- cached-sbjs: as cached, and every browse request also sends the cookies that
  WooCommerce order attribution sets in a real browser (sbjs_*, values unique
  per loop). A cache that varies on the whole Cookie header misses on them.
The Store API requests (cart, add item, checkout) are the same in every mode.
When the cart request fails (not 200, or no Nonce header), the loop sends
neither add item nor checkout: they would go out with no Nonce and no
Cart-Token, and the site's 401 would count as a site error when the client
sent an incomplete request (issue #40). The step counts such a loop as
"aborted"; the failed cart request itself is still recorded.

MAX_REQUESTS (default 0, no limit): a ceiling on the loops one step starts. At the ceiling no user starts another loop, so the step
ends before its seconds. A browse loop is one request, so for a browse-only run (BUYERS=0, ADMINS=0) the ceiling is a request count.
The conformance latency arm sets it (tests/conformance/latency_arm.py, TM-LT1218 MUST 7); load.py itself has no other limit.

Per request it records the status, the time, and the Worker's own headers:
x-wasm-mib (WebAssembly memory), x-runtime-recycled, x-boot. These requests do
not send x-spike-token. That header marks the response no-store and would change
what the load measures. When no row has x-wasm-mib, max_wasm_mib is null and the
summary says "x-wasm-mib: not readable without the token", never 0. A body that names
error 1102 (Worker exceeded resource limits) is counted on its own: that is the
128 MB memory limit or the CPU limit.

A 503 with Retry-After (the c1 bounded queue) makes that user wait Retry-After
seconds before its next loop; the loop is counted aborted (cart, add) and the
503 is counted in "shed" per kind.

ERRLOG=<file> (optional): one JSON line per failed request (not ok), appended: the step's users,
the kind, the status, the Store API error code, the time, and EVERY response header by name. A
header's VALUE is kept only for the diagnostic headers in ERRLOG_KEEP (the Worker's own x-* lines,
cf-ray, cf-cache-status, retry-after, content-type, content-length, cache-control, server, date);
every other value is "<redacted>", because a header such as set-cookie, Cart-Token or Nonce
carries a session. x-spike-token and the nonce headers are redacted even though they start with x-.
The body is never written. For a run whose deliverable is the errors (Hyperdrive under checkout, #759).

Prints one JSON line per step, then one line with all steps. Exit 0: a failed
request is a result.
"""
import concurrent.futures as cf, html, http.cookiejar, json, os, random, re, sys, threading, time, urllib.error, urllib.parse, urllib.request

B = os.environ["B"].rstrip("/")
LEVELS = [int(x) for x in os.environ.get("LEVELS", "1,5,10,25,50,100").split(",")]
SECONDS = float(os.environ.get("SECONDS", "60"))
BUYERS = float(os.environ.get("BUYERS", "0.2"))
ADMINS = float(os.environ.get("ADMINS", "0"))
CLEANUP = os.environ.get("CLEANUP", "0") == "1"
MAX_REQUESTS = int(os.environ.get("MAX_REQUESTS", "0"))
if MAX_REQUESTS < 0:
    sys.exit("MAX_REQUESTS must be 0 (no limit) or more")
ISSUED = [0]  # loops started in the current step (MAX_REQUESTS)
RUNTAG = "load394-%08x" % random.getrandbits(32)  # the run's draft pages carry it, so cleanup finds only them
ORDERS = []  # order ids the run's checkouts made (CLEANUP)
UA = {"User-Agent": "wp-on-cf-load"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def opener():
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()), NoRedirect)


def same_authority(url):
    u, b = urllib.parse.urlparse(url), urllib.parse.urlparse(B)
    try:
        return (u.scheme, u.hostname, u.port, u.username, u.password) == (b.scheme, b.hostname, b.port, b.username, b.password)
    except ValueError:
        return False


def req(o, path, data=None, headers=None, method=None, timeout=60):
    h = dict(UA, **(headers or {}))
    if isinstance(data, dict):
        data = json.dumps(data).encode()
        h.setdefault("Content-Type", "application/json")
    t = time.time()
    ttfb = None
    # ernst TM-LT1218 MUST 3: a path with no leading slash (or one with an @) moves the URL to another
    # authority. Every request goes to the host and port of B, or nowhere.
    if not same_authority(B + path):
        return {"code": "EXC", "body": b"off-site path refused", "h": {}, "s": 0.0, "t0": t, "ttfb": None}
    try:
        r = o.open(urllib.request.Request(B + path, data=data, headers=h, method=method), timeout=timeout)
        ttfb = time.time() - t  # open() returns when the status line and headers are in
        code, body, hd = r.status, r.read(), r.headers
    except urllib.error.HTTPError as e:
        ttfb = time.time() - t
        code, body, hd = e.code, e.read(), e.headers
    except Exception as e:
        return {"code": "EXC", "body": repr(e).encode(), "h": {}, "s": time.time() - t, "t0": t, "ttfb": ttfb}
    return {"code": code, "body": body, "h": hd, "s": time.time() - t, "t0": t, "ttfb": ttfb}


# Requests slower than SLOW_S seconds (default 10) are listed per step, so a
# latency tail can be matched to the site's own logs: start time (Unix),
# kind, status, total and time to the headers (TTFB: total much longer than
# TTFB means the body stalled), and the cf-ray. At most 50 a step.
SLOW_S = float(os.environ.get("SLOW_S", "10"))
LOAD_MODE = os.environ.get("LOAD_MODE", "nocache")
if LOAD_MODE not in ("nocache", "cached", "cached-sbjs"):
    sys.exit("LOAD_MODE must be nocache, cached or cached-sbjs")


def sbjs_cookie():
    # The shape of WooCommerce order attribution (sourcebuster) cookies; the
    # values are unique, as they are for every real visitor.
    t = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime())
    sid = "%016x" % random.getrandbits(64)
    return ("sbjs_migrations=1418474375998%3D1; sbjs_current_add=fd%3D" + t + "%7C%7C%7Cep%3Dhttps%3A%2F%2Fexample.com%2F; "
            "sbjs_first_add=fd%3D" + t + "; sbjs_current=typ%3Dtypein%7C%7C%7Csrc%3D%28direct%29; sbjs_first=typ%3Dtypein; "
            "sbjs_udata=vst%3D1%7C%7C%7Cuip%3D%28none%29%7C%7C%7Cuag%3Dwp-on-cf-load; sbjs_session=pgs%3D1%7C%7C%7Ccpg%3D" + sid)


def browse_req(o, path):
    if LOAD_MODE == "nocache":
        return req(o, nc(path))
    if LOAD_MODE == "cached-sbjs":
        return req(o, path, headers={"Cookie": sbjs_cookie()})
    return req(o, path)


def nc(path):
    return path + ("&" if "?" in path else "?") + "nocache=%08x" % random.getrandbits(32)


def setup():
    """Admin: cash on delivery on, store launched, 5 products with no stock limit."""
    o = opener()
    req(o, "/wp-login.php")
    form = urllib.parse.urlencode({"log": "admin", "pwd": os.environ["ADMIN_PASSWORD"], "wp-submit": "Log In", "redirect_to": "/wp-admin/", "testcookie": "1"}).encode()
    r = req(o, "/wp-login.php", form, {"Content-Type": "application/x-www-form-urlencoded"})
    if r["code"] != 302:
        sys.exit("admin login failed: %s" % r["code"])
    page = req(o, "/wp-admin/post-new.php")
    m = re.search(rb'wpApiSettings\s*=\s*\{[^}]*"nonce":"([0-9a-f]+)"', page["body"]) or re.search(rb'"nonce":"([0-9a-f]{10})"', page["body"])
    if not m:
        sys.exit("no REST nonce on the admin page")
    H = {"X-WP-Nonce": m.group(1).decode()}
    rest = lambda p, d, method="POST": req(o, "/?rest_route=" + p, d, H, method)
    rest("/wc/v3/payment_gateways/cod", {"enabled": True}, "PUT")
    rest("/wc-admin/options", {"woocommerce_coming_soon": "no"})
    ids = []
    for i in range(5):
        r = rest("/wc/v3/products", {"name": "Load Mug %d-%d" % (int(time.time()), i), "type": "simple", "regular_price": "12.50", "status": "publish", "manage_stock": False})
        if r["code"] == 201:
            ids.append(json.loads(r["body"])["id"])
    if not ids:
        sys.exit("could not create products")
    return ids


def admin_login():
    """An admin session and its REST nonce (ADMINS loops and CLEANUP), or None if the login fails."""
    o = opener()
    req(o, "/wp-login.php")
    form = urllib.parse.urlencode({"log": os.environ.get("ADMIN_USER", "admin"), "pwd": os.environ["ADMIN_PASSWORD"], "wp-submit": "Log In", "redirect_to": "/wp-admin/", "testcookie": "1"}).encode()
    r = req(o, "/wp-login.php", form, {"Content-Type": "application/x-www-form-urlencoded"})
    if r["code"] != 302:
        return None
    n = req(o, "/wp-admin/admin-ajax.php?action=rest-nonce")
    if n["code"] != 200:
        return None
    o.nonce = n["body"].decode().strip()
    return o


tl = threading.local()


def admin_loop(rec, abort):
    # One admin session per user thread, made on its first admin loop.
    a = getattr(tl, "admin", None)
    if a is None:
        a = tl.admin = admin_login()
        if a is None:
            abort()
            return
    choice = random.randrange(3)
    if choice == 0:
        rec("admin-dash", req(a, "/wp-admin/"))
    elif choice == 1:
        rec("admin-postnew", req(a, "/wp-admin/post-new.php?post_type=page"))
    else:
        rec("admin-rest", req(a, "/?rest_route=/wp/v2/pages", {"title": "%s %08x" % (RUNTAG, random.getrandbits(32)), "status": "draft"}, {"X-WP-Nonce": a.nonce}))


def stock_of(a, ids):
    """{id: (manage_stock, stock_quantity)} from the admin REST API, for CLEANUP."""
    out = {}
    for i in ids:
        r = req(a, "/?rest_route=/wc/v3/products/%d" % i, None, {"X-WP-Nonce": a.nonce})
        if r["code"] == 200:
            d = json.loads(r["body"])
            out[i] = (d.get("manage_stock"), d.get("stock_quantity"))
    return out


# WooCommerce defers each order email to this Action Scheduler hook (#1145).
EMAIL_HOOK = "woocommerce_send_queued_transactional_email"
# The Scheduled Actions screen pages. Stop rather than report a short read as zero pending.
AS_LIST_CAP = 500


def href_to_path(href):
    """A Scheduled Actions link, as a path on this site. None when it points elsewhere."""
    u = urllib.parse.urlsplit(href)
    if u.scheme and u.scheme not in ("http", "https"):
        return None
    if u.netloc and u.netloc != urllib.parse.urlsplit(B).netloc:
        return None
    if u.scheme or u.netloc:
        return u.path + (("?" + u.query) if u.query else "")
    if href.startswith("?"):
        return "/wp-admin/admin.php" + href
    if href.startswith("/"):
        return href
    return "/wp-admin/" + href.lstrip("./")


def plain_html(fragment):
    return html.unescape(re.sub(r"<[^>]+>", " ", fragment))


def column_cell(row_html, column):
    m = re.search(r'<td\b[^>]*class="[^"]*\bcolumn-%s\b[^"]*"[^>]*>(.*?)</td>' % re.escape(column), row_html, re.I | re.S)
    return m.group(1) if m else ""


def args_name_order(args_text, order_id):
    """True when the arguments name this order id as a whole number.

    Order 500 must not match order 500000. The caller passes the arguments
    cell only, so an action id that equals an order id does not match.
    """
    return re.search(r"(?<!\d)%d(?!\d)" % order_id, args_text) is not None


def parse_email_rows(html_text):
    """Pending Scheduled Actions rows: hook, arguments text, and the cancel path.

    None when this is not the Scheduled Actions screen (a login page, for example).
    """
    if "action-scheduler" not in html_text:
        return None
    rows = []
    for row_html in re.findall(r"<tr\b[^>]*>(.*?)</tr>", html_text, re.I | re.S):
        hook_cell = column_cell(row_html, "hook")
        if not hook_cell:
            continue
        tokens = plain_html(hook_cell).strip().split()
        hook = tokens[0] if tokens else ""
        cancel = None
        for href in re.findall(r'href="([^"]+)"', hook_cell):
            url = html.unescape(href)
            if "row_action=cancel" in url and "row_id=" in url:
                cancel = href_to_path(url)
                break
        if not cancel:
            continue
        rows.append({"hook": hook, "args": plain_html(column_cell(row_html, "args")), "cancel": cancel})
    return rows


def next_scheduled_page(html_text):
    patterns = (
        r'<a\b[^>]*class="[^"]*\bnext-page\b[^"]*"[^>]*href="([^"]+)"',
        r'<a\b[^>]*href="([^"]+)"[^>]*class="[^"]*\bnext-page\b[^"]*"',
    )
    for pat in patterns:
        m = re.search(pat, html_text, re.I)
        if m:
            return href_to_path(html.unescape(m.group(1)))
    return None


def scheduled_email_rows(a):
    """Every pending row the Scheduled Actions screen returns for the email hook.

    None when a page does not answer, or when the screen still has a next page
    at the page cap. The screen pages. Follow next until it ends.
    """
    path = "/wp-admin/admin.php?" + urllib.parse.urlencode((
        ("page", "wc-status"),
        ("tab", "action-scheduler"),
        ("status", "pending"),
        ("s", EMAIL_HOOK),
    ))
    seen = set()
    rows = []
    while path and path not in seen:
        if len(seen) >= AS_LIST_CAP:
            return None
        seen.add(path)
        r = req(a, path)
        if r["code"] != 200:
            return None
        html_text = r["body"].decode("utf-8", "replace")
        parsed = parse_email_rows(html_text)
        if parsed is None:
            return None
        rows.extend(parsed)
        path = next_scheduled_page(html_text)
    return rows


def cancel_scheduled_action(a, path):
    """The Scheduled Actions row link. The admin screen answers 302."""
    return req(a, path)["code"] in (200, 302)


def cancel_queued_order_emails(a, order_ids):
    """Cancel pending order-email actions whose arguments name a deleted order.

    Then read the list again. emails_still_pending is that later read (#1145).
    """
    wanted = []
    for oid in order_ids:
        try:
            wanted.append(int(oid))
        except (TypeError, ValueError):
            continue
    rows = scheduled_email_rows(a)
    if rows is None:
        return {"emails_canceled": 0, "emails_still_pending": None, "emails_error": "scheduled actions list did not answer"}
    canceled = 0
    seen_paths = set()
    for row in rows:
        if row["hook"] != EMAIL_HOOK or row["cancel"] in seen_paths:
            continue
        if not any(args_name_order(row["args"], oid) for oid in wanted):
            continue
        seen_paths.add(row["cancel"])
        if cancel_scheduled_action(a, row["cancel"]):
            canceled += 1
    again = scheduled_email_rows(a)
    if again is None:
        return {"emails_canceled": canceled, "emails_still_pending": None, "emails_error": "scheduled actions re-read did not answer"}
    still = 0
    for row in again:
        if row["hook"] == EMAIL_HOOK and any(args_name_order(row["args"], oid) for oid in wanted):
            still += 1
    return {"emails_canceled": canceled, "emails_still_pending": still}


def cleanup(a, before):
    """Delete the run's orders and draft pages; put the stock back. Counts only.

    Also cancel pending order-email actions for the orders just deleted, then
    read that list again (#1145). A deleted order leaves those actions pending,
    and each one costs a cron leg before WooCommerce skips it.
    """
    H = {"X-WP-Nonce": a.nonce}
    deleted_ids = []
    for oid in ORDERS:
        if req(a, "/?rest_route=/wc/v3/orders/%d&force=true" % oid, None, H, "DELETE")["code"] == 200:
            deleted_ids.append(oid)
    deleted = len(deleted_ids)
    emails = cancel_queued_order_emails(a, deleted_ids) if deleted_ids else {}
    restored = 0
    for i, (managed, qty) in before.items():
        if managed and qty is not None:
            restored += req(a, "/?rest_route=/wc/v3/products/%d" % i, {"stock_quantity": qty}, H, "PUT")["code"] == 200
    pages = 0
    for _ in range(20):
        r = req(a, "/?rest_route=/wp/v2/pages&status=draft&per_page=100&search=" + RUNTAG, None, H)
        found = json.loads(r["body"]) if r["code"] == 200 else []
        if not found:
            break
        for pg in found:
            pages += req(a, "/?rest_route=/wp/v2/pages/%d&force=true" % pg["id"], None, H, "DELETE")["code"] == 200
    out = {"orders_made": len(ORDERS), "orders_deleted": deleted, "stock_restored": restored, "stock_products": len(before), "draft_pages_deleted": pages}
    out.update(emails)
    return out


def products():
    # In stock too: the Store API keeps an out-of-stock product purchasable, and
    # a buy of it fails twice (add-item 400 woocommerce_rest_product_out_of_stock,
    # then checkout 409 woocommerce_rest_cart_empty). A stock-managed product left
    # by tests/woo.py ran out during the wp-a2 matrix (2026-11-06, issue #50).
    # Not stock-managed either (#296, the #668 burst: a long run sold a stock-managed product out mid-run, and
    # its buy loops failed as above). The Store API has no manage_stock field; add_to_cart.maximum is below 9999
    # exactly when stock is managed without backorders, or a purchase limit applies (WooCommerce QuantityLimits).
    # A product with no add_to_cart field (an older Store API) is kept, as before.
    r = req(opener(), nc("/?rest_route=/wc/store/v1/products&per_page=20"))
    got = [p for p in json.loads(r["body"]) if p.get("is_purchasable") and p.get("is_in_stock") and unlimited(p)] if r["code"] == 200 else []
    for p in got:
        # ernst TM-LT1218 MUST 3: the permalink path is joined to B, so it must be a path.
        if not urllib.parse.urlparse(str(p.get("permalink") or "")).path.startswith("/"):
            sys.exit("a product permalink has no path that starts with / (the run would leave this site)")
    return got


def unlimited(p):
    m = (p.get("add_to_cart") or {}).get("maximum")
    return m is None or (isinstance(m, (int, float)) and m >= 9999)


def error_code(r):
    """The Store API error CODE of a non-2xx answer, and nothing else (#296): never the message or the body,
    which can carry order data. "none" when the body is not JSON or has no code."""
    if not isinstance(r["code"], int) or 200 <= r["code"] < 300:
        return None
    try:
        c = json.loads(r["body"]).get("code")
    except (ValueError, AttributeError, TypeError):
        return "none"
    return c if isinstance(c, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", c) else "none"


def is_1102(r):
    # Cloudflare's 1102 (Worker exceeded resource limits) is an error page, so a 5xx. Any non-200
    # used to count: a 201 whose JSON held the bytes "1102" (an id or a price) counted as a death
    # (wp-a-lean load run, 2026-11-14, every status 200 or 201, "e1102 1" at 25 users).
    return isinstance(r["code"], int) and r["code"] >= 500 and b"1102" in (r["body"] or b"")[:20000]


lock = threading.Lock()


def backoff(r, stop):
    # A 503 with Retry-After (the c1 bounded queue, issue #39): a shopper who
    # is told to come back waits that long before the next visit, as a browser
    # user would. Without this, the client spun on the 503s and became the limit.
    if r["code"] != 503 or not r["h"]:
        return
    try:
        wait = float(r["h"].get("Retry-After") or 0)
    except ValueError:
        wait = 0
    if wait > 0:
        time.sleep(max(0, min(wait, stop - time.time())))


def reserve():
    """True when this user may start another loop. With MAX_REQUESTS set, the step starts at most that many (the count is taken before the request, so rows never pass it)."""
    if not MAX_REQUESTS:
        return True
    with lock:
        if ISSUED[0] >= MAX_REQUESTS:
            return False
        ISSUED[0] += 1
        return True


def user(stop, prods, rec, abort):
    while time.time() < stop and reserve():
        o = opener()
        roll = random.random()
        if roll < ADMINS:
            admin_loop(rec, abort)
        elif roll < ADMINS + BUYERS:
            p = random.choice(prods)
            c = req(o, "/?rest_route=/wc/store/v1/cart")
            rec("cart", c)
            nonce = c["h"].get("Nonce") if c["h"] else None
            if c["code"] != 200 or not nonce:
                abort()  # no add item or checkout without the cart's Nonce (#40)
                backoff(c, stop)
                continue
            H = {"Nonce": nonce, "Cart-Token": c["h"].get("Cart-Token") or ""}
            a = req(o, "/?rest_route=/wc/store/v1/cart/add-item", {"id": p["id"], "quantity": 1}, H)
            rec("add", a)
            if a["code"] != 201:
                abort()  # a shopper whose add to cart failed does not check out
                backoff(a, stop)
                continue
            addr = {"first_name": "Load", "last_name": "Test", "address_1": "1 Edge Way", "city": "Detroit", "state": "MI", "postcode": "48201", "country": "US", "email": "load@example.com", "phone": "5555550100"}
            k = req(o, "/?rest_route=/wc/store/v1/checkout", {"billing_address": addr, "shipping_address": {x: y for x, y in addr.items() if x != "email"}, "payment_method": "cod"}, H)
            ok = k["code"] == 200 and b'"order_id"' in k["body"]
            if ok and CLEANUP:
                try:
                    with lock:
                        ORDERS.append(int(json.loads(k["body"])["order_id"]))
                except (ValueError, KeyError, TypeError):
                    pass
            rec("checkout", k, ok)
        else:
            p = random.choice(prods)
            u = urllib.parse.urlparse(p["permalink"])
            own = u.path + ("?" + u.query if u.query else "")
            # Class by where the path was chosen (#691), not by its text. A PLAIN
            # path is post. A Store API permalink is product. The two fixed Woo
            # paths stay home and shop, the names the #628 scorer reads.
            if not WOO:
                path, source, label = own, "plain", p.get("label")
            else:
                path, source = random.choice((("/", "home"), ("/?post_type=product", "shop"), (own, "store")))
                label = WOO_LABELS[source]
            b = browse_req(o, path)
            b["pc"] = page_class(source)
            b["lbl"] = label
            rec("browse", b)
            backoff(b, stop)


def page_class(source):
    """home, shop, product or post (#628 C2, #691).

    The class is where the path was chosen, not the path text. home and shop are
    the two fixed Woo browse paths. The home page is not under
    PAGE_CACHE_PRODUCT_TTL, and the #628 bar compares the product-page hit share.
    product is a permalink from the Store API product list. post is a PLAIN path
    on a non-Woo run: home, a post, a page, search, a category and the feed.
    The #628 scorer reads the names home, shop and product; those stay.
    """
    return {"home": "home", "shop": "shop", "store": "product", "plain": "post"}[source]


# A read served from the edge cache. EXPIRED and MISS came from the Worker.
CACHE_HITS = ("HIT", "STALE", "UPDATING", "REVALIDATED")
# #628: the outer cf-cache-status can hide the cache (pf628 at ea50be6, 2026-11-15: EXPIRED on every
# read while the render stamp showed a 120 s cache). A read is served from cache when its x-pf-rendered
# (the time Pages rendered it, page-stamp.mjs) is more than STAMP_HIT_MS older than the request's start.
# A fresh render is stamped after the request starts; the margin covers the client and edge clocks.
STAMP_HIT_MS = float(os.environ.get("STAMP_HIT_MS", "1500"))


def stamp_hit(row):
    try:
        return row["t0"] * 1000.0 - float(row["stamp"]) > STAMP_HIT_MS
    except (TypeError, ValueError, KeyError):
        return None


def pct(xs, q):
    if not xs:
        return None
    xs = sorted(xs)
    return round(xs[min(len(xs) - 1, max(0, int(-(-q * len(xs) // 1)) - 1))], 3)


ERRLOG = os.environ.get("ERRLOG", "")
ERRLOG_KEEP = re.compile(r"^(x-[a-z0-9-]+|cf-ray|cf-cache-status|retry-after|content-type|content-length|cache-control|server|date)$")
ERRLOG_SECRET = re.compile(r"^(x-spike-token|x-wp-nonce|x-wc-store-api-nonce)$")  # never kept, even as x-*


def errlog_headers(h):
    """Every header by name; the value only for a diagnostic header (ERRLOG_KEEP), else "<redacted>"."""
    out = {}
    for k, v in (h.items() if h else []):
        n = k.lower()
        out[n] = v if ERRLOG_KEEP.match(n) and not ERRLOG_SECRET.match(n) else "<redacted>"
    return out


def step(n, prods):
    rows = []

    def rec(kind, r, ok=None):
        h = r["h"] or {}
        row = {"k": kind, "c": r["code"], "s": r["s"], "ok": (r["code"] in (200, 201) if ok is None else ok),
               "e1102": is_1102(r), "mib": h.get("x-wasm-mib"), "rec": h.get("x-runtime-recycled"), "boot": h.get("x-boot"),
               "cf": h.get("cf-cache-status"), "pc": r.get("pc"), "stamp": h.get("x-pf-rendered"), "lbl": r.get("lbl"), "t0": r.get("t0"), "shed": r["code"] == 503 and bool(h.get("x-c1-shed")), "ec": error_code(r)}
        if r["s"] >= SLOW_S:
            row["slow"] = {"t0": round(r.get("t0") or 0, 3), "k": kind, "c": r["code"], "s": round(r["s"], 3),
                           "ttfb": round(r["ttfb"], 3) if r.get("ttfb") is not None else None, "ray": h.get("cf-ray")}
        with lock:
            rows.append(row)
            if ERRLOG and not row["ok"]:
                with open(ERRLOG, "a") as fh:
                    fh.write(json.dumps({"users": n, "k": kind, "c": r["code"], "ec": row["ec"], "e1102": row["e1102"],
                                         "t0": round(r.get("t0") or 0, 3), "s": round(r["s"], 3),
                                         "ttfb": round(r["ttfb"], 3) if r.get("ttfb") is not None else None,
                                         "h": errlog_headers(h)}) + "\n")

    aborted = [0]

    def abort():
        with lock:
            aborted[0] += 1

    ISSUED[0] = 0
    t0 = time.time()
    stop = t0 + SECONDS
    with cf.ThreadPoolExecutor(n) as ex:
        list(ex.map(lambda _: user(stop, prods, rec, abort), range(n)))
    wall = time.time() - t0
    # The client's own 1-minute load: at or above its CPU count, the client was
    # the limit, not the site.
    # Shopper requests do not send the token. No header means null, never 0 (#1271).
    mibs = [int(r["mib"]) for r in rows if r["mib"]]
    out = {"users": n, "seconds": round(wall, 1), "client_load1": round(os.getloadavg()[0], 2), "client_cpus": os.cpu_count(), "requests": len(rows), "rps": round(len(rows) / wall, 2),
           "errors": sum(1 for r in rows if not r["ok"]), "e1102": sum(1 for r in rows if r["e1102"]),
           "aborted": aborted[0],
           "status": {}, "recycled": {}, "boots": sum(1 for r in rows if r["boot"] == "1"),
           "max_wasm_mib": max(mibs) if mibs else None, "kinds": {}}
    # 503 answers from the bounded queue (x-c1-shed), per kind (issue #39).
    out["slow"] = sorted((r["slow"] for r in rows if "slow" in r), key=lambda x: -x["s"])[:50]
    out["shed"] = {}
    for r in rows:
        if r["shed"]:
            out["shed"][r["k"]] = out["shed"].get(r["k"], 0) + 1
    # cf-cache-status of the browse requests: HIT means the edge answered.
    out["cache"] = {}
    for r in rows:
        if r["k"] == "browse":
            out["cache"][r["cf"] or "none"] = out["cache"].get(r["cf"] or "none", 0) + 1
    # #628 C2: the same browse mix split by page class, and the share served from the edge cache.
    out["cache_by_page"] = {}
    for r in rows:
        if r["k"] == "browse" and r.get("pc"):
            d = out["cache_by_page"].setdefault(r["pc"], {})
            d[r["cf"] or "none"] = d.get(r["cf"] or "none", 0) + 1
    out["hit_share"] = dict((pc, round(sum(n for st, n in d.items() if st in CACHE_HITS) / float(sum(d.values())), 3)) for pc, d in out["cache_by_page"].items() if sum(d.values()))
    # #628: the same share by the render stamp, for the pages that carry one (the outer status can hide it).
    stamped = {}
    hits = {}
    for r in rows:
        if r["k"] == "browse" and r.get("pc") and r.get("stamp"):
            h = stamp_hit(r)
            if h is None:
                continue
            stamped[r["pc"]] = stamped.get(r["pc"], 0) + 1
            hits[r["pc"]] = hits.get(r["pc"], 0) + (1 if h else 0)
    out["stamped"] = stamped
    out["hit_share_stamp"] = dict((pc, round(hits.get(pc, 0) / float(n), 3)) for pc, n in stamped.items() if n)
    # The Store API error code of every non-2xx, per kind and status (#296): "checkout 403 <code>" names a failure.
    out["error_codes"] = {}
    for r in rows:
        if r["ec"]:
            key = "%s %s %s" % (r["k"], r["c"], r["ec"])
            out["error_codes"][key] = out["error_codes"].get(key, 0) + 1
    for r in rows:
        out["status"][str(r["c"])] = out["status"].get(str(r["c"]), 0) + 1
        if r["rec"]:
            out["recycled"][r["rec"]] = out["recycled"].get(r["rec"], 0) + 1
    for k in ("browse", "cart", "add", "checkout", "admin-dash", "admin-postnew", "admin-rest"):
        xs = [r["s"] for r in rows if r["k"] == k]
        if xs:
            out["kinds"][k] = {"n": len(xs), "ok": sum(1 for r in rows if r["k"] == k and r["ok"]),
                               "p50": pct(xs, .5), "p95": pct(xs, .95), "p99": pct(xs, .99), "max": round(max(xs), 3)}
    # The browse requests that were answered (any HTTP status). A request with no answer (a timeout or a broken connection, code EXC) has no latency (TM-LT1218 MUST 18).
    ans = [r["s"] for r in rows if r["k"] == "browse" and r["c"] != "EXC"]
    # #3318: the 4xx answers of the browse requests per page label. A label is a constant of this file, so a count is never keyed by text from the site.
    out["p4xx"] = {}
    for r in rows:
        if r["k"] == "browse" and r["lbl"] and type(r["c"]) is int and 400 <= r["c"] <= 499:
            out["p4xx"][r["lbl"]] = out["p4xx"].get(r["lbl"], 0) + 1
    out["answered"] = {"n": len(ans), "p50": pct(ans, .5), "p95": pct(ans, .95)}
    return out


def has_woo():
    r = req(opener(), nc("/?rest_route=/wc/store/v1/products&per_page=1"))
    return r["code"] == 200


# WOO=1 or 0 forces the mode; unset, the site decides (its Store API answers or not).
WOO = {"1": True, "0": False}.get(os.environ.get("WOO", ""), None)
PLAIN = ["/", "/?p=1", "/?page_id=2", "/?s=hello", "/?cat=1", "/?feed=rss2"]
# One fixed label per PLAIN path, in the same order (#3318). A label is what a count or a drop is NAMED by, never the path text: a path comes from the site (a redirect
# target), a label is a constant of this file. The WooCommerce pages have the labels home, shop and product. round/latency.py PATH_LABELS holds the same words (a test compares).
PLAIN_LABELS = ["home", "p1", "page2", "search", "cat", "feed"]
WOO_LABELS = {"home": "home", "shop": "shop", "store": "product"}
# PLAIN_PROBE=1 (the latency arm sets it): a PLAIN path whose final answer is not a 2xx is DROPPED from the run and named in one `plain-probe` line, never measured as the site.
PLAIN_PROBE = os.environ.get("PLAIN_PROBE", "") == "1"


def resolve_plain(paths, hops=5):
    """#760: each PLAIN path at the URL that renders it, resolved once before the run.

    A fresh install has pretty permalinks now (stock's choice), so /?p=1, /?page_id=2, /?cat=1 and
    /?feed=rss2 answer 301 to their pretty URL, and this opener follows no redirect: the run would
    measure four cheap redirects in place of four renders, and no longer compare with earlier runs.
    So each path follows its same-site Location (up to `hops`) and the run uses where it lands, with
    the query string WordPress put there. A path that does not redirect is kept as it is (plain
    permalinks, or search). A redirect off this site, or one that never settles, exits: the run
    would not be measuring this site's pages."""
    return [cur for cur, _ in resolve_plain_codes(paths, hops)]


def resolve_plain_codes(paths, hops=5):
    """resolve_plain, and the status the settled path answered (#3318): [(path, code)]. The last request of a path is the one whose code is kept, so the probe asks nothing more."""
    host = urllib.parse.urlparse(B).netloc
    out = []
    for p in paths:
        cur = p
        for _ in range(hops):
            r = req(opener(), cur)
            if r["code"] not in (301, 302, 303, 307, 308):
                break
            loc = urllib.parse.urlparse(urllib.parse.urljoin(B + cur, (r["h"] or {}).get("Location") or ""))
            if loc.netloc != host:
                sys.exit("PLAIN path %s redirects off this site (%s)" % (p, loc.netloc))
            cur = loc.path + ("?" + loc.query if loc.query else "")
        else:
            sys.exit("PLAIN path %s did not settle in %d redirects" % (p, hops))
        out.append((cur, r["code"]))
    return out

if __name__ == "__main__":
    if WOO is None:
        WOO = has_woo()
    if WOO:
        if os.environ.get("SETUP", "1") != "0":
            setup()
        prods = products()
        if not prods:
            sys.exit("no purchasable products without a stock limit (SETUP=1, the default, makes 5)")
    else:
        BUYERS = 0.0
        # #760: where each page renders, so a redirect is never measured as the page.
        resolved = resolve_plain_codes(PLAIN)
        prods = [{"permalink": B + p, "label": lb} for lb, (p, _) in zip(PLAIN_LABELS, resolved)]
        if PLAIN_PROBE:
            # #3318: measure only the paths that answered 2xx once. The others are named, with the status they gave, and are never in the profile.
            dropped = dict((lb, c) for lb, (_, c) in zip(PLAIN_LABELS, resolved) if not (isinstance(c, int) and 200 <= c <= 299))
            prods = [x for x in prods if x["label"] not in dropped]
            print(json.dumps({"@event": "plain-probe", "kept": [x["label"] for x in prods], "dropped": dropped}), flush=True)
            if not prods:
                sys.exit("no PLAIN path answered 2xx: nothing to measure")
    if (ADMINS > 0 or CLEANUP) and not os.environ.get("ADMIN_PASSWORD"):
        sys.exit("ADMINS and CLEANUP need ADMIN_PASSWORD")
    before = {}
    if CLEANUP and WOO:
        ca = admin_login()
        if ca is None:
            sys.exit("CLEANUP: admin login failed before the run; nothing was run")
        before = stock_of(ca, [p["id"] for p in prods if "id" in p])
    allsteps = []
    # #704: the run's edges, as structured lines with the UTC time, so a count window (Workers Logs) can
    # hold the checkouts or the CLEANUP, never both. The first #704 window held both, and the cleanup's
    # order deletions (one purge each) read as "one purge per checkout".
    def mark(name):
        t = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        print(json.dumps({"@event": name, "t": t}), flush=True)
        return t
    mark("steps-start")
    for n in LEVELS:
        s = step(n, prods)
        allsteps.append(s)
        print(json.dumps(s), flush=True)
    summary = {"target": B, "woo": WOO, "load_mode": LOAD_MODE, "levels": LEVELS, "seconds_per_level": SECONDS, "buyers": BUYERS, "admins": ADMINS, "steps": allsteps}
    if CLEANUP:
        c0 = mark("cleanup-start")
        ca = admin_login()
        summary["cleanup"] = cleanup(ca, before) if ca is not None else {"error": "admin login failed after the run: clean up by hand", "orders_made": len(ORDERS), "runtag": RUNTAG}
        summary["cleanup_window"] = [c0, mark("cleanup-end")]
    if not any(s.get("max_wasm_mib") is not None for s in allsteps):
        summary["x-wasm-mib"] = "x-wasm-mib: not readable without the token"
    print(json.dumps(summary))
