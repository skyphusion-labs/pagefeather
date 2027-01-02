#!/usr/bin/env python3
"""Run the same read workload against one WordPress or Pagefeather target."""

import argparse
import concurrent.futures
import hashlib
import http.client
import json
import math
import os
import pathlib
import platform
import re
import stat
import statistics
import sys
import threading
import time
import urllib.parse
from datetime import datetime, timezone


PATHS = ("/", "/wp-json/wp/v2/posts")
THREAD = threading.local()
GUEST_HEADERS = ("cf-cache-status", "age", "x-pf-rendered", "content-type")
PROFILES = ("html-warm", "html-bypass", "rest")


def request_sample(url, timeout, headers=None, expected_sha256=None):
    started = time.perf_counter()
    parsed = urllib.parse.urlsplit(url)
    sample = {"status": None, "bytes": 0, "error": None, "headers": {},
              "body_sha256": None, "connection_opened": False}
    try:
        connection = getattr(THREAD, "connection", None)
        origin = (parsed.scheme, parsed.hostname, parsed.port)
        if connection is None or getattr(THREAD, "origin", None) != origin:
            if connection is not None:
                connection.close()
            connection_type = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
            connection = connection_type(parsed.hostname, parsed.port, timeout=timeout)
            THREAD.connection = connection
            THREAD.origin = origin
        sample["connection_opened"] = connection.sock is None
        path_and_query = (parsed.path or "/") + ("?" + parsed.query if parsed.query else "")
        request_headers = {"User-Agent": "pagefeather-vps-research/1"}
        request_headers.update(headers or {})
        connection.request("GET", path_and_query, headers=request_headers)
        response = connection.getresponse()
        body = response.read()
        sample["status"] = response.status
        sample["bytes"] = len(body)
        sample["body_sha256"] = hashlib.sha256(body).hexdigest()
        sample["headers"] = {name: value for name in GUEST_HEADERS
                             if (value := response.getheader(name)) is not None}
        if parsed.path == "/wp-json/wp/v2/posts" and response.status == 200:
            content_type = response.getheader("Content-Type", "").split(";", 1)[0].lower()
            if content_type != "application/json":
                sample["error"] = "UnexpectedContentType"
            else:
                try:
                    if not isinstance(json.loads(body), list):
                        sample["error"] = "UnexpectedRESTBody"
                except (ValueError, UnicodeDecodeError):
                    sample["error"] = "InvalidRESTJson"
        if expected_sha256 and sample["body_sha256"] != expected_sha256:
            sample["error"] = "UnexpectedBodyHash"
    except (OSError, TimeoutError, http.client.HTTPException) as error:
        connection = getattr(THREAD, "connection", None)
        if connection is not None:
            connection.close()
            THREAD.connection = None
            THREAD.origin = None
        sample["error"] = type(error).__name__
    sample["latency_ms"] = round((time.perf_counter() - started) * 1000, 3)
    return sample


def request(url, timeout):
    """Keep the small boot smoke's four-value API stable."""
    sample = request_sample(url, timeout)
    return sample["status"], sample["bytes"], sample["latency_ms"] / 1000, sample["error"]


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


def latency_summary(values):
    if not values:
        return None
    return {
        "samples": len(values),
        "mean": round(statistics.mean(values), 3),
        "p50": round(percentile(values, 0.50), 3),
        "p95": round(percentile(values, 0.95), 3),
        "p99": round(percentile(values, 0.99), 3) if len(values) >= 1000 else None,
        "max": round(max(values), 3),
    }


class FailureGate:
    def __init__(self, limit):
        self.limit = limit
        self.streak = 0
        self.stopped = threading.Event()
        self.lock = threading.Lock()

    def record(self, sample):
        with self.lock:
            self.streak = 0 if sample["status"] == 200 and not sample["error"] else self.streak + 1
            if self.streak >= self.limit:
                self.stopped.set()

    @property
    def reason(self):
        return f"{self.limit} consecutive failed requests" if self.stopped.is_set() else None


