#!/usr/bin/env python3
"""Create or verify one persistent, private Pagefeather staging site."""

import argparse
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from urllib.error import URLError
from urllib.parse import urlencode, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from probe import Lifecycle, poll, request
from site_checks import available_read, configure_source, run_site

HERE = Path(__file__).resolve().parent
WRANGLER = HERE.parents[1] / "deploy" / "wr"
CF_API = "https://api.cloudflare.com/client/v4/accounts/"
SNAPSHOT_QUERY_BUDGET = 1_000_000
SNAPSHOT_LIMIT = 1_900_000


def secure_json(path, value):
    temp = path.with_name(path.name + "." + secrets.token_hex(5))
    with os.fdopen(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as out:
        json.dump(value, out, indent=2)
        out.write("\n")
    temp.replace(path)


def read_json(path):
    return json.loads(path.read_text())


def private_directory(directory):
    metadata = directory.stat()
    if not directory.is_dir() or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
        raise ValueError("Use a directory owned by your account with mode 700")


def publish_file(output, data, *, replace=False):
    staging = None
    try:
        with tempfile.NamedTemporaryFile(dir=output.parent, prefix=".pagefeather-", delete=False) as handle:
            staging = Path(handle.name)
            handle.write(data)
        if replace:
            staging.replace(output)
        else:
            os.link(staging, output)
    finally:
        if staging is not None:
            staging.unlink(missing_ok=True)


@contextmanager
def snapshot_database(image):
    if (len(image) > SNAPSHOT_LIMIT or not image.startswith(b"SQLite format 3\0")
            or image[18:20] != b"\x01\x01"):
        raise RuntimeError("The snapshot failed standalone SQLite integrity verification")
    with closing(sqlite3.connect(":memory:")) as db:
        try:
            db.deserialize(image)
            if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
                raise RuntimeError("The snapshot failed the SQLite integrity check")
        except sqlite3.DatabaseError as error:
            raise RuntimeError("The snapshot failed the SQLite integrity check") from error
        yield db


class Staging:
    def __init__(self, directory, *, create=True):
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
        if not self.secret_file.exists() and not create:
            raise RuntimeError("The private staging run has no secrets record")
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

    def build_bundle(self, args):
        if not args.wordpress_archive.is_file():
            raise ValueError("Supply a WordPress archive from the Azion fixture build")
        if args.woocommerce_archive and (not self.spec["woocommerce"] or not args.woocommerce_archive.is_file()):
            raise ValueError("Supply a WooCommerce archive only for a WooCommerce run")
        if args.woocommerce_url and not args.woocommerce_archive:
            raise ValueError("A WooCommerce URL requires its local archive for checksum verification")
        for url in (args.site_url, args.woocommerce_url):
            if url:
                parts = urlsplit(url)
                if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
                    raise ValueError("Asset URLs must be direct HTTPS URLs without credentials")
        env = os.environ.copy()
        env.pop("PF_AZION_WOO_ARCHIVE", None)
        env.pop("PF_AZION_WOO_URL", None)
        if args.woocommerce_url:
            env.update(PF_AZION_WOO_ARCHIVE=str(args.woocommerce_archive), PF_AZION_WOO_URL=args.woocommerce_url)
        with tempfile.TemporaryDirectory(prefix=".azion-build-", dir=self.directory) as scratch:
            command = ["bash", str(HERE / "bundle-site.sh"), str(args.wordpress_archive), scratch]
            if args.site_url:
                command.append(args.site_url)
            subprocess.run(command, env=env, check=True)
            return (Path(scratch) / "site.mjs").read_bytes()

    def setup(self, args):
        if self.state_file.exists() or (self.directory / "azion.json").exists():
            raise RuntimeError("Setup and restore require a fresh run. Build and update an existing release instead.")
        if args.snapshot:
            if self.backend != "sqlite" or args.mysql_config or not args.login_file:
                raise ValueError("Restore requires a fresh SQLite run and the source login file")
            with args.snapshot.open("rb") as source:
                image = source.read(SNAPSHOT_LIMIT + 1)
            with snapshot_database(image) as db:
                remaining_steps = SNAPSHOT_QUERY_BUDGET

                def stop_at_budget():
                    nonlocal remaining_steps
                    remaining_steps -= 1_000
                    return remaining_steps <= 0

                db.set_progress_handler(stop_at_budget, 1_000)
                try:
                    tables = db.execute(
                        "SELECT name FROM sqlite_schema WHERE type = 'table' "
                        "AND name IN ('wp_users', 'wp_options')"
                    ).fetchall()
                    if len(tables) != 2:
                        raise ValueError("The backup must contain WordPress tables wp_users and wp_options")
                    admin = db.execute("SELECT 1 FROM wp_users WHERE user_login = 'stageadmin'").fetchone()
                    plugins = db.execute("SELECT option_value FROM wp_options WHERE option_name = 'active_plugins'").fetchone()
                except sqlite3.DatabaseError as error:
                    if remaining_steps <= 0:
                        raise ValueError("The backup exceeded the SQLite query budget during restore verification") from error
                    raise ValueError("The backup does not contain readable staging WordPress tables") from error
                woo = bool(plugins and isinstance(plugins[0], str) and '"woocommerce/woocommerce.php"' in plugins[0])
                if not admin or woo != self.spec["woocommerce"]:
                    raise ValueError("The backup must have the staging login and match the WooCommerce setting")
            login = json.loads(read_private(args.login_file))
            if not isinstance(login, dict) or not isinstance(login.get("password"), str) or not login["password"]:
                raise ValueError("The source login file must contain the existing staging password")
            password = login["password"]
        else:
            if bool(args.mysql_config) != (self.backend == "mysql"):
                raise ValueError("A native MySQL seed requires --mysql-config for the dedicated schema")
            if args.mysql_config:
                read_private(args.mysql_config)
            if self.spec["woocommerce"] and not args.woocommerce_archive:
                raise ValueError("Setting up WooCommerce requires its local archive")

        bundle = self.build_bundle(args)
        if args.snapshot:
            publish_file(self.directory / "seed.sqlite", image, replace=True)
            secure_json(self.directory / "seed-config.json", {"url": self.gateway, "password": password})
        else:
            command = [sys.executable, "-I", str(HERE / "staging-seed.py"),
                       str(self.directory), str(args.wordpress_archive)]
            if args.woocommerce_archive:
                command.extend(["--woocommerce", str(args.woocommerce_archive)])
            if args.mysql_config:
                command.extend(["--mysql", str(args.mysql_config)])
            subprocess.run(command, check=True)
        output = self.directory / "bundle" / "site.mjs"
        output.parent.mkdir(mode=0o700, exist_ok=True)
        publish_file(output, bundle, replace=True)
        print("Prepared the private Azion run for add.", flush=True)

    def cloudflare(self, path, method="GET", payload=None):
        token = os.environ["CLOUDFLARE_API_TOKEN"]
        status, _, raw = request(f"{CF_API}{self.account}{path}", method=method, payload=payload,
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        return status, json.loads(raw) if raw else {}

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

    def up(self, token_file, refresh=False, bundle=None):
        if self.state.get("removed") or self.state.get("removing"):
            raise RuntimeError("Use a fresh staging directory after removal")
        if (not refresh and "revision" in self.state and "domain" in self.state
                and {"gateway_worker", "ops_worker"} <= set(self.state.get("ready_workers", []))):
            self.status()
            return
        bundle = bundle or self.directory / "bundle" / "site.mjs"
        bundle = bundle.read_text()
        required = ("PROBE_AUTH_DIGEST", "PROBE_REVISION", "PROBE_STAGE_BASE", "PROBE_STAGE_SERVICES")
        if any(marker not in bundle for marker in required):
            raise ValueError("Use the bundle from the trusted Azion staging build")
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
            self.prepare_snapshot(relay_url)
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
        source, revision = configure_source(bundle, origin_token, self.spec["woocommerce"],
                                            mysql=transport, relay_url=relay_url, staging=self.gateway, services=self.services,
                                            media=bool(media))
        if "domain" not in self.state:
            if site.state["ids"]:
                domain = site.owned_domain()
                self.check_origin(domain, revision)
            else:
                domain = site.deploy(source)
                self.check_origin(domain, revision)
            self.save(domain=domain, revision=revision, release=site.active_release_id())
        elif revision != self.state["revision"] or self.state.get("pending_release"):
            self.update_origin(site, source, revision)
        if "gateway_worker" not in self.state:
            self.save(schedule_requested_at=int(time.time()))
        self.worker("gateway_worker", self.name, "staging-worker.mjs", [
            "[[durable_objects.bindings]]", 'name = "PF_STATE"', 'class_name = "StagingState"',
            "[[migrations]]", 'tag = "v1"', 'new_sqlite_classes = ["StagingState"]',
            "[triggers]", 'crons = ["*/2 * * * *"]',
            *media,
        ], {"PF_ORIGIN_TOKEN": origin_token, "PF_STAGE_KEY": self.secrets["access"]},
            {"PF_ORIGIN": "https://" + self.state["domain"]}, refresh)
        self.status()

    def prepare_snapshot(self, relay_url):
        seed = None if self.state.get("snapshot_seeded") else (self.directory / "seed.sqlite").read_bytes()
        headers = {"x-probe-token": self.secrets["origin"], "user-agent": "Pagefeather staging/1.0"}
        # A new Durable Object can return HTTP 500 before its binding is ready.
        transient = (404, 500, 502, 503, 504)
        sent = False

        def sync():
            nonlocal sent
            try:
                status, response_headers, image = request(relay_url, headers=headers)
                if status == 200:
                    if not re.fullmatch(r"[1-9][0-9]*", response_headers.get("etag", "")):
                        raise RuntimeError("The snapshot did not return a numeric revision")
                    if seed is not None and image != seed:
                        raise RuntimeError("The existing snapshot does not match the original seed")
                    return True
                if status not in transient:
                    raise RuntimeError(f"Snapshot read returned HTTP {status}")
                if status == 404 and seed is not None and not sent:
                    status, _, _ = request(relay_url, method="PUT", payload=seed,
                                           headers={**headers, "if-match": "0"})
                    if status == 204:
                        sent = True
                    elif status not in (*transient, 409, 412):
                        raise RuntimeError(f"Snapshot seed returned HTTP {status}")
            except (TimeoutError, URLError):
                return False
            return False

        poll("snapshot Worker and verified seed", sync, seconds=120, interval=4)
        if seed is not None:
            self.save(snapshot_seeded=True)

    def check_origin(self, domain, revision):
        def ready():
            try:
                code, headers, _ = request("https://" + domain + "/_proof/ready", headers={
                    "x-probe-token": self.secrets["origin"], "user-agent": "Pagefeather staging/1.0",
                })
            except (TimeoutError, URLError):
                return False
            return code == 200 and headers.get("x-pagefeather-probe") == revision
        poll("owned Azion origin revision", ready, seconds=240, interval=10)
        code, _, _ = available_read("Azion origin authentication", lambda: request(
            "https://" + domain + "/_proof/ready", headers={"user-agent": "Pagefeather staging/1.0"},
        ))
        if code != 404:
            raise RuntimeError(f"The Azion origin returned HTTP {code} without its probe credential")

    def status(self):
        if self.state.get("removed") or self.state.get("removing") or not self.state.get("revision"):
            raise RuntimeError("The staging gateway has no live release recorded")
        if self.state.get("pending_release"):
            raise RuntimeError("The staging release is pending. Retry update or run rollback.")
        self.wait_ready()
        self.wait_private_gateway()
        print(json.dumps({"url": self.gateway, "backend": self.backend, "revision": self.state["revision"],
                          "release": self.state.get("release")}), flush=True)

    def wait_private_gateway(self):
        def challenged():
            try:
                status, _, _ = request(self.gateway + "/", headers={"user-agent": "Pagefeather staging/1.0"})
            except (TimeoutError, URLError):
                return False
            if status == 401:
                return True
            if status in (404, 502, 503, 504):
                return False
            raise RuntimeError(f"The private gateway returned HTTP {status} to an unauthenticated request")

        poll("gateway authentication challenge", challenged, seconds=90, interval=3)

    def current_release(self, lifecycle):
        active = lifecycle.active_release_id()
        if self.state.get("release") not in (None, active):
            raise RuntimeError("The active release differs from the staging record")
        self.wait_ready()
        return {"release": active, "revision": self.state["revision"]}

    def begin_rollout(self, previous, target, action):
        self.save(pending_release={"from": previous, "to": target, "action": action})

    def finish_rollout(self, lifecycle):
        pending = self.state["pending_release"]
        previous, target = pending["from"], pending["to"]
        active = lifecycle.active_release_id()
        if active == previous["release"] and active != target["release"]:
            lifecycle.activate_owned_release(target["release"])
        elif active != target["release"]:
            raise RuntimeError("The active release differs from both recorded rollout releases")
        self.wait_ready(revision=target["revision"])
        self.check_origin(self.state["domain"], target["revision"])
        self.save(**target, previous_release=previous, pending_release=None)

    def update_origin(self, lifecycle, source, revision):
        pending = self.state.get("pending_release")
        if pending:
            if pending["action"] != "update" or pending["to"]["revision"] != revision:
                raise RuntimeError("Finish the pending release operation before starting a different update")
        else:
            previous = self.current_release(lifecycle)
            draft = lifecycle.redeploy(source, expected=previous["release"], prepare_only=True)
            self.begin_rollout(previous, {"release": draft, "revision": revision}, "update")
        self.finish_rollout(lifecycle)

    def rollback(self, token_file):
        if self.state.get("removed") or self.state.get("removing"):
            raise RuntimeError("The site is being removed")
        ledger = self.directory / "azion.json"
        if not ledger.is_file():
            raise RuntimeError("No Azion deployment ledger is present")
        lifecycle = Lifecycle(token_file, ledger)
        pending = self.state.get("pending_release")
        if pending and pending["action"] == "update":
            active = lifecycle.active_release_id()
            if active == pending["from"]["release"]:
                self.wait_ready(revision=pending["from"]["revision"])
                self.save(**pending["from"], pending_release=None)
                self.status()
                return
            if active != pending["to"]["release"]:
                raise RuntimeError("The active release differs from both recorded rollout releases")
            self.begin_rollout(pending["to"], pending["from"], "rollback")
        elif not pending:
            previous = self.state.get("previous_release")
            if not previous:
                raise RuntimeError("No previous verified staging release is recorded")
            self.begin_rollout(self.current_release(lifecycle), previous, "rollback")
        self.finish_rollout(lifecycle)
        self.status()

    def namespaces(self, *, require_counts=False):
        rows = []
        seen = set()
        inventory = None
        error = "Cannot verify Durable Object namespace inventory"
        for page in range(1, 10001):
            code, body = self.cloudflare(f"/workers/durable_objects/namespaces?page={page}&per_page=1000")
            if (code != 200 or not isinstance(body, dict) or body.get("success") is not True
                    or not isinstance(body.get("result"), list) or not isinstance(body.get("result_info"), dict)):
                raise RuntimeError(error)
            info, batch = body["result_info"], body["result"]
            if (type(info.get("page", page)) is not int or info.get("page", page) != page
                    or type(info.get("count", len(batch))) is not int or info.get("count", len(batch)) != len(batch)):
                raise RuntimeError(error)
            total = info.get("total_pages")
            size, count = info.get("per_page"), info.get("total_count")
            # The namespace API can omit total_pages. Only infer it from a complete,
            # consistent set of counts. Never infer absence from a short page alone.
            if require_counts or "total_pages" not in info or "total_count" in info:
                if ("page" not in info or "count" not in info or type(size) is not int or type(count) is not int
                        or not 1 <= size <= 1000 or count < 0
                        or len(batch) != min(size, count - len(rows))):
                    raise RuntimeError(error)
                pages = (count + size - 1) // size
                if "total_pages" not in info:
                    total = pages
                elif total != pages and not (count == 0 and total == 1):
                    raise RuntimeError(error)
            if (type(total) is not int or not 0 <= total <= 10000 or (total == 0 and batch)
                    or (inventory is not None and inventory != (total, size, count))):
                raise RuntimeError(error)
            inventory = (total, size, count)
            for row in batch:
                key = row.get("id") if isinstance(row, dict) else None
                if not isinstance(key, str) or not key or key in seen:
                    raise RuntimeError(error)
                seen.add(key)
            rows.extend(batch)
            if page >= total:
                return rows
        raise RuntimeError("Durable Object namespace inventory exceeded the page limit")

    def data_workers(self):
        roles = [
            ("ops_worker", self.name + "-ops", "PF_STATE", "StagingState", "PF_ORIGIN_TOKEN"),
            (("snapshot_worker", self.name + "-db", "FIXTURE", "Snapshot", "PF_SQLITE_RELAY_TOKEN")
             if self.backend == "sqlite" else
             ("mysql_worker", self.name + "-db", "MYSQL", None, "PF_MYSQL_RELAY_TOKEN")),
        ]
        plan = []
        for role, name, binding, cls, secret in roles:
            recorded = self.state.get(role)
            if recorded is None:
                continue
            if recorded != name:
                raise RuntimeError(f"Worker ownership mismatch for {role}")
            status, settings = self.cf_path(name)
            if status == 404:
                plan.append((name, cls, False))
                continue
            bindings = settings.get("result", {}).get("bindings", [])
            expected = "durable_object_namespace" if cls else "hyperdrive"
            matching = [b for b in bindings if b.get("name") == binding and b.get("type") == expected]
            if (status != 200 or len(matching) != 1
                    or (cls and (matching[0].get("class_name") != cls
                                 or matching[0].get("script_name") not in (None, name)))
                    or (not cls and matching[0].get("id") != self.spec.get("hyperdrive_id"))
                    or not any(b.get("name") == secret and b.get("type") == "secret_text" for b in bindings)):
                raise RuntimeError(f"Cannot verify Worker ownership for {role}")
            plan.append((name, cls, True))
        if plan:
            namespaces = self.namespaces(require_counts=True)
            for name, cls, exists in plan:
                owned = [row for row in namespaces if row.get("script") == name]
                if cls and exists:
                    if len(owned) != 1 or owned[0].get("class") != cls or not owned[0].get("id"):
                        raise RuntimeError("Cannot verify Durable Object namespace ownership")
                elif owned:
                    raise RuntimeError("Unexpected Durable Object namespace for the recorded Worker")
        return plan

    def remove_data_workers(self, plan):
        for name, cls, exists in plan:
            if not exists:
                continue
            # Recheck all remaining ownership before each deletion. Only verified DO owners use force.
            current = {n: live for n, _, live in self.data_workers()}
            if not current.get(name):
                continue
            suffix = "?force=true" if cls else ""
            code, body = self.cloudflare(f"/workers/scripts/{name}{suffix}", method="DELETE")
            if code not in (200, 204, 404) or (code == 200 and body.get("success") is not True):
                raise RuntimeError(f"Worker removal returned HTTP {code}")
            poll("data Worker removal", lambda: self.cf_path(name)[0] == 404, seconds=90)
            if cls:
                poll("data namespace removal", lambda: not any(row.get("script") == name for row in self.namespaces(require_counts=True)), seconds=90)
        if any(live for _, _, live in self.data_workers()):
            raise RuntimeError("A recorded data Worker remains after removal")

    def remove(self, token_file, *, delete_data=False):
        plan = self.data_workers() if delete_data else []
        ledger = self.directory / "azion.json"
        lifecycle = Lifecycle(token_file, ledger) if ledger.is_file() else None
        gateway = self.state.get("gateway_worker")
        if gateway is not None and gateway != self.name:
            raise RuntimeError("The gateway name differs from the staging record")
        if gateway and not self.state.get("removing") and not self.state.get("removed"):
            if lifecycle is None or lifecycle.owned_domain() != self.state.get("domain"):
                raise RuntimeError("The owned Azion workload does not match the recorded gateway")
        if gateway:
            status, settings = self.cf_path(self.name)
            if status == 200:
                origin = "https://" + self.state["domain"]
                bindings = settings.get("result", {}).get("bindings", [])
                if not any(row.get("name") == "PF_ORIGIN" and row.get("type") == "plain_text"
                           and row.get("text") == origin for row in bindings):
                    raise RuntimeError("The gateway binding does not match the owned Azion origin")
                self.save(removing=True)
                code, _ = self.cloudflare(f"/workers/scripts/{self.name}", method="DELETE")
                if code not in (200, 204, 404):
                    raise RuntimeError(f"The gateway removal returned HTTP {code}")
                poll("gateway removal", lambda: self.cf_path(self.name)[0] == 404, seconds=90)
            elif status != 404:
                raise RuntimeError(f"The gateway ownership lookup returned HTTP {status}")
        self.save(removing=True)
        if lifecycle is not None:
            lifecycle.cleanup()
        if delete_data:
            self.remove_data_workers(plan)
        self.save(removed=True, removing=False, **({"data_removed": True} if delete_data else {}))
        if delete_data:
            print("Removed the owned staging Workers and their Durable Object namespaces. Namespace data is permanently deleted and any consumers lose access. Media, external databases, and local backups are retained.")
        elif gateway or lifecycle is not None:
            print("Removed the owned gateway and Azion workload. Data services and backups are retained.")
        else:
            print("No gateway or Azion workload was deployed. Data services and backups are retained.")

    def verify_site(self):
        origin = "https://" + self.state["domain"]
        headers = {"x-stage-key": self.secrets["access"], "user-agent": "Pagefeather staging/1.0"}
        self.wait_private_gateway()
        code, _, _ = available_read("Azion origin authentication", lambda: request(
            origin + "/_proof/ready", headers={"user-agent": headers["user-agent"]},
        ))
        if code != 404:
            raise RuntimeError("The direct origin was exposed")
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

        status, headers, body = available_read("WordPress login form", lambda: request(path, headers=access, timeout=60))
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
        status, _, body = available_read("WordPress dashboard", lambda: request(
            self.gateway + "/wp-admin/index.php", headers={**access, "cookie": session}, timeout=60,
        ))
        if status != 200 or b'id="wpadminbar"' not in body:
            raise RuntimeError(f"The new session could not read the WordPress dashboard, HTTP {status}")
        print("WordPress admin login and dashboard readback passed.", flush=True)

    def cron_wait_seconds(self, now):
        requested = self.state.get("schedule_requested_at")
        if not self.state.get("last_verified_mail_digest") and isinstance(requested, int):
            # Allow the scheduler's 15-minute propagation window plus two ticks.
            return max(360, min(1140, requested + 1140 - now))
        return 360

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
                        seconds=self.cron_wait_seconds(int(time.time())), interval=15)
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

    def wait_ready(self, headers=None, *, revision=None):
        headers = headers or {"x-stage-key": self.secrets["access"], "user-agent": "Pagefeather staging/1.0"}
        revision = revision or self.state["revision"]

        def ready():
            try:
                status, response_headers, _ = request(self.gateway + "/_proof/ready", headers=headers)
            except (TimeoutError, URLError):
                return False
            return status == 200 and response_headers.get("x-pagefeather-probe") == revision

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

    def backup_sqlite(self, output, archive=None):
        if self.backend != "sqlite":
            raise ValueError("Use the Azure backup workflow for the managed MySQL site")
        if (output is None) == (archive is None):
            raise ValueError("Supply exactly one backup destination")
        if archive is not None:
            private_directory(archive)
        if self.state.get("snapshot_worker") != self.name + "-db" or not self.state.get("snapshot_seeded"):
            raise RuntimeError("No owned staging snapshot was recorded")
        url = "https://" + self.name + "-db" + self.suffix + "/snapshot/" + self.secrets["snapshot"]
        code, headers, image = request(url, headers={
            "x-probe-token": self.secrets["origin"], "user-agent": "Pagefeather staging/1.0",
        }, timeout=30)
        revision = headers.get("etag", "")
        if code != 200 or not re.fullmatch(r"[1-9][0-9]{0,8}", revision):
            raise RuntimeError("The snapshot did not return a standalone SQLite file and revision")
        with snapshot_database(image):
            if archive is not None:
                stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
                output = archive / f"{self.name}-{stamp}-r{revision}.sqlite"
            publish_file(output, image)
        print(json.dumps({"revision": revision, "bytes": len(image), "sha256": hashlib.sha256(image).hexdigest(),
                          "output": str(output)}))

    def verify_backup_age(self, archive, max_hours):
        if self.backend != "sqlite" or not 0 < max_hours <= 8760:
            raise ValueError("Backup freshness requires SQLite and a positive age of at most 8760 hours")
        private_directory(archive)
        filename = re.compile(re.escape(self.name) + r"-([0-9]{8}T[0-9]{6}\.[0-9]{6}Z)-r[1-9][0-9]{0,8}\.sqlite")
        candidates = [entry for entry in archive.iterdir() if filename.fullmatch(entry.name)
                      and not entry.is_symlink() and entry.is_file()]
        if not candidates:
            raise RuntimeError("No backup for the recorded staging site was found in the archive")
        latest = max(candidates, key=lambda entry: entry.name)
        captured = datetime.strptime(filename.fullmatch(latest.name)[1], "%Y%m%dT%H%M%S.%fZ").replace(tzinfo=timezone.utc)
        age = time.time() - captured.timestamp()
        if age > max_hours * 3600:
            raise RuntimeError(f"The latest staging backup is older than the {max_hours:g}-hour limit")
        if age < -60:
            raise RuntimeError("The latest staging backup has a future capture time")
        with latest.open("rb") as handle, snapshot_database(handle.read(SNAPSHOT_LIMIT + 1)):
            print("A recent SQLite backup passed integrity verification.", flush=True)


def read_private(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as stream:
        metadata = os.fstat(stream.fileno())
        if (not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid()
                or metadata.st_mode & 0o077 or not 1 <= metadata.st_size <= 16384):
            raise ValueError("Use an owner-only file containing the requested credentials")
        return stream.read(16384)


def credential(path):
    value = read_private(path).strip()
    if not value.isascii() or not re.fullmatch(r"[^\s]+", value):
        raise ValueError("Use an owner-only file containing a single provider token")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=(
        "up", "release", "status", "rollback", "remove", "verify", "verify-site", "verify-ops",
        "verify-admin", "deliver-proof", "backup-sqlite", "setup", "build",
    ))
    parser.add_argument("directory", type=Path)
    parser.add_argument("--token-file", type=Path)
    parser.add_argument("--cloudflare-token-file", type=Path)
    parser.add_argument("--bundle", type=Path)
    parser.add_argument("--keep-data", action="store_true")
    parser.add_argument("--delete-data", action="store_true")
    parser.add_argument("--confirm")
    parser.add_argument("--marker")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--archive-dir", type=Path)
    parser.add_argument("--backup-max-age-hours", type=float)
    parser.add_argument("--wordpress-archive", type=Path)
    parser.add_argument("--site-url")
    parser.add_argument("--woocommerce-archive", type=Path)
    parser.add_argument("--woocommerce-url")
    parser.add_argument("--mysql-config", type=Path)
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--login-file", type=Path)
    args = parser.parse_args()
    if args.action in ("setup", "build") and args.wordpress_archive is None:
        parser.error(f"{args.action} requires --wordpress-archive")
    if args.action == "build" and args.output is None:
        parser.error("build requires --output")
    if bool(args.snapshot) != bool(args.login_file):
        parser.error("restore requires both --snapshot and --login-file")
    if args.action == "verify" and bool(args.archive_dir) != (args.backup_max_age_hours is not None):
        parser.error("backup freshness requires both --archive-dir and --backup-max-age-hours")
    if args.action in ("up", "release", "rollback", "remove"):
        if args.token_file is None:
            parser.error(f"{args.action} requires --token-file")
        if args.action == "remove":
            if args.keep_data == args.delete_data:
                parser.error("remove requires exactly one of --keep-data or --delete-data")
            if args.delete_data and not args.confirm:
                parser.error("remove --delete-data requires --confirm")
            if args.keep_data and args.confirm is not None:
                parser.error("--confirm goes only with --delete-data")
    directory = args.directory.resolve(strict=True)
    private_directory(directory)
    if args.action == "remove" and args.delete_data:
        if args.confirm != read_json(directory / "site.json").get("name"):
            parser.error("--confirm must name the site in site.json")
    if args.action in ("up", "release", "rollback", "remove"):
        credential(args.token_file)
    if args.cloudflare_token_file is not None:
        os.environ["CLOUDFLARE_API_TOKEN"] = credential(args.cloudflare_token_file)
    lock = directory / ".staging.lock"
    with os.fdopen(os.open(lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), "r+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError("Another operation is using this staging directory") from error
        run(args, Staging(directory, create=args.action in ("up", "setup", "build")))


def run(args, site):
    if args.action in ("up", "release"):
        site.up(args.token_file, refresh=args.action == "release", bundle=args.bundle)
    elif args.action == "setup":
        site.setup(args)
    elif args.action == "build":
        if os.path.lexists(args.output):
            raise FileExistsError("Choose a new path for the built bundle")
        publish_file(args.output, site.build_bundle(args))
    elif args.action == "status":
        site.status()
    elif args.action == "rollback":
        site.rollback(args.token_file)
    elif args.action == "remove":
        site.remove(args.token_file, delete_data=args.delete_data)
    elif args.action == "deliver-proof":
        site.deliver_proof()
    elif args.action == "verify-admin":
        site.verify_admin()
    elif args.action == "backup-sqlite":
        site.backup_sqlite(args.output, args.archive_dir)
    else:
        if args.action == "verify":
            if args.archive_dir is not None:
                site.verify_backup_age(args.archive_dir, args.backup_max_age_hours)
            site.status()
            site.verify_admin()
        if args.action in ("verify", "verify-site"):
            site.verify_site()
        if args.action in ("verify", "verify-ops"):
            site.verify_ops(args.marker or secrets.token_hex(12))


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
