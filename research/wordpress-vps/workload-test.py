#!/usr/bin/env python3
"""Exercise the workload command against a local HTTP server."""

import base64
import http.server
import importlib.util
import json
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest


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
            for name in ("freebsd.sh", "linux.sh", "workload.py"):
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
        self.assertEqual(base64.b64decode(match.group(1)), SCRIPT.read_bytes())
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
    def do_GET(self):
        self.server.seen_paths.append(self.path)
        if self.path == "/":
            status, body = 200, b"WordPress baseline"
        elif self.path == "/?pfbench=cold-1&nocache=run-1":
            status, body = 200, b"WordPress baseline"
        elif self.path == "/wp-json/wp/v2/posts" and not self.server.fail_posts:
            status, body = (200, b"WordPress baseline") if self.server.html_posts else (200, b"[]")
        else:
            status, body = 503, b"unavailable"
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Type", "application/json" if self.path == "/wp-json/wp/v2/posts" and not self.server.html_posts else "text/html")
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
        cls.server.seen_paths = []
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def invoke(self):
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--target", "test", "--base-url",
             f"http://127.0.0.1:{self.server.server_port}", "--requests", "4",
             "--warmup", "0", "--concurrency", "2"],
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
