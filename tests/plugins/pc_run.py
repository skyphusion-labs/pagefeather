#!/usr/bin/env python3
"""Sprint pc1202 per-plugin runner (#1649 item 2). Use on a pc1202 THROWAWAY only, from the throwaway box (TM-PC1202).

    PC_BASE=https://<throwaway> PC_ZONE=<our zone> PC_ADMIN_PASSWORD=... PC_OP_TOKEN=<the site's operator token> [PC_BUILD_ID=<expected>] \\
    PC_SECRET_VALUES_FILE=<values> \\
      python3 -I tests/plugins/pc_run.py --tier b-dosql|a --events <events.jsonl> --identity <record> --work <dir> --out <dir> [--only a,b]

The protocol (epic #1649, with ruling D1): the plugin is already in the build (PLUGINS= through fetch.sh), so step 1
is not here. For each plugin, one at a time: (2) activate in wp-admin; (3) load the dashboard, the plugin's own settings
page, the front page, and the one feature if this file has an executor for it; (4) read the site's own events in the
plugin's window; (5) deactivate and confirm the site answers as before.

Controls (RV-1653 B3). The two controls (classic-editor, pc-known-bad) run first, again after every 10 plugins, and last.
A control passes only on its exact expected evidence (pc_lib.controls_ok): read back as present in the build, a live event
reader in its window, the fixture's own php-fatal (file and line) and, on b-dosql, its SQL event. When a control is wrong the
run stops with exit 3; the rows since the last good control are dropped, and only rows confirmed by a good control are
published. Every window must hold at least one line of the site's own log (the reader liveness check): a window with none
is `not classified`, never `works`.

What leaves (RV-1653 B1, B2): fixed columns only (pc_lib.make_row, validated field by field against the pins), then masked
by value and scanned independently. The values file (PC_SECRET_VALUES_FILE) is REQUIRED and must hold the admin password,
every token in use and one value per credential class (8, the laptop default). A caller that cannot hold all 8 (the box job holds 5)
names the classes it holds, a fixed list: PC_VALUE_CLASSES (comma list) with PC_VALUE_CLASS_FILE (class=value lines); every declared class
needs a value, an unknown class, an empty list or a held-but-undeclared class is refused (RULING VALS-CLASSES, #1649). What does not leave: the private evidence file in --work (event
text, call ids, files, steps), which is never in the publish list.

Rules that are code, not habit (each has a test in pc_test.py):
  - x-spike-token is sent only by Site.req(op=True), only to the tier's ONE exact route (pc_lib.OP_ROUTES: b-dosql /_build,
    kind a /_cron-build, never /_ping), only to read the build id (pc_lib.read_build_id), never while a plugin window is
    open, and with no redirect followed; the build id is read at the start and before every control run, and a change or an
    unreadable answer stops the run ("build id not read"; no row is written from that state); the token comes from
    PC_OP_TOKEN only (it must be in the values file), and SPIKE_TOKEN in the environment refuses the start;
  - events are read from a JSONL export of the site's own log lines (key `m`; each line has ts in ms), in the window;
  - (RULING PC-CLOCK) in a live run the window is [start marker row, end marker row) on the LOG clock (pc_events.find_marker), never the box clock; --events keeps the box clock;
  - the admin password is given to wp-login.php once per identity record, on a site with no plugin active but the controls.
Events: the live reader (the Workers log API with the log-read token) is pc_events.py; it writes the same JSONL."""
import argparse, datetime, http.cookiejar, json, os, re, sys, time, urllib.error, urllib.parse, urllib.request, uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pc_lib as P  # noqa: E402

BAD = (b"There has been a critical error", b"Fatal error", b"Parse error", b"could not be activated because it triggered a fatal")
CONTROLS = ("classic-editor", "pc-known-bad")  # the default control set; --controls pc-known-bad is the one-plugin bundle (S2-ONE)
CONTROL_EVERY = 10
ALLOWED_HEADERS = ("x-wp-nonce",)  # the one header an executor may add (the REST nonce a page printed)
TOKEN_ENVS = ("PC_OP_TOKEN", "PC_LOG_TOKEN", "CLOUDFLARE_API_TOKEN")  # a token in the environment must be in the values file


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


