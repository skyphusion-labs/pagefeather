#!/usr/bin/env python3
"""The latency arm of a conformance box (#2996, epic #2998; ernst TM-LT1218 MUST 1 to 8, 18, 22).

Run by box-job.sh `latency_arm_run`, once, after the last suite arm, on ONE site: the STORE site (SITE_STORE, the sample store) on every tier, never a compatibility site (pagefeather#3555). A tier that runs a wc suite gets --woo 1
(the shop pages); every other tier gets --woo 0 (plain pages). box-job.sh makes the choice from the job's own arms; the pages each tier measures are in docs/engineering/latency-arm.md.

    python3 -I tests/conformance/latency_arm.py --kind <SITE_KIND> --site <SITE_STORE> --woo <1 or 0> --sub <workers subdomain> --out <O>/latency.txt

It sends a FIXED profile of anonymous GET requests to that one site and writes `latency.txt`: one `cell` line of six integers per measured cell, and one
`state` word if a cell is missing (the format and its one reader are in round/latency.py). It never writes `jobfail.txt` and never fails the job: the box
job reads nothing from it. COLLECT reads the file after the output scan released it.

What it does and does not do:
  * The target is BUILT here from the site name this job added and the workers subdomain, then held to one fullmatch regex whose first label must be
    that site (MUST 1, 2). Nothing else sets a host, a path, the levels or the seconds: the profile is constants of round/latency.py (MUST 6).
  * Each step is one tests/load/load.py run in a CLEAN environment (MUST 5): the target, the fixed profile and PATH, nothing else. It holds no credential and
    opens no database connection. The profile has no login, no POST, no cart, no checkout and no admin page (MUST 4); load.py follows no redirect (MUST 3).
  * Each step stops at the request ceiling or its seconds, whichever comes first (MUST 7).
  * A step that is killed or fails gives no cell; the cells it lacks read `not measured` in COLLECT, with the word of the `state` line.
Stdlib only; runs under `python3 -I`. Messages are fixed text: no byte of an answer from the site is printed.
"""
import json
import os
import re
import signal
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "round"))
import latency as L  # noqa: E402

LOAD = os.path.join(HERE, "..", "load", "load.py")
SAFE_PATH = "/usr/local/bin:/usr/bin:/bin"
KINDS = ("b-dosql", "a", "approach-a", "paid-dosql")
STANDALONE = ("approach-a", "paid-dosql")          # box-job.sh site_url: these tiers are standalone Workers, the others are WfP sites named wp-<site>
SITE_RE = re.compile(r"[a-z0-9]{3,24}", re.ASCII)
SUB_RE = re.compile(r"[a-z0-9-]{1,63}", re.ASCII)
BASE_RE = re.compile(r"https://[a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.workers\.dev", re.ASCII)
MAX_OUT = 1024 * 1024


class Refuse(Exception):
    def __init__(self, code):
        Exception.__init__(self, code)
        self.code = code


def label_of(kind, site):
    return site if kind in STANDALONE else "wp-" + site


def check_base(base, kind, site):
    """MUST 2: the whole target is one https workers.dev host, no port, no path, no userinfo, no IP, and its first label is this job's own site."""
    if not isinstance(base, str) or BASE_RE.fullmatch(base) is None:
        raise Refuse("URL_BAD")
    if kind not in KINDS or not isinstance(site, str) or SITE_RE.fullmatch(site) is None:
        raise Refuse("URL_BAD")
    if base[len("https://"):].split(".")[0] != label_of(kind, site):
        raise Refuse("URL_BAD")
    return base


def target(kind, site, sub):
    """MUST 1: the base URL is built from the site name and the subdomain of this job (box-job.sh site_url), then checked before the first request."""
    if kind not in KINDS or not isinstance(site, str) or SITE_RE.fullmatch(site) is None:
        raise Refuse("URL_BAD")
    if not isinstance(sub, str) or SUB_RE.fullmatch(sub) is None or sub == "null":   # `null` is what jq prints when the subdomain could not be read
        raise Refuse("URL_BAD")
    return check_base("https://%s.%s.workers.dev" % (label_of(kind, site), sub), kind, site)


def child_env(base, route, clients, woo="0"):
    """MUST 5: the whole environment of a load.py run. The ambient environment of the arm never reaches it. WOO is always "0" or "1" (never unset, so the site never decides): "1" is the WooCommerce pages, "0" the plain WordPress pages."""
    if woo not in ("0", "1"):
        raise Refuse("USAGE")
    env = {"PATH": SAFE_PATH, "B": base, "LEVELS": str(clients), "LOAD_MODE": L.ROUTE_MODE[route], "WOO": woo}
    env.update(L.FIXED_ENV)
    return env


_CHILD = []


def _kill_child():
    for p in _CHILD:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except (OSError, ProcessLookupError):
            pass


