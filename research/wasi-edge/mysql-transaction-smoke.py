#!/usr/bin/env python3
"""Check the FastEdge MySQL transaction against a disposable WordPress fixture."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from importlib import import_module
import json
import secrets
import subprocess
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request


deployment_check = import_module("terraform-check")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tf-dir", type=Path, required=True)
    parser.add_argument("--artifact", type=Path, required=True)
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--probe-file", type=Path, required=True)
    parser.add_argument("--build", required=True)
    parser.add_argument("--check-homepage", action="store_true")
    parser.add_argument("--aurora-data-api", action="store_true",
                        help="Read independently through the Data API using the connection JSON")
    parser.add_argument("connection", type=Path, help="MySQL client defaults file or Data API connection JSON")
    parser.add_argument("post_id", type=int)
    parser.add_argument("meta_id", type=int)
    args = parser.parse_args()
    if args.post_id < 1 or args.meta_id < 1:
        parser.error("Use positive fixture row IDs")
    secret = args.probe_file.read_text().strip()
    if len(secret) != 64 or any(char not in "0123456789abcdef" for char in secret):
        parser.error("Use a file containing one lowercase hexadecimal probe key")
    live = deployment_check.live
    origin, deployment = deployment_check.read_live_deployment(
        args.tf_dir, args.artifact, live.FastEdge(args.token_file),
    )
    print(json.dumps({"deployment": deployment}), flush=True)
    path = origin + "/wordpress/mysql/transaction"

    if args.aurora_data_api:
        import boto3

        settings = json.loads(args.connection.read_text())
        if set(settings) != {"region", "resourceArn", "secretArn", "database"}:
            parser.error("Supply a Data API region, cluster ARN, secret ARN and database")
        region = settings.pop("region")
        data_api = boto3.client("rds-data", region_name=region)

        def query(sql):
            reply = data_api.execute_statement(sql=sql, **settings)
            return ["\t".join(str(next(iter(field.values()))) for field in record)
                    for record in reply["records"]]
    else:
        def query(sql):
            output = subprocess.check_output(
                ["mysql", f"--defaults-extra-file={args.connection.resolve()}",
                 "--batch", "--skip-column-names", "--connect-timeout=6", "-e", sql],
                text=True,
            )
            return output.rstrip("\n").splitlines()

    def readback():
        rows = query(
            "SELECT HEX(p.post_title), m.meta_value FROM wp_posts p JOIN wp_postmeta m "
            f"ON m.post_id=p.ID WHERE p.ID={args.post_id} AND m.meta_id={args.meta_id} "
            "AND m.meta_key='_pf_wasi_revision'",
        )
        if len(rows) != 1:
            raise RuntimeError("The independent MySQL fixture read did not find one row")
        title, revision = rows[0].split("\t")
        return bytes.fromhex(title).decode(), revision

    def request(body, authorized=True, method="POST"):
        headers = {"Content-Type": "application/json"}
        if authorized:
            headers["X-Pagefeather-Probe"] = secret
        data = json.dumps(body).encode() if method == "POST" else None
        request = Request(path, data=data, headers=headers, method=method)
        start = time.monotonic()
        try:
            response = live.HTTP.open(request, timeout=15)
        except HTTPError as error:
            response = error
        with response:
            status = response.status
            cache = response.headers.get("Cache-Control", "")
            age = response.headers.get("Age", "0")
            build = response.headers.get("X-Pagefeather-Build")
            internal_status = response.headers.get("X-CDN-Internal-Status")
            payload = response.read(8192)
        return status, cache, age, build, payload, round((time.monotonic() - start) * 1000), internal_status

    def check(case, reply, expected_status, outcome=None, revision=None):
        status, cache, age, build, payload, wall_ms, internal_status = reply
        print(json.dumps({"case": case, "status": status, "wall_ms": wall_ms,
                          "cache_control": cache or None, "build_matches": build == args.build,
                          "internal_status": internal_status}), flush=True)
        # FastEdge can omit Cache-Control on error replies. Check the same POST twice below.
        cache_ok = "no-store" in cache or (status >= 400 and not cache)
        if status != expected_status or not cache_ok or age != "0" or build != args.build:
            raise RuntimeError(f"{case} returned HTTP {status} or failed the cache or build check")
        if outcome:
            result = json.loads(payload)
            if result.get("outcome") != outcome:
                raise RuntimeError(f"{case} returned an unexpected transaction outcome")
            if revision is not None and result.get("revision") != revision:
                raise RuntimeError(f"{case} acknowledged the wrong revision")

    engines = query("SELECT ENGINE FROM information_schema.tables "
                    "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('wp_posts','wp_postmeta')")
    if engines != ["InnoDB", "InnoDB"]:
        raise RuntimeError("The WordPress fixture requires two InnoDB tables")
    original = readback()
    revision = secrets.token_hex(16)
    update = {"postId": args.post_id, "metaId": args.meta_id, "expected": original[1],
              "revision": revision, "title": f"FastEdge's café {revision[:8]}"}
    check("read_method", request(update, method="GET"), 404)
    check("unauthorized", request(update, authorized=False), 404)
    check("invalid", request({**update, "postId": -1}), 400, "invalid")
    if readback() != original:
        raise RuntimeError("A rejected request changed the fixture")
    try:
        check("commit", request(update), 200, "committed", revision)
        if readback() != (update["title"], update["revision"]):
            raise RuntimeError("The independent MySQL read missed the committed changes")
        check("identical_request", request(update), 409, "conflict")
        stale = {**update, "revision": secrets.token_hex(16), "title": "Must roll back"}
        check("stale", request(stale), 409, "conflict")
        if readback() != (update["title"], update["revision"]):
            raise RuntimeError("The stale transaction changed the fixture")
    except Exception:
        print(json.dumps({"independent_state": "committed" if readback() ==
                          (update["title"], update["revision"]) else "other"}), flush=True)
        raise
    print(json.dumps({"independent_commit_and_rollback": True}), flush=True)

    racers = []
    for _ in range(2):
        candidate = secrets.token_hex(16)
        racers.append({**update, "expected": revision, "revision": candidate,
                       "title": f"FastEdge race {candidate[:8]}"})
    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = list(pool.map(request, racers))
    ordered = sorted(zip(replies, racers), key=lambda pair: pair[0][0])
    (winner_reply, winner), (loser_reply, _) = ordered
    check("competing_commit", winner_reply, 200, "committed", winner["revision"])
    check("competing_conflict", loser_reply, 409, "conflict")
    if readback() != (winner["title"], winner["revision"]):
        raise RuntimeError("The independent MySQL read missed the competing write winner")
    print(json.dumps({"independent_competing_write": True}), flush=True)

    if args.check_homepage:
        homepage_passes = 0
        for attempt in range(1, 6):
            homepage, body = deployment_check.request(origin, "/wordpress/mysql/site", probe=secret)
            passed = (homepage["status"] == 200 and homepage["no_store"]
                      and homepage["build"] == args.build and winner["revision"][:8].encode() in body
                      and body.rstrip().endswith(b"</html>"))
            print(json.dumps({"homepage_attempt": attempt, "passed": passed, **homepage}), flush=True)
            homepage_passes += passed
        if homepage_passes != 5:
            raise RuntimeError(f"WordPress homepage passed {homepage_passes} of 5 requests")


if __name__ == "__main__":
    main()