class Site:
    """One throwaway. Cookie login only for the plugin window. A token, if one is given, is used only for op=True
    requests, and those are refused while a plugin window is open."""

    def __init__(self, base, op_token=None, tier=None):
        self.base = base.rstrip("/")
        self._op = op_token
        self.tier = tier
        self.window = False
        self.jar = http.cookiejar.CookieJar()
        self.o = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar), NoRedirect)

    def req(self, path, data=None, op=False, timeout=120, headers=None):
        if op and self.window:
            raise RuntimeError("an operator request in a plugin window: refused (MUST 4)")
        h = {"User-Agent": "pc1202-harness"}
        h.update(P.header_for(path, self._op if op else None, self.tier))
        h.update({k: v for k, v in (headers or {}).items() if k.lower() in ALLOWED_HEADERS})  # an ALLOWLIST (RV-1655 S2): no credential header, in any spelling
        if isinstance(data, dict):
            data = urllib.parse.urlencode(data).encode()
        r = urllib.request.Request(self.base + path, data=data, headers=h)
        try:
            resp = self.o.open(r, timeout=timeout)
            return {"code": resp.status, "body": resp.read(), "loc": resp.headers.get("Location") or ""}
        except urllib.error.HTTPError as e:
            return {"code": e.code, "body": e.read(), "loc": e.headers.get("Location") or ""}
        except Exception as e:  # a timeout or a reset is a result, not a crash
            return {"code": "EXC", "body": b"", "loc": "", "err": type(e).__name__}

    def get(self, path):
        r = self.req(path)
        for _ in range(3):  # a plugin sends the first admin visit to its welcome page
            if r["code"] not in (301, 302) or "/wp-admin/" not in r["loc"]:
                break
            r = self.req(r["loc"][r["loc"].index("/wp-admin/"):])
        return r

    def login(self, user, pw):
        self.req("/wp-login.php")
        r = self.req("/wp-login.php", {"log": user, "pwd": pw, "wp-submit": "Log In", "redirect_to": "/wp-admin/", "testcookie": "1"})
        return r["code"] == 302


def ok(r, admin=False):
    if r["code"] != 200 or any(b in r["body"] for b in BAD):
        return False
    return (b'id="wpbody-content"' in r["body"] or bool(re.search(rb'<body[^>]*\bwp-admin\b', r["body"]))) if admin else True


def plugin_row(html, slug):
    """The <tr> of one plugin on plugins.php, found by data-plugin="<dir>/..." (the file path core always writes). NOT by
    data-slug: that is the update-data slug or a sanitized plugin NAME, not the directory (RV2-1653 S2)."""
    m = re.search(rb'<tr\b[^>]*\sdata-plugin="' + re.escape(slug.encode()) + rb'/[^"]*"[^>]*>(.*?)</tr>', html, re.S)
    return m.group(1) if m else None


def not_proven_off(html):
    """Every plugin dir on plugins.php whose row does NOT show an activate link. An activate link is the positive proof
    that the plugin is off; a missing deactivate link proves nothing (RV2-1653 B1)."""
    out = []
    for m in re.finditer(rb'<tr\b[^>]*\sdata-plugin="([^"/]+)/[^"]*"[^>]*>(.*?)</tr>', html, re.S):
        if not action_link(m.group(2), "activate"):
            out.append(m.group(1).decode(errors="replace"))
    return out


class SiteDirty(Exception):
    """A plugin could not be proven off after its window. Every later window would be measured with it active.
    .row is that window's row (RULING BRICK: after a `breaks` verdict it is data, after anything else it is an integrity stop)."""
    def __init__(self, slug, row=None, priv=None):
        super().__init__(slug)
        self.row = row
        self.priv = priv


def action_link(row, action):
    m = re.search(rb'href="([^"]*action=' + action.encode() + rb'[^"]*)"', row or b"")
    if not m:
        return None
    u = m.group(1).decode().replace("&amp;", "&")
    return u[u.index("/wp-admin/"):] if "/wp-admin/" in u else "/wp-admin/" + u.lstrip("/")


def settings_link(row):
    for m in re.finditer(rb'<a href="([^"]+)"[^>]*>\s*(?:Settings|Dashboard|Configure|Manage)\s*</a>', row or b"", re.I):
        u = m.group(1).decode().replace("&amp;", "&")
        if "action=" not in u:
            return u[u.index("/wp-admin/"):] if "/wp-admin/" in u else "/wp-admin/" + u.lstrip("/")
    return None


# One executor per plugin that has one (returns True/False). A plugin with none reports its feature as not-run.
import pc_features as PF  # noqa: E402
FEATURES = PF.EXECUTORS


MARK_SLACK_MS = 20000  # RULING PC-CLOCK: a marker row is looked for this far either side of the box clock time of its request (the box clock was measured 0.6 s off the log clock)
LIVE_POLL_BOUND = 180  # RULING S2H3: seconds from the end marker a live run waits for the window to be complete (the bound)
LIVE_POLL_FLOOR = 35  # and the least it waits after the marker before counting (measured export lag max 30.2 s, plus a margin)
POLL_INTERVAL = 5.0


def http_code(r):
    """The status of a marker request as an integer for the CLOCK line (-1 when the request raised: a timeout is a result, not a crash)."""
    c = r.get("code") if isinstance(r, dict) else None
    return c if isinstance(c, int) and not isinstance(c, bool) else -1


def marker_bounds(events_fn, mk_s, mk_e, s_box, e_box):
    """RULING PC-CLOCK: the window bounds on the LOG clock. mk_s and mk_e are the unique tokens of the start and end marker requests; s_box and e_box are the box clock
    (ms) just before and just after each request. Returns (t0, tm) = the log time of the start marker row and of the end marker row, or None while either row is not
    there yet (or the end is not after the start). Raises ReaderError like any read."""
    s = events_fn.find_marker(mk_s, s_box[0] - MARK_SLACK_MS, s_box[1] + MARK_SLACK_MS)
    e = events_fn.find_marker(mk_e, e_box[0] - MARK_SLACK_MS, e_box[1] + MARK_SLACK_MS)
    if s is None or e is None or e <= s:
        return None
    return s, e


