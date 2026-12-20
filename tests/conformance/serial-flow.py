#!/usr/bin/env python3
"""serial-flow.py: the serial arm of the approach A per-statement measurement (pq1210, #2101 for #2100, #2083).

One admin, one request at a time, no overlap: the isolate sees a single request for the whole arm, so a per-statement
time measured in that window cannot include another request's CPU. Each round runs the wp arm's slow flows in this order:
  dashboard      GET    /wp-admin/
  quickdraft     POST   /wp-admin/post.php          (the Quick Draft form; its hidden fields and nonce come from the dashboard)
  edit_list      GET    /wp-admin/edit.php
  trash          GET    /wp-admin/post.php          (the trash link of that draft, nonce from edit.php)
  post_new       GET    /wp-admin/post-new.php
  rest_save      POST   /wp-json/wp/v2/posts        (a draft, X-WP-Nonce from the post-new page)
  rest_delete    DELETE /wp-json/wp/v2/posts/<id>   (force=true)
A login (round 0) comes first. 300 ms of sleep before EVERY request. No redirect is followed, no asset is fetched.

Environment: B (the site origin; https, or http for a loopback host only), ADMIN_PASSWORD, ADMIN_USER (default admin).
Usage: python3 -I serial-flow.py --out FILE [--rounds N] [--sleep-ms MS]     (N 1..50, default 10; MS 0..5000, default 300)
Output FILE: CSV, one line per request: round,step,method,path,status,wall_ms. The path has no query and numeric ids are
{id}. Nothing else is written there, and no nonce, cookie, body, password or query goes to the file, stdout or stderr.
Exit: 0 all steps as expected; 1 a step failed (stderr names the step and the status, and for a 3xx the Location path and the NAMES of its query keys, never a value); 2 bad usage.
"""
import argparse
import csv
import http.client
import json
import os
import re
import sys
import time
import urllib.parse
from html.parser import HTMLParser

SLEEP_MS = 300
ROUNDS_DEFAULT, ROUNDS_MIN, ROUNDS_MAX = 10, 1, 50
LOOPBACK = ("127.0.0.1", "localhost", "::1")
HEADER = ["round", "step", "method", "path", "status", "wall_ms"]
FORM_CT = {"Content-Type": "application/x-www-form-urlencoded"}


class Fail(Exception):
    """A step failed. The message holds the step, the status and words, never a value from the site."""


class _Form(HTMLParser):
    """The hidden inputs of one <form id=...>."""

    def __init__(self, form_id):
        super().__init__(convert_charrefs=True)
        self.form_id, self.inside, self.found, self.fields = form_id, False, False, {}

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "form":
            self.inside = a.get("id") == self.form_id
            self.found = self.found or self.inside
        elif tag == "input" and self.inside and (a.get("type") or "").lower() == "hidden" and a.get("name"):
            self.fields[a["name"]] = a.get("value") or ""

    def handle_endtag(self, tag):
        if tag == "form":
            self.inside = False


