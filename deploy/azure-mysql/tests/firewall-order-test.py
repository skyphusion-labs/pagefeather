"""#4717: a changed rule list must add the new rules before it removes the old ones.

`terraform test` cannot see the order of an apply, so this reads main.tf for the two parts that give the order:
create_before_destroy on the rules, and a gate resource that depends on them. The order itself was measured
on a real server (the rehearsal of the pull request).
"""

from pathlib import Path
import re
import unittest

MAIN = (Path(__file__).resolve().parents[1] / "main.tf").read_text()


def block(kind, name):
    found = re.search(r'^resource "%s" "%s" \{\n(.*?)^\}' % (kind, name), MAIN, re.M | re.S)
    if not found:
        raise AssertionError("main.tf has no resource %s %s" % (kind, name))
    # A comment must not satisfy a check.
    return re.sub(r"#.*", "", found.group(1))


class FirewallOrderTests(unittest.TestCase):
    def test_rules_are_created_before_they_are_destroyed(self):
        self.assertRegex(block("azurerm_mysql_flexible_server_firewall_rule", "this"),
                         r"lifecycle \{[^}]*?create_before_destroy\s*=\s*true")

    def test_the_gate_depends_on_the_rules(self):
        gate = block("terraform_data", "firewall_order")
        self.assertRegex(gate, r"depends_on\s*=\s*\[azurerm_mysql_flexible_server_firewall_rule\.this\]")
        self.assertRegex(gate, r"triggers_replace\s*=")


if __name__ == "__main__":
    unittest.main()