def run_child(env, timeout):
    """Runs load.py with `env` and nothing else. Returns (rc, stdout bytes), or None when it did not end in `timeout` seconds (it is then killed with its process group)."""
    p = subprocess.Popen([sys.executable, "-I", LOAD], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    _CHILD.append(p)
    try:
        out, _ = p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _kill_child()
        p.communicate()
        return None
    finally:
        if p in _CHILD:
            _CHILD.remove(p)
    return p.returncode, out[:MAX_OUT]


def _last_json(text, pred):
    """The last line of `text` that is a JSON object and passes `pred`, as a dict, or None."""
    got = None
    for x in text.splitlines():
        if x.startswith("{"):
            try:
                o = json.loads(x)
            except ValueError:
                continue
            if isinstance(o, dict) and pred(o):
                got = o
    return got


def drops_from(result):
    """The pages load.py left out of the profile (#3318): {label: status word}, from its `plain-probe` line. Read also when load.py ended with an error, because it prints the line before it
    stops for want of any page that answered 2xx. A line that is not of the closed shape gives None: the step is then not measured, the pages are never guessed."""
    if not result:
        return {}
    o = _last_json(result[1].decode("utf-8", "replace"), lambda o: o.get("@event") == "plain-probe")
    if o is None:
        return {}
    kept, dropped = o.get("kept"), o.get("dropped")
    if not isinstance(kept, list) or not isinstance(dropped, dict) or any(k not in L.PATH_LABELS for k in kept):
        return None
    out = {}
    for lb, c in dropped.items():
        if lb not in L.PATH_LABELS or lb in kept:
            return None
        word = "EXC" if c == "EXC" else str(c) if type(c) is int and 100 <= c <= 599 else None
        if word is None or not L._DROP.fullmatch("drop %s %s" % (lb, word)):
            return None
        out[lb] = word
    return out


def cell_from(result):
    """The six integers of one step from the output of load.py, or None. Never a clamp: a number that fails the rules of the row form gives no cell."""
    got = parse_cell(result)
    return None if got is None else got[0]


def parse_cell(result):
    """(the six integers, {label: 4xx count}) of one step, or None. The counts per page are the ones load.py made by the label of each request; they must add up to the 4xx of the cell
    (every request of this profile is a browse request, so no 4xx is left without a page), and a label outside PATH_LABELS gives no cell (#3318)."""
    if not result or result[0] != 0:
        return None
    last = [x for x in result[1].decode("utf-8", "replace").splitlines() if x.startswith("{")]
    try:
        step = json.loads(last[-1])["steps"][0]
        req, status, ans = step["requests"], step["status"], step["answered"]
        n, p50, p95 = ans["n"], ans["p50"], ans["p95"]
        p4 = step["p4xx"]
    except (IndexError, KeyError, TypeError, ValueError):
        return None
    if type(req) is not int or not isinstance(status, dict) or type(n) is not int or n < 1 or not isinstance(p50, (int, float)) or not isinstance(p95, (int, float)):
        return None
    codes = {}
    for k, v in status.items():
        if type(v) is not int or v < 0:
            return None
        codes[k] = v
    e4 = sum(v for k, v in codes.items() if k.isdigit() and 400 <= int(k) <= 499)
    e5 = sum(v for k, v in codes.items() if k.isdigit() and 500 <= int(k) <= 599)
    ok2 = sum(v for k, v in codes.items() if k.isdigit() and 200 <= int(k) <= 299)
    if ok2 < 1:   # a site that answers no 2xx is down or not the site: its error times are not latency
        return None
    if not isinstance(p4, dict) or any(k not in L.PATH_LABELS or type(v) is not int or v < 0 for k, v in p4.items()) or sum(p4.values()) != e4:
        return None
    vals = [int(round(p50 * 1000)), int(round(p95 * 1000)), req, e4, e5, codes.get("EXC", 0)]
    return None if L._cell_ok(vals) == "PARSE" else (vals, dict(p4))


def measure(base, out_path, runner=None, woo="0"):
    """The six steps, one at a time. Appends a `cell` line after each measured step. At the end it appends one `p4xx <label> <n>` line for every page a measured step asked (the 4xx answers of
    that page, over the measured cells), one `drop <label> <status>` line for every page a step left out of the profile because it did not answer 2xx (#3318), and one `state ARM_FAILED`
    line when any step gave no cell. A dropped page is named, never hidden. Returns True when all six are measured. `runner(env, timeout)` is a seam for the tests; the arm passes none."""
    runner = runner or run_child
    ok = True
    p4, drops = {}, {}
    fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o644)
    try:
        for route, clients in L.cells():
            res = runner(child_env(base, route, clients, woo), L.STEP_TIMEOUT_S)
            dr = drops_from(res)
            got = parse_cell(res) if dr is not None else None
            if dr:
                for lb, w in dr.items():
                    drops.setdefault(lb, w)
            if got is None:
                ok = False
                print("latency_arm: cell %s %d not measured" % (route, clients))
                continue
            vals, p4step = got
            for lb, n in p4step.items():
                p4[lb] = p4.get(lb, 0) + n
            os.write(fd, ("cell %s %d %d %d %d %d %d %d\n" % ((route, clients) + tuple(vals))).encode("ascii"))
            print("latency_arm: cell %s %d measured" % (route, clients))
        for lb in L.PATH_LABELS:
            if lb in p4:
                os.write(fd, ("p4xx %s %d\n" % (lb, p4[lb])).encode("ascii"))
        for lb in L.PATH_LABELS:
            if lb in drops:
                os.write(fd, ("drop %s %s\n" % (lb, drops[lb])).encode("ascii"))
        if not ok:
            os.write(fd, b"state ARM_FAILED\n")
    finally:
        os.close(fd)
    return ok


def parse_args(argv):
    want = ("--kind", "--site", "--woo", "--sub", "--out")
    if len(argv) != 10 or argv[0::2] != list(want) or argv[5] not in ("0", "1"):
        raise Refuse("USAGE")
    return dict(zip((w[2:] for w in want), argv[1::2]))


def main(argv):
    def term(sig, frm):
        _kill_child()
        sys.exit(124)
    signal.signal(signal.SIGTERM, term)
    try:
        a = parse_args(argv)
        base = target(a["kind"], a["site"], a["sub"])
    except Refuse as e:
        print("latency_arm: refused %s: no request was sent" % e.code)
        return 2
    return 0 if measure(base, a["out"], woo=a["woo"]) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
