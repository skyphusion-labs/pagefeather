#!/usr/bin/env python3
"""The location probe of a conformance box (pagefeather#4939, epic #4733).

Run by box-job.sh `where_probe_run` before the first browser suite arm and after the last one, on the job's own wp site:

    printf '%s\n' "$TOKEN" | python3 -I tests/conformance/where_probe.py --kind <SITE_KIND> --site <SITE_WP> --sub <workers subdomain> --phase <before|after> --out <file>

It sends one warm-up request and then PROBES uncached GET requests of the home page, and appends one line for each to the file:

    where probe <before|after> <cf-ray location> <cf-placement> <query count> <query ms>

A value that was not read is `-`. round/where.py is the one reader. The token is the first line of stdin, never the environment or argv (suite code has run on the box, and a process it left can read the environment of another).
It is the site's own spike token: the query headers leave the Worker only with it (runtime/perf-headers.mjs).
It goes to this site only (no redirect is followed) and is never printed or written. The probe never fails the job: the exit code is 0 in every case.
Each request has a time limit and so has the whole probe. Stdlib only.
"""
import os
import signal
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "round"))
import latency_arm as LA  # noqa: E402
import where as W  # noqa: E402

PROBES = 10
REQUEST_S = 10
TOTAL_S = 60


class Late(BaseException):   # not an Exception: urllib must not turn it into another error
    pass


def _late(sig, frm):
    raise Late()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **kw):
        return None


def _get(url, token, seconds):
    """(status, headers) of one GET, or None. `seconds` bounds the whole request, not only one read."""
    req = urllib.request.Request(url, headers={"x-spike-token": token, "user-agent": "pf-box-where/1"})
    old = signal.signal(signal.SIGALRM, _late)
    try:
        try:
            signal.setitimer(signal.ITIMER_REAL, seconds)
            with urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect).open(req, timeout=seconds) as r:
                return r.status, r.headers
        except urllib.error.HTTPError as e:
            return e.code, e.headers
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
    except (Late, Exception):   # no message: it could hold the URL or a header
        return None
    finally:
        signal.signal(signal.SIGALRM, old)


def _line(phase, got):
    ray = placement = calls = ms = "-"
    if got is not None:
        status, h = got
        loc = (h.get("cf-ray") or "").rpartition("-")[2]
        ray = loc if W.RAY.fullmatch(loc) else "-"
        p = h.get("cf-placement") or ""
        placement = p if W.PLACEMENT.fullmatch(p) else "-"
        n, t = h.get("x-d1-calls") or "", h.get("x-d1-ms") or ""
        if status == 200 and W.CALLS.fullmatch(n) and W.MS.fullmatch(t):
            calls, ms = n, t
    return "where probe %s %s %s %s %s\n" % (phase, ray, placement, calls, ms)


def probe(base, token, phase, out_path, request_s=REQUEST_S, total_s=TOTAL_S):
    end = time.monotonic() + total_s
    # suite code can write the directory: no link is followed, and a pipe in the place of the file does not block
    fd = os.open(out_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "a") as f:
        for i in range(PROBES + 1):
            left = min(request_s, end - time.monotonic())
            try:
                got = _get("%s/?pfwhere=%s-%d-%d" % (base, phase, i, time.time_ns()), token, left) if left > 0 else None
            except Late:
                got = None
            if i:   # request 0 warms the runtime up and is not recorded
                f.write(_line(phase, got))
                f.flush()


def main(argv):
    want = ["--kind", "--site", "--sub", "--phase", "--out"]
    token = sys.stdin.readline(512).rstrip("\n")
    try:
        if len(argv) != 10 or argv[0::2] != want or argv[7] not in W.PHASES or not token:
            raise LA.Refuse("USAGE")
        a = dict(zip((w[2:] for w in want), argv[1::2]))
        probe(LA.target(a["kind"], a["site"], a["sub"]), token, a["phase"], a["out"])
    except LA.Refuse as e:
        print("where_probe: refused %s: no request was sent" % e.code)
    except Exception as e:   # the type only
        print("where_probe: not measured (%s)" % type(e).__name__)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
