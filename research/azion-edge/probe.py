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
from urllib.parse import urlencode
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

    def api(self, path, method="GET", payload=None, statuses=(200,), *, with_status=False):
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
        data = result.get("data", result)
        return (status, data) if with_status else data

    def create(self, key, payload):
        try:
            result = self.api(ROOTS[key], "POST", payload, (201, 202))
        except (TimeoutError, ConnectionResetError, URLError) as error:
            if isinstance(error, URLError) and not isinstance(error.reason, (TimeoutError, ConnectionResetError)):
                raise
            # The server may have persisted the resource before our connection ended.
            root = ROOTS[key]
            query = urlencode({"name": self.state["name"], "page_size": 100})

            def read_created():
                page = self.api(root + "?" + query)
                matches = [item for item in page["results"] if item["name"] == self.state["name"]]
                if page.get("total_pages", 1) > 1 or len(matches) > 1:
                    raise RuntimeError(f"The fixture name lookup is ambiguous at {root}")
                return self.api(f"{root}/{self.checked_id(matches[0]['id'])}") if matches else None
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

    def owned_domain(self):
        ids = self.state["ids"]
        if set(ROOTS) != set(ids):
            raise RuntimeError("Deployment is incomplete. Keep its ledger and run owned removal before retrying.")
        releases_path = self.releases_path()
        self.active_release(releases_path)
        workload = self.api(f"{ROOTS['workload']}/{self.checked_id(ids['workload'])}")
        bindings = [row for row in workload["bindings"] if str(row["deployment_id"]) == str(ids["deployment"])]
        domains = [row["domain"] for binding in bindings for row in binding["domains"]
                   if re.fullmatch(r"[a-z0-9-]+\.azion\.run", row["domain"])]
        if len(domains) != 1:
            raise RuntimeError("Expected one generated domain on the owned Azion deployment")
        return domains[0]

    def checked_id(self, value):
        if type(value) not in (str, int) or not re.fullmatch(r"[A-Za-z0-9-]{1,80}", str(value)):
            raise RuntimeError("Invalid Azion resource ID in the deployment record")
        return str(value)

    def releases_path(self):
        ids = self.state["ids"]
        for kind, root in ROOTS.items():
            if self.api(f"{root}/{self.checked_id(ids[kind])}").get("name") != self.state["name"]:
                raise RuntimeError(f"Cannot verify ownership of the existing {kind}")
        return f"{ROOTS['deployment']}/{ids['deployment']}/releases"

    def release_resources(self, release):
        ids = self.state["ids"]
        resources = release["resources"]
        if (len(resources) != 2 or
                {item["resource_type"]: str(item["resource_id"]) for item in resources}
                != {kind: str(ids[kind]) for kind in ("application", "function")}):
            raise RuntimeError("The release refers to other resources")
        return resources

    def active_release(self, releases_path):
        active, = [release for release in self.api(releases_path + "?traffic_role=active")["results"]
                   if release["traffic_role"] == "ACTIVE"]
        self.release_resources(active)
        return active

    def active_release_id(self):
        return self.checked_id(self.active_release(self.releases_path())["id"])

    def prepare_release(self, resources):
        deployment_path = f"{ROOTS['deployment']}/{self.checked_id(self.state['ids']['deployment'])}"
        release = self.api(deployment_path + "/releases", "POST", {"resources": resources}, (201, 202))
        release_id = self.checked_id(release["id"])
        release_path = deployment_path + "/releases/" + release_id
        self.build(release_path, "state")
        return release_path, release_id

    def activate(self, release_path):
        self.api(release_path + "/activate", "POST", {}, (200, 202))
        self.wait_state(release_path, "traffic_role")

    def activate_release(self, resources):
        release_path, release_id = self.prepare_release(resources)
        self.activate(release_path)
        return release_id

    def activate_owned_release(self, release_id):
        path = self.releases_path() + "/" + self.checked_id(release_id)
        release = self.api(path)
        self.release_resources(release)
        if release.get("state") != "ready":
            raise RuntimeError("The recorded Azion release is not ready to activate")
        if release.get("traffic_role") != "ACTIVE":
            self.activate(path)

    def redeploy(self, source, *, expected=None, prepare_only=False):
        releases_path = self.releases_path()
        active = self.active_release(releases_path)
        if expected is not None and self.checked_id(active["id"]) != expected:
            raise RuntimeError("The active release changed before update")
        resources = self.release_resources(active)
        function, = [item for item in resources if item["resource_type"] == "function"]
        path = f"{ROOTS['function']}/{self.state['ids']['function']}"
        draft = self.api(path, "PATCH", {"code": source}, (200, 202))
        self.build(path + "/versions/" + self.checked_id(draft["version_id"]))
        function["version_id"] = draft["version_id"]
        if prepare_only:
            return self.prepare_release(resources)[1]
        return self.activate_release(resources)

    def cleanup(self):
        errors = []
        for key in reversed(ROOTS):
            if key not in self.state["ids"]:
                continue
            path = ROOTS[key] + "/" + self.checked_id(self.state["ids"][key])
            try:
                status, existing = self.api(path, statuses=(200, 404), with_status=True)
                if status != 404:
                    if existing.get("name") != self.state["name"]:
                        raise RuntimeError(f"Resource name mismatch for {path}")
                    self.api(path, "DELETE", statuses=(200, 202, 204, 404))
                    poll(f"{key} deletion", lambda: self.api(path, statuses=(200, 404), with_status=True)[0] == 404)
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
