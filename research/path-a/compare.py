"""Matched Path A windows for disposable, gated #3795 targets. Default is plan only."""
import argparse
import collections
import concurrent.futures
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import random
import re
import ssl
import stat
import sys
import threading
import time

ARMS = {"prefetch": ("base", "cold", "warm"), "placement": ("base", "placed"),
        "transport": ("base", "direct")}
LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
ORIGIN = re.compile(rf"https://({LABEL})\.({LABEL})\.workers\.dev")
MAX_BODY = 2 * 1024 * 1024
# Stage times that stage.py adds to x-trial, in ms, and the queue depth at arrival.
STAGES = ("lockMs", "bootMs", "phpMs", "dbMs", "dbConnMs", "dbWaitMax", "wallMs", "depth")
TIMEOUT = 30  # seconds for each socket operation, not for the whole request


class Connection(http.client.HTTPSConnection):
    """An HTTPS connection that says which phase it is in: connect, tls, send, headers or body."""

    phase = "send"

    def __init__(self, host, timeout, context):
        super().__init__(host, timeout=timeout, context=context)
        self.context = context

    def connect(self):
        self.phase = "connect"
        http.client.HTTPConnection.connect(self)
        self.phase = "tls"
        self.sock = self.context.wrap_socket(self.sock, server_hostname=self.host)
        self.phase = "send"