def closed_loop(pool, url, duration, concurrency, timeout, headers, expected_sha256, fail_limit):
    started = time.perf_counter()
    deadline = started + duration
    gate = FailureGate(fail_limit)

    def worker():
        samples = []
        while time.perf_counter() < deadline and not gate.stopped.is_set():
            at_ms = round((time.perf_counter() - started) * 1000, 3)
            sample = request_sample(url, timeout, headers, expected_sha256)
            sample["at_ms"] = at_ms
            samples.append(sample)
            gate.record(sample)
        return samples

    futures = [pool.submit(worker) for _ in range(concurrency)]
    samples = [sample for future in futures for sample in future.result()]
    samples.sort(key=lambda sample: sample["at_ms"])
    return samples, len(samples), 0, 0, 0, time.perf_counter() - started, gate.reason


def fixed_rate_loop(pool, url, duration, concurrency, timeout, headers, expected_sha256, rate, fail_limit):
    started = time.perf_counter()
    period = 1 / rate
    max_pending = concurrency * 4
    futures = []
    outstanding = set()
    scheduled = dropped = 0
    gate = FailureGate(fail_limit)

    def task(due):
        now = time.perf_counter()
        sample = request_sample(url, timeout, headers, expected_sha256)
        sample["at_ms"] = round((now - started) * 1000, 3)
        sample["queue_ms"] = round(max(0, now - due) * 1000, 3)
        sample["scheduled_latency_ms"] = round(sample["queue_ms"] + sample["latency_ms"], 3)
        gate.record(sample)
        return sample

    while scheduled / rate < duration and not gate.stopped.is_set():
        due = started + scheduled / rate
        remaining = due - time.perf_counter()
        if remaining > 0:
            time.sleep(remaining)
        if gate.stopped.is_set():
            break
        scheduled += 1
        outstanding = {future for future in outstanding if not future.done()}
        if len(outstanding) >= max_pending:
            dropped += 1
            continue
        future = pool.submit(task, due)
        futures.append(future)
        outstanding.add(future)
    samples = [future.result() for future in futures]
    samples.sort(key=lambda sample: sample["at_ms"])
    queued = sum(sample["queue_ms"] > 5 for sample in samples)
    late = sum(sample["queue_ms"] > period * 1000 for sample in samples)
    return samples, scheduled, dropped, queued, late, time.perf_counter() - started, gate.reason


def summarize_timed(samples, scheduled, dropped, queued, late, elapsed, stop_reason, concurrency, rate):
    statuses = {}
    errors = {}
    cache_statuses = {}
    for sample in samples:
        status = sample["status"]
        key = str(status) if status is not None else "transport"
        statuses[key] = statuses.get(key, 0) + 1
        if sample["error"]:
            error = sample["error"]
            errors[error] = errors.get(error, 0) + 1
        cache = sample["headers"].get("cf-cache-status", "<missing>")
        cache_statuses[cache] = cache_statuses.get(cache, 0) + 1
    good = [sample for sample in samples if sample["status"] == 200 and not sample["error"]]
    stamps = {sample["headers"]["x-pf-rendered"] for sample in samples
              if "x-pf-rendered" in sample["headers"]}
    reported_latency = "scheduled_latency_ms" if rate else "latency_ms"
    return {
        "mode": "fixed-rate" if rate else "fixed-concurrency",
        "concurrency": concurrency,
        "arrival_rate_per_s": rate,
        "elapsed_s": round(elapsed, 3),
        "scheduled": scheduled,
        "sent": len(samples),
        "completed": len(samples),
        "client_dropped": dropped,
        "client_queued": queued,
        "late": late,
        "failed": len(samples) - len(good) + dropped,
        "stop_reason": stop_reason,
        "completed_per_s": round(len(samples) / elapsed, 3),
        "status_counts": statuses,
        "error_counts": errors,
        "cache_status_counts": cache_statuses,
        "missing_render_stamp": sum("x-pf-rendered" not in sample["headers"] for sample in samples),
        "distinct_render_stamps": len(stamps),
        "connections_opened": sum(sample["connection_opened"] for sample in samples),
        "bytes_200": sum(sample["bytes"] for sample in good),
        "latency_basis": "scheduled" if rate else "request-start",
        "latency_ms_200": latency_summary([sample[reported_latency] for sample in good]),
        "latency_ms_all": latency_summary([sample[reported_latency] for sample in samples]),
        "latency_ms_request_all": latency_summary([sample["latency_ms"] for sample in samples]) if rate else None,
        "body_hashes_200": sorted({sample["body_sha256"] for sample in good}),
        "samples": samples,
    }