def run_plugin(site, plugin, events_fn, tier, build_id, settle=15, res=None, bound=0, interval=5.0, floor=0):
    """Steps 2 to 5 for one plugin. Returns (row, private). The row is the published shape; private holds what stays on the
    box: steps, the full event list, whether the plugin was listed, whether the event reader was alive in the window."""
    slug = plugin["slug"]
    polled = bound > 0
    if polled and not (hasattr(events_fn, "seen_since") and hasattr(events_fn, "count_before")):
        # M6 (RV9): a live poll NEVER falls back to the marker alone (the s2h2-a defect): a reader that cannot count is refused
        raise ValueError("the event reader has no seen_since and count_before: a poll with a bound never falls back to the end marker alone")
    steps = {k: "not-run" for k in ("activate", "dashboard", "settings", "front", "feature", "deactivate", "after")}
    # RULING PC-CLOCK: with a live reader (it can find a marker row) both window bounds come from the LOG clock: the rows of a unique start marker request and a
    # unique end marker request. The box clock is only where to look for them. Without it (tests, --events) the bounds are the box clock, as before.
    use_mk = polled and hasattr(events_fn, "find_marker")
    mk_s = mk_e = None
    s_box = e_box = None
    c_s = c_e = -1
    site.window = True
    try:
        t0 = int(time.time() * 1000)
        if use_mk:
            mk_s = "pc-start-" + uuid.uuid4().hex[:12]
            c_s = http_code(site.get("/" + mk_s + "/"))
            s_box = (t0, int(time.time() * 1000))
        page = site.get("/wp-admin/plugins.php")
        row = plugin_row(page["body"], slug)
        listed = row is not None
        link = action_link(row, "activate")
        if link is None:
            steps["activate"] = "fail"  # not listed, or already active: nothing to run
        else:
            r = site.get(link)
            pg = site.get("/wp-admin/plugins.php")
            now = plugin_row(pg["body"], slug)
            active = now is not None and action_link(now, "deactivate") is not None
            steps["activate"] = "ok" if (active and not any(b in r["body"] + pg["body"] for b in BAD)) else "fail"
            if active and res:
                res.add("plugin-active", slug)
        if steps["activate"] == "ok":
            steps["dashboard"] = "ok" if ok(site.get("/wp-admin/"), True) else "fail"
            s = settings_link(plugin_row(site.get("/wp-admin/plugins.php")["body"], slug))
            steps["settings"] = ("ok" if ok(site.get(s), True) else "fail") if s else "not-run"
            steps["front"] = "ok" if ok(site.get("/?pc=" + uuid.uuid4().hex[:8])) else "fail"
            ex = FEATURES.get(slug)
            if ex:
                try:
                    got = ex(site)
                    steps["feature"] = got if got == "ok-no-mail" else ("ok" if got else "fail")
                except Exception:
                    steps["feature"] = "fail"
        pg = site.get("/wp-admin/plugins.php")
        d = action_link(plugin_row(pg["body"], slug), "deactivate")  # also after a failed step: a plugin left active is a leak
        if d:
            site.get(d)
            pg = site.get("/wp-admin/plugins.php")
            steps["deactivate"] = "ok" if action_link(plugin_row(pg["body"], slug), "activate") else "fail"
        # OFF is proven by an activate link on the plugin's row (RV2-1653 B1), or by the plugin not being in the build at all
        off = (not listed) or action_link(plugin_row(pg["body"], slug), "activate") is not None
        steps["after"] = "ok" if (ok(site.get("/wp-admin/"), True) and ok(site.get("/?pc=" + uuid.uuid4().hex[:8]))) else "fail"
        time.sleep(0.005)  # log times are whole milliseconds: the marker must be later than every request before it
        tm = int(time.time() * 1000)
        if use_mk:
            mk_e = "pc-end-" + uuid.uuid4().hex[:12]
            c_e = http_code(site.get("/" + mk_e + "/"))  # the end marker (a unique path: the log keeps the path, not the query): its row is the window end and the liveness proof
            e_box = (tm, int(time.time() * 1000))
        else:
            site.get("/?pc-end=" + uuid.uuid4().hex[:8])  # the end marker: the log must reach this request before the window is read (liveness)
        time.sleep(settle)  # the log export lags the request: a first pause only, the poll below is what waits
        t1 = int(time.time() * 1000)
    finally:
        site.window = False
    # LIVENESS (RULING S2H3, after s2h2-a): the end-marker row is NECESSARY, not sufficient: the log exports rows out of order, so a visible marker does not mean the
    # window's own earlier rows (a plugin's late php-fatal) are there yet. After the marker is visible AND `floor` s have passed since tm, the count of our rows in
    # [t0, tm) is polled every `interval` s until two consecutive counts are equal; then ONE read of the same window, rows read equal rows counted (pc_events.read_window).
    # The bound (s, from tm) spent = not alive, never a quiet window. Every ReaderError on the way (a short read among them) is counted in priv["retries"].
    # bound 0 (tests, --events): one pass, no waiting. A reader without count_before is read as before (one pass).
    got, alive, retries, prev, first = [], False, 0, None, None
    floor_t, deadline = tm / 1000.0 + floor, tm / 1000.0 + bound
    tbox, wlo, whi, bnd = (t0, tm), t0, tm, None  # the window [wlo, whi): the box clock until the markers give the log clock
    while True:
        try:
            if polled:
                if use_mk and bnd is None:
                    bnd = marker_bounds(events_fn, mk_s, mk_e, s_box, e_box)
                    if bnd:
                        wlo, whi = bnd[0] + 1, bnd[1]  # the rows AFTER the start marker row and BEFORE the end marker row: a row of the request before the marker is not ours
                if (bnd is not None if use_mk else events_fn.seen_since(tm, int(time.time() * 1000))) and time.time() >= floor_t:
                    n = events_fn.count_before(wlo, whi - 1)
                    if prev is not None and n == prev:
                        got = events_fn(wlo, whi - 1)
                        alive, first = True, n
                    prev = n
                else:
                    prev = None
            elif hasattr(events_fn, "seen_since"):
                alive = bool(events_fn.seen_since(tm, t1))
                if alive:
                    got = events_fn(t0, t1)
            else:
                got = events_fn(t0, t1)
                alive = any(e["ts"] >= tm for e in got)
        except P.ReaderError:  # ANY failed, capped or short read is never a quiet window (RV-1655 B1): no lines, not alive
            got, alive, prev = [], False, None
            retries += 1
        if alive or not polled or time.time() >= deadline:
            break
        time.sleep(interval)
    if polled:
        t1 = int(time.time() * 1000)
    ev = [e for e in got if e["ts"] < whi]
    if not polled:
        first = len(ev)
    date = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    prow = P.make_row(plugin, tier, build_id, date, steps, ev, reader_alive=alive, listed=listed)
    return prow, {"slug": slug, "tier": tier, "steps": steps, "listed": listed, "alive": alive, "off": off, "events": ev, "t0": wlo, "t1": t1, "tm": whi, "retries": retries, "markers_wanted": use_mk, "clock": ({"t0_box": t0, "tm_box": tm, "start_off": bnd[0] - s_box[0], "end_off": bnd[1] - e_box[0], "start_code": c_s, "end_code": c_e} if bnd else None), "row": prow,
                  "polled": polled, "count": first, "final": first, "reclassified": False}


