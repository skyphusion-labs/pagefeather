"""Exercise firewall cleanup and lock recovery without Azure or MySQL."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
AZ = """#!/usr/bin/env python3
import json, os, pathlib, sys

state_path = pathlib.Path(os.environ['AZ_TEST_STATE'])
state = json.loads(state_path.read_text())
args = sys.argv[1:]
def save():
    state_path.write_text(json.dumps(state))
if args[:4] == ['mysql', 'flexible-server', 'firewall-rule', 'create']:
    state['rule'] = True
    save()
    sys.exit(int(state['interrupt']))
if args[:4] == ['mysql', 'flexible-server', 'firewall-rule', 'list']:
    print(int(state['rule']))
elif args[:4] == ['mysql', 'flexible-server', 'firewall-rule', 'delete']:
    if state['lock']:
        sys.exit(1)
    state['rule'] = False
    save()
elif args[:3] == ['mysql', 'flexible-server', 'show']:
    print('/subscriptions/test/resourceGroups/rg-pf-azion-test/providers/Microsoft.DBforMySQL/flexibleServers/pf-azion-test')
elif args[:3] == ['rest', '--method', 'get']:
    if not state['lock']:
        sys.exit(1)
    print('{"level":"CanNotDelete"}')
elif args[:3] == ['rest', '--method', 'delete']:
    state['lock'] = False
    save()
elif args[:3] == ['rest', '--method', 'put']:
    state['puts'] += 1
    if state['puts'] > state['fails']:
        state['lock'] = True
    save()
    sys.exit(int(not state['lock'] and not state['false_success']))
else:
    sys.exit(2)
"""


class LockCleanup(unittest.TestCase):
    def run_bootstrap(self, failures, false_success=False):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            for name, source in (("az", AZ), ("curl", "#!/bin/sh\nprintf '1.1.1.1'\n"),
                                 ("sleep", "#!/bin/sh\nexit 0\n")):
                executable = directory / name
                executable.write_text(source)
                executable.chmod(0o700)
            state = directory / "state.json"
            state.write_text(json.dumps(dict(rule=False, lock=True, puts=0, fails=failures, interrupt=True,
                                                 false_success=false_success)))
            (directory / "site.json").write_text('{"backend":"mysql","database":"fixture"}')
            env = dict(os.environ, PATH=f"{directory}{os.pathsep}{os.environ['PATH']}", AZ_TEST_STATE=str(state),
                       AZ_MYSQL_ADMIN_USER="fixture", AZ_MYSQL_ADMIN_PASSWORD="fixture")
            result = subprocess.run(["bash", str(HERE / "azure-bootstrap.sh"), temp, "rg-pf-azion-test",
                                     "pf-azion-test", temp], env=env, capture_output=True, text=True, timeout=20)
            return result, json.loads(state.read_text())

    def test_interrupted_create_retries_lock_until_verified(self):
        result, state = self.run_bootstrap(1)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(state["rule"])
        self.assertTrue(state["lock"])
        self.assertEqual(state["puts"], 2)
        self.assertIn("removed and verified", result.stdout)

    def test_successful_put_requires_lock_readback(self):
        result, state = self.run_bootstrap(1, false_success=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(state["lock"])
        self.assertEqual(state["puts"], 2)

    def test_lock_failure_reports_the_lock_to_restore(self):
        result, state = self.run_bootstrap(4)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(state["rule"])
        self.assertFalse(state["lock"])
        self.assertEqual(state["puts"], 4)
        self.assertIn("pf-mysql-no-delete", result.stderr)


if __name__ == "__main__":
    unittest.main()