def access_headers(id_file, secret_file):
    result = {}
    for name, file_name in (("CF-Access-Client-Id", id_file),
                            ("CF-Access-Client-Secret", secret_file)):
        path = pathlib.Path(file_name)
        try:
            info = path.stat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ValueError("unsafe mode")
            value = path.read_text().strip()
            if not re.fullmatch(r"[\x21-\x7e]+", value):
                raise ValueError("invalid value")
        except (OSError, ValueError, UnicodeError):
            raise ValueError("Access credential file must be owned by this user, private and nonempty") from None
        result[name] = value
    return result


def cache_state_error(target, profile, row):
    if target != "pagefeather" or profile == "rest":
        return None
    if row["completed"] == 0:
        return "HTML cell completed no requests"
    hits = row["cache_status_counts"].get("HIT", 0)
    stamped = row["missing_render_stamp"] == 0
    if profile == "html-warm":
        if hits == row["completed"] or (stamped and row["distinct_render_stamps"] == 1):
            return None
        return "warm HTML lacked a guest HIT or one stable render stamp"
    if hits or not stamped or row["distinct_render_stamps"] < 2:
        return "bypass HTML had a HIT, a missing stamp, or fewer than two renders"
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", required=True, help="stock-linux, stock-freebsd, or pagefeather")
    parser.add_argument("--base-url", required=True, help="base URL reachable from this load client")
    parser.add_argument("--requests", type=int, help="requests per path in smoke mode (default 100)")
    parser.add_argument("--concurrency", type=int, default=8)
    parser.add_argument("--warmup", type=int, help="warmup requests per path in smoke mode (default 10)")
    parser.add_argument("--timeout", type=float, default=20)
    parser.add_argument("--profile", choices=("smoke",) + PROFILES, default="smoke")
    parser.add_argument("--duration", type=float, help="timed first-run cell in seconds; requires one non-smoke profile")
    parser.add_argument("--arrival-rate", type=float, help="fixed arrivals per second; requires --duration")
    parser.add_argument("--warmup-seconds", type=float, default=0, help="timed cell warmup; use 60 in the comparison")
    parser.add_argument("--run-id", help="unique cache query value for each HTML cell")
    parser.add_argument("--expect-body-sha256", help="expected response hash for each timed request")
    parser.add_argument("--access-client-id-file", help="private mode 600 Access service-token ID file")
    parser.add_argument("--access-client-secret-file", help="private mode 600 Access service-token secret file")
    args = parser.parse_args()
    if (args.requests is not None and args.requests < 1) or args.concurrency < 1 or (args.warmup is not None and args.warmup < 0) or not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("requests and concurrency must be positive; warmup nonnegative; timeout positive")
    if args.profile != "smoke" and args.duration is None:
        parser.error("first-run profiles require --duration")
    if args.duration is None and (args.warmup_seconds or args.run_id or args.expect_body_sha256 or args.access_client_id_file):
        parser.error("timed profile options require --duration")
    if args.duration is not None and args.requests is not None:
        parser.error("--requests is only for smoke mode")
    if args.duration is not None and args.warmup is not None:
        parser.error("timed runs use --warmup-seconds")
    if args.duration is not None and args.concurrency > 64:
        parser.error("timed concurrency must be at most 64")
    if args.duration is not None and (not math.isfinite(args.duration) or args.duration <= 0 or args.duration > 3600):
        parser.error("duration must be positive and at most one hour")
    if not math.isfinite(args.warmup_seconds) or args.warmup_seconds < 0 or args.warmup_seconds > 600:
        parser.error("warmup seconds must be between zero and 600")
    if args.arrival_rate is not None and (not math.isfinite(args.arrival_rate) or args.arrival_rate <= 0 or args.duration is None or
                                          args.arrival_rate * args.duration > 100000):
        parser.error("arrival rate requires a duration and at most 100,000 scheduled requests")
    if (args.access_client_id_file is None) != (args.access_client_secret_file is None):
        parser.error("both Access credential files are required together")
    if args.target == "pagefeather" and args.access_client_id_file:
        parser.error("Access headers belong to stock hosts only")
    base = args.base_url.rstrip("/")
    parsed = urllib.parse.urlsplit(base)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.password:
        parser.error("base URL must be HTTP(S) with a host and no credentials")
    try:
        parsed.port
    except ValueError:
        parser.error("base URL has an invalid port")
    if parsed.path or parsed.query or parsed.fragment:
        parser.error("base URL must not contain a path, query or fragment")
    if args.duration is not None:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", args.target):
            parser.error("target must be a short label, not an endpoint")
        if args.access_client_id_file and parsed.scheme != "https" and parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
            parser.error("Access headers require HTTPS outside loopback tests")
        if args.profile == "smoke":
            parser.error("timed runs require one first-run profile")
        if args.profile != "rest" and not args.run_id:
            parser.error("HTML profiles require a run ID")
        if args.run_id and not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", args.run_id):
            parser.error("run ID must be 1 to 64 letters, digits, underscores or hyphens")
        if not args.expect_body_sha256 or not re.fullmatch(r"[0-9a-f]{64}", args.expect_body_sha256):
            parser.error("timed runs require a lowercase expected SHA-256 body hash")
        try:
            headers = access_headers(args.access_client_id_file, args.access_client_secret_file) if args.access_client_id_file else {}
        except ValueError as error:
            parser.error(str(error))
        path = "/wp-json/wp/v2/posts" if args.profile == "rest" else "/"
        if args.profile != "rest":
            key = "pfbench" if args.profile == "html-warm" else "nocache"
            path += "?" + urllib.parse.urlencode({key: args.run_id})
        url = base + path
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as pool:
            if args.warmup_seconds:
                if args.arrival_rate is None:
                    warmup = closed_loop(pool, url, args.warmup_seconds, args.concurrency,
                                         args.timeout, headers, args.expect_body_sha256, 1)
                else:
                    warmup = fixed_rate_loop(pool, url, args.warmup_seconds, args.concurrency,
                                             args.timeout, headers, args.expect_body_sha256, args.arrival_rate, 1)
                warmup_row = summarize_timed(*warmup, args.concurrency, args.arrival_rate)
                if not warmup[0] or warmup_row["failed"]:
                    print(json.dumps({"schema": 2, "target": args.target, "profile": args.profile,
                                      "preflight_error": "warmup failed",
                                      "status_counts": warmup_row["status_counts"],
                                      "error_counts": warmup_row["error_counts"],
                                      "client_dropped": warmup_row["client_dropped"],
                                      "stop_reason": warmup_row["stop_reason"],
                                      "completed": warmup_row["completed"]}, sort_keys=True))
                    return 1
            run_started_utc = datetime.now(timezone.utc).isoformat()
            if args.arrival_rate is None:
                run = closed_loop(pool, url, args.duration, args.concurrency,
                                  args.timeout, headers, args.expect_body_sha256, 50)
            else:
                run = fixed_rate_loop(pool, url, args.duration, args.concurrency,
                                      args.timeout, headers, args.expect_body_sha256, args.arrival_rate, 50)
        row = summarize_timed(*run, args.concurrency, args.arrival_rate)
        row["cache_state_error"] = cache_state_error(args.target, args.profile, row)
        output = {
            "schema": 2,
            "target": args.target,
            "profile": args.profile,
            "path": path,
            "started_utc": run_started_utc,
            "client": {"platform": platform.platform(), "python": platform.python_version()},
            "protocol": "HTTP/1.1 with per-thread connection reuse",
            "duration_s": args.duration,
            "warmup_seconds": args.warmup_seconds,
            "timeout_s": args.timeout,
            "result": row,
        }
        print(json.dumps(output, sort_keys=True))
        return 0 if row["failed"] == 0 and not row["cache_state_error"] else 1
    output = {
        "schema": 1,
        "target": args.target,
        "base_url": base,
        "started_utc": datetime.now(timezone.utc).isoformat(),
        "client": {"platform": platform.platform(), "python": platform.python_version()},
        "protocol": "HTTP/1.1 with per-thread connection reuse",
        "warmup_per_path": args.warmup if args.warmup is not None else 10,
        "timeout_s": args.timeout,
        "paths": {},
    }
    try:
        for path in PATHS:
            output["paths"][path] = run_path(base + path, args.requests or 100, args.concurrency,
                                             args.warmup if args.warmup is not None else 10, args.timeout)
    except RuntimeError as error:
        output["preflight_error"] = str(error)
        print(json.dumps(output, sort_keys=True))
        return 1
    print(json.dumps(output, sort_keys=True))
    return 0 if all(row["status_counts"] == {"200": args.requests or 100} and not row["error_counts"]
                    for row in output["paths"].values()) else 1


if __name__ == "__main__":
    sys.exit(main())
