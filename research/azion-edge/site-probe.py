"""Deploy and exercise a private Pagefeather site on hosted Azion."""

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import secrets
import time
from urllib.error import URLError

from probe import Lifecycle, poll, request

DATABASES = "/workspace/sql/databases"


class Site(Lifecycle):
    def setup_environment(self, token):
        item = self.api("/environments", "POST", {
            "name": self.state["name"], "deployment_policy": "single_version",
        }, (201, 202))
        self.state["environment"] = item["id"]
        self.save()
        variable = self.api("/variables", "POST", {
            "key": "PF_SQL_TOKEN", "value": token, "secret": True,
            "scope": [{"resource_type": "environment", "resource_id": str(item["id"])}],
        }, (201, 202))
        self.state["environment_variable"] = variable["uuid"]
        self.save()
        self.wait_state("/variables/" + variable["uuid"], "version_state")
        return item

    def setup_sql(self, seed):
        item = self.api(DATABASES, "POST", {"name": self.state["name"]}, (202,))
        self.state["database"] = item["id"]
        self.save()
        path = DATABASES + "/" + str(item["id"])
        poll("fixture database creation", lambda: self.api(path).get("status") == "created")
        rows = self.api(path + "/query", "POST", {"statements": [
            "CREATE TABLE pf_snapshot (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, bytes BLOB NOT NULL)",
            "INSERT INTO pf_snapshot (id,revision,bytes) VALUES (1,0,X'" + gzip.compress(seed).hex() + "')",
        ]})
        if len(rows) != 2 or any("results" not in row or row.get("error") for row in rows):
            raise RuntimeError("SQLite fixture schema was refused")
        return item["id"]

    def cleanup(self):
        variable = self.state.get("environment_variable")
        if variable:
            path = "/variables/" + variable
            value = self.api(path, statuses=(200, 404))
            if "errors" not in value:
                if value["key"] != "PF_SQL_TOKEN" or value["scope"] != [
                    {"resource_type": "environment", "resource_id": str(self.state["environment"])},
                ]:
                    raise RuntimeError("Environment variable ownership did not match the ledger")
                self.api(path, "DELETE", statuses=(200, 202, 204, 404))
                poll("environment variable removal", lambda: "errors" in self.api(path, statuses=(200, 404)))
            del self.state["environment_variable"]
            self.save()
        super().cleanup()
        environment = self.state.get("environment")
        if environment:
            path = "/environments/" + str(environment)
            value = self.api(path, statuses=(200, 404))
            if "errors" not in value:
                if value["name"] != self.state["name"]:
                    raise RuntimeError("Fixture environment ownership did not match the ledger")
                self.api(path, "DELETE", statuses=(200, 202, 204, 404))
                poll("fixture environment removal", lambda: "errors" in self.api(path, statuses=(200, 404)))
            del self.state["environment"]
            self.save()
            print(json.dumps({"verified_removed": "environment"}), flush=True)
        database = self.state.get("database")
        if database:
            path = DATABASES + "/" + str(database)
            value = self.api(path, statuses=(200, 404))
            if "errors" not in value:
                if value["name"] != self.state["name"]:
                    raise RuntimeError("Fixture database ownership did not match the ledger")
                self.api(path, "DELETE", statuses=(200, 202, 204, 404))
                poll("fixture database removal", lambda: "errors" in self.api(path, statuses=(200, 404)))
            del self.state["database"]
            self.save()
            print(json.dumps({"verified_removed": "database"}), flush=True)


