#!/usr/bin/env python3
"""Create or verify one persistent, private Pagefeather staging site."""

import argparse
import hashlib
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import sys
import time
from urllib.parse import urlencode, urlsplit

from probe import Lifecycle, poll, request
from site_checks import configure_source, run_site

HERE = Path(__file__).resolve().parent
WRANGLER = HERE.parents[1] / "deploy" / "wr"
CF_API = "https://api.cloudflare.com/client/v4/accounts/"


def secure_json(path, value):
    temp = path.with_name(path.name + "." + secrets.token_hex(5))
    with os.fdopen(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as out:
        json.dump(value, out, indent=2)
        out.write("\n")
    temp.replace(path)


def read_json(path):
    return json.loads(path.read_text())


class Staging:
    def __init__(self, directory):
        self.directory = directory.resolve()
        self.spec = read_json(self.directory / "site.json")
        self.state_file = self.directory / "staging.json"
        self.secret_file = self.directory / "secrets.json"
        self.name = self.spec["name"]
        self.backend = self.spec["backend"]
        self.account = self.spec["account_id"]
        worker_subdomain = self.spec["workers_subdomain"]
        if (not re.fullmatch(r"pf-azion-[a-z0-9-]{3,34}", self.name)
                or not re.fullmatch(r"[a-z0-9-]+", worker_subdomain)
                or not re.fullmatch(r"[a-f0-9]{32}", self.account)
                or self.backend not in ("sqlite", "mysql")):
            raise ValueError("Invalid name, Cloudflare account, subdomain, or backend")
        self.suffix = "." + worker_subdomain + ".workers.dev"
        self.gateway = "https://" + self.name + self.suffix
        self.services = "https://" + self.name + "-ops" + self.suffix
        self.secrets = read_json(self.secret_file) if self.secret_file.exists() else {
            "access": secrets.token_hex(32), "origin": secrets.token_hex(32), "snapshot": secrets.token_hex(12),
        }
        if not self.secret_file.exists():
            secure_json(self.secret_file, self.secrets)
        self.state = read_json(self.state_file) if self.state_file.exists() else {
            "name": self.name, "backend": self.backend, "account": self.account, "gateway": self.gateway,
        }
        if any(self.state[key] != expected for key, expected in (
                ("name", self.name), ("backend", self.backend), ("account", self.account), ("gateway", self.gateway))):
            raise ValueError("The configuration differs from the stack record")

    def save(self, **fields):
        self.state.update(fields)
        secure_json(self.state_file, self.state)

    def cloudflare(self, path, method="GET", payload=None):
        token = os.environ["CLOUDFLARE_API_TOKEN"]
        status, _, raw = request(f"{CF_API}{self.account}{path}", method=method, payload=payload,
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        return status, json.loads(raw)

    def cf_path(self, name):
        return self.cloudflare(f"/workers/scripts/{name}/settings")

    def media_binding(self):
        if self.spec.get("media") is not True:
            return []
        name = self.name + "-media"
        path = "/r2/buckets/" + name
        status, result = self.cloudflare(path)
        if status == 404:
            status, result = self.cloudflare("/r2/buckets", "POST", {"name": name, "locationHint": "enam"})
        elif self.state.get("media_bucket") != name:
            raise RuntimeError("The media bucket already exists outside this stack")
        if status not in (200, 201) or result.get("result", {}).get("name") != name:
            raise RuntimeError(f"Media bucket did not match the staging stack, HTTP {status}")
        self.save(media_bucket=name)
        return ["[[r2_buckets]]", 'binding = "MEDIA"', f'bucket_name = "{name}"']

    def worker(self, role, name, source, lines, secrets_data, variables=None, refresh=False):
        worker = self.state.get(role)
        status, _ = self.cf_path(name)
        if worker and worker != name:
            raise RuntimeError(f"Worker ownership mismatch for {role}")
        if status == 200 and not worker:
            raise RuntimeError(f"Worker already exists outside this stack for {role}")
        if status not in (200, 404):
            raise RuntimeError(f"Worker ownership lookup returned HTTP {status}")
        if role in self.state.get("ready_workers", []) and status == 200 and not refresh:
            return
        # Record the name before the call so a lost response can be recovered.
        self.save(**{role: name})
        config = self.directory / f"{role}.toml"
        content = [
            f'name = "{name}"', f"main = {json.dumps(str(HERE / source))}",
            'compatibility_date = "2026-12-15"', "workers_dev = true", "preview_urls = false",
            *lines,
        ]
        if variables:
            content.extend(["[vars]", *[f"{key} = {json.dumps(value)}" for key, value in variables.items()]])
        config.write_text("\n".join(content) + "\n")
        secret_path = self.directory / f".{role}.deploy-secrets.json"
        secure_json(secret_path, secrets_data)
        try:
            subprocess.run([str(WRANGLER), "deploy", "--config", str(config), "--secrets-file", str(secret_path)],
                           check=True, env={**os.environ, "CLOUDFLARE_ACCOUNT_ID": self.account})
        finally:
            secret_path.unlink(missing_ok=True)
        if self.cf_path(name)[0] != 200:
            raise RuntimeError(f"Deployed {role} Worker was missing on readback")
        self.save(ready_workers=sorted(set(self.state.get("ready_workers", [])) | {role}))

    def up(self, token_file, refresh=False):
        if (not refresh and "revision" in self.state and "domain" in self.state
                and {"gateway_worker", "ops_worker"} <= set(self.state.get("ready_workers", []))):
            print(self.gateway)
            return
        transport = None
        relay_url = ""
        origin_token = self.secrets["origin"]
        media = self.media_binding()
        self.worker("ops_worker", self.name + "-ops", "staging-worker.mjs", [
            "[[durable_objects.bindings]]", 'name = "PF_STATE"', 'class_name = "StagingState"',
            "[[migrations]]", 'tag = "v1"', 'new_sqlite_classes = ["StagingState"]',
            *media,
        ], {"PF_ORIGIN_TOKEN": origin_token}, refresh=refresh)
        if self.backend == "sqlite":
            name = self.name + "-db"
            self.worker("snapshot_worker", name, "sqlite-snapshot.mjs", [
                "[[durable_objects.bindings]]", 'name = "FIXTURE"', 'class_name = "Snapshot"',
                "[[migrations]]", 'tag = "v1"', 'new_sqlite_classes = ["Snapshot"]',
            ], {"PF_SQLITE_RELAY_TOKEN": origin_token})
            relay_url = "https://" + name + self.suffix + "/snapshot/" + self.secrets["snapshot"]
            headers = {"x-probe-token": origin_token, "user-agent": "Pagefeather staging/1.0"}
            status, _, _ = request(relay_url, headers=headers)
            if status == 404 and not self.state.get("snapshot_seeded"):
                seed = (self.directory / "seed.sqlite").read_bytes()
                status, _, _ = request(relay_url, method="PUT", payload=seed,
                                       headers={**headers, "if-match": "0"})
                if status != 204:
                    raise RuntimeError(f"Snapshot seed returned HTTP {status}")
            elif status != 200:
                raise RuntimeError(f"Existing snapshot read returned HTTP {status}")
            self.save(snapshot_seeded=True)
        else:
            name = self.name + "-db"
            database = self.spec["database"]
            binding = self.spec["hyperdrive_id"]
            if not re.fullmatch(r"[a-z][a-z0-9]{2,31}", database) or not re.fullmatch(r"[a-f0-9]{32}", binding):
                raise ValueError("Invalid dedicated database or Hyperdrive binding")
            self.worker("mysql_worker", name, "mysql-relay.mjs", [
                "[placement]", 'region = "azure:eastus"', "[[hyperdrive]]", 'binding = "MYSQL"', f'id = "{binding}"',
            ], {"PF_MYSQL_RELAY_TOKEN": origin_token})
            transport = {"database": database, "relayUrl": "wss://" + name + self.suffix + "/mysql"}

        site = Lifecycle(token_file, self.directory / "azion.json")
        bundle = self.directory / "bundle" / "site.mjs"
        source, revision = configure_source(bundle.read_text(), origin_token, self.spec["woocommerce"],
                                            mysql=transport, relay_url=relay_url, staging=self.gateway, services=self.services,
                                            media=bool(media))
        if "domain" not in self.state:
            domain = site.deploy(source)
            self.save(domain=domain, revision=revision)
        elif revision != self.state["revision"]:
            release = site.redeploy(source)
            self.save(revision=revision, release=release)
        self.worker("gateway_worker", self.name, "staging-worker.mjs", [
            "[[durable_objects.bindings]]", 'name = "PF_STATE"', 'class_name = "StagingState"',
            "[[migrations]]", 'tag = "v1"', 'new_sqlite_classes = ["StagingState"]',
            "[triggers]", 'crons = ["*/2 * * * *"]',
            *media,
        ], {"PF_ORIGIN_TOKEN": origin_token, "PF_STAGE_KEY": self.secrets["access"]},
            {"PF_ORIGIN": "https://" + self.state["domain"]}, refresh)
        print(self.gateway)

    def verify_site(self):
        origin = "https://" + self.state["domain"]
        headers = {"x-stage-key": self.secrets["access"], "user-agent": "Pagefeather staging/1.0"}
        status, _, _ = request(self.gateway + "/", headers={"user-agent": headers["user-agent"]})
        if status != 401 or request(origin + "/_proof/ready")[0] != 404:
            raise RuntimeError("The unauthenticated gateway or direct origin was exposed")
        run_site(self.gateway.removeprefix("https://"), self.secrets["access"], self.state["revision"],
                 self.spec["woocommerce"], access_header="x-stage-key")
        if self.spec.get("media") is True:
            marker = secrets.token_hex(12)
            code, _, raw = request(self.gateway + "/_proof/media/" + marker, method="POST", headers=headers, timeout=60)
            if code != 200:
                raise RuntimeError(f"WordPress media write returned HTTP {code}")
            result = json.loads(raw)
            uri = urlsplit(result["url"])
            if (not result["saved"] or "https://" + uri.netloc != self.gateway
                    or not uri.path.startswith("/wp-content/uploads/") or not uri.path.endswith(marker + ".txt")):
                raise RuntimeError("WordPress did not return the staging upload URL")
            code, _, body = request(self.gateway + uri.path, headers=headers, timeout=45)
            if code != 200 or body != marker.encode():
                raise RuntimeError("The persistent upload did not match the WordPress write")
            print("WordPress media write and independent readback passed.", flush=True)

    def verify_admin(self):
        access = {"x-stage-key": self.secrets["access"], "user-agent": "Pagefeather staging/1.0"}
        self.wait_ready(access)
        path = self.gateway + "/wp-login.php"
        password = read_json(self.directory / "seed-config.json")["password"]

        def cookie_header(headers):
            jar = SimpleCookie()
            for value in headers.get_all("Set-Cookie", []):
                jar.load(value)
            return "; ".join(f"{name}={cookie.value}" for name, cookie in jar.items())

        status, headers, body = request(path, headers=access, timeout=60)
        if status != 200 or not cookie_header(headers) or b'id="loginform"' not in body:
            raise RuntimeError(f"WordPress login form or test cookie was missing, HTTP {status}")
        form = urlencode({"log": "stageadmin", "pwd": password, "testcookie": "1",
                          "redirect_to": self.gateway + "/wp-admin/index.php"}).encode()
        status, headers, _ = request(path, method="POST", headers={
            **access, "cookie": cookie_header(headers), "content-type": "application/x-www-form-urlencoded",
        }, payload=form, timeout=60)
        session = cookie_header(headers)
        if status not in (302, 303) or "wordpress_logged_in_" not in session:
            raise RuntimeError(f"WordPress did not issue an admin session, HTTP {status}")
        status, _, body = request(self.gateway + "/wp-admin/index.php", headers={
            **access, "cookie": session,
        }, timeout=60)
        if status != 200 or b'id="wpadminbar"' not in body:
            raise RuntimeError(f"The new session could not read the WordPress dashboard, HTTP {status}")
        print("WordPress admin login and dashboard readback passed.", flush=True)

    def verify_ops(self, marker):
        headers = {"x-stage-key": self.secrets["access"], "user-agent": "Pagefeather staging/1.0"}
        if not re.fullmatch(r"[a-f0-9]{24}", marker):
            raise ValueError("Invalid operations marker")
        self.wait_ready(headers)
        path = self.gateway + "/_proof/ops/" + marker
        status, _, body = request(path, method="POST", headers=headers, timeout=60)
        if status != 200 or json.loads(body).get("scheduled") is not True:
            raise RuntimeError(f"Could not schedule the staging cron event, HTTP {status}")

        def read_ops():
            status, _, body = request(path, headers=headers, timeout=60)
            if status != 200:
                return False
            return json.loads(body)

        cache = poll("cross-request object cache", read_ops, seconds=45, interval=3).get("cache") is True
        print("Object cache readback passed." if cache else "Object cache value was absent.", flush=True)
        snapshot = poll("scheduled cron and capture", lambda: (row := read_ops()) and row.get("ran") and row,
                        seconds=360, interval=15)
        if snapshot.get("mail") is not True:
            raise RuntimeError("The scheduled WordPress event did not hand mail to capture")
        digest = hashlib.sha256(("Pagefeather staging " + marker + "\0" + marker).encode()).hexdigest()
        status, _, body = request(self.services + "/__pf/mail", method="POST",
                                  headers={"x-probe-token": self.secrets["origin"], "user-agent": headers["user-agent"]},
                                  payload={"digest": digest, "lookup": True})
        if status != 200 or json.loads(body).get("captured") is not True:
            raise RuntimeError("The mail handoff record was absent in a separate request")
        self.save(last_verified_mail_digest=digest)
        print("Scheduled cron and durable mail receipt passed.", flush=True)
        if not cache:
            raise RuntimeError("The staged object-cache value was absent in a separate request")

    def wait_ready(self, headers):
        def ready():
            status, response_headers, _ = request(self.gateway + "/_proof/ready", headers=headers)
            return status == 200 and response_headers.get("x-pagefeather-probe") == self.state["revision"]

        poll("active staging revision", ready, seconds=240, interval=10)

    def deliver_proof(self):
        digest = self.state.get("last_verified_mail_digest", "")
        if not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise RuntimeError("Verify a WordPress cron mail receipt first")
        headers = {"x-probe-token": self.secrets["origin"], "user-agent": "Pagefeather staging/1.0"}
        url = self.services + "/__pf/mail"
        status, _, body = request(url, method="POST", headers=headers, payload={"digest": digest, "lookup": True})
        if status != 200 or json.loads(body).get("captured") is not True:
            raise RuntimeError("The verified staging mail receipt was absent")
        delivery = json.loads(body).get("delivery")
        if not delivery:
            status, _, body = request(url, method="POST", headers=headers,
                                      payload={"digest": digest, "deliver": True}, timeout=60)
            if status != 200:
                raise RuntimeError(f"Mail delivery did not produce a receipt, HTTP {status}")
            delivery = json.loads(body)
        self.save(mail_delivery=delivery)
        if delivery.get("state") != "submitted" or not delivery.get("email_id"):
            raise RuntimeError("The provider did not confirm submission. Inspect the mail receipt before any retry.")
        print("Mail provider accepted the one authorized staging message.", flush=True)

    def backup_sqlite(self, output):
        if self.backend != "sqlite":
            raise ValueError("Use the Azure backup workflow for the managed MySQL site")
        if self.state.get("snapshot_worker") != self.name + "-db" or not self.state.get("snapshot_seeded"):
            raise RuntimeError("No owned staging snapshot was recorded")
        url = "https://" + self.name + "-db" + self.suffix + "/snapshot/" + self.secrets["snapshot"]
        code, headers, image = request(url, headers={
            "x-probe-token": self.secrets["origin"], "user-agent": "Pagefeather staging/1.0",
        }, timeout=30)
        if code != 200 or image[18:20] != b"\x01\x01":
            raise RuntimeError("The snapshot did not return a standalone SQLite file")
        with sqlite3.connect(":memory:") as db:
            db.deserialize(image)
            if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
                raise RuntimeError("The snapshot failed the SQLite integrity check")
        with os.fdopen(os.open(output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
            stream.write(image)
        print(json.dumps({"revision": headers["etag"], "bytes": len(image), "sha256": hashlib.sha256(image).hexdigest()}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=(
        "up", "release", "verify", "verify-site", "verify-ops", "verify-admin", "deliver-proof", "backup-sqlite",
    ))
    parser.add_argument("directory", type=Path)
    parser.add_argument("--token-file", type=Path)
    parser.add_argument("--marker")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    site = Staging(args.directory)
    if args.action in ("up", "release"):
        if args.token_file is None:
            parser.error("up requires --token-file")
        site.up(args.token_file, refresh=args.action == "release")
    elif args.action == "deliver-proof":
        site.deliver_proof()
    elif args.action == "verify-admin":
        site.verify_admin()
    elif args.action == "backup-sqlite":
        if args.output is None:
            parser.error("backup-sqlite requires --output")
        site.backup_sqlite(args.output)
    else:
        if args.action in ("verify", "verify-site"):
            site.verify_site()
        if args.action in ("verify", "verify-ops"):
            site.verify_ops(args.marker or secrets.token_hex(12))


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, KeyError) as error:
        sys.exit(str(error))
