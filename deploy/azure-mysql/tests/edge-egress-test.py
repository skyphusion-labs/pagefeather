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

    def test_cloudflare_uses_the_retry_helper_without_credentials(self):
        payload = b'{"success":true,"result":{"ipv4_cidrs":["8.8.8.0/24"],"ipv6_cidrs":[]}}'
        with patch.object(edge_egress.cf_retry, "urlopen", return_value=io.BytesIO(payload)) as retry:
            self.assertEqual(edge_egress.published_prefixes("cloudflare-hyperdrive", (4,)),
                             {"ipv4": ["8.8.8.0/24"]})
        request, = retry.call_args.args
        self.assertEqual(request.full_url, edge_egress.CLOUDFLARE_IPS)
        self.assertIsNone(request.get_header("Authorization"))
        self.assertEqual(retry.call_args.kwargs["opener"], edge_egress.urlopen_no_redirect)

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
