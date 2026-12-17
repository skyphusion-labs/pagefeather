"""Deploy and exercise a private Pagefeather site on hosted Azion."""

import argparse
import gzip
import json
from pathlib import Path
import re
import secrets

from probe import Lifecycle, poll, request
from site_checks import configure_source, run_site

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
        source, revision = configure_source(template, token, args.woo, mysql, relay_url, database_id)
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
