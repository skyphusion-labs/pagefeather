"""Deploy, poll, and remove an isolated Azion API v6 runtime probe."""

import argparse
import os
import hashlib
import json
from pathlib import Path
import re
import secrets
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

API = "https://api.azion.com/v6"
ROOTS = {
    "function": "/workspace/functions",
    "application": "/workspace/applications",
    "deployment": "/deployments",
    "workload": "/workspace/workloads",
}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def request(url, *, method="GET", headers=None, payload=None, timeout=None):
    body = payload if isinstance(payload, bytes) else json.dumps(payload).encode() if payload is not None else None
    req = Request(url, data=body, headers=headers or {}, method=method)
    try:
        timeout = timeout or (120 if body and len(body) > 1048576 else 15)
        response = build_opener(NoRedirect()).open(req, timeout=timeout)
    except HTTPError as error:
        response = error
    with response:
        return response.status, response.headers, response.read()


def poll(label, read, seconds=240, interval=5):
    deadline = time.monotonic() + seconds
    while True:
        value = read()
        if value:
            return value
        if time.monotonic() >= deadline:
            raise RuntimeError(f"Timed out waiting for {label}")
        time.sleep(interval)


class Lifecycle:
    def __init__(self, token_file, ledger):
        self.token = token_file.read_text().strip()
        self.ledger = ledger
        if ledger.exists():
            self.state = json.loads(ledger.read_text())
        else:
            self.state = {"name": "pagefeather-probe-" + secrets.token_hex(6), "ids": {}}
            self.save()

    def save(self):
        temporary = self.ledger.with_name(self.ledger.name + "." + secrets.token_hex(4))
        with os.fdopen(os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
            json.dump(self.state, stream, indent=2)
            stream.write("\n")
        temporary.replace(self.ledger)

    def api(self, path, method="GET", payload=None, statuses=(200,)):
        status, _, raw = request(API + path, method=method, payload=payload, headers={
            "Authorization": "Token " + self.token,
            "Accept": "application/json",
            "Content-Type": "application/json",
        })
        try:
            result = json.loads(raw) if raw else {}
        except ValueError:
            result = {}
        if status not in statuses:
            codes = [error.get("code") for error in result.get("errors", [])]
            raise RuntimeError(f"Azion {method} {path} returned HTTP {status}, codes {codes}")
        return result.get("data", result)

    def create(self, key, payload):
        try:
            result = self.api(ROOTS[key], "POST", payload, (201, 202))
        except TimeoutError:
            # The server may have persisted the resource before our connection timed out.
            root = ROOTS[key]
            def read_created():
                matches = [item for item in self.api(root)["results"] if item["name"] == self.state["name"]]
                if len(matches) > 1:
                    raise RuntimeError(f"More than one resource has the fixture name at {root}")
                return self.api(f"{root}/{matches[0]['id']}") if matches else None
            result = poll(f"creation of {key} after upload timeout", read_created, seconds=45)
        self.state["ids"][key] = result["id"]
        self.save()
        return result

    def wait_state(self, path, field):
        def read():
            result = self.api(path)
            state = result.get(field)
            if state in ("failed", "error", "invalid", "canceled", "cancelled"):
                raise RuntimeError(f"{path} reports {field}={state}")
            return result if state in ("ready", "ACTIVE") else None

        return poll(path + " " + field, read)

    def build(self, path, field="version_state"):
        payload = {"comment": "Pagefeather runtime probe"} if field == "version_state" else {}
        self.api(path + "/build", "POST", payload, (200, 202))
        return self.wait_state(path, field)

    def deploy(self, source, environment=None):
        if self.state["ids"]:
            raise RuntimeError("Ledger already has resource IDs. Clean up before starting another probe.")
        name = self.state["name"]
        if environment is None:
            environments = self.api("/environments")["results"]
            environment, = [env for env in environments if env["name"] == "Production"]
        function = self.create("function", {"name": name, "code": source})
        function_version = f"{ROOTS['function']}/{function['id']}/versions/{function['version_id']}"
        self.build(function_version)
        app = self.create("application", {"name": name})
        app_version = f"{ROOTS['application']}/{app['id']}/versions/{app['version_id']}"
        instance = self.api(app_version + "/functions", "POST", {
            "name": name, "function": function["id"], "args": {},
        }, (201, 202))
        self.api(app_version + "/request_rules", "POST", {
            "name": name,
            "criteria": [[{
                "variable": "${uri}", "conditional": "if", "operator": "starts_with", "argument": "/",
            }]],
            "behaviors": [{"type": "run_function", "attributes": {"value": instance["id"]}}],
        }, (201, 202))
        self.build(app_version)
        deployment = self.create("deployment", {
            "name": name, "binding_policy": "STRICT", "deployment_policy": environment["deployment_policy"],
        })
        self.activate_release([
            {"resource_type": "application", "resource_id": app["id"], "version_id": app["version_id"]},
            {"resource_type": "function", "resource_id": function["id"], "version_id": function["version_id"]},
        ])
        workload = self.create("workload", {"name": name, "bindings": [
            {"environment_id": environment["id"], "deployment_id": deployment["id"]},
        ]})
        domain = workload["bindings"][0]["domains"][0]["domain"]
        if not re.fullmatch(r"[a-z0-9-]+\.azion\.run", domain):
            raise RuntimeError("Expected an Azion-generated azion.run domain")
        return domain

    def activate_release(self, resources):
        deployment_path = f"{ROOTS['deployment']}/{self.state['ids']['deployment']}"
        release = self.api(deployment_path + "/releases", "POST", {"resources": resources}, (201, 202))
        release_path = deployment_path + "/releases/" + release["id"]
        self.build(release_path, "state")
        self.api(release_path + "/activate", "POST", {}, (200, 202))
        self.wait_state(release_path, "traffic_role")
        return release["id"]

    def redeploy(self, source):
        ids = self.state["ids"]
        for kind, root in ROOTS.items():
            if self.api(f"{root}/{ids[kind]}").get("name") != self.state["name"]:
                raise RuntimeError(f"Cannot verify ownership of the existing {kind}")
        deployments = f"{ROOTS['deployment']}/{ids['deployment']}/releases"
        active, = [release for release in self.api(deployments)["results"] if release["traffic_role"] == "ACTIVE"]
        application, = [item for item in active["resources"] if item["resource_type"] == "application"]
        function, = [item for item in active["resources"] if item["resource_type"] == "function"]
        if application["resource_id"] != ids["application"] or function["resource_id"] != ids["function"]:
            raise RuntimeError("The active release refers to other resources")
        path = f"{ROOTS['function']}/{ids['function']}"
        draft = self.api(path, "PATCH", {"code": source}, (200, 202))
        self.build(path + "/versions/" + draft["version_id"])
        function["version_id"] = draft["version_id"]
        return self.activate_release([application, function])

    def cleanup(self):
        errors = []
        for key in reversed(ROOTS):
            if key not in self.state["ids"]:
                continue
            path = ROOTS[key] + "/" + str(self.state["ids"][key])
            try:
                existing = self.api(path, statuses=(200, 404))
                if "errors" not in existing:
                    if existing.get("name") != self.state["name"]:
                        raise RuntimeError(f"Resource name mismatch for {path}")
                    self.api(path, "DELETE", statuses=(200, 202, 204, 404))
                    poll(f"{key} deletion", lambda: "errors" in self.api(path, statuses=(200, 404)))
                del self.state["ids"][key]
                self.save()
                print(json.dumps({"verified_removed": key}), flush=True)
            except RuntimeError as error:
                errors.append(str(error))
        if errors:
            raise RuntimeError(f"Cleanup is incomplete. Keep {self.ledger}. " + " | ".join(errors))


def invoke(domain, token, revision, includes_engine):
    base = "https://" + domain
    auth = {"x-probe-token": token}

    def read_probe():
        try:
            status, headers, raw = request(base + "/", headers=auth)
        except URLError:
            return None
        if status != 200 or headers.get("x-pagefeather-probe") != revision:
            return None
        return json.loads(raw)

    result = poll("probe propagation", read_probe, seconds=720, interval=15)
    if result["synchronousResult"] != 42:
        raise RuntimeError("The synchronous Wasm control failed")
    for candidate in ({}, {"x-probe-token": "0" * 64}):
        status, headers, _ = request(base + "/", headers=candidate)
        if status != 404 or headers.get("x-pagefeather-probe") != revision:
            raise RuntimeError("The probe access control did not return its own 404")
    status, headers, raw = request(base + "/html", headers=auth)
    if status != 200 or raw != b"<!doctype html><p>Pagefeather HTML probe</p>":
        raise RuntimeError("The HTML control returned an unexpected response")
    print(json.dumps({"wasm": result, "html_content_type": headers.get("content-type"),
                      "revision": revision}), flush=True)
    if includes_engine:
        status, headers, raw = request(base + "/engine", headers=auth)
        if status != 200 or headers.get("x-pagefeather-probe") != revision:
            raise RuntimeError(f"The engine probe returned HTTP {status}")
        engine = json.loads(raw)
        print(json.dumps({"engine": engine, "revision": revision}), flush=True)
        if engine.get("result") != "8.3.36:echo-ok":
            raise RuntimeError("PHP did not complete the asynchronous round trip")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("token_file", type=Path)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("--cleanup-only", action="store_true")
    parser.add_argument("--engine-bundle", type=Path)
    args = parser.parse_args()
    lifecycle = Lifecycle(args.token_file, args.ledger)
    if args.cleanup_only:
        lifecycle.cleanup()
        return
    template = (args.engine_bundle or Path(__file__).with_name("probe.mjs")).read_text()
    probe_token = secrets.token_hex(32)
    auth_digest = hashlib.sha256(probe_token.encode()).hexdigest()
    revision = hashlib.sha256(template.encode()).hexdigest()[:16]
    source = template.replace("PROBE_AUTH_DIGEST", auth_digest).replace("PROBE_REVISION", revision)
    if lifecycle.state["ids"]:
        raise RuntimeError("Use --cleanup-only to remove a prior probe before starting a new run.")
    try:
        domain = lifecycle.deploy(source)
        print(json.dumps({"domain": domain, "revision": revision}), flush=True)
        invoke(domain, probe_token, revision, args.engine_bundle is not None)
    finally:
        lifecycle.cleanup()


if __name__ == "__main__":
    main()