def fault(error, phase):
    """The fixed reason code of a failed request. No text of the error leaves this function."""
    if isinstance(error, TimeoutError) and error.errno is None:  # our own TIMEOUT; the system's carries an errno
        return "timeout"
    if isinstance(error, (http.client.RemoteDisconnected, http.client.IncompleteRead)):
        return "closed_early"
    if isinstance(error, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
        return "reset"
    if phase in ("connect", "tls"):
        return phase
    if isinstance(error, ssl.SSLEOFError):
        return "closed_early"
    if isinstance(error, http.client.HTTPException) and not isinstance(error, http.client.ImproperConnectionState):
        return "bad_http"
    return "other"


def targets(config, profile):
    if not isinstance(config, dict) or set(config) != {"marker", *ARMS[profile]}:
        raise ValueError("unexpected configuration")
    if not isinstance(config["marker"], str) or not 1 <= len(config["marker"].strip()) <= 200:
        raise ValueError("missing marker")
    hosts = {}
    suffixes = set()
    for arm in ARMS[profile]:
        url = config[arm]
        match = isinstance(url, str) and ORIGIN.fullmatch(url)
        if not match:
            raise ValueError("expected HTTPS workers.dev origin")
        suffixes.add(match[2])
        hosts[arm] = url.removeprefix("https://")
    if len(suffixes) != 1 or len(set(hosts.values())) != len(hosts):
        raise ValueError("expected distinct hosts under one workers.dev subdomain")
    return hosts


def schedule(profile, seed, pairs, clients):
    rng = random.Random(seed)
    for count in clients:
        arms = list(ARMS[profile])
        rng.shuffle(arms)
        for pair in range(1, pairs + 1):
            for arm in arms:
                yield count, pair, arm
            arms = arms[1:] + arms[:1]


def reading(status, header, body, marker):
    ray = header("cf-ray") or ""
    placement = header("cf-placement") or ""
    digest = None
    if re.fullmatch(r"[0-9a-fA-F]{16}-[A-Z]{3}", ray):
        digest = hashlib.sha256(ray.encode()).hexdigest()[:16]
    item = dict(status=status, ray_hash=digest, valid=False,
                placement=placement if re.fullmatch(r"(remote|local)-[A-Z]{3}", placement) else None)
    if status != 200:
        return item
    if len(body) > MAX_BODY or marker not in body or b"wp-block-post-title" not in body:
        return dict(item, error="content")
    try:
        trial = json.loads(header("x-trial") or "")
    except (ValueError, RecursionError):
        trial = None
    if (not isinstance(trial, dict) or any(type(trial.get(k)) is not int for k in ("boot", "served", "n"))
            or trial["boot"] not in (0, 1) or trial["served"] < 0 or trial["n"] <= 0):
        return dict(item, error="telemetry")
    # A stage that is absent or has another form is left out. It does not fail the request.
    stages = {k: trial[k] for k in STAGES if type(trial.get(k)) is int and trial[k] >= 0}
    if isinstance(trial.get("iso"), str) and re.fullmatch(r"[a-z0-9]{1,8}", trial["iso"]):
        stages["iso"] = trial["iso"]
    return dict(item, valid=True, boot=trial["boot"], served=trial["served"],
                calls=trial["n"], body_bytes=len(body), stages=stages)


def distribution(values):
    ordered = sorted(values)
    if not ordered:
        return None
    return {"count": len(ordered), "max_ms": ordered[-1],
            **{f"p{p}_ms": ordered[math.ceil(p * len(ordered) / 100) - 1] for p in (50, 95, 99)}}


def summarize(rows, cpu, seconds, elapsed):
    valid = [r for r in rows if r["valid"]]
    errors = [r for r in rows if not r["valid"]]
    peak = max(cpu, default=None)
    return dict(
        sent=len(rows), valid=len(valid), failed=len(errors), errors=errors,
        requests=[dict(ended=r["ended"], ms=r["ms"], boot=r["boot"], ray_hash=r["ray_hash"], **r["stages"])
                  for r in valid],
        valid_rps=sum(r["ended"] <= seconds for r in valid) / seconds,
        elapsed_s=elapsed, drain_s=max(0, elapsed - seconds),
        cpu_pct=cpu, cpu_peak_pct=peak,
        usable=bool(valid and not errors and cpu and peak < 95 and elapsed >= seconds),
        placements=dict(collections.Counter(r["placement"] or "unknown" for r in valid)),
        body_bytes=sum(r["body_bytes"] for r in valid),
        db_calls=sum(r["calls"] for r in valid),
        served_queries=sum(r["served"] for r in valid),
        using_prefetch=sum(r["served"] > 0 for r in valid),
        boot_hits=sum(r["served"] > 0 for r in valid if r["boot"]),
        nonboot_hits=sum(r["served"] > 0 for r in valid if not r["boot"]),
        all=distribution(r["ms"] for r in valid),
        cold=distribution(r["ms"] for r in valid if r["boot"]),
        warm=distribution(r["ms"] for r in valid if not r["boot"]))


def check_prefetch(arm, result):
    """Check hits in each observed phase before admitting a window."""
    if arm == "base":
        if result["served_queries"]:
            result.update(usable=False, reason="unexpected-prefetch")
    elif arm == "cold" and result["nonboot_hits"]:
        result.update(usable=False, reason="unexpected-nonboot-prefetch")
    elif result["cold"] and not result["boot_hits"]:
        result.update(usable=False, reason="missing-boot-prefetch")
    elif arm == "warm" and result["warm"] and not result["nonboot_hits"]:
        result.update(usable=False, reason="missing-nonboot-prefetch")
    elif arm == "cold" and not result["cold"]:
        result["prefetch_unobserved"] = True


def cpu_ticks():
    # Guest time is already counted in user/nice on Linux.
    with open("/proc/stat", encoding="ascii") as f:
        ticks = list(map(int, f.readline().split()[1:9]))
    return sum(ticks), ticks[3] + ticks[4]


def window(host, marker, token, count, seconds):
    ctx = ssl.create_default_context()
    stop = threading.Event()
    # An action failure breaks the barrier and releases all waiting clients.
    def reset_clock():
        nonlocal previous, begin, deadline
        previous = cpu_ticks()
        begin = time.monotonic()
        deadline = begin + seconds

    previous = begin = deadline = None
    ready = threading.Barrier(count + 1, action=reset_clock, timeout=30)
    cpu = []

    def issue():
        conn = Connection(host, timeout=TIMEOUT, context=ctx)
        headers = {"Authorization": "Bearer " + token, "Cache-Control": "no-cache",
                   "Accept-Encoding": "identity"}
        local = []
        try:
            ready.wait()
            while not stop.is_set():
                tick = time.monotonic()
                if tick >= deadline:
                    break
                response, body, failure = None, b"", None
                try:
                    conn.phase = "send"  # connect() changes it when the request has to open a connection
                    conn.request("GET", "/", headers=headers)
                    conn.phase = "headers"
                    response = conn.getresponse()
                    if response.status == 200:
                        conn.phase = "body"
                        body = response.read(MAX_BODY + 1)
                        # read(n) says nothing when the connection closes early: what is left of Content-Length does.
                        if len(body) <= MAX_BODY and isinstance(response.length, int) and response.length > 0:
                            raise http.client.IncompleteRead(b"")
                except Exception as error:  # every fault is counted; one with no name here is "other"
                    failure, body = dict(error="transport", reason=fault(error, conn.phase), phase=conn.phase), b""
                item = (reading(response.status, response.getheader, body, marker)
                        if response is not None else dict(status=None, valid=False))
                if failure:
                    item.update(failure, valid=False)
                end = time.monotonic()
                item.update(ended=end - begin, ms=(end - tick) * 1000)
                local.append(item)
                if not item["valid"]:
                    stop.set()
            return local
        finally:
            conn.close()

    with concurrent.futures.ThreadPoolExecutor(max_workers=count) as pool:
        jobs = [pool.submit(issue) for _ in range(count)]
        ready.wait()
        pending = set(jobs)
        while pending:
            _, pending = concurrent.futures.wait(pending, timeout=1)
            if any(job.done() and job.exception() is not None for job in jobs):
                stop.set()
            try:
                ticks = cpu_ticks()
            except OSError:
                stop.set()
                raise
            total = ticks[0] - previous[0]
            if total > 0:
                cpu.append(100 * (1 - (ticks[1] - previous[1]) / total))
            previous = ticks
        elapsed = time.monotonic() - begin
        results = [job.result() for job in jobs]
    summary = summarize([r for group in results for r in group], cpu, seconds, elapsed)
    summary["active_clients"] = sum(bool(group) for group in results)
    summary["usable"] &= summary["active_clients"] == count
    return summary


def load_key(path):
    if not path:
        raise ValueError("missing token file")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        meta = os.fstat(f.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_mode & 0o077 or meta.st_uid != os.getuid():
            raise ValueError("expected owner-only token file")
        token = f.read(257)
    if not re.fullmatch(rb"[A-Za-z0-9_-]{32,255}\n?", token):
        raise ValueError("invalid token")
    return token.strip().decode("ascii")


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--profile", choices=ARMS, required=True)
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--pairs", type=int, default=3)
    parser.add_argument("--clients", default="1,10,50,100")
    parser.add_argument("--seconds", type=int, default=25)
    parser.add_argument("--token-file", type=Path)
    parser.add_argument("--run", action="store_true")
    opts = parser.parse_args(argv)
    cfg = json.loads(opts.config.read_text(encoding="utf-8"))
    hosts = targets(cfg, opts.profile)
    clients = tuple(int(v) for v in opts.clients.split(","))
    if (not set(clients) <= {1, 10, 50, 100} or len(clients) != len(set(clients))
            or not 3 <= opts.pairs <= 10 or not 1 <= opts.seconds <= 60):
        raise ValueError("invalid window bounds")
    plan = list(schedule(opts.profile, opts.seed, opts.pairs, clients))
    token = load_key(opts.token_file) if opts.run else None
    print(json.dumps(dict(profile=opts.profile, seed=opts.seed, seconds=opts.seconds, timeout_s=TIMEOUT,
                          run=opts.run, schedule=plan)), flush=True)
    if opts.run:
        for count, pair, arm in plan:
            stamp = time.time()
            result = window(hosts[arm], cfg["marker"].encode(), token, count, opts.seconds)
            if opts.profile == "prefetch" and result["usable"]:
                check_prefetch(arm, result)
            print(json.dumps(dict(arm=arm, clients=count, pair=pair, started_utc_s=stamp, **result)), flush=True)
            if not result["usable"]:
                return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, threading.BrokenBarrierError, RecursionError):
        sys.exit("Path A comparison failed. Check private inputs and client environment.")