def run_site(domain, token, revision, woo, mysql_mode=False):
    root = "https://" + domain
    base_headers = {"x-probe-token": token}

    def send(path, method="GET", payload=None, headers=None):
        return request(root + path, method=method, timeout=90, headers={
            **base_headers, **(headers or {}),
            **({"content-type": "application/json"} if payload is not None else {}),
        }, payload=payload)

    def expect(label, path, method="GET", payload=None, headers=None, statuses=(200,)):
        if mysql_mode:
            time.sleep(1.5)  # The serialized local runner reconnects after each request.
        status, outgoing, raw = send(path, method, payload, headers)
        if status not in statuses or outgoing.get("x-pagefeather-probe") != revision:
            phase = None
            try:
                info = json.loads(raw)
                phase = " / ".join(str(info[k]) for k in ("phase", "code", "error") if k in info)
            except ValueError:
                if b"execution terminated" in raw.lower():
                    phase = "execution terminated"
            raise RuntimeError(f"{label} returned HTTP {status}, phase {phase}")
        print(json.dumps({"step": label, "status": status}), flush=True)
        return outgoing, raw

    def ready():
        try:
            status, headers, _ = send("/_proof/ready")
        except URLError:
            return False
        return status == 200 and headers.get("x-pagefeather-probe") == revision

    poll("site propagation", ready, seconds=720, interval=15)
    _, raw = expect("WordPress homepage", "/")
    if b"Pagefeather Azion fixture" not in raw:
        raise RuntimeError("The WordPress homepage did not contain the fixture title")
    _, raw = expect("WordPress publish", "/_proof/publish", "POST")
    post_id = int(json.loads(raw)["post"])
    _, raw = expect("WordPress durable post readback", f"/?rest_route=/wp/v2/posts/{post_id}")
    if b"Azion persistent WordPress probe" not in raw:
        raise RuntimeError("The published post was absent from a separate request")
    if not woo:
        return

    _, raw = expect("WooCommerce product fixture", "/_proof/woo")
    product = int(json.loads(raw)["id"])
    store = "/?rest_route=/wc/store/v1/"
    outgoing, raw = expect("WooCommerce cart token", store + "cart")
    cart = {"cart-token": outgoing["cart-token"]}
    expect("WooCommerce add item", store + "cart/add-item", "POST", {"id": product, "quantity": 1}, cart, (200, 201))
    _, raw = expect("WooCommerce cart readback", store + "cart", headers=cart)
    if json.loads(raw).get("items_count") != 1:
        raise RuntimeError("The cart lost the fixture product")
    address = {"first_name": "Edge", "last_name": "Probe", "address_1": "100 Example Street",
               "city": "Detroit", "state": "MI", "postcode": "48201", "country": "US"}
    body = {"billing_address": {**address, "email": "probe@example.com", "phone": "3135550137"},
            "shipping_address": address, "payment_method": "bacs", "payment_data": []}
    _, raw = expect("WooCommerce offline checkout", store + "checkout", "POST", body, cart, (200, 201))
    checkout = json.loads(raw)
    order = int(checkout["order_id"])
    if checkout.get("payment_result", {}).get("payment_status") != "success":
        raise RuntimeError("The checkout did not confirm payment")
    _, raw = expect("WooCommerce persistent order readback", f"/_proof/order/{order}")
    result = json.loads(raw)
    if int(result["id"]) != order or product not in result["products"] or result["payment_method"] != "bacs":
        raise RuntimeError("The persisted order differs from checkout")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("token_file", type=Path)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("site_bundle", type=Path)
    parser.add_argument("--sql-token-file", type=Path)
    parser.add_argument("--mysql-config", type=Path)
    parser.add_argument("--sqlite-relay", type=Path)
    parser.add_argument("--seed", type=Path)
    parser.add_argument("--woo", action="store_true")
    parser.add_argument("--cleanup-only", action="store_true")
    args = parser.parse_args()
    site = Site(args.token_file, args.ledger)
    if args.cleanup_only:
        site.cleanup()
        return
    if any(site.state.get(key) for key in ("ids", "database", "environment", "environment_variable")):
        raise RuntimeError("Recover the earlier fixture using --cleanup-only")
    if not args.mysql_config and (args.seed is None or (args.sql_token_file is None and args.sqlite_relay is None)):
        parser.error("SQLite needs --seed and either --sqlite-relay or --sql-token-file")
    template = args.site_bundle.read_text()
    relay_url = ""
    relay_headers = {}
    snapshot_seeded = False
    environment = None
    try:
        mysql = json.loads(args.mysql_config.read_text()) if args.mysql_config else None
        if mysql:
            if not re.fullmatch(r"[a-z][a-z0-9]{2,31}", mysql["database"]) or not re.fullmatch(
                r"wss://[a-z0-9.-]+\.workers\.dev/mysql", mysql["relayUrl"]
            ) or not re.fullmatch(r"[a-f0-9]{64}", mysql["relayToken"]):
                raise RuntimeError("Invalid MySQL fixture configuration")
            database_id = ""
            token = mysql["relayToken"]
        elif args.sqlite_relay:
            relay = json.loads(args.sqlite_relay.read_text())
            if not re.fullmatch(r"https://[a-z0-9.-]+\.workers\.dev", relay["url"]) or not re.fullmatch(
                r"[a-f0-9]{64}", relay["token"]
            ):
                raise RuntimeError("Invalid SQLite snapshot relay configuration")
            token = relay["token"]
            relay_url = relay["url"] + "/snapshot/" + secrets.token_hex(12)
            relay_headers = {"x-probe-token": token, "user-agent": "Pagefeather research/1.0"}
            database_id = ""
            status, _, _ = request(relay_url, method="PUT", payload=args.seed.read_bytes(),
                                   headers={**relay_headers, "if-match": "0"})
            if status != 204:
                raise RuntimeError(f"SQLite snapshot seed returned HTTP {status}")
            snapshot_seeded = True
        else:
            database_id = str(site.setup_sql(args.seed.read_bytes()))
            token = secrets.token_hex(32)
            environment = site.setup_environment(args.sql_token_file.read_text().strip())
        configured = template.replace("PROBE_MYSQL_DATABASE", mysql["database"] if mysql else "")
        configured = configured.replace("PROBE_MYSQL_RELAY", mysql["relayUrl"] if mysql else "")
        configured = configured.replace("PROBE_SQL_DATABASE", database_id).replace("PROBE_SQL_RELAY", relay_url).replace("PROBE_WOO_MODE", "1" if args.woo else "0")
        revision = hashlib.sha256(configured.encode()).hexdigest()[:16]
        digest = hashlib.sha256(token.encode()).hexdigest()
        source = configured.replace("PROBE_AUTH_DIGEST", digest).replace("PROBE_REVISION", revision)
        domain = site.deploy(source, environment)
        print(json.dumps({"revision": revision, "woo": args.woo}), flush=True)
        run_site(domain, token, revision, args.woo, bool(mysql))
    finally:
        try:
            site.cleanup()
        finally:
            if snapshot_seeded:
                status, _, _ = request(relay_url, method="DELETE", headers=relay_headers)
                if status != 204:
                    raise RuntimeError(f"SQLite snapshot deletion returned HTTP {status}")
                status, _, _ = request(relay_url, headers=relay_headers)
                if status != 404:
                    raise RuntimeError("SQLite snapshot remained after deletion")
                print(json.dumps({"verified_removed": "sqlite snapshot"}), flush=True)


if __name__ == "__main__":
    main()
