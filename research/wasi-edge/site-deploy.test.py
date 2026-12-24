"""Exercise the MySQL CLI configuration without cloud credentials."""

from argparse import Namespace
from importlib import import_module
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
from unittest.mock import MagicMock, Mock, patch
from urllib.error import HTTPError, URLError

component_kind = import_module("component_kind")
deploy = import_module("site-deploy")

with tempfile.TemporaryDirectory(prefix="pf-fastedge-cli-test-") as directory:
    work = Path(directory)
    run = work / "run"
    with deploy.workspace(run, create=True):
        assert (run / ".gitignore").read_text() == "*\n"
    artifact = work / "fixture.wasm"
    artifact.write_bytes(b"\0asm\r\0\x01\0" + component_kind.section("normal", "f" * 12))
    config = work / "bridge.json"
    config.write_text(json.dumps({"origin": "https://relay.alpha.example",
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
    assert settings["environment"]["PF_MYSQL_ORIGIN"] == "https://relay.alpha.example"
    assert "PF_DURABLE_ORIGIN" not in settings["environment"]
    assert settings["secret_ids"] == {"PF_DURABLE_SECRET": 1, "PF_PROBE_SECRET": 2}
    bridge, probe = [item.args[2]["secret_slots"][0]["value"] for item in api.call.call_args_list]
    assert bridge == "a" * 64 and probe != bridge
    assert json.loads((run / "site.json").read_text())["mysql"] == {
        "database": "wordpress", "marker": "test marker", "title": "Test fixture",
    }
    assert apply.call_count == health.call_count == 1 and setup.call_count == 0

print("FastEdge MySQL add configures a separate HTTPS relay and dedicated secrets")

# Failure paths must leave enough durable state for a safe retry.
def rejected(action, fragment):
    try:
        action()
    except (ValueError, URLError) as error:
        assert fragment in str(error), str(error)
    else:
        raise AssertionError(f"Expected refusal: {fragment}")



def component_mode_checks():
    with tempfile.TemporaryDirectory(prefix="pf-component-mode-") as directory:
        work = Path(directory).resolve()
        artifact = work / "component.wasm"
        header = b"\0asm\r\0\x01\0"
        build = "a" * 12
        marker = work / "wp-content/mu-plugins/pf-conformance-throwaway.php"
        marker.parent.mkdir(parents=True)
        marker.touch()
        config = work / "bridge.json"
        config.write_text(json.dumps({"origin": "https://pf-wasi-db-123456789012.fixture.workers.dev",
                                      "secret": "a" * 64}))
        config.chmod(0o600)
        api = Mock()
        with patch.dict(os.environ, {"CONFORMANCE": "on", "THROWAWAY": "1"}), \
                patch.object(deploy.live.HTTP, "open") as relay, patch.object(deploy, "terraform_apply") as apply:
            for role, rehearsal in (("rehearsal", False), ("normal", True), ("assets", True)):
                artifact.write_bytes(header + component_kind.section(role, build))
                args = Namespace(kind="sqlite", wordpress=work, wp_rehearsal=rehearsal, build=build,
                                 artifact=artifact, bridge_config=config)
                rejected(lambda: deploy.add(work, api, None, args), "component kind")
            artifact.write_bytes(header + component_kind.section("rehearsal", build))
            args.assets_artifact = artifact
            rejected(lambda: deploy.add(work, api, None, args), "component kind assets")
            relay.assert_not_called()
            apply.assert_not_called()
            assert not api.mock_calls

        for role in ("normal", "rehearsal", "assets"):
            artifact.write_bytes(header + component_kind.section(role, build))
            assert deploy.store_artifact(work, artifact, build, role)["build"] == build
            rejected(lambda: deploy.store_artifact(work, artifact, "b" * 12, role), "component kind")
        for invalid in (header, header + component_kind.section("normal", build)[:-1]):
            artifact.write_bytes(invalid)
            rejected(lambda: deploy.store_artifact(work, artifact, build, "normal"), "component kind")

        for role, rehearsal in (("normal", True), ("rehearsal", False), ("assets", False)):
            artifact.write_bytes(header + component_kind.section(role, build))
            state = {"kind": "sqlite", "wp_rehearsal": rehearsal, "versions": [], "previous": None}
            deploy.write_json(work / "site.json", state)
            argv = ["site-deploy.py", "update", str(work), "--artifact", str(artifact),
                    "--build", build, "--gcore-token-file", "unused"]
            with patch.object(sys, "argv", argv), patch.object(sys, "stderr", new_callable=StringIO) as err, \
                    patch.object(deploy.live, "FastEdge"), patch.object(deploy, "deployed") as deployed, \
                    patch.object(deploy, "terraform_apply") as apply:
                try:
                    deploy.main()
                except SystemExit as error:
                    assert error.code and "component kind" in err.getvalue(), err.getvalue()
                else:
                    raise AssertionError("Accepted a mismatched update")
                deployed.assert_not_called()
                apply.assert_not_called()
                assert json.loads((work / "site.json").read_text()) == state

        # A previous receipt may predate enforcement. Do not deploy its wrong-role component.
        artifact.write_bytes(header + component_kind.section("normal", build))
        prior = deploy.store_artifact(work, artifact, build, "normal")
        current = {"path": "current.wasm", "build": "b" * 12}
        state = {"kind": "sqlite", "wp_rehearsal": True, "versions": [prior, current], "previous": prior}
        deploy.write_json(work / "site.json", state)
        argv = ["site-deploy.py", "rollback", str(work), "--gcore-token-file", "unused"]
        with patch.object(sys, "argv", argv), patch.object(sys, "stderr", new_callable=StringIO) as err, \
                patch.object(deploy.live, "FastEdge"), patch.object(deploy, "deployed", return_value=("", {}, current)), \
                patch.object(deploy, "terraform_apply") as apply:
            try:
                deploy.main()
            except SystemExit as error:
                assert error.code and "component kind rehearsal" in err.getvalue(), err.getvalue()
            else:
                raise AssertionError("Accepted a mismatched rollback")
            apply.assert_not_called()
            assert json.loads((work / "site.json").read_text()) == state


component_mode_checks()
print("Normal, rehearsal and asset component boundaries passed")

# Opting into the rehearsal must be explicit and must never reconfigure a normal site.
adapter = runpy.run_path(str(deploy.source.parent / 'edge-conformance.py'))
with patch.dict(os.environ, {'CONFORMANCE': 'on', 'THROWAWAY': '1'}):
    for edge, origin in [('wasmer', 'https://pf-wp-abcdef.wasmer.app'),
                         ('fastedge', 'https://pagefeather-wasi-012345abcdef-92.fastedge.app/site')]:
        adapter['validate'](edge, origin)
        for other in [origin + '/extra', origin.replace('https:', 'http:'), origin + '.example.org',
                      'https://site.example.org', 'https://www.wasmer.app']:
            rejected(lambda: adapter['validate'](edge, other), 'generated rehearsal')
    os.environ['THROWAWAY'] = '0'
    rejected(lambda: adapter['validate']('wasmer', 'https://pf-wp-abcdef.wasmer.app'), 'disposable')
    api = Mock()
    rejected(lambda: deploy.add(None, api, None, Namespace(wp_rehearsal=True)), 'public rehearsal')
    assert not api.mock_calls
rejected(lambda: deploy.add(None, api, None, Namespace(assets_artifact=Path("unexpected.wasm"))),
         "Split assets require")
with tempfile.TemporaryDirectory(prefix="pf-asset-pair-") as directory:
    work = Path(directory)
    state = {"kind": "assets", "secret_ids": {}, "name": "pagefeather-wasi-012345abcdef"}
    deploy.write_json(work / "site.json", state)
    origin = "https://" + state["name"] + ".fastedge.app"
    deployment = {"app_id": 8, "binary_id": 9}
    build = "a" * 12
    root_response = ({"status": 200, "build": build}, b"")
    with patch.object(deploy, "deployed", return_value=(origin, deployment, {"build": build})), \
            patch.object(deploy.check, "request") as request:
        rejected(lambda: deploy.asset_origin(work, api, "b" * 12), "builds must match")
        assert not request.called
        request.side_effect = [root_response, ({"status": 200}, b"public")]
        rejected(lambda: deploy.asset_origin(work, api, build), "private FastEdge asset build")
        request.side_effect = [root_response, ({"status": 404}, b"")]
        assert deploy.asset_origin(work, api, build) == origin
        assert json.loads((work / "site.json").read_text())["deployment"] == deployment
print("Conformance gate, matching private assets and generated origins passed")


# A child receipt belongs to the parent, even if addressed under a different name.
with tempfile.TemporaryDirectory(prefix="pf-fastedge-child-") as directory:
    child = Path(directory).resolve() / "assets"
    child.mkdir(mode=0o700)
    receipt = {"kind": "assets", "deployment": {"app_id": 3, "binary_id": 4}, "secret_ids": {}}
    deploy.write_json(child / "site.json", receipt)
    for verb in ("remove", "update", "rollback", "setup", "check"):
        argv = ["site-deploy.py", verb, str(child), "--gcore-token-file", "unused",
                "--artifact", "unused.wasm", "--build", "a" * 12, "--wordpress", "unused"]
        with patch.object(sys, "argv", argv), patch.object(sys, "stderr", new_callable=StringIO) as errors, \
                patch.object(deploy.live, "FastEdge") as client, patch.object(deploy, "remove") as remove, \
                patch.object(deploy, "deployed") as deployed, patch.object(deploy, "setup_sqlite") as setup:
            try:
                deploy.main()
            except SystemExit as error:
                assert error.code != 0 and "parent run" in errors.getvalue(), errors.getvalue()
            else:
                raise AssertionError(f"Direct asset {verb} was accepted")
            assert not client.return_value.mock_calls
            remove.assert_not_called()
            deployed.assert_not_called()
            setup.assert_not_called()
            assert json.loads((child / "site.json").read_text()) == receipt
print("Direct asset child operations refused")


def paired_removal(*, runtime_exists=True, fail_once=False):
    with tempfile.TemporaryDirectory(prefix="pf-fastedge-pair-") as directory:
        run = Path(directory).resolve()
        assets = run / "assets"
        assets.mkdir(mode=0o700)
        php = {"app_id": 1, "binary_id": 2}
        static = {"app_id": 3, "binary_id": 4}
        state = {"name": "pagefeather-wasi-123456789012", "split_assets": True,
                 "secret_ids": {"PF_DURABLE_SECRET": 5, "PF_PROBE_SECRET": 6}}
        live = {assets: static}
        if runtime_exists:
            live[run] = state["deployment"] = php
        deploy.write_json(run / "site.json", state)
        deploy.write_json(assets / "site.json", {"kind": "assets", "deployment": static, "secret_ids": {}})
        events = []
        secrets = {f"/secrets/{i}": deploy.secret_name(state, key) for key, i in state["secret_ids"].items()}

        def listing(command, *, cwd, **kwargs):
            assert command == ["terraform", "state", "list"]
            return Namespace(returncode=0, stdout="resources" if cwd.parent in live else "", stderr="")

        def destroy(path, token, *, expected):
            nonlocal fail_once
            assert expected == live[path]
            if path == assets and fail_once:
                fail_once = False
                raise ValueError("asset destroy interrupted")
            events.append("assets" if path == assets else "php")
            del live[path]

        def read(path, *, absent):
            assert absent
            if path in secrets:
                return {"name": secrets[path], "app_count": len(live), "secret_slots": [1]}
            assert path in ("/apps/1", "/apps/3", "/binaries/2", "/binaries/4")
            assert int(path.split("/")[-1]) not in [i for pair in live.values() for i in pair.values()]
            return None

        def delete(path, *, force):
            assert force and not live
            events.append(path)
            del secrets[path]

        api = Mock()
        api.call.side_effect = read
        api.delete_verified.side_effect = delete
        with patch.object(deploy.subprocess, "run", side_effect=listing), \
                patch.object(deploy, "terraform_apply", side_effect=destroy):
            if fail_once:
                rejected(lambda: deploy.remove(run, api, None, state), "asset destroy interrupted")
                assert events == ["php"] and live == {assets: static}
                api.delete_verified.assert_not_called()
                state = json.loads((run / "site.json").read_text())
                assert len(state["secret_ids"]) == 2
            deploy.remove(run, api, None, state)
        assert events == (["php"] if runtime_exists else []) + ["assets", "/secrets/5", "/secrets/6"]
        assert not live and not secrets
        assert not json.loads((run / "site.json").read_text())["secret_ids"]


paired_removal()
paired_removal(runtime_exists=False)
paired_removal(fail_once=True)
print("Paired removal, interrupted add and asset destroy recovery passed")

with tempfile.TemporaryDirectory(prefix="pf-fastedge-recovery-test-") as directory:
    work = Path(directory)
    first = {"path": "digest.wasm", "build": "a" * 12}
    assert deploy.recorded_version([first], first) == first
    rejected(lambda: deploy.recorded_version([first], {**first, "build": "b" * 12}), "different build ID")

    token = work / "token"
    token.write_text("local-test-value\n")
    token.chmod(0o644)
    rejected(lambda: deploy.live.FastEdge(token), "private Gcore API key file")
    token.chmod(0o600)
    assert deploy.live.FastEdge(token).token == "local-test-value"

    fifo = work / "token.fifo"
    os.mkfifo(fifo, 0o600)
    result = subprocess.run([sys.executable, str(deploy.source / "site-deploy.py"), "check", str(work),
                             "--gcore-token-file", str(fifo)], capture_output=True, text=True, timeout=5)
    assert result.returncode == 1 and "private Gcore API key file" in result.stderr, result.stderr

    config = work / "bridge.json"
    config.write_text(json.dumps({"origin": "https://pf-wasi-db-123456789012.fixture.workers.dev",
                                  "secret": "a" * 64}))
    config.chmod(0o600)
    private_info = config.stat()
    config.chmod(0o644)
    with patch.object(Path, "stat", return_value=private_info):
        rejected(lambda: deploy.bridge_settings(config, "sqlite"), "private bridge config file")

    config.chmod(0o600)
    config_bytes = config.read_bytes().ljust(64 * 1024)
    config.write_bytes(config_bytes)
    assert deploy.bridge_settings(config, "sqlite")["secret"] == "a" * 64
    config.write_bytes(config_bytes + b" ")
    rejected(lambda: deploy.bridge_settings(config, "sqlite"), "64 KiB")

    mysql = {"secret": "a" * 64, "database": "wordpress", "marker": "fixture", "title": "Fixture"}
    for invalid in ("http://relay.example.com", "https://relay.example.com/mysql",
                    "https://user@relay.example.com", "https://127.0.0.1", "https://relay.example.com:443"):
        config.write_text(json.dumps({**mysql, "origin": invalid}))
        rejected(lambda: deploy.bridge_settings(config, "mysql"), "bare HTTPS origin")
    config.write_text(json.dumps({**mysql, "origin": "https://relay.example.com"}))
    rejected(lambda: deploy.bridge_settings(config, "sqlite"), "bare HTTPS origin")

    state = {"name": "pagefeather-wasi-123456789012", "secret_ids": {"PF_PROBE_SECRET": None}}
    secret_name = deploy.secret_name(state, "PF_PROBE_SECRET")
    api = Mock()
    api.call.side_effect = [{"count": 1, "secrets": [{"id": 17, "name": secret_name}]}, {"name": secret_name, "app_count": 0, "secret_slots": [{"slot": 123}]}]
    with patch.object(deploy.subprocess, "run", return_value=Namespace(returncode=0, stdout="", stderr="")):
        deploy.remove(work, api, token, state)
    api.delete_verified.assert_called_once_with("/secrets/17", force=True)
    assert not json.loads((work / "site.json").read_text())["secret_ids"]

    state["secret_ids"]["PF_PROBE_SECRET"] = 17
    api.reset_mock(side_effect=True)
    api.call.return_value = {"name": secret_name, "app_count": 1, "secret_slots": [{"slot": 123}]}
    with patch.object(deploy.subprocess, "run", return_value=Namespace(returncode=0, stdout="", stderr="")):
        rejected(lambda: deploy.remove(work, api, token, state), "still in use")
    api.delete_verified.assert_not_called()
    assert state["secret_ids"]["PF_PROBE_SECRET"] == 17

    receipt = work / "fastedge-binary-ownership.json"
    receipt.with_suffix(".tmp").write_text("interrupted earlier write")
    identities = {"app_id": 5, "binary_id": 7}
    deploy.lifecycle.write_ownership(receipt, identities)
    partial = {"resource_changes": [{"address": "gcore_fastedge_binary.runtime",
               "change": {"actions": ["delete"], "before": {"id": "7"}}}]}
    assert deploy.lifecycle.destroy_identity(partial, receipt) == identities
    partial["resource_changes"][0]["change"]["before"]["id"] = "8"
    rejected(lambda: deploy.lifecycle.destroy_identity(partial, receipt), "outside its ownership receipt")

    with patch.object(deploy.subprocess, "run", return_value=Namespace(returncode=0)) as commands, \
            patch.object(deploy.lifecycle, "read_plan", return_value={}), \
            patch.object(deploy.lifecycle, "destroy_identity", return_value=identities):
        rejected(lambda: deploy.terraform_apply(work, token, expected={"app_id": 2, "binary_id": 7}),
                 "does not match")
        assert commands.call_count == 1 and commands.call_args.args[0][-1] == "plan-destroy"

    with patch.object(deploy.subprocess, "run", return_value=Namespace(returncode=0)) as commands, \
            patch.object(deploy.lifecycle, "read_plan", return_value={}), \
            patch.object(deploy.lifecycle, "destroy_identity", return_value=identities):
        rejected(lambda: deploy.terraform_apply(work, token, expected={"app_id": 5, "binary_id": 6}),
                 "fastedge check")
        assert commands.call_count == 1 and commands.call_args.args[0][-1] == "plan-destroy"

    (work / "probe").write_text("b" * 64)
    origin = "https://fixture.fastedge.app"
    with patch.object(deploy.live, "site_login_hash", return_value="test-hash"), \
            patch.object(deploy.live.HTTP, "open", side_effect=URLError("response lost")):
        rejected(lambda: deploy.setup_sqlite(work, origin, work), "response lost")
    pending = json.loads((work / "owner.json").read_text())
    assert len(pending["pending_password"]) == 24 and "password" not in pending
    conflict = HTTPError(origin + "/site/setup", 409, "Already initialized", {}, BytesIO(b"{}"))
    with patch.object(deploy.live, "site_login_hash", return_value="another-test-hash"), \
            patch.object(deploy.live.HTTP, "open", side_effect=[conflict, MagicMock(
                __enter__=Mock(return_value=Namespace(status=200, read=lambda: b"[]"))
            )]) as http:
        deploy.setup_sqlite(work, origin, work)
    assert json.loads((work / "owner.json").read_text())["password"] == pending["pending_password"]
    assert http.call_args_list[1].args[0].get_header("Authorization").startswith("Basic ")

print("Stable build IDs, private tokens, lost responses and destroy ownership passed")

# Terraform can report a numeric binary ID while the app inventory
# represents the same ID as a string. Both forms must block deletion.
lifecycle = import_module("terraform-lifecycle")
with tempfile.TemporaryDirectory() as tmp:
    receipt = Path(tmp) / "fastedge-binary-ownership.json"
    previous = {"app_id": 7, "binary_id": 9}
    actions = {"gcore_fastedge_binary.runtime": ["delete"]}
    api = Mock()
    api.call.return_value = {"count": 1, "apps": [{"id": 7, "binary": 9}]}
    try:
        lifecycle.verify_binary_ownership(api, receipt, previous, actions, None)
    except ValueError as error:
        assert "no ownership receipt" in str(error)
    else:
        raise AssertionError("delete without an ownership receipt")
    receipt.write_text(json.dumps(previous))
    assert lifecycle.verify_binary_ownership(api, receipt, previous, actions, None) is None
    for shared in (9, "9"):
        api.call.return_value = {"count": 2, "apps": [{"id": 7, "binary": 9}, {"id": 8, "binary": shared}]}
        try:
            lifecycle.verify_binary_ownership(api, receipt, previous, actions, None)
        except ValueError as error:
            assert "in use" in str(error)
        else:
            raise AssertionError("a shared binary was eligible for deletion")

# A preset or a redirect alone cannot establish that a settings change persisted.
settings_job = runpy.run_path(str(deploy.source / 'check-wp-settings.py'))
base = 'https://pagefeather-wasi-012345abcdef-92.fastedge.app/site'
admin = base + '/wp-admin/'

def settings_site(saved_link, saved_theme):
    site = Mock(base=base)
    def form(value):
        return (200, {}, b'name="_wpnonce" value="abcdef" name="permalink_structure" value="' + value + b'"')
    destination = (200, {}, b'<div id="wpadminbar">')
    site.req.side_effect = [
        form(b''),
        (302, {'Location': admin + 'options-permalink.php?settings-updated=true'}, b''), destination,
        form(saved_link),
        (200, {}, b'action=activate&amp;stylesheet=twentytwentyone&amp;_wpnonce=abc123'),
        (302, {'location': admin + 'themes.php?activated=true'}, b''), destination,
    ]
    site.json.side_effect = [(200, [{'stylesheet': 'pagefeather-wasi-fixture'}]), (200, [{'stylesheet': saved_theme}])]
    return site


verify = settings_job['verify_changes']
verify(settings_site(b'/%postname%/', 'twentytwentyone'))
rejected(lambda: verify(settings_site(b'', 'twentytwentyone')), 'Permalink did not persist')
rejected(lambda: verify(settings_site(b'/%postname%/', 'pagefeather-wasi-fixture')), 'Theme did not persist')
rejected(lambda: settings_job['redirect'](Mock(base=base), (302, {'Location': base + '/'}, b''), 'themes.php'),
         'Unexpected redirect')
print('Settings redirects and independent readbacks passed')
