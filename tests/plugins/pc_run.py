#!/usr/bin/env python3
"""Sprint pc1202 per-plugin runner (#1649 item 2). Use on a pc1202 THROWAWAY only, from the throwaway box (TM-PC1202).

    PC_BASE=https://<throwaway> PC_ADMIN_PASSWORD=... PC_BUILD_ID=<read back from the live site> \\
      python3 -I tests/plugins/pc_run.py --tier b-dosql|a --events <events.jsonl> --work <dir> --out <dir> [--only a,b]

The protocol (epic #1649, with ruling D1): the plugin is already in the build (PLUGINS= through fetch.sh), so step 1
is not here. For each plugin, one at a time: (2) activate in wp-admin; (3) load the dashboard, the plugin's own settings
page, the front page, and the one feature if this file has an executor for it; (4) read the site's own events in the
plugin's window; (5) deactivate and confirm the site answers as before. The two controls run first (classic-editor,
pc-known-bad). If either is wrong, no row is published and the exit is 3.

Rules that are code, not habit (each has a test in pc_test.py):
  - x-spike-token is sent only by Site.req(op=True) to a /_ path (pc_lib.header_for), never in a plugin window, and the
    runner refuses to start with SPIKE_TOKEN in its environment (break_lib sends it on every request; this runner
    does not use break_lib);
  - events are read from a JSONL export of the site's own log lines (key `m`; each line has ts in ms), in the window;
  - what leaves: an allowlist of text files, masked by value, then a canary-proved scan (pc_lib.publish_files).
Events: the live reader (the Workers log API with the log-read token, item 4) is NOT here; it writes the same
JSONL. PHP warnings in plugin code are read only if the export carries them as events: not measured on this engine."""
import argparse, datetime, http.cookiejar, json, os, re, sys, time, urllib.error, urllib.parse, urllib.request, uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pc_lib as P  # noqa: E402

BAD = (b"There has been a critical error", b"Fatal error", b"Parse error", b"could not be activated because it triggered a fatal")
CONTROLS = ("classic-editor", "pc-known-bad")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


class Site:
    """One throwaway. Cookie login only for the plugin window. The operator token is held here and used for op=True."""

    def __init__(self, base, op_token=None):
        self.base = base.rstrip("/")
        self._op = op_token
        self.jar = http.cookiejar.CookieJar()
        self.o = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar), NoRedirect)

    def req(self, path, data=None, op=False, timeout=120):
        h = {"User-Agent": "pc1202-harness"}
        h.update(P.header_for(path, self._op if op else None))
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
    """The <tr> of one plugin on plugins.php."""
    m = re.search(rb'<tr[^>]*data-slug="' + re.escape(slug.encode()) + rb'"[^>]*>(.*?)</tr>', html, re.S)
    return m.group(1) if m else None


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
def feature_classic_editor(site):
    r = site.get("/wp-admin/post-new.php")
    return r["code"] == 200 and b"wp-editor-area" in r["body"]


FEATURES = {"classic-editor": feature_classic_editor}


def run_plugin(site, plugin, events_fn, tier, build_id, settle=15):
    """Steps 2 to 5 for one plugin. Returns (row, window_start_ms, window_end_ms)."""
    slug = plugin["slug"]
    steps = {k: "not-run" for k in ("activate", "dashboard", "settings", "front", "feature", "deactivate", "after")}
    t0 = int(time.time() * 1000)
    page = site.get("/wp-admin/plugins.php")
    row = plugin_row(page["body"], slug)
    link = action_link(row, "activate")
    if link is None:
        steps["activate"] = "fail"  # not listed: the build did not carry it, or the page broke
    else:
        r = site.get(link)
        pg = site.get("/wp-admin/plugins.php")
        now = plugin_row(pg["body"], slug)
        active = now is not None and action_link(now, "deactivate") is not None
        steps["activate"] = "ok" if (active and not any(b in r["body"] + pg["body"] for b in BAD)) else "fail"
    if steps["activate"] == "ok":
        steps["dashboard"] = "ok" if ok(site.get("/wp-admin/"), True) else "fail"
        s = settings_link(plugin_row(site.get("/wp-admin/plugins.php")["body"], slug))
        steps["settings"] = ("ok" if ok(site.get(s), True) else "fail") if s else "not-run"
        steps["front"] = "ok" if ok(site.get("/?pc=" + uuid.uuid4().hex[:8])) else "fail"
        ex = FEATURES.get(slug)
        if ex:
            try:
                steps["feature"] = "ok" if ex(site) else "fail"
            except Exception:
                steps["feature"] = "fail"
        pg = site.get("/wp-admin/plugins.php")
        d = action_link(plugin_row(pg["body"], slug), "deactivate")
        if d:
            site.get(d)
            after = site.get("/wp-admin/plugins.php")
            steps["deactivate"] = "ok" if action_link(plugin_row(after["body"], slug), "activate") else "fail"
    else:
        # a failed activation: the site must still answer as before (step 5)
        pass
    steps["after"] = "ok" if (ok(site.get("/wp-admin/"), True) and ok(site.get("/?pc=" + uuid.uuid4().hex[:8]))) else "fail"
    time.sleep(settle)  # the log export lags the request
    t1 = int(time.time() * 1000)
    ev = events_fn(t0, t1)
    return P.make_row(plugin, tier, build_id, datetime.datetime.utcnow().strftime("%Y-%m-%d"), steps, ev), t0, t1