class _Links(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.hrefs = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            h = dict(attrs).get("href")
            if h:
                self.hrefs.append(h)


def hidden_fields(page, form_id):
    """The hidden inputs (name -> value) of <form id=form_id>, or None when the form is not on the page."""
    p = _Form(form_id)
    p.feed(page)
    return p.fields if p.found else None


def trash_nonce(page, post_id):
    """The _wpnonce of the trash link for post_id on an edit.php page (the &amp; of the href is decoded), or None."""
    p = _Links()
    p.feed(page)
    for href in p.hrefs:
        u = urllib.parse.urlsplit(href)
        if not u.path.endswith("/post.php"):
            continue
        q = urllib.parse.parse_qs(u.query)
        if q.get("action") == ["trash"] and q.get("post") == [str(post_id)] and q.get("_wpnonce"):
            return q["_wpnonce"][0]
    return None


_NONCE = r"([A-Za-z0-9]{6,32})"
_MIDDLEWARE = re.compile(r"createNonceMiddleware\(\s*[\"']" + _NONCE + r"[\"']")
_API_JSON = re.compile(r"[\"']nonce[\"']\s*:\s*[\"']" + _NONCE + r"[\"']")
_API_ENC = re.compile(r"%22nonce%22%3A%22" + _NONCE + r"%22")


def rest_nonce(page):
    """The REST nonce on a post-new.php page: the apiFetch nonce middleware, else wpApiSettings (JSON or URL-encoded). None if absent."""
    m = _MIDDLEWARE.search(page)
    if m:
        return m.group(1)
    i = page.find("wpApiSettings")
    if i >= 0:
        window = page[i:i + 4000]
        for rx in (_API_JSON, _API_ENC):
            m = rx.search(window)
            if m:
                return m.group(1)
    return None


def scrub_path(target):
    """What may be written for a request target: the path only (no query, no fragment), numeric ids as {id}, plain characters."""
    p = urllib.parse.urlsplit(target).path
    p = re.sub(r"/[0-9]+(?=/|$)", "/{id}", p)
    return p if re.fullmatch(r"/[A-Za-z0-9._/{}-]*", p) else "/?"


def _tokenish(word):
    """A word that may be a value: over 24 characters, or 12 or more with both a letter and a digit (a reset key, a nonce, a token)."""
    return len(word) > 24 or (len(word) >= 12 and re.search(r"[A-Za-z]", word) is not None and re.search(r"[0-9]", word) is not None)


def redirect_where(location, own_host):
    """Where a 3xx goes, for the failure line: the path, then the NAMES of the query keys (never a value, #2116/#2382). A Location is chosen by the
    site, so nothing of it is trusted: a path segment that may be a value becomes {x}, the path is cut at 80 characters, a query part without a raw
    '=' is skipped, a key with any character outside A-Za-z0-9_.- after decoding is skipped (not stripped), and a key that may be a value is skipped.
    At most 6 keys. A Location on another host is named 'other host' and nothing else of it."""
    try:
        u = urllib.parse.urlsplit(location or "")
    except ValueError:
        return "an unreadable Location"
    if u.hostname and u.hostname.lower() != (own_host or "").lower():
        return "other host"
    out = "/".join("{x}" if _tokenish(seg) else seg for seg in scrub_path(u.path or "/").split("/"))[:80]
    keys = []
    for part in u.query.split("&"):
        if "=" not in part:
            continue
        k = urllib.parse.unquote_plus(part.split("=", 1)[0])
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", k) or _tokenish(k) or k in keys:
            continue
        keys.append(k)
    return out + (" keys=" + ",".join(keys[:6]) if keys else "")


class Session:
    def __init__(self, base, sleep_ms, writer, flush):
        u = urllib.parse.urlsplit(base)
        if u.scheme == "https":
            self.conn_cls = http.client.HTTPSConnection
        elif u.scheme == "http" and u.hostname in LOOPBACK:
            self.conn_cls = http.client.HTTPConnection
        else:
            raise ValueError("B must be an https origin (http only for a loopback host)")
        if not u.hostname:
            raise ValueError("B has no host")
        self.host, self.port = u.hostname, u.port
        self.sleep_s, self.writer, self.flush, self.jar = sleep_ms / 1000.0, writer, flush, {}

    def _take_cookies(self, set_cookie_headers):
        for line in set_cookie_headers:
            nv = line.split(";", 1)[0]
            if "=" not in nv:
                continue
            k, v = nv.split("=", 1)
            k, v = k.strip(), v.strip()
            if v == "" or v == "deleted":
                self.jar.pop(k, None)
            else:
                self.jar[k] = v

    def request(self, rnd, step, method, target, body=None, headers=None, expect=(200,)):
        """One request, after the sleep. Returns (status, body bytes). Writes the CSV row, then raises Fail on an unexpected status."""
        time.sleep(self.sleep_s)
        h = {"User-Agent": "pf-serial-flow/1", "Accept": "*/*"}
        if self.jar:
            h["Cookie"] = "; ".join("%s=%s" % (k, v) for k, v in self.jar.items())
        h.update(headers or {})
        conn = self.conn_cls(self.host, self.port, timeout=120)
        status, data, cookies, loc = 0, b"", [], ""
        t0 = time.perf_counter()
        err = None
        try:
            conn.request(method, target, body=body, headers=h)
            r = conn.getresponse()
            data, status = r.read(), r.status
            cookies = [v for k, v in r.getheaders() if k.lower() == "set-cookie"]
            loc = r.getheader("Location") or ""
        except (OSError, http.client.HTTPException) as e:
            err = type(e).__name__   # the class only: a message can carry the target
        finally:
            conn.close()
        ms = (time.perf_counter() - t0) * 1000.0
        self._take_cookies(cookies)
        self.writer.writerow([rnd, step, method, scrub_path(target), status, "%.1f" % ms])
        self.flush()
        if err:
            raise Fail("round %d step %s: no answer (%s)" % (rnd, step, err))
        if status not in expect:
            go = (", redirect to " + redirect_where(loc, self.host)) if 300 <= status < 400 else ""
            raise Fail("round %d step %s: HTTP %d, expected %s%s" % (rnd, step, status, "/".join(str(x) for x in expect), go))
        return status, data


def login(s, user, password):
    s.jar["wordpress_test_cookie"] = "WP Cookie check"
    form = urllib.parse.urlencode({"log": user, "pwd": password, "wp-submit": "Log In",
                                   "redirect_to": "/wp-admin/", "testcookie": "1"}).encode()
    s.request(0, "login", "POST", "/wp-login.php", form, FORM_CT, (302,))
    if not any(k.startswith("wordpress_logged_in_") for k in s.jar):
        raise Fail("step login: no logged-in cookie came back (wrong password, or a login challenge is on)")


def one_round(s, rnd):
    _, dash = s.request(rnd, "dashboard", "GET", "/wp-admin/")
    qf = hidden_fields(dash.decode("utf-8", "replace"), "quick-press")
    if not qf or "_wpnonce" not in qf or "post_ID" not in qf:
        raise Fail("round %d step quickdraft: the Quick Draft form, its nonce or its post id is not on the dashboard" % rnd)
    post_id = qf["post_ID"]
    form = dict(qf)
    form.setdefault("action", "post-quickdraft-save")
    form.update({"title": "pf serial probe %d" % rnd, "content": "serial flow draft", "save": "Save Draft"})
    s.request(rnd, "quickdraft", "POST", "/wp-admin/post.php", urllib.parse.urlencode(form).encode(), FORM_CT, (200, 302))
    _, lst = s.request(rnd, "edit_list", "GET", "/wp-admin/edit.php")
    tn = trash_nonce(lst.decode("utf-8", "replace"), post_id)
    if not tn:
        raise Fail("round %d step trash: no trash link for the new draft on edit.php" % rnd)
    s.request(rnd, "trash", "GET", "/wp-admin/post.php?" + urllib.parse.urlencode({"post": post_id, "action": "trash", "_wpnonce": tn}),
              None, None, (200, 302))
    _, pn = s.request(rnd, "post_new", "GET", "/wp-admin/post-new.php")
    rn = rest_nonce(pn.decode("utf-8", "replace"))
    if not rn:
        raise Fail("round %d step rest_save: no REST nonce on post-new.php" % rnd)
    _, made = s.request(rnd, "rest_save", "POST", "/wp-json/wp/v2/posts",
                        json.dumps({"title": "pf serial probe rest %d" % rnd, "status": "draft"}).encode(),
                        {"Content-Type": "application/json", "X-WP-Nonce": rn}, (201,))
    try:
        new_id = int(json.loads(made.decode("utf-8", "replace"))["id"])
    except (ValueError, KeyError, TypeError):
        raise Fail("round %d step rest_delete: the REST draft answer has no integer id" % rnd)
    s.request(rnd, "rest_delete", "DELETE", "/wp-json/wp/v2/posts/%d?force=true" % new_id, None, {"X-WP-Nonce": rn}, (200,))


def main(argv, env):
    ap = argparse.ArgumentParser(prog="serial-flow.py", add_help=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--rounds", type=int, default=ROUNDS_DEFAULT)
    ap.add_argument("--sleep-ms", type=int, default=SLEEP_MS)
    try:
        a = ap.parse_args(argv)
    except SystemExit as e:
        return 2 if e.code else 0
    if not ROUNDS_MIN <= a.rounds <= ROUNDS_MAX:
        print("serial-flow: --rounds must be %d to %d" % (ROUNDS_MIN, ROUNDS_MAX), file=sys.stderr)
        return 2
    if not 0 <= a.sleep_ms <= 5000:
        print("serial-flow: --sleep-ms must be 0 to 5000", file=sys.stderr)
        return 2
    base, pw = env.get("B", ""), env.get("ADMIN_PASSWORD", "")
    if not base or not pw:
        print("serial-flow: B and ADMIN_PASSWORD must be set in the environment", file=sys.stderr)
        return 2
    try:
        fd = os.open(a.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", newline="") as f:
            w = csv.writer(f, lineterminator="\n")
            w.writerow(HEADER)
            try:
                s = Session(base, a.sleep_ms, w, f.flush)
            except ValueError as e:
                print("serial-flow: %s" % e, file=sys.stderr)
                return 2
            login(s, env.get("ADMIN_USER", "admin"), pw)
            for rnd in range(1, a.rounds + 1):
                one_round(s, rnd)
    except Fail as e:
        print("serial-flow: FAILED: %s" % e, file=sys.stderr)
        return 1
    except Exception as e:
        frame = e.__traceback__
        while frame.tb_next is not None:
            frame = frame.tb_next
        filename = os.path.basename(frame.tb_frame.f_code.co_filename)
        print("serial-flow: FAILED: %s at %s:%d" % (type(e).__name__, filename, frame.tb_lineno), file=sys.stderr)
        return 1
    print("serial-flow: %d rounds, every step as expected" % a.rounds)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], os.environ))