def window_count(events_fn, t0, tm, polled):
    """The count of the plugin window [t0, tm) (ms): the reader's own count when it polled, else the rows of a read."""
    if polled:
        return events_fn.count_before(t0, tm - 1)
    return len([e for e in events_fn(t0, tm - 1) if e["ts"] < tm])


RECOUNT_TRIES = 3


def confirm_window(events_fn, plugin, priv, tier, build_id, tries=RECOUNT_TRIES):
    """RULING RV9 M5(a): a plugin's row is PROVISIONAL until its bundle's END control passes. Then its window [t0, tm) is counted again. A count that changed since the
    read means rows were exported late: the window is read again and classified again on the full rows (the later read wins; `reclassified` and the new count go in
    the evidence). A recount that cannot be made, or never settles, leaves the window unconfirmed (reader_alive false: a quiet `works` is `not classified`).
    Returns (row, priv)."""
    out = dict(priv)
    if not priv["alive"]:
        out["settled"] = False  # RV11 N8: nothing was read, so nothing settled (a control recount reads this key of every control)
        return priv["row"], out  # nothing was read: the row is already not classified
    t0, tm, cur, ev, reread, retries, confirmed = priv["t0"], priv["tm"], priv["count"], priv["events"], False, 0, False
    for _ in range(tries):
        try:
            n = window_count(events_fn, t0, tm, priv["polled"])
            if n == cur:
                confirmed = True
                break
            ev = [e for e in events_fn(t0, tm - 1) if e["ts"] < tm]
            cur, reread = n, True
        except P.ReaderError:
            retries += 1
    row = priv["row"]
    if reread or not confirmed:
        row = P.make_row(plugin, tier, build_id, priv["row"]["date"], priv["steps"], ev, reader_alive=confirmed, listed=priv["listed"])
    out.update(events=ev, final=cur, retries=priv["retries"] + retries, reclassified=reread, row=row, settled=confirmed)
    return row, out


