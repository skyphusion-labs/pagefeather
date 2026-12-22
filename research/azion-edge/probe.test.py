"""Offline controls for the disposable runtime probe."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import probe


class ProbeTest(unittest.TestCase):
    def test_failed_wasm_stops_before_html_and_still_cleans_up(self):
        with patch.object(sys, "argv", ["probe.py", "token", "ledger"]), \
                patch.object(probe, "Lifecycle") as lifecycle, \
                patch.object(probe, "request") as request:
            site = lifecycle.return_value
            site.state = {"ids": {}}
            site.deploy.return_value = "probe.invalid"
            source = Path(probe.__file__).with_name("probe.mjs").read_bytes()
            revision = hashlib.sha256(source).hexdigest()[:16]
            request.return_value = (200, {"x-pagefeather-probe": revision}, b'{"synchronousResult":0}')
            with self.assertRaisesRegex(RuntimeError, "synchronous Wasm"):
                probe.main()
            request.assert_called_once()
            site.cleanup.assert_called_once_with()

    def test_cleanup_keeps_the_mismatched_id_for_review(self):
        with tempfile.TemporaryDirectory() as tmp:
            token = Path(tmp) / "token"
            token.write_text("local")
            site = probe.Lifecycle(token, Path(tmp) / "ledger")
            site.state["ids"] = {"workload": 1, "function": 2}
            site.save()
            name = site.state["name"]
            owned = probe.ROOTS["function"] + "/2"
            names = {probe.ROOTS["workload"] + "/1": name + "-other", owned: name}
            deletes = []

            def api(path, method="GET", **kwargs):
                if method == "DELETE":
                    deletes.append(path)
                    del names[path]
                    return {}
                return (200, {"name": names[path]}) if path in names else (404, {})

            with patch.object(site, "api", side_effect=api):
                with self.assertRaisesRegex(RuntimeError, "Resource name mismatch"):
                    site.cleanup()
            self.assertEqual(deletes, [owned])
            self.assertEqual(json.loads(site.ledger.read_text())["ids"], {"workload": 1})


if __name__ == "__main__":
    unittest.main()
