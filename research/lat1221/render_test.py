import json
from unittest.mock import patch
import shutil
import tempfile
import tomllib
import unittest
from pathlib import Path
from render import render


class Render(unittest.TestCase):
    def test_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ('index-a-lean.js', 'mysql-lean-bridge.js'):
                shutil.copy(Path(__file__).resolve().parents[2] / 'runtime' / name, root)
            path = root / 'site.toml'
            text = """name = "lat1221direct"
main = "index-a-lean.js"
workers_dev = true
[[hyperdrive]]
binding = "HYPERDRIVE"
id = "unused"
[limits]
cpu_ms = 30000
[placement]
region = "azure:eastus"
"""
            for bad in ('lat1221direct', 'azure:eastus', 'HYPERDRIVE'):
                path.write_text(text.replace(bad, 'other'))
                with self.assertRaises(ValueError):
                    render(path, root)
            path.write_text(text)
            name = "lat1221-direct"
            host = name + ".mysql.database.azure.com"
            group = "rg-" + name
            state = json.dumps({"server_name": {"value": name}, "resource_group": {"value": group},
                                "fqdn": {"value": host}})
            server = dict(name=name, resourceGroup=group, fullyQualifiedDomainName=host,
                          state="Ready", tags=dict(sprint="lat1221", arm="direct"))
            for outputs in [["{}"], [state, "{}"], [state, json.dumps(dict(server, tags={}))],
                            [state, json.dumps(dict(server, fullyQualifiedDomainName="wrong"))]]:
                with patch("render.subprocess.check_output", side_effect=outputs), self.assertRaises(ValueError):
                    render(path, root)
                self.assertFalse((root / "lat1221.toml").exists())
            with patch("render.subprocess.check_output", side_effect=[state, json.dumps(server)]):
                render(path, root)
            cfg = tomllib.loads((root / 'lat1221.toml').read_text())
            self.assertNotIn('hyperdrive', cfg)
            self.assertEqual(cfg['placement']['region'], 'azure:eastus')
            self.assertIn('lat1221-bridge.mjs', (root / cfg['main']).read_text())
            self.assertIn('openDirect(' + json.dumps(host), (root / 'lat1221-bridge.mjs').read_text())
            self.assertNotIn('LeanMysql.connect(', (root / 'lat1221-bridge.mjs').read_text())
            self.assertEqual(path.read_text(), text)


if __name__ == '__main__':
    unittest.main()