def control_recount(events_fn, plugin, priv, tier, build_id, floor, bound, interval=POLL_INTERVAL):
    """RULING RV10 M10: the recount of a FAILED control WAITS. A failed control is waiting for a row that has not been exported yet, so one instant read proves nothing.
    From the control's own end marker (tm) it waits at least `floor` s, then polls the window's count every `interval` s: a count that differs from the first read
    and is then equal twice in a row is SETTLED (the window is read again and classified again, the later read wins; a changed count is read again even if it never settles, and M9 then refuses it). A count that never changes is not a
    change: it waits out the bound (s from tm) and the row stays as it was. Returns (row, priv); priv["settled"] is True only for two equal counts after a change
    or an unchanged count to the bound, and priv["alive"] drops to False if the reader stopped seeing the end marker or a read failed at the end.
    bound 0 (no live reader): one instant recount, as confirm_window does.
    RV11 N9/N21: the one extra count after the bound follows the first with no wait; it runs only after the bound and can settle a count but cannot pass a control by itself."""
    if not priv["alive"] or bound <= 0 or not priv["polled"]:
        return confirm_window(events_fn, plugin, priv, tier, build_id)
    t0, tm, first = priv["t0"], priv["tm"], priv["count"]
    floor_t, deadline = tm / 1000.0 + floor, tm / 1000.0 + bound
    prev, cur, retries, settled, seen, samples = None, first, 0, False, False, 0  # samples: counts that were really read (RV11 N10)
    while True:
        try:
            now = time.time()
            if now >= floor_t:
                seen = bool(events_fn.seen_since(tm, int(now * 1000)))
                n = events_fn.count_before(t0, tm - 1)
                samples += 1
                if n != first and prev is not None and n == prev:
                    cur, settled = n, True
                    break
                prev = n
                cur = n
        except P.ReaderError:
            prev, retries = None, retries + 1
        if time.time() >= deadline:
            break
        time.sleep(interval)
    if not settled and samples == 1 and cur != first:
        # RV11 N9: a recount that started after the bound took ONE count, so no two counts could be compared. One more count after the bound (one request): equal = settled.
        try:
            n = events_fn.count_before(t0, tm - 1)
            samples += 1
            if n == cur:
                settled = True
            else:
                cur = n
        except P.ReaderError:
            retries += 1
    out = dict(priv)
    row = priv["row"]
    ev = priv["events"]
    reread = False
    if cur != first:  # read it again even when the count never settled: the guard (M9) decides, not this read
        try:
            ev = [e for e in events_fn(t0, tm - 1) if e["ts"] < tm]
            reread = True
            row = P.make_row(plugin, tier, build_id, priv["row"]["date"], priv["steps"], ev, reader_alive=True, listed=priv["listed"])
        except P.ReaderError:
            retries, settled = retries + 1, False
    if samples and not settled and cur == first:
        settled = True  # an unchanged count to the bound: nothing arrived, nothing changed (the control still fails as it did). With NO count read (every poll failed) nothing is settled (RV11 N10)
    out.update(events=ev, final=cur, retries=priv["retries"] + retries, reclassified=reread, row=row, settled=settled, alive=priv["alive"] and seen and samples > 0)
    return row, out


def recount_passes(privs):
    """RULING RV10 M9: the controls may be judged again only when a control was read again, every control's recount settled (a control that was not alive settled nothing), and no count went down."""
    return any(p["reclassified"] for p in privs) and all(p["settled"] and p["final"] >= p["count"] for p in privs)


def clock_line(slug, priv):
    """RULING PC-CLOCK: one stderr line per live window with its box and log clock readings (integers only): start_off is the start marker row's log time minus the box
    time just before that request, end_off the same for the end marker. A box clock ahead of the log clock shows as a small or negative number; the normal value is the
    request time. `markers=none` = a live window whose marker rows were not both found (its row is not classified)."""
    c = priv.get("clock")
    if c:
        return "CLOCK %s box_t0=%d box_tm=%d log_t0=%d log_tm=%d start_off=%d end_off=%d start_code=%d end_code=%d" % (slug, c["t0_box"], c["tm_box"], priv["t0"], priv["tm"], c["start_off"], c["end_off"], c["start_code"], c["end_code"])
    return "CLOCK %s markers=none" % slug if priv.get("polled") and priv.get("markers_wanted") else None


def window_line(slug, priv):
    """M5(b): one stderr line per window (it ships in pc-run-<slug>.log): integers and the pinned slug only. final `-` = never confirmed."""
    f = lambda v: "-" if v is None else "%d" % v
    st = {True: "1", False: "0"}.get(priv.get("settled"), "-")  # RV11 N10: 1 = two equal counts or an unchanged count to the bound, 0 = never settled, - = no recount
    return "WINDOW %s t0=%d tm=%d first=%s final=%s retries=%d reclassified=%d settled=%s" % (slug, priv["t0"], priv["tm"], f(priv["count"]), f(priv["final"]), priv["retries"], 1 if priv["reclassified"] else 0, st)


def event_classes_line(slug, evs):
    """R2: one stderr line for a control window that failed: the event classes (m) and integer counts, nothing else. A class that is not in pc_lib OUR_EVENTS prints as `other`."""
    n = {}
    for e in evs:
        m = e.get("m") or e.get("@event")
        m = m if m in P.OUR_EVENTS else "other"  # RV10 M11: a fixed list (the site's own event names pc_lib reads), never a name the site chose
        n[m] = n.get(m, 0) + 1
    return "CONTROL EVENTS %s: %s" % (slug, " ".join("%s=%d" % kv for kv in sorted(n.items())) or "none")


