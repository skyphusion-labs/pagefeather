"""Install and exercise a private Pagefeather SQLite site on hosted Azion."""

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import secrets
from urllib.error import URLError

from probe import Lifecycle, poll, request

DATABASES = "/workspace/sql/databases"


class Site(Lifecycle):
    def create(self, key, payload):
        item = super().create(key, payload)
        if key == "deployment":
            for name, value in self.variables.items():
                variable = self.api("/variables", "POST", {
                    "key": name, "value": value, "secret": name.endswith("TOKEN"),
                    "scope": [{"resource_type": "deployment", "resource_id": str(item["id"])}],
                }, (201, 202))
                self.state.setdefault("variables", {})[name] = variable["uuid"]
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
        for key, identifier in list(self.state.get("variables", {}).items()):
            path = "/variables/" + identifier
            value = self.api(path, statuses=(200, 404))
            if "errors" not in value:
                if value["key"] != key or value["scope"] != [
                    {"resource_type": "deployment", "resource_id": str(self.state["ids"]["deployment"])},
                ]:
                    raise RuntimeError("Deployment variable ownership did not match the ledger")
                self.api(path, "DELETE", statuses=(200, 202, 204, 404))
                poll("deployment variable removal", lambda: "errors" in self.api(path, statuses=(200, 404)))
            del self.state["variables"][key]
            self.save()
        super().cleanup()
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


def run_site(domain, token, revision, woo):
    root = "https://" + domain
    base_headers = {"x-probe-token": token}

    def send(path, method="GET", payload=None, headers=None):
        return request(root + path, method=method, headers={
            **base_headers, **(headers or {}),
            **({"content-type": "application/json"} if payload is not None else {}),
        }, payload=payload)

    def expect(label, path, method="GET", payload=None, headers=None, statuses=(200,)):
        status, outgoing, raw = send(path, method, payload, headers)
        if status not in statuses or outgoing.get("x-pagefeather-probe") != revision:
            phase = None
            try:
                info = json.loads(raw)
                phase = info.get("phase") or info.get("code")
            except ValueError:
                pass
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
    parser.add_argument("--seed", type=Path)
    parser.add_argument("--woo", action="store_true")
    parser.add_argument("--cleanup-only", action="store_true")
    args = parser.parse_args()
    site = Site(args.token_file, args.ledger)
    if args.cleanup_only:
        site.cleanup()
        return
    if site.state["ids"] or site.state.get("database") or site.state.get("variables"):
        raise RuntimeError("Recover the earlier fixture using --cleanup-only")
    if not args.mysql_config and (args.seed is None or args.sql_token_file is None):
        parser.error("SQLite needs --seed and --sql-token-file")
    template = args.site_bundle.read_text()
    revision = hashlib.sha256(template.encode()).hexdigest()[:16]
    token = secrets.token_hex(32)
    digest = hashlib.sha256(token.encode()).hexdigest()
    source = template.replace("PROBE_AUTH_DIGEST", digest).replace("PROBE_REVISION", revision)
    try:
        if args.mysql_config:
            mysql = json.loads(args.mysql_config.read_text())
            site.variables = {"PF_MYSQL_DATABASE": mysql["database"],
                              "PF_MYSQL_RELAY_URL": mysql["relayUrl"],
                              "PF_MYSQL_RELAY_TOKEN": mysql["relayToken"]}
        else:
            database_id = site.setup_sql(args.seed.read_bytes())
            site.variables = {"PF_SQL_ID": str(database_id), "PF_SQL_TOKEN": args.sql_token_file.read_text().strip()}
        site.variables["PF_WOO"] = "1" if args.woo else "0"
        domain = site.deploy(source)
        print(json.dumps({"revision": revision, "woo": args.woo}), flush=True)
        run_site(domain, token, revision, args.woo)
    finally:
        site.cleanup()


if __name__ == "__main__":
    main()
