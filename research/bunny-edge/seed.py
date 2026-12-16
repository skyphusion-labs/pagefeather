"""Import a synthetic Pagefeather SQLite fixture into an empty Bunny Database."""
import argparse
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
from urllib import parse, request


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("site_origin")
    parser.add_argument("database_url")
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--hostname")
    args = parser.parse_args()
    database = parse.urlsplit(args.database_url)
    site = parse.urlsplit(args.site_origin)
    if (database.scheme not in ("libsql", "https") or not database.hostname
            or not re.fullmatch(r"[a-z0-9-]+\.lite\.bunnydb\.net", database.hostname) or database.port is not None
            or database.username or database.password or database.query or database.fragment
            or database.path not in ("", "/", "/v2/pipeline")):
        parser.error("Use the disposable Bunny Database URL")
    if (site.scheme != "https" or not site.hostname or not (site.hostname == args.hostname and re.fullmatch(r"[a-z0-9.-]+", site.hostname)
                    or not args.hostname and re.fullmatch(r"[a-z0-9-]+\.bunny\.run", site.hostname))
            or site.username or site.password or site.port or site.query or site.fragment or site.path not in ("", "/")):
        parser.error("Use the disposable script's HTTPS bunny.run origin")
    endpoint = f"https://{database.hostname}/v2/pipeline"
    headers = {
        "Authorization": "Bearer " + args.token_file.read_text().strip(),
        "Content-Type": "application/json",
    }
    client = request.build_opener(NoRedirect())
    baton = None

    def pipeline(statements=(), close=False):
        nonlocal baton
        requests = [{"type": "execute", "stmt": {"sql": sql}} for sql in statements]
        if close:
            requests.append({"type": "close"})
        payload = json.dumps({"baton": baton, "requests": requests}).encode()
        with client.open(request.Request(endpoint, data=payload, headers=headers), timeout=30) as response:
            result = json.load(response)
        baton = result.get("baton")
        replies = result["results"]
        if len(replies) != len(requests) or any(reply["type"] != "ok" for reply in replies):
            raise RuntimeError("Bunny rejected the fixture pipeline")
        return replies

    uri = args.fixture.resolve(strict=True).as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as local:
        statements = list(local.iterdump())
    if statements[0] != "BEGIN TRANSACTION;" or statements[-1] != "COMMIT;":
        raise RuntimeError("Unexpected SQLite dump transaction")
    statements = statements[1:-1]
    origin = f"https://{site.hostname}"
    try:
        probe = pipeline(["BEGIN IMMEDIATE", "SELECT count(*) FROM sqlite_schema WHERE substr(name, 1, 7) != 'sqlite_'"])
        if probe[1]["response"]["result"]["rows"][0][0]["value"] != "0":
            raise RuntimeError("The target database is not empty")
        for offset in range(0, len(statements), 24):
            pipeline(statements[offset:offset + 24])
        pipeline(
            [f"UPDATE wp_options SET option_value = '{origin}' WHERE option_name IN ('siteurl', 'home')", "COMMIT"],
            close=True,
        )
    finally:
        if baton:
            pipeline(["ROLLBACK"], close=True)
    probe = pipeline(["SELECT count(*) FROM wp_posts"], close=True)
    if int(probe[0]["response"]["result"]["rows"][0][0]["value"]) < 1:
        raise RuntimeError("The fixture has no WordPress posts")
    print(f"Imported and verified {len(statements)} fixture statements")


if __name__ == "__main__":
    main()