def file_events(path):
    """events_fn over a JSONL export of the site's own log lines. Each line: ts (ms) and the event fields (key m).
    Every line of the window is returned, ours or not: that is what proves the reader is alive."""
    def fn(t0, t1):
        out = []
        for line in open(path, errors="replace"):
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if isinstance(e, dict) and isinstance(e.get("ts"), (int, float)) and t0 <= e["ts"] <= t1 and (e.get("m") or e.get("@event")):
                out.append(e)
        return out
    return fn


def read_list(path):
    out = []
    for line in open(path):
        if not line.strip() or line.startswith("#"):
            continue
        head = line.split(" | ")[0].split()
        out.append({"slug": head[0], "version": head[1], "sha": head[2], "group": head[4] if len(head) > 4 else "?"})
    return out


def refuse(msg):
    print("refused: " + msg, file=sys.stderr)
    return 2


def site_name(host):
    """The site's name from its host: the first label, and a Workers for Platforms dispatcher host is `wp-<site>.<sub>.workers.dev`, so a
    leading `wp-` is dropped only when the rest starts with pc1202 (`wp-other` stays `wp-other` and is refused)."""
    label = host.split(".")[0]
    return label[3:] if label.startswith("wp-pc1202") else label


def zone_ok(base, zone):
    """N3: https and our zone, the first label starts with pc1202. PC_ALLOW_LOCAL=1 (tests only) allows http on *.localhost."""
    u = urllib.parse.urlsplit(base)
    host = u.hostname or ""
    if not site_name(host).startswith("pc1202"):
        return False
    if os.environ.get("PC_ALLOW_LOCAL") == "1" and host.endswith(".localhost"):
        return True
    return u.scheme == "https" and bool(zone) and host.endswith("." + zone)


