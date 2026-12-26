"""#4717 (threat model N24): the read-back of the live rules. A fake `az` stands for the server."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

TOOL = Path(__file__).resolve().parents[1] / "firewall_check.py"
# Two runs: 8.8.9.0 to 8.8.11.255 (from two blocks) and 8.8.13.0/24.
FEED = {"cloudflare_direct_ipv4_cidrs": ["8.8.9.0/24", "8.8.10.0/23", "8.8.13.0/24"]}
PLANNED = {"cf-direct-8_8_9_0-to-8_8_11_255": {"start": "8.8.9.0", "end": "8.8.11.255"},
           "cf-direct-8_8_13_0-24": {"start": "8.8.13.0", "end": "8.8.13.255"}}


def live(rules):
    return [{"name": n, "startIpAddress": r["start"], "endIpAddress": r["end"]} for n, r in rules.items()]


class ReadBack(unittest.TestCase):
    def check(self, rows, planned=PLANNED, feed=FEED, az_status=0):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "az").write_text("#!%s\nimport sys\nfrom pathlib import Path\n"
                                     "Path(%r).write_text(' '.join(sys.argv[1:]))\n"
                                     "print(%r)\nsys.exit(%d)\n"
                                     % (sys.executable, str(root / "args"), json.dumps(rows), az_status))
            (root / "az").chmod(0o700)
            (root / "planned.json").write_text(json.dumps(planned))
            (root / "feed.json").write_text(json.dumps(feed))
            result = subprocess.run(
                [sys.executable, "-I", str(TOOL), "--subscription", "fixture", "--resource-group", "rg", "--server", "srv",
                 "--planned", str(root / "planned.json"), "--feed", str(root / "feed.json")],
                env={"PATH": temp}, text=True, capture_output=True, timeout=30)
            args = (root / "args").read_text() if (root / "args").exists() else ""
            return result.returncode, result.stdout + result.stderr, args

    def test_equal(self):
        rows = live(PLANNED) + [{"name": "additional-192-0-2-1", "startIpAddress": "192.0.2.1", "endIpAddress": "192.0.2.1"}]
        code, text, args = self.check(rows)
        self.assertEqual(code, 0, text)
        self.assertIn("--subscription fixture", args)
        self.assertIn("2 rule(s)", text)

    def test_an_old_wider_rule_stays(self):
        rows = live(PLANNED) + [{"name": "cf-direct-8_8_12_0-23", "startIpAddress": "8.8.12.0", "endIpAddress": "8.8.13.255"}]
        code, text, _ = self.check(rows)
        self.assertEqual(code, 1, text)
        self.assertIn("left over", text)
        self.assertIn("admitted addresses differ", text)

    def test_an_old_narrower_rule_stays(self):
        # The address set is equal, and it is still a failure.
        rows = live(PLANNED) + [{"name": "cf-direct-8_8_9_0-24", "startIpAddress": "8.8.9.0", "endIpAddress": "8.8.9.255"}]
        code, text, _ = self.check(rows)
        self.assertEqual(code, 1, text)
        self.assertIn("left over", text)

    def test_a_rule_under_the_prefix_with_another_name(self):
        rows = live(PLANNED) + [{"name": "cf-direct-old", "startIpAddress": "8.8.9.0", "endIpAddress": "8.8.9.0"}]
        self.assertEqual(self.check(rows)[0], 1)

    def test_missing_and_changed_rules(self):
        self.assertEqual(self.check(live(PLANNED)[:1])[0], 1)
        changed = live(PLANNED)
        changed[0]["endIpAddress"] = "8.8.12.0"
        self.assertEqual(self.check(changed)[0], 1)

    def test_planned_set_that_is_not_the_feed(self):
        # The server holds what was planned, and the plan is one address wider than the feed.
        planned = json.loads(json.dumps(PLANNED))
        planned["cf-direct-8_8_13_0-24"]["end"] = "8.8.14.0"
        code, text, _ = self.check(live(planned), planned=planned)
        self.assertEqual(code, 1, text)
        self.assertIn("admitted addresses differ", text)

    def test_could_not_measure(self):
        for kwargs in (dict(rows=live(PLANNED), az_status=1), dict(rows={"not": "a list"}), dict(rows=live(PLANNED), planned={}),
                       dict(rows=live(PLANNED), feed={"cloudflare_direct_ipv4_cidrs": []})):
            with self.subTest(kwargs=kwargs):
                self.assertEqual(self.check(**kwargs)[0], 2)


if __name__ == "__main__":
    unittest.main()