def file_events(path):
    """events_fn over a JSONL export of the site's own log lines. Each line: ts (ms) and the event fields (key m)."""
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


def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument("--tier", required=True, choices=P.TIERS)
    ap.add_argument("--events", required=True)
    ap.add_argument("--work", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--list", default=os.path.join(HERE, "pc-top.txt"))
    ap.add_argument("--only")
    ap.add_argument("--settle", type=int, default=15)
    a = ap.parse_args(argv)
    if "SPIKE_TOKEN" in os.environ:
        print("refused: SPIKE_TOKEN is in the environment; the plugin window must not carry the operator token (MUST 4)", file=sys.stderr)
        return 2
    base, pw, build = os.environ.get("PC_BASE", ""), os.environ.get("PC_ADMIN_PASSWORD", ""), os.environ.get("PC_BUILD_ID", "")
    if not (base and pw and build):
        print("refused: PC_BASE, PC_ADMIN_PASSWORD and PC_BUILD_ID (read back from the live site) are all needed", file=sys.stderr)
        return 2
    host = urllib.parse.urlsplit(base).hostname or ""
    if not host.split(".")[0].startswith("pc1202"):
        print("refused: the site name must start with pc1202", file=sys.stderr)
        return 2
    os.makedirs(a.work, mode=0o700, exist_ok=True)
    res = P.Resources(os.path.join(a.work, "resources.jsonl"))
    site = Site(base, os.environ.get("PC_OP_TOKEN"))
    if not site.login(os.environ.get("PC_ADMIN_USER", "admin"), pw):
        print("login failed", file=sys.stderr)
        return 2
    plugins = [p for p in read_list(a.list)] + [{"slug": "pc-known-bad", "version": "1.0.0", "sha": "", "group": "control"}]
    byslug = {p["slug"]: p for p in plugins}
    want = [s for s in (a.only.split(",") if a.only else [p["slug"] for p in plugins]) if s in byslug]
    order = list(CONTROLS) + [s for s in want if s not in CONTROLS]
    events = file_events(a.events)
    rows = []
    rowfile = os.path.join(a.work, "rows.jsonl")
    open(rowfile, "w").close()
    for slug in order:
        row, t0, t1 = run_plugin(site, byslug[slug], events, a.tier, build, a.settle)
        rows.append(row)
        with open(rowfile, "a") as f:
            f.write(json.dumps(row, sort_keys=True) + "\n")
        print("%-40s %-9s %s" % (slug, row["verdict"], row["cause"] or "-"), file=sys.stderr)
        if slug == CONTROLS[-1]:
            expected = json.load(open(os.path.join(HERE, "..", "fixtures", "pc-known-bad", "EXPECTED.json")))
            good, why = P.controls_ok(rows, expected)
            if not good:
                print("CONTROLS WRONG, no row is published:\n  " + "\n  ".join(why), file=sys.stderr)
                return 3
    secrets_ = [pw, os.environ.get("PC_OP_TOKEN", "")]
    extra = os.environ.get("PC_SECRET_VALUES_FILE")
    if extra:
        secrets_ += R_load(extra)
    P.publish_files([rowfile], a.out, secrets_)
    return 0


def R_load(path):
    return P.R.load_values(path)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
