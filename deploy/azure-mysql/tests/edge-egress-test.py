"""Offline contract checks for provider feeds used by firewall plans."""

import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from urllib.error import HTTPError
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))

import edge_egress
from edge_egress import published_prefixes


class PublishedEgressTests(unittest.TestCase):
    def test_bunny_azure_output_preserves_the_published_set(self):
        def fetch(url):
            self.assertEqual(url, edge_egress.BUNNY_IPV4)
            return "8.8.8.10\n8.8.8.8\n8.8.8.9\n8.8.8.9\n"

        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "bunny.json"
            args = ["edge_egress.py", "bunny-cdn", "--format", "azure-mysql-tfvars", "--output", str(output)]
            with patch.object(sys, "argv", args), patch.object(
                edge_egress, "published_prefixes",
                side_effect=lambda source, versions: published_prefixes(source, versions, read_feed=fetch),
            ):
                edge_egress.main()
            self.assertEqual(json.loads(output.read_text()), {"bunny_ipv4_cidrs": ["8.8.8.8/31", "8.8.8.10/32"]})

    def test_refuses_invalid_feeds(self):
        for items in ([], ["0.0.0.0/0"], ["10.0.0.0/8"], ["224.0.0.0/4"], ["8.8.8.8/24"], ["2606:4700::/32"]):
            with self.subTest(items=items), self.assertRaises(ValueError):
                edge_egress.networks(items, 4)

    def test_refuses_excessively_broad_ipv4_feeds(self):
        for items in (["64.0.0.0/2"], ["8.0.0.0/5"], ["1.0.0.0/8"],
                      ["0.0.0.0/1", "128.0.0.0/1"]):
            with self.subTest(items=items), self.assertRaisesRegex(ValueError, "too broad"):
                edge_egress.networks(items, 4)

    def test_refuses_excessively_broad_ipv6_feeds(self):
        with self.assertRaisesRegex(ValueError, "too broad"):
            edge_egress.networks(["2000::/3"], 6)

    def test_refuses_collapsing_two_allowed_blocks_into_a_broader_rule(self):
        for version, items in ((4, ["8.0.0.0/12", "8.16.0.0/12"]),
                               (6, ["2606::/24", "2606:100::/24"])):
            with self.subTest(items=items):
                for item in items:
                    self.assertEqual(edge_egress.networks([item], version), [item])
                with self.assertRaisesRegex(ValueError, "too broad"):
                    edge_egress.networks(items, version)

    def test_bunny_rejects_broad_input_and_collapsed_ranges(self):
        self.assertEqual(published_prefixes("bunny-cdn", (4,), read_feed=lambda _: "8.8.8.0/24"),
                         {"ipv4": ["8.8.8.0/24"]})
        for feed in ("8.8.8.0/23", "8.8.8.0/24\n8.8.9.0/24"):
            with self.subTest(feed=feed), self.assertRaisesRegex(ValueError, "too broad"):
                published_prefixes("bunny-cdn", (4,), read_feed=lambda _: feed)

    def test_cloudflare_uses_the_retry_helper_without_credentials(self):
        payload = b'{"success":true,"result":{"ipv4_cidrs":["8.8.8.0/24"],"ipv6_cidrs":[]}}'
        with patch.object(edge_egress.cf_retry, "urlopen", return_value=io.BytesIO(payload)) as retry:
            self.assertEqual(edge_egress.published_prefixes("cloudflare-hyperdrive", (4,)),
                             {"ipv4": ["8.8.8.0/24"]})
        request, = retry.call_args.args
        self.assertEqual(request.full_url, edge_egress.CLOUDFLARE_IPS)
        self.assertIsNone(request.get_header("Authorization"))
        self.assertEqual(retry.call_args.kwargs["opener"], edge_egress.cloudflare_open)

    def test_direct_azure_output_supplements_published_ranges(self):
        payload = b'{"success":true,"result":{"ipv4_cidrs":["8.8.8.0/24"]}}'
        local = (b'8.8.8.0/23,US,,"City, State",\r\n8.8.10.13/32,,,,\n'
                 b'8.8.11.16/28,AU,,,\n8.8.10.13/32,,,,\n2606:4700::/32,US,,,\n')
        feeds = {edge_egress.CLOUDFLARE_IPS: payload, edge_egress.CLOUDFLARE_LOCAL: local}

        def fetch(request, timeout):
            self.assertIsNone(request.get_header("Authorization"))
            self.assertIn("Pagefeather", request.get_header("User-agent"))
            response = io.BytesIO(feeds[request.full_url])
            response.status, response.headers = 200, {}
            return response

        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "direct.tfvars.json"
            args = ["edge_egress.py", "cloudflare-direct", "--format", "azure-mysql-tfvars", "--output", str(output)]
            with patch.object(sys, "argv", args), patch.object(edge_egress, "urlopen_no_redirect", side_effect=fetch) as send:
                edge_egress.main()
            self.assertEqual([call.args[0].full_url for call in send.call_args_list], list(feeds))
            self.assertEqual(json.loads(output.read_text()),
                             {"cloudflare_direct_ipv4_cidrs": ["8.8.9.0/24", "8.8.10.0/23"]})

    def test_direct_limits_only_the_local_feed_to_eight_mib(self):
        for url, limit in ((edge_egress.CLOUDFLARE_LOCAL, 8 << 20), (edge_egress.CLOUDFLARE_IPS, 2 << 20),
                           (edge_egress.BUNNY_IPV4, 2 << 20)):
            with self.subTest(url=url):
                for extra in (0, 1):
                    reply = io.BytesIO(b"x" * (limit + extra))
                    reply.status, reply.headers = 200, {}
                    with patch.object(edge_egress, "urlopen_no_redirect", return_value=reply):
                        if extra:
                            with self.assertRaisesRegex(ValueError, "size limit"):
                                edge_egress.download(url)
                        else:
                            self.assertEqual(len(edge_egress.download(url)), limit)

    def test_direct_refuses_invalid_or_empty_supplements(self):
        for line in ("", "8.8.8.0/24,,,,", "2606:4700::/32,,,,", "bad,,,,", "8.8.9.0/24,US",
                     "8.8.9.1/24,,,,", "0.0.0.0/0,,,,", "10.1.2.3/32,,,,", "224.0.0.0/24,,,,",
                     "8.8.9.0/24,US,,\"broken,", "8.8.9.0/24,,,,\n8.9.0.0/16,,,,",
                     "8.9.0.0/17,,,,\n8.9.128.0/17,,,,"):
            with self.subTest(line=line), self.assertRaises(ValueError):
                edge_egress.direct_ipv4(line, ["8.8.8.0/24"])
        # A valid supplement prevents the empty-result guard from hiding a skipped row.
        good = "8.8.9.0/24,,,,"
        for bad_row in ("nonsense", "8.8.9.0/24,US", '8.8.9.0/24,US,,,"broken,',
                        "8.8.9.1/24,,,,", "10.1.2.3/32,,,,", "224.0.0.0/24,,,,"):
            with self.subTest(bad_row=bad_row), self.assertRaises(ValueError):
                edge_egress.direct_ipv4(good + "\n" + bad_row, ["8.8.8.0/24"])
        for bad in ([], ["0.0.0.0/0"], ["8.8.8.0/25"]):
            with self.assertRaises(ValueError):
                edge_egress.direct_ipv4("8.9.0.0/24,,,,", bad)

    def test_direct_total_address_ceiling(self):
        rows = "".join(f"8.{i}.0.0/17,,,,\n" for i in range(10, 18))
        self.assertEqual(len(edge_egress.direct_ipv4(rows, ["8.8.8.0/24"])), 8)
        with self.assertRaisesRegex(ValueError, "budget"):
            edge_egress.direct_ipv4(rows + "8.18.0.1/32,,,,", ["8.8.8.0/24"])

    def test_direct_rejects_incomplete_response(self):
        reply = io.BytesIO(b"8.8.9.0/24,,,,")
        reply.status, reply.headers = 200, {"Content-Length": "250"}
        with patch.object(edge_egress, "urlopen_no_redirect", return_value=reply), self.assertRaisesRegex(
                ValueError, "Incomplete"):
            edge_egress.download(edge_egress.CLOUDFLARE_LOCAL)

    def test_azion_split_families(self):
        def fetch(url, token):
            self.assertEqual(url, edge_egress.AZION_SHIELD)
            self.assertEqual(token, "fixture-token")
            return json.dumps({"data": {"ip_addresses": ["8.8.8.0/24", "2606:4700::/32"]}})

        self.assertEqual(
            edge_egress.published_prefixes("azion-origin-shield", token="fixture-token", read_feed=fetch),
            {"ipv4": ["8.8.8.0/24"], "ipv6": ["2606:4700::/32"]},
        )

    def test_azion_requires_a_subscription(self):
        def fetch(url, _token):
            body = io.BytesIO(b'{"errors":[{"code":10069}]}')
            raise HTTPError(url, 403, "Forbidden", {}, body)

        with self.assertRaisesRegex(ValueError, "Origin Shield subscription"):
            edge_egress.published_prefixes("azion-origin-shield", token="fixture-token", read_feed=fetch)


if __name__ == "__main__":
    unittest.main()
