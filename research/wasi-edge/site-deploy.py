#!/usr/bin/env python3
"""Operate a Research FastEdge app against its own WordPress relay."""

import argparse
import base64
import string
from contextlib import contextmanager
import fcntl
import hashlib
from importlib import import_module
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request

component_kind = import_module("component_kind")
check = import_module("terraform-check")
lifecycle = import_module("terraform-lifecycle")
live = check.live
source = Path(__file__).resolve().parent
key_pattern = re.compile(r"[a-f0-9]{64}")
worker_origin = re.compile(r"https://pf-wasi-db-[a-f0-9]{12}\.[a-z0-9-]+\.workers\.dev")
mysql_origin = re.compile(r"https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")


def write_json(path, value):
    with path.with_suffix(".tmp").open("w") as stream:
        json.dump(value, stream)
        stream.write("\n")
    path.with_suffix(".tmp").replace(path)


@contextmanager
def workspace(path, create):
    if create:
        path.mkdir(mode=0o700)
        (path / ".gitignore").write_text("*\n")
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Use a private run directory owned by your account")
    with (path / "operation.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("A FastEdge operation is already running in this directory") from None
        yield path.resolve()


def bridge_settings(path, kind):
    limit = 64 * 1024
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Use a private bridge config file owned by your account")
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("The bridge config file exceeds 64 KiB")
    config = json.loads(data)
    if not isinstance(config, dict) or not isinstance(config.get("origin"), str):
        raise ValueError("Supply a bridge HTTPS origin")
    origin = config["origin"]
    allowed = worker_origin if kind == "sqlite" else mysql_origin
    if len(origin) > len("https://") + 253 or not allowed.fullmatch(origin):
        raise ValueError("Supply a bare HTTPS origin for the chosen bridge")
    if not isinstance(config.get("secret"), str) or not key_pattern.fullmatch(config["secret"]):
        raise ValueError("The bridge needs a 64-digit hexadecimal secret")
    if kind == "mysql" and not all(isinstance(config.get(field), str) and config[field]
                                   for field in ("database", "marker", "title")):
        raise ValueError("A MySQL bridge config needs its database, marker and WordPress post title")
    return config


def component_digest(artifact, build, kind):
    if not re.fullmatch(r"[a-f0-9]{12}", build):
        raise ValueError("Supply the 12 hexadecimal digits embedded as WASI_BUILD_ID")
    with artifact.open("rb") as stream:
        size = os.fstat(stream.fileno()).st_size
        if not 8 <= size <= 100_000_000 or stream.read(8) != b"\0asm\r\0\x01\0":
            raise ValueError("Supply a WebAssembly component of at most 100 MB")
        expected = component_kind.section(kind, build)
        stream.seek(max(8, size - len(expected)))
        if stream.read() != expected:
            raise ValueError(f"Expected component kind {kind} and build {build}. Rebuild with WASI_BUILD_ID")
        stream.seek(0)
        return hashlib.file_digest(stream, "sha256").hexdigest()


def store_artifact(run, artifact, build, kind):
    digest = component_digest(artifact, build, kind)
    destination = run / f"{digest}.wasm"
    if not destination.exists():
        with destination.open("xb") as output, artifact.open("rb") as stream:
            shutil.copyfileobj(stream, output)
    with destination.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError("The FastEdge artifact changed while it was being staged")
    return {"path": destination.name, "build": build}


def recorded_version(versions, candidate):
    matches = [version for version in versions if version["path"] == candidate["path"]]
    if any(version != candidate for version in matches):
        raise ValueError("This artifact digest is already recorded with a different build ID")
    return matches[0] if matches else candidate


def terraform_apply(run, token, version=None, *, expected=None):
    scope = run / "terraform"
    if version:
        settings_path = scope / "deployment.auto.tfvars.json"
        settings = json.loads(settings_path.read_text())
        settings["artifact"] = str(run / version["path"])
        write_json(settings_path, settings)
    plan = run / f"{secrets.token_hex(8)}.plan"
    args = [sys.executable, str(source / "terraform-lifecycle.py"), "--tf-dir", str(scope),
            "--token-file", str(token), "--plan", str(plan)]
    with (run / "terraform.log").open("a") as stream:
        for action in (("plan", "apply") if version else ("plan-destroy", "destroy")):
            if action == "destroy":
                receipt = scope / "fastedge-binary-ownership.json"
                actual = lifecycle.destroy_identity(lifecycle.read_plan(scope, plan), receipt)
                if expected != actual:
                    message = "The destroy plan does not match the app and binary recorded in site.json"
                    if expected and expected["app_id"] == actual["app_id"]:
                        message += (". After an interrupted rollout, run fastedge check with this run directory "
                                    "to verify and refresh the deployment, then retry remove")
                    raise ValueError(message)
            if subprocess.run([*args, action], stdout=stream, stderr=stream).returncode:
                raise RuntimeError("Terraform could not finish the FastEdge operation. See the private terraform.log.")
    plan.unlink()


def deployed(run, api, state):
    scope = run / "terraform"
    actual = json.loads(lifecycle.terraform(scope, "output", "-json", capture=True))
    sha = actual.get("artifact_sha256", {}).get("value")
    matches = [v for v in state["versions"] if v["path"] == f"{sha}.wasm"]
    if not matches:
        raise ValueError("Terraform reports an artifact outside this run's version history")
    version = recorded_version(matches, matches[0])
    lifecycle.active(scope, api, state["name"])
    origin, deployment = check.read_live_deployment(scope, run / version["path"], api)
    if not re.fullmatch(fr'https://{state["name"]}(?:-[0-9]+)?\.fastedge\.app', origin):
        raise ValueError("The app did not return the expected generated origin")
    return origin, deployment, version


def health(run, api, state, *, wait=False):
    origin, deployment, version = deployed(run, api, state)
    state["deployment"] = {key: deployment[key] for key in lifecycle.IDENTITIES.values()}
    write_json(run / "site.json", state)
    if wait:
        live.wait_for_served_build(origin, version["build"])
    key = (run / "probe").read_text().strip()
    if state["kind"] == "mysql":
        config = state["mysql"]
        args = argparse.Namespace(probe_file=run / "probe", build=version["build"], sqlite_title=None,
                                  mysql_database=config["database"], mysql_marker=config["marker"],
                                  mysql_title=config["title"], mysql_binary=True)
        checks = check.check_site(origin, args)
    else:
        expected = version["build"]
        root, data = check.request(origin, "/")
        bare, _ = check.request(origin, "/site/")
        page, html = check.request(origin, "/site/", key)
        checks = {
            "component": root["status"] == 200 and root["build"] == expected
                         and check.body_object(data).get("sqlite_result") == 323,
            **({"public_rehearsal": bare["status"] == 200} if state.get("wp_rehearsal")
               else {"private_gate": bare["status"] == 404}),
            "wordpress": page["status"] == 200 and page["build"] == expected
                         and page["no_store"] and html.rstrip().endswith(b"</html>"),
        }
        checks = {name: {"passed": passed} for name, passed in checks.items()}
    if state.get("split_assets"):
        asset = asset_origin(run / "assets", api, expected)
        bound = api.call(f"/apps/{deployment['app_id']}")["env"].get("PF_WASI_ASSET_ORIGIN")
        if bound != asset:
            raise ValueError("FastEdge asset binding differs from the owned deployment")
        for path in ("wp-includes/js/dist/editor.min.js", "wp-admin/css/common.min.css",
                     "wp-content/themes/twentytwentyone/style.css"):
            response, data = check.request(origin, "/site/" + path)
            checks[path] = {"passed": response["status"] == 200 and response.get("build") == expected
                            and response.get("no_store") and bool(data)}
    result = {"origin": origin, "kind": state["kind"], "build": version["build"], **deployment, "checks": checks}
    print(json.dumps(result))
    if not all(item["passed"] for item in checks.values()):
        raise RuntimeError("A FastEdge WordPress check failed")
    return origin


def setup_sqlite(run, origin, logins):
    key = (run / "probe").read_text().strip()
    owner = run / "owner.json"
    current = json.loads(owner.read_text()) if owner.exists() else {}
    if current.get("username"):
        return
    password = current.get("login_password") or secrets.token_urlsafe(24)
    pending = current.get("pending_password")
    application = pending or "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(24))
    setup_data = {"login_hash": live.site_login_hash(logins, password), "application_password": application}
    write_json(owner, {"login_password": password, "pending_password": application})
    request = Request(origin + "/site/setup", json.dumps(setup_data).encode(),
                      {"Content-Type": "application/json", "X-Pagefeather-Probe": key}, method="POST")
    try:
        with live.HTTP.open(request, timeout=15) as reply:
            credentials = json.load(reply)
            if (reply.status != 201 or credentials.get("username") != "fixture"
                    or credentials.get("password") != application):
                raise RuntimeError("WordPress did not return the expected application password")
    except HTTPError as error:
        with error:
            if error.code != 409 or not pending:
                raise
        authorization = base64.b64encode(f"fixture:{application}".encode()).decode()
        verify = Request(origin + "/site/wp-json/wp/v2/posts?context=edit&per_page=1",
                         headers={"X-Pagefeather-Probe": key, "Authorization": f"Basic {authorization}"})
        with live.HTTP.open(verify, timeout=15) as reply:
            if reply.status != 200 or not isinstance(json.load(reply), list):
                raise RuntimeError("Could not verify the application password saved by the previous setup")
    write_json(owner, {"username": "fixture", "password": application, "login_password": password})


def secret_name(state, key):
    if not re.fullmatch(r"pagefeather-wasi-[a-f0-9]{12}", state["name"]):
        raise ValueError("Unrecognized FastEdge run name")
    if key not in ("PF_DURABLE_SECRET", "PF_PROBE_SECRET"):
        raise ValueError("Unrecognized FastEdge secret role")
    return f'{state["name"]}-{key.lower()}'


def find_pending_secret(api, name):
    match = None
    offset = 0
    while offset < 10000:
        query = urlencode({"secret_name": name, "limit": 100, "offset": offset})
        page = api.call("/secrets?" + query)
        rows = page["secrets"]
        for row in rows:
            if row["name"] == name:
                if match is not None:
                    raise ValueError("Multiple FastEdge secrets match the pending name")
                match = live.resource_id(row)
        offset += len(rows)
        if offset == int(page["count"]):
            return match
        if not rows:
            break
    raise ValueError("Cannot verify the complete FastEdge secret search")


def init_scope(run):
    scope = run / "terraform"
    scope.mkdir(mode=0o700)
    for filename in ("main.tf", "versions.tf", ".terraform.lock.hcl"):
        shutil.copyfile(source / "terraform" / filename, scope / filename)
    with (run / "terraform.log").open("a") as stream:
        subprocess.run(["terraform", "init", "-input=false", "-lockfile=readonly"], cwd=scope,
                       stdout=stream, stderr=stream, check=True)
    return scope


def asset_origin(run, api, build, *, wait=False):
    state = json.loads((run / "site.json").read_text())
    origin, deployment, version = deployed(run, api, state)
    if version["build"] != build:
        raise ValueError("Asset and PHP builds must match")
    state["deployment"] = {key: deployment[key] for key in lifecycle.IDENTITIES.values()}
    write_json(run / "site.json", state)
    if wait:
        live.wait_for_served_build(origin, build)
    root, _ = check.request(origin, "/")
    direct, _ = check.request(origin, "/site/wp-includes/js/dist/editor.min.js")
    if root.get("build") != build or root["status"] != 200 or direct["status"] != 404:
        raise ValueError("Expected the matching private FastEdge asset build")
    return origin


def add_assets(run, api, token, artifact, build, durable_id):
    with workspace(run, True) as assets:
        version = store_artifact(assets, artifact, build, "assets")
        scope = init_scope(assets)
        # The parent owns the shared secret. Destroy both apps before that secret.
        state = {"kind": "assets", "name": "pagefeather-wasi-" + secrets.token_hex(6),
                 "versions": [version], "secret_ids": {}, "previous": None}
        write_json(assets / "site.json", state)
        write_json(scope / "deployment.auto.tfvars.json", {
            "name": state["name"], "artifact": str(assets / version["path"]),
            "secret_ids": {"PF_DURABLE_SECRET": durable_id},
            "environment": {"PF_WASI_SITE": "1", "PF_WASI_ASSETS_ONLY": "1"},
        })
        terraform_apply(assets, token, version)
        return asset_origin(assets, api, build, wait=True)


def add(run, api, token, args):
    rehearsal = getattr(args, "wp_rehearsal", False) is True
    if rehearsal and (os.getenv("CONFORMANCE") != "on" or os.getenv("THROWAWAY") != "1"
                      or args.kind != "sqlite" or not args.wordpress
                      or not (args.wordpress / "wp-content/mu-plugins/pf-conformance-throwaway.php").is_file()):
        raise ValueError("A public rehearsal requires the isolated conformance build and a fresh SQLite relay")
    assets = getattr(args, "assets_artifact", None)
    if assets and not rehearsal:
        raise ValueError("Split assets require a WordPress rehearsal")
    version = store_artifact(run, args.artifact, args.build, "rehearsal" if rehearsal else "normal")
    if assets:
        # Reject a swapped pair before provisioning shared secrets. Verify again when staging.
        component_digest(assets, args.build, "assets")
    config = bridge_settings(args.bridge_config, args.kind)
    if args.kind == "sqlite":
        probe = Request(config["origin"] + "/fixture", headers={"Authorization": "Bearer " + config["secret"],
                                 "User-Agent": "Pagefeather-WASI-fixture/1.0"})
        with live.HTTP.open(probe, timeout=12) as response:
            if response.status != 204 or response.headers.get("ETag") != '"0"':
                raise ValueError("SQLite add needs a fresh, dedicated snapshot relay")
    (run / "probe").write_text(secrets.token_hex(32) + "\n")
    scope = init_scope(run)
    state = {"kind": args.kind, "name": "pagefeather-wasi-" + secrets.token_hex(6),
             "versions": [version], "secret_ids": {}, "previous": None}
    if rehearsal:
        state["wp_rehearsal"] = True
    if args.kind == "mysql":
        state["mysql"] = {field: config[field] for field in ("database", "marker", "title")}
    write_json(run / "site.json", state)
    for key, value in (("PF_DURABLE_SECRET", config["secret"]), ("PF_PROBE_SECRET", (run / "probe").read_text().strip())):
        state["secret_ids"][key] = None
        write_json(run / "site.json", state)
        secret = api.call("/secrets", "POST", {"name": secret_name(state, key),
                                               "secret_slots": [{"slot": int(time.time()) - 60, "value": value}]})
        state["secret_ids"][key] = live.resource_id(secret)
        write_json(run / "site.json", state)
    mode = "PF_WASI_SITE" if args.kind == "sqlite" else "PF_WASI_MYSQL"
    origin_env = "PF_DURABLE_ORIGIN" if worker_origin.fullmatch(config["origin"]) else "PF_MYSQL_ORIGIN"
    environment = {mode: "1", "PF_WASI_BINARY_SEED": "1", origin_env: config["origin"]}
    if rehearsal:
        environment.update(PF_WASI_PUBLIC_SITE="1", USE_ZEND_ALLOC="0")
    if assets:
        state["split_assets"] = True
        write_json(run / "site.json", state)
        environment["PF_WASI_ASSET_ORIGIN"] = add_assets(
            run / "assets", api, token, assets, args.build, state["secret_ids"]["PF_DURABLE_SECRET"])
    write_json(scope / "deployment.auto.tfvars.json", {
        "name": state["name"], "artifact": str(run / version["path"]), "secret_ids": state["secret_ids"],
        "environment": environment,
    })
    terraform_apply(run, token, version)
    origin = health(run, api, state, wait=True)
    if args.kind == "sqlite":
        setup_sqlite(run, origin, args.wordpress)


def remove(run, api, token, state):
    scope = run / "terraform"
    result = subprocess.run(["terraform", "state", "list"], cwd=scope, capture_output=True, text=True)
    if result.returncode and "No state file was found" not in result.stderr:
        raise RuntimeError("Could not verify whether Terraform still holds resources")
    if not result.returncode and result.stdout.strip():
        if "deployment" not in state:
            # Earlier CLI runs recorded the artifact and receipt separately.
            # Require their live deployment to match before recording IDs.
            _, deployment, _ = deployed(run, api, state)
            state["deployment"] = {key: deployment[key] for key in lifecycle.IDENTITIES.values()}
            write_json(run / "site.json", state)
        terraform_apply(run, token, expected=state["deployment"])
    deployment = state.get("deployment")
    if deployment:
        for collection, field in (("apps", "app_id"), ("binaries", "binary_id")):
            if api.call(f"/{collection}/{int(deployment[field])}", absent=True) is not None:
                raise ValueError("A resource recorded in site.json still exists after removal")
    if state.get("split_assets") and (run / "assets/site.json").is_file():
        with workspace(run / "assets", False) as assets:
            child = json.loads((assets / "site.json").read_text())
            if child["kind"] != "assets" or child["secret_ids"] or child.get("split_assets"):
                raise ValueError("Unexpected asset deployment receipt")
            remove(assets, api, token, child)
    for key, secret in tuple(state["secret_ids"].items()):
        name = secret_name(state, key)
        secret = find_pending_secret(api, name) if secret is None else secret
        if secret is not None:
            path = f"/secrets/{int(secret)}"
            record = api.call(path, absent=True)
            if record:
                if record["name"] != name:
                    raise ValueError("FastEdge returned a secret outside this run's scope")
                if type(record.get("app_count")) is not int or record["app_count"] != 0:
                    raise ValueError("The FastEdge secret is still in use or its application count is unknown")
                # FastEdge requires force to delete an encrypted slot.
                api.delete_verified(path, force=bool(record["secret_slots"]))
        del state["secret_ids"][key]
        write_json(run / "site.json", state)
    print(json.dumps({"app_removed": True, "database_retained": True}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("add", "setup", "check", "update", "rollback", "remove"))
    parser.add_argument("run", type=Path)
    parser.add_argument("--gcore-token-file", type=Path, required=True)
    parser.add_argument("--kind", choices=("sqlite", "mysql"))
    parser.add_argument("--bridge-config", type=Path)
    parser.add_argument("--artifact", type=Path)
    parser.add_argument("--build")
    parser.add_argument("--wordpress", type=Path)
    parser.add_argument("--assets-artifact", type=Path, help="Matching WordPress rehearsal asset component")
    parser.add_argument("--wp-rehearsal", action="store_true", help="Publish a disposable WordPress conformance site")
    args = parser.parse_args()
    if args.assets_artifact and not args.wp_rehearsal:
        parser.error("--assets-artifact requires --wp-rehearsal")
    if args.wp_rehearsal and args.command != "add":
        parser.error("--wp-rehearsal applies only to add")
    if args.command in ("add", "update") and (not args.artifact or not args.build):
        parser.error("Add and update need --artifact and --build")
    if args.command == "add" and (not args.kind or not args.bridge_config
                                 or (args.kind == "sqlite" and not args.wordpress)):
        parser.error("Add needs a kind and bridge config. SQLite also needs --wordpress.")
    os.umask(0o077)
    try:
        api = live.FastEdge(args.gcore_token_file)
        with workspace(args.run, args.command == "add") as run:
            if args.command == "add":
                return add(run, api, args.gcore_token_file, args)
            state = json.loads((run / "site.json").read_text())
            if state["kind"] == "assets":
                raise ValueError("Operate the asset component through its parent run")
            if args.command == "check":
                return health(run, api, state)
            if args.command == "setup":
                if state["kind"] != "sqlite" or not args.wordpress:
                    raise ValueError("Setup needs a SQLite run and --wordpress")
                return setup_sqlite(run, health(run, api, state), args.wordpress)
            if args.command == "remove":
                return remove(run, api, args.gcore_token_file, state)
            if state.get("split_assets"):
                raise ValueError("Recreate the disposable pair to change its build")
            kind = "rehearsal" if state.get("wp_rehearsal") is True else "normal"
            if args.command == "update":
                version = store_artifact(run, args.artifact, args.build, kind)
            _, _, current = deployed(run, api, state)
            if args.command == "rollback":
                pending = state.get("pending")
                version = pending["prior"] if pending and current == pending["candidate"] else state["previous"]
                if version is not None:
                    digest = component_digest(run / version["path"], version["build"], kind)
                    if version["path"] != f"{digest}.wasm":
                        raise ValueError("The rollback component differs from the recorded version")
            if version is not None:
                version = recorded_version(state["versions"], version)
            if version is None or version["path"] == current["path"] or version["build"] == current["build"]:
                raise ValueError("Choose a different deployment build")
            if version not in state["versions"]:
                state["versions"].append(version)
            state["pending"] = {"prior": current, "candidate": version}
            write_json(run / "site.json", state)
            terraform_apply(run, args.gcore_token_file, version)
            state["previous"] = current
            del state["pending"]
            write_json(run / "site.json", state)
            health(run, api, state, wait=True)
    except (HTTPError, KeyError, OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"FastEdge deployment: {error}\n")


if __name__ == "__main__":
    main()
