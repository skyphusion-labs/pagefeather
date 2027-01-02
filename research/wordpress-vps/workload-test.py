#!/usr/bin/env python3
"""Exercise the workload command against a local HTTP server."""

import base64
import hashlib
import http.server
import importlib.util
import json
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse


SCRIPT = pathlib.Path(__file__).with_name("workload.py")
ROOT = SCRIPT.parent
SPEC = importlib.util.spec_from_file_location("pf_vps_workload", SCRIPT)
WORKLOAD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKLOAD)


class BootRenderTest(unittest.TestCase):
    def test_freebsd_workload_decode_uses_supported_flag(self):
        # Render the actual Terraform local without initializing the Vultr provider.
        locals_block = (ROOT / "main.tf").read_text().split("\n\nresource ", 1)[0]
        with tempfile.TemporaryDirectory() as directory:
            temp = pathlib.Path(directory)
            (temp / "main.tf").write_text(locals_block)
            for name in ("freebsd.sh", "linux.sh", "boot-smoke.py"):
                shutil.copyfile(ROOT / name, temp / name)
            result = subprocess.run(
                ["terraform", f"-chdir={temp}", "console", "-no-color"],
                input="base64encode(local.freebsd_boot)\n",
                capture_output=True, text=True, check=False,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "", result.stderr)
        boot = base64.b64decode(json.loads(result.stdout)).decode()
        self.assertNotIn("# WORKLOAD_INSTALL", boot)
        self.assertNotIn("base64 -D", boot)
        match = re.search(
            r"printf '%s' '([^']+)' \| base64 -d > "
            r'"\$JAIL_ROOT/usr/local/bin/pf-workload.py"', boot,
        )
        self.assertIsNotNone(match)
        self.assertEqual(base64.b64decode(match.group(1)), (ROOT / "boot-smoke.py").read_bytes())
        packages = re.search(r"pkg -j pfstock install -y (.*?)\n\n", boot, re.S)
        self.assertIsNotNone(packages)
        installed = set(re.findall(r"php83-[a-z0-9]+", packages.group(1)))
        required = {
            "php83-ctype", "php83-dom", "php83-fileinfo", "php83-filter",
            "php83-iconv", "php83-posix", "php83-session", "php83-simplexml",
            "php83-tokenizer", "php83-xmlreader", "php83-xmlwriter",
            "php83-sodium", "php83-zlib",
        }
        self.assertFalse(required - installed, required - installed)
        self.assertIn('chmod 644 "$JAIL_ROOT/etc/resolv.conf"', boot)
        self.assertIn("jexec -U www pfstock /bin/sh -c 'test -r /etc/resolv.conf'", boot)
        self.assertIn("jexec -U www pfstock /usr/bin/getent hosts api.wordpress.org", boot)
        self.assertIn("jexec pfstock /usr/local/bin/php -m", boot)
        self.assertIn("docker compose exec -T php php -m", (ROOT / "linux.sh").read_text())


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        with self.server.stamp_lock:
            stall = self.server.stall_once_s
            self.server.stall_once_s = 0
        if stall:
            time.sleep(stall)
        if self.server.delay_s:
            time.sleep(self.server.delay_s)
        self.server.seen_paths.append(self.path)
        self.server.seen_access.append((self.headers.get("CF-Access-Client-Id"),
                                        self.headers.get("CF-Access-Client-Secret")))
        path = urllib.parse.urlsplit(self.path).path
        if path == "/":
            status, body = 200, b"<h1>Error</h1>" if self.server.html_error else b"WordPress baseline"
        elif path == "/wp-json/wp/v2/posts" and not self.server.fail_posts:
            status, body = (200, b"WordPress baseline") if self.server.html_posts else (200, b"[]")
        else:
            status, body = 503, b"unavailable"
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Type", "application/json" if path == "/wp-json/wp/v2/posts" and not self.server.html_posts else "text/html")
        self.send_header("CF-Cache-Status", self.server.cache_status)
        self.send_header("Age", "12")
        if self.server.stamp_mode != "missing":
            with self.server.stamp_lock:
                self.server.stamp_number += 1
                stamp = str(self.server.stamp_number) if self.server.stamp_mode == "changing" else "1234567890"
            self.send_header("X-PF-Rendered", stamp)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format, *_args):
        pass


class WorkloadTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.server.fail_posts = False
        cls.server.html_posts = False
        cls.server.html_error = False
        cls.server.delay_s = 0
        cls.server.stall_once_s = 0
        cls.server.cache_status = "HIT"
        cls.server.stamp_mode = "fixed"
        cls.server.stamp_number = 0
        cls.server.stamp_lock = threading.Lock()
        cls.server.seen_paths = []
        cls.server.seen_access = []
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def setUp(self):
        self.server.fail_posts = False
        self.server.html_posts = False
        self.server.html_error = False
        self.server.delay_s = 0
        self.server.stall_once_s = 0
        self.server.cache_status = "HIT"
        self.server.stamp_mode = "fixed"
        self.server.stamp_number = 0
        self.server.seen_paths.clear()
        self.server.seen_access.clear()

    def invoke(self, *extra, target="test"):
        smoke = ["--requests", "4", "--warmup", "0"] if "--duration" not in extra else []
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--target", target, "--base-url",
             f"http://127.0.0.1:{self.server.server_port}", *smoke,
             "--concurrency", "2", *extra],
            capture_output=True, text=True, check=False,
        )

    def test_success_records_both_paths(self):
        self.server.fail_posts = False
        self.server.html_posts = False
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = json.loads(result.stdout)["paths"]
        self.assertEqual(rows["/"]["status_counts"], {"200": 4})
        self.assertEqual(rows["/wp-json/wp/v2/posts"]["status_counts"], {"200": 4})

    def test_query_reaches_server(self):
        self.server.seen_paths.clear()
        query = "/?pfbench=cold-1&nocache=run-1"
        status, _, _, error = WORKLOAD.request(
            f"http://127.0.0.1:{self.server.server_port}{query}", 5,
        )
        self.assertEqual((status, error), (200, None))
        self.assertEqual(self.server.seen_paths, [query])

    def timed(self, profile="html-warm", *extra, target="test"):
        body = b"[]" if profile == "rest" else b"WordPress baseline"
        options = ["--profile", profile, "--duration", "0.16", "--warmup-seconds", "0",
                   "--expect-body-sha256", hashlib.sha256(body).hexdigest()]
        if profile != "rest":
            options += ["--run-id", "test-run"]
        return self.invoke(*options, *extra, target=target)

    def test_timed_html_records_guest_evidence_and_stops(self):
        result = self.timed()
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout)
        self.assertEqual((output["schema"], output["profile"], output["path"]),
                         (2, "html-warm", "/?pfbench=test-run"))
        row = output["result"]
        self.assertEqual(row["mode"], "fixed-concurrency")
        self.assertGreater(row["completed"], 0)
        self.assertGreaterEqual(row["elapsed_s"], 0.16)
        self.assertLess(row["elapsed_s"], 0.8)
        self.assertEqual(row["latency_ms_200"]["p99"] is not None,
                         row["latency_ms_200"]["samples"] >= 1000)
        self.assertEqual(row["latency_ms_all"]["samples"], row["completed"])
        self.assertEqual(row["body_hashes_200"], [hashlib.sha256(b"WordPress baseline").hexdigest()])
        self.assertEqual(row["samples"][0]["headers"], {
            "age": "12", "cf-cache-status": "HIT", "content-type": "text/html",
            "x-pf-rendered": "1234567890",
        })
        self.assertTrue(all(path == output["path"] for path in self.server.seen_paths))
        self.assertNotIn("127.0.0.1", result.stdout)

    def test_timed_warmup_is_separate_and_fails_closed(self):
        result = self.timed("html-warm", "--warmup-seconds", "0.05")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertGreater(len(self.server.seen_paths), json.loads(result.stdout)["result"]["completed"])
        self.server.html_error = True
        result = self.timed("html-warm", "--warmup-seconds", "0.05")
        self.assertEqual(result.returncode, 1)
        output = json.loads(result.stdout)
        self.assertEqual(output["preflight_error"], "warmup failed")
        self.assertEqual(output["status_counts"], {"200": output["completed"]})
        self.assertEqual(output["error_counts"], {"UnexpectedBodyHash": output["completed"]})
        self.assertEqual(output["client_dropped"], 0)

    def test_warmup_reuses_measured_connection(self):
        result = self.timed("html-warm", "--warmup-seconds", "0.05", "--concurrency", "1")
        self.assertEqual(result.returncode, 0, result.stderr)
        row = json.loads(result.stdout)["result"]
        self.assertEqual(row["connections_opened"], 0)
        self.assertTrue(all(not sample["connection_opened"] for sample in row["samples"]))

    def test_pagefeather_warm_cache_failure_and_inner_hit(self):
        self.server.cache_status = "MISS"
        self.server.stamp_mode = "changing"
        result = self.timed(target="pagefeather")
        self.assertEqual(result.returncode, 1)
        row = json.loads(result.stdout)["result"]
        self.assertEqual(row["cache_status_counts"], {"MISS": row["completed"]})
        self.assertEqual(row["missing_render_stamp"], 0)
        self.assertGreater(row["distinct_render_stamps"], 1)
        self.assertIn("warm HTML", row["cache_state_error"])
        self.server.stamp_mode = "fixed"
        result = self.timed(target="pagefeather")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_pagefeather_bypass_cache_failure_and_proof(self):
        result = self.timed("html-bypass", target="pagefeather")
        self.assertEqual(result.returncode, 1)
        self.assertIn("bypass HTML", json.loads(result.stdout)["result"]["cache_state_error"])
        self.server.cache_status = "BYPASS"
        self.server.stamp_mode = "missing"
        result = self.timed("html-bypass", target="pagefeather")
        self.assertEqual(result.returncode, 1)
        row = json.loads(result.stdout)["result"]
        self.assertEqual(row["missing_render_stamp"], row["completed"])
        self.server.stamp_mode = "changing"
        result = self.timed("html-bypass", target="pagefeather")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertGreater(json.loads(result.stdout)["result"]["distinct_render_stamps"], 1)

    def test_fixed_rate_has_arrival_accounting(self):
        result = self.timed("html-bypass", "--arrival-rate", "20")
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout)
        row = output["result"]
        self.assertEqual(output["path"], "/?nocache=test-run")
        self.assertEqual(row["mode"], "fixed-rate")
        self.assertEqual(row["scheduled"], 4)
        self.assertEqual(row["sent"] + row["client_dropped"], row["scheduled"])
        self.assertEqual(row["completed"], row["sent"])
        self.assertEqual(row["failed"], 0)
        self.assertTrue(all("queue_ms" in sample for sample in row["samples"]))

    def test_fixed_rate_scheduled_latency_includes_stall(self):
        self.server.stall_once_s = 0.35
        result = self.timed("html-bypass", "--duration", "0.5", "--concurrency", "1",
                            "--arrival-rate", "20")
        row = json.loads(result.stdout)["result"]
        self.assertEqual(row["latency_basis"], "scheduled")
        self.assertGreater(row["client_queued"], 0)
        self.assertGreater(row["latency_ms_all"]["mean"], row["latency_ms_request_all"]["mean"])
        self.assertTrue(any(sample["scheduled_latency_ms"] > sample["latency_ms"] + 50
                            for sample in row["samples"]))

    def test_refused_target_stops_after_fifty_failures(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--target", "test", "--base-url",
             f"http://127.0.0.1:{port}", "--profile", "rest", "--duration", "2",
             "--concurrency", "8", "--expect-body-sha256", "0" * 64],
            capture_output=True, text=True, check=False, timeout=5,
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        row = json.loads(result.stdout)["result"]
        self.assertEqual(row["stop_reason"], "50 consecutive failed requests")
        self.assertGreaterEqual(row["completed"], 50)
        self.assertLess(row["completed"], 70)
        self.assertEqual(row["status_counts"], {"transport": row["completed"]})

    def test_fixed_rate_client_drops_are_failures(self):
        self.server.delay_s = 0.08
        result = self.timed("html-bypass", "--arrival-rate", "200")
        self.assertEqual(result.returncode, 1)
        row = json.loads(result.stdout)["result"]
        self.assertGreater(row["client_dropped"], 0)
        self.assertEqual(row["sent"] + row["client_dropped"], row["scheduled"])
        self.assertGreaterEqual(row["failed"], row["client_dropped"])

    def test_failed_requests_keep_latency(self):
        self.server.fail_posts = True
        result = self.timed("rest")
        self.assertEqual(result.returncode, 1)
        row = json.loads(result.stdout)["result"]
        self.assertEqual(row["status_counts"], {"503": row["completed"]})
        self.assertEqual(row["latency_ms_all"]["samples"], row["completed"])
        self.assertIsNone(row["latency_ms_200"])
        self.assertTrue(all(sample["latency_ms"] > 0 for sample in row["samples"]))

    def test_html_error_with_200_fails_body_hash(self):
        self.server.html_error = True
        result = self.timed()
        self.assertEqual(result.returncode, 1)
        row = json.loads(result.stdout)["result"]
        self.assertEqual(row["error_counts"], {"UnexpectedBodyHash": row["completed"]})

    def test_p99_needs_one_thousand_samples(self):
        self.assertIsNone(WORKLOAD.latency_summary(list(range(999)))["p99"])
        self.assertEqual(WORKLOAD.latency_summary(list(range(1000)))["p99"], 989)

    def test_access_secrets_reach_stock_but_not_output(self):
        with tempfile.TemporaryDirectory() as directory:
            id_file = pathlib.Path(directory) / "id"
            secret_file = pathlib.Path(directory) / "secret"
            id_file.write_text("id-private-123")
            secret_file.write_text("secret-private-456")
            id_file.chmod(0o600)
            secret_file.chmod(0o600)
            result = self.timed("html-warm", "--access-client-id-file", str(id_file),
                                "--access-client-secret-file", str(secret_file), target="stock-linux")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(("id-private-123", "secret-private-456"), self.server.seen_access)
        self.assertNotIn("id-private-123", result.stdout + result.stderr)
        self.assertNotIn("secret-private-456", result.stdout + result.stderr)
        self.assertNotIn(str(id_file), result.stdout + result.stderr)

    def test_access_rejects_group_readable_file(self):
        with tempfile.TemporaryDirectory() as directory:
            id_file = pathlib.Path(directory) / "id"
            secret_file = pathlib.Path(directory) / "secret"
            id_file.write_text("id-private-123")
            secret_file.write_text("secret-private-456")
            id_file.chmod(0o640)
            secret_file.chmod(0o600)
            result = self.timed("html-warm", "--access-client-id-file", str(id_file),
                                "--access-client-secret-file", str(secret_file), target="stock-linux")
        self.assertEqual(result.returncode, 2)
        self.assertIn("private and nonempty", result.stderr)
        self.assertNotIn("id-private-123", result.stdout + result.stderr)

    def test_access_files_rejected_for_pagefeather(self):
        result = self.timed("rest", "--access-client-id-file", "ignored",
                            "--access-client-secret-file", "ignored", target="pagefeather")
        self.assertEqual(result.returncode, 2)
        self.assertIn("stock hosts only", result.stderr)

    def test_access_requires_https_away_from_loopback(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--target", "stock-linux",
             "--base-url", "http://stock.example.invalid", "--profile", "rest",
             "--duration", "0.1", "--expect-body-sha256", "0" * 64,
             "--access-client-id-file", "ignored", "--access-client-secret-file", "ignored"],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("require HTTPS", result.stderr)

    def test_failure_keeps_result_and_fails_command(self):
        self.server.fail_posts = True
        self.server.html_posts = False
        result = self.invoke()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)["paths"]["/wp-json/wp/v2/posts"]["status_counts"], {"503": 4})

    def test_html_200_is_not_rest_success(self):
        self.server.fail_posts = False
        self.server.html_posts = True
        result = self.invoke()
        self.assertEqual(result.returncode, 1)
        row = json.loads(result.stdout)["paths"]["/wp-json/wp/v2/posts"]
        self.assertEqual(row["status_counts"], {"200": 4})
        self.assertEqual(row["error_counts"], {"UnexpectedContentType": 4})


if __name__ == "__main__":
    unittest.main()
