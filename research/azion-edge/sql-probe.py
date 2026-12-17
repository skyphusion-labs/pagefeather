"""Check SQLite transaction and read-after-write behavior in a disposable Azion database."""

import argparse
import json
from pathlib import Path
import secrets
import time

from probe import API, poll, request

DATABASES = "/workspace/sql/databases"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("token_file", type=Path)
    args = parser.parse_args()
    token = args.token_file.read_text().strip()
    headers = {"Authorization": "Token " + token, "Content-Type": "application/json"}
    name = "pagefeather-sql-" + secrets.token_hex(6)

    def api(path, method="GET", payload=None):
        status, _, body = request(API + path, method=method, headers=headers, payload=payload)
        response = json.loads(body) if body else {}
        return status, response

    status, data = api(DATABASES, "POST", {"name": name})
    if status != 202:
        print(json.dumps({"create_http": status, "errors": [
            {key: error.get(key) for key in ("code", "title")} for error in data.get("errors", [])
        ]}))
        raise SystemExit(1)
    path = DATABASES + "/" + str(data["data"]["id"])
    print(json.dumps({"database": data["data"]["id"]}), flush=True)

    def query(*statements):
        status, data = api(path + "/query", "POST", {"statements": statements})
        return {"http": status, "entries": [
            {"error": row["error"]} if row.get("error") else {"rows": row.get("results", {}).get("rows")}
            for row in data.get("data", [])
        ], "errors": [item.get("code") for item in data.get("errors", [])]}

    try:
        poll("SQL database ready", lambda: api(path)[1].get("data", {}).get("status") == "created")
        created = query("CREATE TABLE probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)")
        print(json.dumps({"create_table": created}), flush=True)
        inserted = query("INSERT INTO probe VALUES (1,'committed')", "SELECT * FROM probe ORDER BY id")
        print(json.dumps({"insert_and_read": inserted}), flush=True)
        for attempt in range(3):
            print(json.dumps({"separate_read": attempt + 1,
                              "result": query("SELECT * FROM probe ORDER BY id")}), flush=True)
            time.sleep(1)
        transaction = query("BEGIN IMMEDIATE", "INSERT INTO probe VALUES (2,'rolled-back')", "ROLLBACK")
        print(json.dumps({"rollback_batch": transaction}), flush=True)
        print(json.dumps({"after_rollback": query("SELECT * FROM probe ORDER BY id")}), flush=True)
        for label, statement in (
            ("begin", "BEGIN IMMEDIATE"), ("write", "INSERT INTO probe VALUES (3,'interactive')"),
            ("rollback", "ROLLBACK"), ("read", "SELECT * FROM probe ORDER BY id"),
            ("cas_seed", "CREATE TABLE snapshot (id INTEGER PRIMARY KEY, revision INTEGER);"),
            ("cas_initial", "INSERT INTO snapshot VALUES (1, 1)"),
            ("cas_success", "UPDATE snapshot SET revision=revision+1 WHERE id=1 AND revision=1 RETURNING revision"),
            ("cas_stale", "UPDATE snapshot SET revision=revision+1 WHERE id=1 AND revision=1 RETURNING revision"),
            ("cas_primary_read", "UPDATE snapshot SET revision=revision WHERE id=1 RETURNING revision"),
        ):
            print(json.dumps({"phase": label, "result": query(statement)}), flush=True)

    finally:
        status, data = api(path)
        if status != 404:
            if status != 200 or data["data"]["name"] != name:
                raise RuntimeError(f"Cannot verify ownership at {path}")
            status, _ = api(path, "DELETE")
            if status not in (200, 202, 204, 404):
                raise RuntimeError(f"SQL deletion returned HTTP {status} for {path}")
            poll("SQL database removal", lambda: api(path)[0] == 404)
        print(json.dumps({"verified_removed": "database"}), flush=True)


if __name__ == "__main__":
    main()
