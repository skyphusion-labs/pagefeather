#!/usr/bin/env python3
"""Exercise the Workers subdomain reader against a local API."""
import http.server
import os
from pathlib import Path
import subprocess
import threading
import unittest

LIB = Path(__file__).resolve().parents[1] / "lib.sh"


class SubdomainTest(unittest.TestCase):
    def run_case(self, responses):
        seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                seen.append(self.path)
                status, body = responses[min(len(seen) - 1, len(responses) - 1)]
                self.send_response(status)
                self.end_headers()
                self.wfile.write(body)

        with http.server.HTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                result = subprocess.run(
                    ["bash", "-c", '. "$1"; API=$2; subdomain', "subdomain-test", str(LIB),
                     "http://127.0.0.1:%d" % server.server_port],
                    env=dict(os.environ, CF_RETRY_TRIES="2", CF_RETRY_BASE_S="0",
                             CF_CURL_TOKEN="fixture", CLOUDFLARE_API_TOKEN="fixture"),
                    capture_output=True, text=True, timeout=10,
                )
            finally:
                server.shutdown()
                thread.join()
        return result, len(seen)

    def test_transient_failure(self):
        result, attempts = self.run_case([
            (502, b""), (200, b'{"success":true,"result":{"subdomain":"fixture"}}'),
        ])
        self.assertEqual((result.returncode, result.stdout, attempts), (0, "fixture\n", 2))

    def test_persistent_failure(self):
        result, attempts = self.run_case([(502, b"")])
        self.assertEqual((result.returncode, result.stdout, attempts), (1, "", 2))
        self.assertIn("cannot read the workers.dev subdomain (HTTP 502)", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_unusable_responses(self):
        for status, body in [
            (403, b'{"success":true,"result":{"subdomain":"wrong"}}'),
            (200, b""), (200, b"[]"),
            (200, b'{"success":false,"result":{"subdomain":"wrong"}}'),
            (200, b'{"success":true,"result":{"subdomain":null}}'),
        ]:
            with self.subTest(status=status, body=body):
                result, attempts = self.run_case([(status, body)])
                self.assertEqual((result.returncode, result.stdout, attempts), (1, "", 1))
                self.assertIn("cannot read the workers.dev subdomain (HTTP %d)" % status, result.stderr)
                self.assertNotIn("Traceback", result.stderr)


if __name__ == "__main__":
    unittest.main()
