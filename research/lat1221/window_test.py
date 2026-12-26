"""Exercise the real window process with isolated Terraform and Azure stubs."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest

from window import NAME, GROUP, RULE, check_plan

SUB = "fixture"
SERVER = f"/subscriptions/{SUB}/resourceGroups/{GROUP}/providers/Microsoft.DBforMySQL/flexibleServers/{NAME}"
OPEN = {"name": "allow-all", "server_name": NAME, "resource_group_name": GROUP,
        "start_ip_address": "0.0.0.0", "end_ip_address": "255.255.255.255"}


def plan():
    return {"resource_changes": [
        {"address": "azurerm_mysql_flexible_server.this",
         "change": {"actions": ["no-op"], "before": {"id": SERVER}}},
        {"address": RULE + '["allow-all"]', "change": {"actions": ["create"], "after": OPEN.copy()}},
        {"address": RULE + '["additional-192-0-2-1"]',
         "change": {"actions": ["delete"], "before": {"server_name": NAME, "resource_group_name": GROUP}}},
    ]}


STUB = """
import json, os, signal, sys, time
from pathlib import Path
mode = os.environ["MODE"]
args = sys.argv[1:]
state = Path("active")
name = "lat1221-direct"
host = name + ".mysql.database.azure.com"
group = "rg-" + name
def event(word):
    with open("events", "a") as f:
        print(word, file=f)
if sys.argv[0].endswith("/terraform"):
    if args[0] == "output":
        print(json.dumps({k: {"value":v} for k,v in
              dict(server_name=name, resource_group=group, fqdn=host).items()}))
    elif args[0] == "show":
        print(Path(args[-1]).read_text())
    else:
        assert args[0] == "apply"
        event("apply")
        state.touch()
        if mode == "apply-interrupt":
            os.kill(os.getppid(), signal.SIGTERM)
        if mode == "apply-fail":
            sys.exit(2)
elif sys.argv[0].endswith("/az"):
    assert args[args.index("-g")+1] == group and args[args.index("-n")+1] == name
    assert args[args.index("--subscription")+1] == "fixture"
    if args[2] == "show":
        print(json.dumps(dict(name=name, resourceGroup=group, state="Ready",
              fullyQualifiedDomainName=host, tags=dict(sprint="lat1221",arm="direct"))))
    elif args[3] == "list":
        event("list")
        if Path("deleted").exists():
            print("[]")
            sys.exit(1 if mode == "read-fail" else 0)
        print(json.dumps([dict(name="allow-all")] if state.exists() else
              [dict(name="additional-192-0-2-1",startIpAddress="192.0.2.1",endIpAddress="192.0.2.1")]))
    else:
        assert args[3] == "delete" and args[args.index("-r")+1] == "allow-all" and "--yes" in args
        event("delete")
        if mode != "stuck":
            state.unlink(missing_ok=True)
            Path("deleted").touch()
else:
    assert "TF_VAR_admin_password" not in os.environ
    event("test")
    if mode == "interrupt":
        os.kill(os.getppid(), signal.SIGTERM)
        time.sleep(10)
    sys.exit(7 if mode == "quota" else 0)
"""


class Window(unittest.TestCase):
    def exercise(self, mode, data=None):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("az", "terraform", "driver"):
                cmd = root / name
                cmd.write_text("#!" + sys.executable + "\n" + STUB)
                cmd.chmod(0o700)
            (root / "plan").write_text(json.dumps(data or plan()))
            result = subprocess.run([sys.executable, Path(__file__).resolve().with_name("window.py"),
                                     tmp, "plan", "--", "driver"], cwd=tmp, timeout=20,
                                    env=dict(PATH=tmp, ARM_SUBSCRIPTION_ID=SUB, MODE=mode, TF_VAR_admin_password="stub"),
                                    text=True, capture_output=True)
            log = root / "events"
            return result, log.read_text().splitlines() if log.exists() else []

    def test_exit_paths(self):
        for mode, code in [("success", 0), ("quota", 7), ("interrupt", 128 + signal.SIGTERM),
                           ("apply-interrupt", 128 + signal.SIGTERM), ("apply-fail", 1)]:
            with self.subTest(mode=mode):
                result, log = self.exercise(mode)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(log, ["list", "apply"] + ([] if mode.startswith("apply-") else ["list", "test"])
                                 + ["delete", "list"])
                self.assertIn("Verified direct firewall closure", result.stderr)

    def test_bad_closure(self):
        for mode in ("stuck", "read-fail"):
            with self.subTest(mode=mode):
                result, log = self.exercise(mode)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(log[-2:], ["delete", "list"])
                self.assertIn("UNVERIFIED", result.stderr)

    def test_order_gate(self):
        # #4717: deploy/azure-mysql adds or replaces this resource with a rule change. It admits nothing.
        def with_gate(actions, **extra):
            data = plan()
            data["resource_changes"].append({"address": "terraform_data.firewall_order", "change": {"actions": actions}})
            data["configuration"] = {"root_module": {"resources": [{"address": "terraform_data.firewall_order", **extra}]}}
            return data

        for actions in (["no-op"], ["create"], ["delete", "create"], ["create", "delete"]):
            with self.subTest(actions=actions):
                check_plan(with_gate(actions), SUB)
        for actions in (["delete"], ["update"], ["forget"]):
            with self.subTest(actions=actions), self.assertRaisesRegex(ValueError, "order gate"):
                check_plan(with_gate(actions), SUB)
        # A provisioner would run on the operator machine under this exemption.
        with self.assertRaisesRegex(ValueError, "order gate"):
            check_plan(with_gate(["create"], provisioners=[{"type": "local-exec"}]), SUB)
        data = plan()
        data["resource_changes"].append({"address": "terraform_data.other", "change": {"actions": ["create"]}})
        with self.assertRaisesRegex(ValueError, "unexpected change"):
            check_plan(data, SUB)

    def test_wrong_target(self):
        data = plan()
        data["resource_changes"][1]["change"]["after"]["server_name"] = "lat1221-hd"
        result, log = self.exercise("wrong", data)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("wrong firewall target", result.stderr)
        self.assertEqual(log, [])
        with self.assertRaises(ValueError):
            check_plan(plan(), "other")
        with self.assertRaises(ValueError):
            check_plan({"resource_changes": plan()["resource_changes"][:1]}, SUB)


if __name__ == "__main__":
    unittest.main()
