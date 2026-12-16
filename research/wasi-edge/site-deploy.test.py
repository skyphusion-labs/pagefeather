"""Exercise the MySQL CLI configuration without cloud credentials."""

from argparse import Namespace
from importlib import import_module
import json
from pathlib import Path
import tempfile
from unittest.mock import Mock, patch

deploy = import_module("site-deploy")

with tempfile.TemporaryDirectory(prefix="pf-fastedge-cli-test-") as directory:
    work = Path(directory)
    run = work / "run"
    with deploy.workspace(run, create=True):
        assert (run / ".gitignore").read_text() == "*\n"
    artifact = work / "fixture.wasm"
    artifact.write_bytes(b"\0asm\r\0\x01\0")
    config = work / "bridge.json"
    config.write_text(json.dumps({"origin": "https://pf-wasi-db-123456789012.fixture.workers.dev",
                                  "secret": "a" * 64, "database": "wordpress", "marker": "test marker",
                                  "title": "Test fixture"}))
    config.chmod(0o600)
    args = Namespace(kind="mysql", artifact=artifact, build="f" * 12, bridge_config=config, wordpress=None)
    api = Mock()
    api.call.side_effect = [{"id": 1}, {"id": 2}]
    with patch.object(deploy.subprocess, "run"), patch.object(deploy, "terraform_apply") as apply, \
            patch.object(deploy, "health") as health, patch.object(deploy, "setup_sqlite") as setup:
        deploy.add(run, api, work / "token-file", args)
    settings = json.loads((run / "terraform/deployment.auto.tfvars.json").read_text())
    assert settings["environment"]["PF_WASI_MYSQL"] == "1"
    assert "PF_WASI_SITE" not in settings["environment"]
    assert settings["secret_ids"] == {"PF_DURABLE_SECRET": 1, "PF_PROBE_SECRET": 2}
    bridge, probe = [item.args[2]["secret_slots"][0]["value"] for item in api.call.call_args_list]
    assert bridge == "a" * 64 and probe != bridge
    assert json.loads((run / "site.json").read_text())["mysql"] == {
        "database": "wordpress", "marker": "test marker", "title": "Test fixture",
    }
    assert apply.call_count == health.call_count == 1 and setup.call_count == 0

print("FastEdge MySQL add configures the Azure fixture checks and separate secrets")
