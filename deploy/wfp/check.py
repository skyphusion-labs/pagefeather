#!/usr/bin/env python3
"""The live checks of deploy/wfp (issue #35, slice 2). up.sh runs it.

Environment: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, SUB (the account's
workers.dev subdomain), NAMESPACE, KV_ID, SITES_FILE (one JSON line per site:
site, admin_password, spike_token; a file of the run, 0600). Phase B (#138):
WFP_CUSTOM_DOMAIN=1 and WFP_SUBDOMAIN (no default, #1889) make a
site's own URL its Custom Domain instead of workers.dev; the probe and the
cache probe stay on workers.dev. WFP_PROBE sets the stale-entry Worker name
(default wp-probe).

1. one script: every dispatcher copy (wp-<site> in phase A, or the one
   wp-dispatch in phase B, plus the stale-entry probe) has the same script hash (condition a)
2. own content: each site answers 200 from its user Worker; its title is set
   to "WfP site <name>" through REST (login, nonce), and then each site's
   front page shows its own title and not the other's (two databases)
3. the stale entry: the probe answers 404 with x-wfp-error not-deployed (condition b); waits up to PROBE_WAIT
   (90 s) for a fresh account's propagation (404 with no x-wfp-error, or no TLS yet), then judges (#1932)
4. the Workers Cache in a namespace script (docs/research/wfp.md open (b)): one
   logged-out b-dosql page read twice, recorded; and (CACHE_PROBE=1) a tiny
   cached Worker in the namespace against the same Worker as a normal Worker
   (the control): two reads with the same "made" were cached. The verdict is
   yes, no, or inconclusive when the control was not cached

Prints one JSON object (no secret in it), writes it to a private temp file (the path is the last
line; RESULTS_DIR=<dir> keeps it in that directory as day1-<time>.json instead, #1933: a file under
deploy/wfp/results would leave the clone dirty), and exits 1 if check 1, 2 or 3 fails.
Check 4 is a measurement, not a pass or fail.
"""
import http.cookiejar, json, os, random, re, sys, tempfile, time, urllib.error, urllib.parse, urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
import cf_retry  # noqa: E402  (#2078: one retrying way to call the Cloudflare API)

ACC, SUB = os.environ.get("CLOUDFLARE_ACCOUNT_ID", ""), os.environ.get("SUB", "")
TOKEN = os.environ.get("CLOUDFLARE_API_TOKEN", "")
PROBE = os.environ.get("WFP_PROBE") or "wp-probe"
# Phase B (#138): a site's own URL is its Custom Domain; the probe and the
# cache probe (checks 3 and 4b) stay on workers.dev regardless.
PHASE_B = os.environ.get("WFP_CUSTOM_DOMAIN", "0") == "1"
# No default (#1889): check.py logs in with each site's admin password and sends its spike token to https://<site>.<this>,
# so a default would send a stranger's secrets to a host of ours. Phase B refuses an empty or invalid value in main().
WFP_SUBDOMAIN = os.environ.get("WFP_SUBDOMAIN", "")
SUBDOMAIN_RE = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$")
UA = "wp-on-cf-wfp-check"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def req(url, method="GET", data=None, headers=None, jar=None, redirect=False, cf=False):
    """cf=True: a Cloudflare API call, retried by cf_retry (#2078). Else a call to a site, sent once."""
    h = {"User-Agent": UA, **(headers or {})}
    hs = [urllib.request.HTTPCookieProcessor(jar)] if jar is not None else []
    if not redirect:
        hs.append(NoRedirect)
    o = urllib.request.build_opener(*hs)
    try:
        rq = urllib.request.Request(url, data=data, headers=h, method=method)
        r = cf_retry.urlopen(rq, timeout=120, opener=o.open) if cf else o.open(rq, timeout=120)
        return r.status, r.headers, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read().decode("utf-8", "replace")
    except (urllib.error.URLError, OSError) as e:
        # TLS not ready or the edge not reachable yet: a 000-style result that
        # front_get treats as "keep waiting" on a first phase B deploy.
        return 0, {}, str(e)


def api(path):
    st, h, b = req("https://api.cloudflare.com/client/v4/accounts/%s%s" % (ACC, path), headers={"Authorization": "Bearer " + TOKEN}, cf=True)
    return st, json.loads(b) if b.startswith("{") else {}


RECORDED_HOSTS = {}  # site -> the hostname its workspace records (#5141), from SITES_FILE


def origin(s):
    # The recorded hostname wins (up keeps an existing site's own). Else phase B:
    # the Custom Domain; phase A: its workers.dev dispatcher. The site map key is
    # this same hostname in both phases.
    if RECORDED_HOSTS.get(s):
        return "https://" + RECORDED_HOSTS[s]
    return "https://%s.%s" % (s, WFP_SUBDOMAIN) if PHASE_B else "https://wp-%s.%s.workers.dev" % (s, SUB)


