#!/usr/bin/env python3
"""Run the same read workload against one WordPress or Pagefeather target."""

import argparse
import concurrent.futures
import http.client
import json
import platform
import statistics
import sys
import threading
import time
import urllib.parse
from datetime import datetime, timezone


PATHS = ("/", "/wp-json/wp/v2/posts")
THREAD = threading.local()


def request(url, timeout):
    started = time.perf_counter()
    parsed = urllib.parse.urlsplit(url)
    try:
        connection = getattr(THREAD, "connection", None)
        if connection is None:
            connection_type = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
            connection = connection_type(parsed.hostname, parsed.port, timeout=timeout)
            THREAD.connection = connection
        path_and_query = (parsed.path or "/") + ("?" + parsed.query if parsed.query else "")
        connection.request("GET", path_and_query, headers={"User-Agent": "pagefeather-vps-research/1"})
        response = connection.getresponse()
        body = response.read()
        error = None
        if parsed.path == "/wp-json/wp/v2/posts" and response.status == 200:
            content_type = response.getheader("Content-Type", "").split(";", 1)[0].lower()
            if content_type != "application/json":
                error = "UnexpectedContentType"
            else:
                try:
                    if not isinstance(json.loads(body), list):
                        error = "UnexpectedRESTBody"
                except (ValueError, UnicodeDecodeError):
                    error = "InvalidRESTJson"
        return response.status, len(body), time.perf_counter() - started, error
    except (OSError, TimeoutError, http.client.HTTPException) as error:
        connection = getattr(THREAD, "connection", None)
        if connection is not None:
            connection.close()
            THREAD.connection = None
        return None, 0, time.perf_counter() - started, type(error).__name__


def percentile(values, fraction):
    ordered = sorted(values)
    return ordered[max(0, min(len(ordered) - 1, int(len(ordered) * fraction + 0.999999) - 1))]


def run_path(url, count, concurrency, warmup, timeout):
    with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
        for status, _, _, error in pool.map(lambda _: request(url, timeout), range(warmup)):
            if error or status != 200:
                raise RuntimeError(f"warmup failed for {urllib.parse.urlsplit(url).path}: {error or status}")
        started = time.perf_counter()
        results = list(pool.map(lambda _: request(url, timeout), range(count)))
    elapsed = time.perf_counter() - started
    statuses = {}
    errors = {}
    for status, _, _, error in results:
        key = str(status) if status is not None else "transport"
        statuses[key] = statuses.get(key, 0) + 1
        if error:
            errors[error] = errors.get(error, 0) + 1
    latencies = [seconds * 1000 for status, _, seconds, error in results if status == 200 and not error]
    return {
        "requests": count,
        "concurrency": concurrency,
        "elapsed_s": round(elapsed, 3),
        "attempts_per_s": round(count / elapsed, 3),
        "status_counts": statuses,
        "error_counts": errors,
        "bytes_200": sum(size for status, size, _, error in results if status == 200 and not error),
        "latency_ms_200": {
            "mean": round(statistics.mean(latencies), 3),
            "p50": round(percentile(latencies, 0.50), 3),
            "p95": round(percentile(latencies, 0.95), 3),
            "max": round(max(latencies), 3),
        } if latencies else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", required=True, help="stock-linux, stock-freebsd, or pagefeather")
    parser.add_argument("--base-url", required=True, help="base URL reachable from this load client")
    parser.add_argument("--requests", type=int, default=100, help="requests per path")
    parser.add_argument("--concurrency", type=int, default=8)
    parser.add_argument("--warmup", type=int, default=10, help="warmup requests per path")
    parser.add_argument("--timeout", type=float, default=20)
    args = parser.parse_args()
    if args.requests < 1 or args.concurrency < 1 or args.warmup < 0 or args.timeout <= 0:
        parser.error("requests and concurrency must be positive; warmup nonnegative; timeout positive")
    base = args.base_url.rstrip("/")
    parsed = urllib.parse.urlsplit(base)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.password:
        parser.error("base URL must be HTTP(S) with a host and no credentials")
    if parsed.path or parsed.query or parsed.fragment:
        parser.error("base URL must not contain a path, query or fragment")
    output = {
        "schema": 1,
        "target": args.target,
        "base_url": base,
        "started_utc": datetime.now(timezone.utc).isoformat(),
        "client": {"platform": platform.platform(), "python": platform.python_version()},
        "protocol": "HTTP/1.1 with per-thread connection reuse",
        "warmup_per_path": args.warmup,
        "timeout_s": args.timeout,
        "paths": {},
    }
    try:
        for path in PATHS:
            output["paths"][path] = run_path(base + path, args.requests, args.concurrency, args.warmup, args.timeout)
    except RuntimeError as error:
        output["preflight_error"] = str(error)
        print(json.dumps(output, sort_keys=True))
        return 1
    print(json.dumps(output, sort_keys=True))
    return 0 if all(row["status_counts"] == {"200": args.requests} and not row["error_counts"]
                    for row in output["paths"].values()) else 1


if __name__ == "__main__":
    sys.exit(main())