def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument("--tier", required=True, choices=P.TIERS)
    ap.add_argument("--events", help="a JSONL export of the site's own log lines (tests, or a saved export)")
    ap.add_argument("--live", action="store_true", help="read the events live (pc_events.py: PC_ACCOUNT_ID, PC_SERVICE, PC_LOG_TOKEN)")
    ap.add_argument("--identity", required=True)
    ap.add_argument("--work", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--list", default=os.path.join(HERE, "pc-top.txt"))
    ap.add_argument("--only")
    ap.add_argument("--controls", default=",".join(CONTROLS), help="the controls this run owes: both (default) or pc-known-bad alone (a bundle of one plugin plus the fixture, S2-ONE)")
    ap.add_argument("--base-active", default="", help="slugs the base build keeps ACTIVE (WooCommerce on the pc1202 sites): not stray, never run as a plugin")
    ap.add_argument("--settle", type=int, default=15, help="a first pause after the end marker, before the liveness poll")
    ap.add_argument("--poll-bound", type=int, default=None, help="seconds from the end marker the window-complete poll waits; --live: default 180 and never less; --events: default 0 (one pass)")
    ap.add_argument("--poll-floor", type=int, default=None, help="seconds after the end marker before the window rows are counted; --live: default 35 and never less (measured export lag max 30.2 s); --events: default 0")
    a = ap.parse_args(argv)
    if "SPIKE_TOKEN" in os.environ:
        return refuse("SPIKE_TOKEN is in the environment; the plugin window must not carry the operator token (MUST 4)")
    env = os.environ
    base, pw, want_build = env.get("PC_BASE", ""), env.get("PC_ADMIN_PASSWORD", ""), env.get("PC_BUILD_ID", "")
    if not (base and pw and env.get("PC_OP_TOKEN")):
        return refuse("PC_BASE, PC_ADMIN_PASSWORD and PC_OP_TOKEN are all needed (the build id is read from the live site)")
    if want_build and not P.BUILD_ID_RE.fullmatch(want_build):
        return refuse("PC_BUILD_ID is not a build id (build-id.sh format)")
    if not zone_ok(base, env.get("PC_ZONE", "")):
        return refuse("the site must be https, in PC_ZONE, with a name that starts with pc1202")
    host = urllib.parse.urlsplit(base).hostname
    vf = env.get("PC_SECRET_VALUES_FILE")
    if not vf:
        return refuse("PC_SECRET_VALUES_FILE is required (the admin password, every token in use, one value per credential class)")
    try:
        values = P.R.load_values(vf)
        classes, labelled = P.classes_from_env(env)
        P.check_values(values, [pw] + [env[t] for t in TOKEN_ENVS if env.get(t)], classes, labelled)
    except (OSError, ValueError) as e:
        return refuse("values file: %s" % e)
    try:
        rec = json.load(open(a.identity))
    except (OSError, ValueError):
        return refuse("--identity must be the record that pc_lib.py identity wrote")
    if rec.get("source") != P.IDENTITY_SOURCE or rec.get("site") != site_name(host) or rec.get("login_used") is not False:
        return refuse("the identity record is not for this site, or its login is already used (install a new identity)")
    try:
        plugins = read_list(a.list) + [{"slug": "pc-known-bad", "version": "1.0.0", "sha": "", "group": "control"}]
        P.validate_pins(plugins)
        expected = json.load(open(os.path.join(HERE, "..", "fixtures", "pc-known-bad", "EXPECTED.json")))
    except (OSError, ValueError, IndexError) as e:
        return refuse("plugin list or EXPECTED.json: %s" % type(e).__name__)
    ctl = tuple(a.controls.split(","))
    keep_on = tuple(x for x in a.base_active.split(",") if x)
    if ctl not in (CONTROLS, ("pc-known-bad",)) or not all(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,60}", x) for x in keep_on) or any(x in CONTROLS for x in keep_on):
        return refuse("--controls must be classic-editor,pc-known-bad or pc-known-bad; --base-active must be plain slugs that are not controls")
    byslug = {p["slug"]: p for p in plugins}
    pins = {p["slug"]: p for p in plugins}
    want = [s for s in (a.only.split(",") if a.only else [p["slug"] for p in plugins]) if s in byslug and s not in ctl and s not in keep_on]
    if bool(a.events) == a.live:
        return refuse("exactly one of --events and --live")
    bound = a.poll_bound if a.poll_bound is not None else (LIVE_POLL_BOUND if a.live else 0)
    floor = a.poll_floor if a.poll_floor is not None else (LIVE_POLL_FLOOR if a.live else 0)
    if bound < 0 or floor < 0 or (a.live and (bound < LIVE_POLL_BOUND or floor < LIVE_POLL_FLOOR)):
        return refuse("--poll-bound must be at least %d and --poll-floor at least %d seconds with --live (the log export lags the request by up to 30 s and out of order)" % (LIVE_POLL_BOUND, LIVE_POLL_FLOOR))
    if a.live:
        import pc_events as EV
        try:
            events = EV.from_env(env, lambda m: print(m, file=sys.stderr))
        except ValueError as e:
            return refuse(str(e))
    else:
        events = file_events(a.events)
    if bound > 0 and not (hasattr(events, "seen_since") and hasattr(events, "count_before")):
        return refuse("the event reader cannot count a window (seen_since and count_before); a poll with a bound never falls back to the end marker alone")
    if bound > 0 and not hasattr(events, "find_marker"):
        return refuse("the event reader cannot find a marker row (find_marker); a live window never falls back to the box clock (RULING PC-CLOCK)")
    work, out = os.path.realpath(a.work), os.path.realpath(a.out)
    if work == out or out.startswith(work + os.sep) or work.startswith(out + os.sep):
        return refuse("--out and --work must be separate directories, neither inside the other")
    os.makedirs(work, mode=0o700, exist_ok=True)
    os.chmod(work, 0o700)
    res = P.Resources(os.path.join(work, "resources.jsonl"), values)
    res.add("run", site_name(host))
    site = Site(base, env["PC_OP_TOKEN"], a.tier)
    build = P.read_build_id(site, a.tier)
    if build is None or (want_build and build != want_build):
        return refuse("build id not read%s" % ("" if build is None else " as expected (PC_BUILD_ID differs from the live site)"))
    rec["login_used"] = True  # written BEFORE the post: a failed login is also a spent identity (RV2-1653 N2, TM-PC1202 T3)
    with open(a.identity, "w") as f:
        json.dump(rec, f, sort_keys=True)
        f.write("\n")
    if not site.login(env.get("PC_ADMIN_USER", "admin"), pw):
        print("login failed; the identity is spent, install a new one (a site that needs a new password is a new site)", file=sys.stderr)
        return 2
    stray = [s for s in not_proven_off(site.get("/wp-admin/plugins.php")["body"]) if s not in CONTROLS and s not in keep_on]
    if stray:
        print("refused: %d plugin(s) are not shown as off before the run; this site cannot be used: throw it away and make a new one with a new identity" % len(stray), file=sys.stderr)
        return 2
    evfile = os.path.join(work, "evidence.jsonl")  # PRIVATE: never in the publish list
    fd = os.open(evfile, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.close(fd)

    def window(slug):
        row, priv = run_plugin(site, byslug[slug], events, a.tier, build, a.settle, res, bound=bound, interval=POLL_INTERVAL, floor=floor)
        with open(evfile, "a") as f:
            f.write(json.dumps(priv, sort_keys=True, default=str) + "\n")
        print("%-40s %-14s %s" % (slug, row["verdict"], row["cause"] or "-"), file=sys.stderr)
        if clock_line(slug, priv):
            print(clock_line(slug, priv), file=sys.stderr)
        if not priv["off"]:  # a plugin that cannot be shown off has no bundle: its line is final now. A control's line prints in controls(), after its recount (R1)
            print(window_line(slug, priv), file=sys.stderr)
        if not priv["off"]:
            raise SiteDirty(slug, row, priv)
        return row, priv

    def controls(label):
        if P.read_build_id(site, a.tier) != build:  # between windows only: the site must still be the build the run started on
            print("BUILD ID NOT READ or CHANGED (%s); the rows since the last good control are not published" % label, file=sys.stderr)
            return False, []
        got = [window(s) for s in ctl]
        good, why = P.controls_ok([p for _, p in got], expected, need=ctl)
        if not good:
            # R1 (RULING S2H4-SCOPE, M9 and M10 of RV10): a failed control window is recounted by WAITING (control_recount: the floor and a stable-count poll up to
            # the bound, from that control's own end marker). A changed count means the rows were exported late: it is read again and judged again. It can pass only
            # if the recount SETTLED and the count did not go down (M9), and controls_ok judges it again with the reader's liveness the recount left in priv["alive"]; anything else, and any control that still fails, is rc 3.
            got = [control_recount(events, byslug[s], p, a.tier, build, floor, bound, interval=POLL_INTERVAL) for s, (_, p) in zip(ctl, got)]
            if recount_passes([p for _, p in got]):
                good, why = P.controls_ok([p for _, p in got], expected, need=ctl)
        for s, (_, p) in zip(ctl, got):
            print(window_line(s, p), file=sys.stderr)
        if not good:
            for s, (_, p) in zip(ctl, got):  # R2: the classes of the window (m names and counts, never a value), so a failed control can be read without the evidence file
                print(event_classes_line(s, p["events"]), file=sys.stderr)
            print("CONTROLS WRONG (%s), the rows since the last good control are not published:\n  %s" % (label, "\n  ".join(why)), file=sys.stderr)
        return good, [r for r, _ in got]

    confirmed, pending, last_controls = [], [], []

    def settle(items):
        """M5(a): the bundle's END control passed; count each pending window again (see confirm_window) and say so, one line each."""
        out = []
        for row, priv in items:
            row2, priv2 = confirm_window(events, byslug[row["slug"]], priv, a.tier, build, tries=RECOUNT_TRIES)
            print(window_line(row["slug"], priv2), file=sys.stderr)
            out.append(row2)
        return out

    def finish(code, extra=()):
        for row, priv in pending:  # provisional rows no END control confirmed: they are not published, and their line says final `-`
            print(window_line(row["slug"], {**priv, "final": None}), file=sys.stderr)
        if not last_controls:
            return code  # no good control ever: nothing is published
        # the mask list is the values file only: a page can set any cookie, and a cookie that equals public data would edit a row (RV2-1653 S1)
        P.publish_rows(confirmed + last_controls + list(extra), pins, a.out, values, [pw] + [env[t] for t in TOKEN_ENVS if env.get(t)], classes=classes, labelled=labelled)
        return code

    try:
        good, last = controls("start")
        if not good:
            return 3
        last_controls = last
        for i, slug in enumerate(want, 1):
            pending.append(window(slug))
            if i % CONTROL_EVERY == 0 and i != len(want):
                good, last = controls("after %d plugins" % i)
                if not good:
                    return finish(3)
                confirmed, pending, last_controls = confirmed + settle(pending), [], last
        good, last = controls("end")
        if not good:
            return finish(3)
        confirmed, pending, last_controls = confirmed + settle(pending), [], last
        return finish(0)
    except SiteDirty as e:
        # RULING BRICK (#1649): a regular plugin whose window read `breaks` and which could not then be shown as off BRICKED the site. That is the plugin's
        # result: its row is published with deactivate fail and site_left_broken true, and the exit is 4 (the job throws the site away). The rows of
        # earlier plugins in this run that no later control confirmed stay out, as before. RULING NOT-OFF (#1649, after s2h3-b: wordpress-seo): a regular plugin whose
        # window read `breaks` and which cannot be shown as off is DATA in both cases. after fail (the site is SHOWN broken with the plugin on): deactivate fail and
        # site_left_broken true. after ok (the site still answers; the plugin only shows no activate link): deactivate fail ONLY. Exit 4 either way. A control, or any
        # verdict other than breaks, is an integrity stop: rc 3.
        stp = " ".join("%s=%s" % kv for kv in e.priv["steps"].items()) if e.priv else "-"
        if e.row is not None and str(e) not in CONTROLS and e.row["verdict"] == "breaks":
            broken = e.priv["steps"]["after"] == "fail"
            print("BRICK: plugin %s read breaks and could not be shown as off; the site %s. steps: %s. Its row is published with deactivate fail%s; the site must be thrown away (exit 4)."
                  % (e, "was shown broken with it active (after fail)" if broken else "still answered (after ok)", stp, " and site_left_broken" if broken else " only"), file=sys.stderr)
            return finish(4, [{**e.row, "deactivate": "fail", **({"site_left_broken": True} if broken else {})}])
        print("STOP: plugin %s could not be shown as off (no activate link on its row). Every later window would be measured with it active. steps: %s. "
              "This site must be thrown away; only rows a good control already confirmed are published." % (e, stp), file=sys.stderr)
        return finish(3)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