def site_wait_cap():
    # Mirrors lib.sh site_wait_cap: a phase B first deploy must cover the
    # Custom Domain / Advanced Certificate propagation window; phase A is short.
    v = os.environ.get("SITE_WAIT")
    if v:
        return int(v)
    return 1800 if PHASE_B else 300


def front_get(o):
    # A site's front page, tolerant of the first phase B deploy's Custom Domain
    # propagation window: a just-created mapping can propagate unevenly across
    # edge PoPs, so a read transiently 404s with x-wfp-error not-deployed or
    # no-site, or TLS is briefly not ready (status 0). Retry to the cap; a
    # persistent failure after the cap is returned and judged as a real one.
    # Phase A returns the first read (cap does not apply).
    t0 = time.time()
    while True:
        st, h, b = req(o + "/?nocache=%d" % random.randrange(10 ** 9))
        transient = st == 0 or (st == 404 and h.get("x-wfp-error") in ("not-deployed", "no-site"))
        if not PHASE_B or not transient:
            return st, h, b
        if time.time() - t0 >= site_wait_cap():
            return st, h, b
        time.sleep(int(os.environ.get("SITE_WAIT_STEP", "10")))


def probe_wait_cap():
    # #1932: seconds check 3 waits for the stale-entry probe to answer as expected (PROBE_WAIT overrides, tests).
    v = os.environ.get("PROBE_WAIT")
    return int(v) if v else 90


def probe_get(url):
    """Check 3's read of the stale-entry probe (#1932). A fresh account answers 404 with NO x-wfp-error (or no TLS yet,
    status 0) for a short while after the probe deploys; one read failed up.sh on the first run. Read again until the
    answer is the expected 404 not-deployed, or the cap ends, and return the last answer for the caller to judge. Any
    other answer (another status, or a 404 that names another x-wfp-error) is a real wrong answer: returned at once."""
    t0 = time.time()
    while True:
        st, h, b = req(url)
        propagating = st == 0 or (st == 404 and not h.get("x-wfp-error"))
        if not propagating or time.time() - t0 >= probe_wait_cap():
            return st, h, b
        time.sleep(int(os.environ.get("PROBE_WAIT_STEP", "5")))


def title(body):
    m = re.search(r"<title>([^<]*)</title>", body)
    return m.group(1) if m else None


def subdomain_error():
    """Phase B only (#1889 D3): why WFP_SUBDOMAIN cannot be used, or None. No request is made before this is None."""
    if not PHASE_B:
        return None
    if not WFP_SUBDOMAIN:
        return "WFP_CUSTOM_DOMAIN=1 needs WFP_SUBDOMAIN (no default): the site passwords and the spike token go to https://<site>.<WFP_SUBDOMAIN>"
    if len(WFP_SUBDOMAIN) > 253 or not SUBDOMAIN_RE.match(WFP_SUBDOMAIN):
        return "WFP_SUBDOMAIN is not a lower-case DNS name (no scheme, slash, space, or leading or trailing dot): %r" % WFP_SUBDOMAIN
    return None


