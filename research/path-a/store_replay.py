"""Research-only #3746 adapter for the six anonymous WooCommerce latency cells."""
import argparse
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[1] / "tests/conformance"))
import compare
import latency_arm as arm


def observe(load, clients):
    """Use load.py's product discovery and exact guest loop. Only observe measured requests."""
    products = load.products()
    if not products or not load.WOO or load.ADMINS or load.BUYERS or load.CLEANUP:
        raise ValueError("invalid store profile")
    errors = []
    answered = []
    samples = []
    done = threading.Event()
    quota = threading.Event()
    lock = threading.Lock()
    request = load.req
    reserve = load.reserve

    def traced(*args, **kwargs):
        response = request(*args, **kwargs)
        status = response["code"]
        if status == 429 or load.is_1102(response):
            quota.set()
        with lock:
            if type(status) is int:
                answered.append(response["s"] * 1000)
                if 500 <= status <= 599:
                    details = compare.reading(status, response["h"].get, b"", b"")
                    errors.append(dict(status=status, started_utc_s=response["t0"],
                                       ray_hash=details["ray_hash"]))
        return response

    first = compare.cpu_ticks()

    def monitor():
        previous = first
        while True:
            finished = done.wait(1)
            try:
                now = compare.cpu_ticks()
            except OSError:
                samples.clear()
                return
            total = now[0] - previous[0]
            if total > 0:
                samples.append(100 * (1 - (now[1] - previous[1]) / total))
            previous = now
            if finished:
                return

    meter = threading.Thread(target=monitor)
    meter.start()
    load.req = traced
    load.reserve = lambda: not quota.is_set() and reserve()
    try:
        start = time.time()
        step = load.step(clients, products)
    finally:
        load.req = request
        load.reserve = reserve
        done.set()
        meter.join()
    clean = {k: step[k] for k in ("requests", "status", "answered", "p4xx")}
    if (any(not (k == "EXC" or k.isdecimal() and 100 <= int(k) <= 599) for k in clean["status"])
            or not set(clean["p4xx"]) <= set(arm.L.PATH_LABELS)
            or len(answered) != step["answered"]["n"]
            or len(errors) != sum(v for k, v in clean["status"].items() if k.startswith("5"))):
        raise ValueError("measurements disagree")
    return dict(steps=[clean], errors_5xx=errors, started_utc_s=start, quota_stop=quota.is_set(),
                cpu_pct=samples, client_saturated=max(samples) >= 95 if samples else None,
                answered_ms=compare.distribution(answered))


def child(base, route, count):
    expected = arm.child_env(base, route, count, "1")
    # Python locale initialization may add LC_CTYPE. No credentials are inherited.
    if (route, count) not in arm.L.cells() or any(os.environ.get(k) != v for k, v in expected.items()) \
            or set(os.environ) - set(expected) - {"LC_CTYPE"}:
        raise ValueError("wrong load environment")
    spec = importlib.util.spec_from_file_location("load", arm.LOAD)
    load = importlib.util.module_from_spec(spec)
    with contextlib.redirect_stdout(io.StringIO()):
        spec.loader.exec_module(load)
        result = observe(load, count)
    print(json.dumps(result, allow_nan=False))
    return 0


def replay(site, sub, base, out):
    out.mkdir(mode=0o700)
    stopped = False
    flagged = False
    routes = {v: k for k, v in arm.L.ROUTE_MODE.items()}

    def runner(env, timeout):
        nonlocal stopped, flagged
        if stopped:
            return None
        route = routes[env["LOAD_MODE"]]
        count = int(env["LEVELS"])
        cmd = [sys.executable, "-IB", str(Path(__file__).resolve()), "--site", site,
               "--sub", sub, "--run", "--cell", route, str(count)]
        row = dict(route=route, clients=count, measured=False)
        result = None
        try:
            run = subprocess.run(cmd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, timeout=timeout, check=False)
            if run.returncode == 0:
                payload = json.loads(run.stdout)
                result = (0, run.stdout)
                row.update(payload, measured=arm.parse_cell(result) is not None)
                stopped = payload["quota_stop"]
                flagged |= bool(payload["errors_5xx"] or payload["client_saturated"] is not False)
        except subprocess.TimeoutExpired:
            row["timeout"] = True
        if result is None:
            stopped = True
        with (out / "evidence.jsonl").open("a", encoding="utf-8") as f:
            print(json.dumps(row), file=f)
        return result

    complete = arm.measure(base, str(out / "latency.txt"), runner=runner, woo="1")
    return 0 if complete and not stopped and not flagged else 1


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--site", required=True)
    parser.add_argument("--sub", required=True)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--run", action="store_true")
    parser.add_argument("--cell", nargs=2, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    base = arm.target("approach-a", args.site, args.sub)
    if not args.run:
        print(json.dumps({"run": False, "cells": list(arm.L.cells())}))
        return 0
    if args.cell:
        return child(base, args.cell[0], int(args.cell[1]))
    if args.out is None:
        raise ValueError("need new output directory")
    return replay(args.site, args.sub, base, args.out)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, arm.Refuse):
        sys.exit("Store replay failed. Check private inputs and client environment.")