def main():
    err = subdomain_error()
    if err:
        print("check.py: " + err + ". No request was made.", file=sys.stderr)
        sys.exit(2)
    sites = [json.loads(l) for l in open(os.environ["SITES_FILE"]) if l.strip()]
    RECORDED_HOSTS.update({x["site"]: x.get("host", "") for x in sites})
    out = {"utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "namespace": os.environ["NAMESPACE"], "sites": [s["site"] for s in sites]}
    bad = []

    # 1. One script for every dispatcher copy. Phase A deploys a per-site
    # dispatcher wp-<site>; phase B deploys one wp-dispatch for every site.
    st, d = api("/workers/scripts")
    probe_on = os.environ.get("CACHE_PROBE", "1") == "1"
    disp = ["wp-dispatch"] if PHASE_B else ["wp-" + s["site"] for s in sites]
    names = disp + [PROBE] + (["wp-cacheprobe"] if probe_on else [])
    etags = {x["id"]: x.get("etag") for x in d.get("result", []) if x["id"] in names}
    out["dispatcher_etags"] = etags
    if len(etags) != len(set(names)) or len(set(etags.values())) != 1 or None in etags.values():
        bad.append("1 the dispatcher copies do not share one script hash: %s" % etags)

    # 2. Each site: its user Worker answers; its own title, then each shows its own.
    for s in sites:
        o, jar = origin(s["site"]), http.cookiejar.CookieJar()
        st, h, b = front_get(o)
        rec = {"front_status": st, "x_wfp_error": h.get("x-wfp-error")}
        req(o + "/wp-login.php", jar=jar)
        form = urllib.parse.urlencode({"log": "admin", "pwd": s["admin_password"], "testcookie": "1", "wp-submit": "Log In", "redirect_to": o + "/wp-admin/"}).encode()
        st, h, b = req(o + "/wp-login.php", "POST", form, {"content-type": "application/x-www-form-urlencoded"}, jar)
        rec["login_status"] = st
        st, h, b = req(o + "/wp-admin/", jar=jar, redirect=True)
        m = re.search(r'"nonce":"([0-9a-f]{10})"', b)
        want = "WfP site " + s["site"]
        if m:
            st, h, b = req(o + "/?rest_route=/wp/v2/settings", "POST", json.dumps({"title": want}).encode(),
                           {"content-type": "application/json", "X-WP-Nonce": m.group(1)}, jar)
            rec["set_title_status"] = st
        else:
            rec["set_title_status"] = "no nonce (dashboard %s)" % st
        out.setdefault("site_checks", {})[s["site"]] = rec
    for s in sites:
        st, h, b = front_get(origin(s["site"]))
        t = title(b) or ""
        rec = out["site_checks"][s["site"]]
        rec["title_after"] = t
        others = [x["site"] for x in sites if x is not s]
        ok = st == 200 and ("WfP site " + s["site"]) in t and not any(("WfP site " + x) in t for x in others)
        rec["own_content"] = ok
        if not ok:
            bad.append("2 site %s: front %s, title %r" % (s["site"], st, t))

    # 3. The stale entry (always on workers.dev).
    st, h, b = probe_get("https://%s.%s.workers.dev/" % (PROBE, SUB))
    out["probe"] = {"status": st, "x_wfp_error": h.get("x-wfp-error")}
    if st != 404 or h.get("x-wfp-error") != "not-deployed":
        bad.append("3 the probe answered %s %s, not 404 not-deployed" % (st, h.get("x-wfp-error")))

    # 4. The Workers Cache: one logged-out page twice (a fresh key, so the first is a miss).
    u = origin(sites[0]["site"]) + "/?wfpcache=%d" % random.randrange(10 ** 9)
    reads = []
    for i in range(2):
        st, h, b = req(u)
        reads.append({"status": st, "cf-cache-status": h.get("cf-cache-status"), "cache-control": h.get("cache-control"), "age": h.get("age")})
        time.sleep(2)
    out["workers_cache"] = {"url_path": urllib.parse.urlsplit(u).path + "?wfpcache=<n>", "reads": reads}

    # 4b. The probe: the same cached Worker in the namespace and as a normal Worker
    # (always on workers.dev). Two reads of one fresh URL with the same "made"
    # came from the cache.
    def probe_reads(base):
        u = base + "/?p=%d" % random.randrange(10 ** 9)
        rs = []
        for i in range(2):
            st, h, b = req(u)
            try:
                made = json.loads(b).get("made")
            except ValueError:
                made = None
            rs.append({"status": st, "made": made, "cf-cache-status": h.get("cf-cache-status"), "age": h.get("age")})
            time.sleep(3)
        return {"reads": rs, "cached": rs[0]["status"] == 200 and rs[0]["made"] is not None and rs[0]["made"] == rs[1]["made"]}
    if probe_on:
        ctl = probe_reads("https://wp-cacheprobe-direct.%s.workers.dev" % SUB)
        nsr = probe_reads("https://wp-cacheprobe.%s.workers.dev" % SUB)
        verdict = ("inconclusive: the control was not cached" if not ctl["cached"]
                   else "yes: the namespace script was served from the cache" if nsr["cached"]
                   else "no: the control was cached and the namespace script was not")
        out["workers_cache_probe"] = {"control": ctl, "namespace": nsr, "verdict": verdict}

    out["failed"] = bad
    # #1933: the record stays OUT of the clone by default. A file under deploy/wfp/results is untracked, and site update
    # refuses a dirty tree. RESULTS_DIR=<dir> keeps it there as day1-<time>.json (deploy/wfp/results for a research record).
    rdir = os.environ.get("RESULTS_DIR")
    if rdir:
        os.makedirs(rdir, exist_ok=True)
        p = os.path.join(rdir, "day1-%s.json" % time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()))
        json.dump(out, open(p, "w"), indent=1)
    else:
        fd, p = tempfile.mkstemp(prefix="pf-wfp-day1-", suffix=".json")  # 0600, a name no one else can predict
        with os.fdopen(fd, "w") as f:
            json.dump(out, f, indent=1)
    print(json.dumps(out, indent=1))
    print("results: " + p)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
