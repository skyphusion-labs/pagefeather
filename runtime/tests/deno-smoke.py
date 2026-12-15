"""Exercise the local Deno entry point against the prepared WordPress build."""
import argparse
import base64
from collections import Counter
import contextlib
import http.client
import http.cookiejar
import json
import os
import re
from pathlib import Path
import secrets
import socket
import stat
import subprocess
import sys
import tempfile
import time
from urllib import error, parse, request

RUNTIME = Path(__file__).resolve().parents[1]
DENO = os.environ.get("DENO", "deno")
SQL_TOKEN_ENV = "PAGEFEATHER_DENO_SQL_TOKEN"
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6XbENkAAAAASUVORK5CYII="
)


@contextlib.contextmanager
def serving(command, data, port, backend, env):
    process = subprocess.Popen([*command, "serve", data, str(port), *backend], cwd=RUNTIME, env=env)
    try:
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError(f"Deno server exited with status {process.returncode}")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=1):
                    break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("Deno server did not respond")
        yield
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=10)


@contextlib.contextmanager
def http_sql_fixture(data, profile, env):
    process = subprocess.Popen(
        [
            sys.executable, "-I", Path(__file__).with_name("deno-hrana-fixture.py"),
            Path(data) / "http.sqlite", *([profile] if profile else []),
        ],
        stdout=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        port = int(process.stdout.readline())
        for headers, status in [
            ({"Host": "example.invalid", "Authorization": f"Bearer {env[SQL_TOKEN_ENV]}"}, 421),
            ({}, 401),
        ]:
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                connection.request("POST", "/v2/pipeline", b"{}", headers)
                with connection.getresponse() as response:
                    assert response.status == status
            finally:
                connection.close()
        yield f"127.0.0.1:{port}"
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=10)
        process.stdout.close()


def summarize_sql(label, profile, count, prefetch_driver_version=None):
    # Requests are sequential in this fixture. The response header includes the
    # closing pipeline, so the last count records belong to this response.
    all_calls = [json.loads(line) for line in profile.read_text().splitlines()]
    calls = all_calls[-count:]
    assert len(calls) == count and calls[-1][-1]["shape"] == "CLOSE"
    if prefetch_driver_version is not None:
        pragma = "PRAGMA foreign_keys = ON"
        version = "SELECT value FROM `_wp_sqlite_global_variables` WHERE name = ?"
        startup = [[entry["shape"] for entry in call] for call in calls]
        expected = [[pragma, version]] if prefetch_driver_version else [[pragma], [version]]
        assert startup[:len(expected)] == expected, f"{label}: unexpected driver initialization pipelines"
        assert sum(call.count(version) for call in startup) == 1, f"{label}: repeated driver version lookup"
    kinds = Counter()
    families = Counter()
    shapes = Counter()
    exact_reads = set()
    repeats = Counter()
    for call in calls:
        for entry in call:
            shape = entry["shape"]
            operation = shape.split(maxsplit=1)[0].upper()
            kinds[operation] += 1
            names = re.findall(r"(?:FROM|JOIN|INTO|UPDATE)\s+[`\"]*([a-z_][a-z_0-9]*)", shape, re.I)
            families[(operation, names[0] if names else "-")] += 1
            shapes[shape] += 1
            if operation == "SELECT":
                if entry["identity"] in exact_reads:
                    repeats[shape] += 1
                exact_reads.add(entry["identity"])
            else:
                exact_reads.clear()
    print(f"SQL profile for {label}: {count} HTTP calls, {dict(kinds)}")
    sql_mode = "SELECT ? AS `@@SESSION.sql_mode`"
    print(f"  SQL mode projections sent to SQLite: {shapes[sql_mode]}")
    print("  Calls by operation and first table:", ", ".join(
        f"{operation} {table}={n}" for (operation, table), n in families.most_common()
    ))
    for shape, n in shapes.most_common(10):
        print(f"  {n:2} × {shape[:220]}")
    names = [entry["option_name"] for call in calls for entry in call if "option_name" in entry]
    if names:
        print("  Individual option lookups in order:", ", ".join(names))
    schema_tables = Counter(entry["schema_table"] for call in calls for entry in call if "schema_table" in entry)
    if schema_tables:
        print("  Schema lookups by target table:", ", ".join(f"{table}={n}" for table, n in schema_tables.most_common()))
    print(f"  Exact reads repeated with no intervening write: {sum(repeats.values())}")
    for shape, n in repeats.most_common():
        print(f"  {n:2} × {shape[:220]}")

    # Replay the fixture trace to estimate hit counts only. A real cross-request
    # cache would need a database-side version check with all relevant writers.
    schema = set()
    options = set()
    warm_hits = Counter()
    for index, entries in enumerate(all_calls):
        for entry in entries:
            shape = entry["shape"].upper()
            operation = shape.split(maxsplit=1)[0]
            metadata = "_WP_SQLITE_MYSQL_INFORMATION_SCHEMA_" in shape
            option_read = bool(re.search(r" FROM [`\"]?WP_OPTIONS\b", shape))
            option_write = bool(re.match(r"(?:INSERT(?: OR [A-Z]+)? INTO|REPLACE INTO|UPDATE|DELETE FROM) [`\"]?WP_OPTIONS\b", shape))
            if operation in {"CREATE", "ALTER", "DROP", "RENAME"}:
                schema.clear()
                options.clear()
            elif operation in {"INSERT", "UPDATE", "DELETE", "REPLACE"}:
                if metadata:
                    schema.clear()
                if option_write:
                    options.clear()
            if operation == "SELECT" and (metadata or option_read):
                cached = schema if metadata else options
                identity = entry["identity"]
                if identity in cached and index >= len(all_calls) - count:
                    warm_hits["schema" if metadata else "options"] += 1
                cached.add(identity)
    print("  Modeled warm cache hits (before validation or coordination cost): "
          f'{warm_hits["schema"]} schema, {warm_hits["options"]} options')


def check_body_limits(port, origin):
    limit = 2 * 1024 * 1024
    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as connection:
        connection.request("POST", "/wp-login.php", headers={"Content-Length": str(limit + 1)})
        with connection.getresponse() as response:
            assert response.status == 413

    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as connection:
        chunk = bytes(64 * 1024)
        connection.request("POST", "/wp-login.php", body=iter([chunk] * 32 + [b"x"]), encode_chunked=True)
        with connection.getresponse() as response:
            assert response.status == 413

    # An unfinished POST leaves PHP available for another request.
    with socket.create_connection(("127.0.0.1", port), timeout=5) as unfinished:
        unfinished.sendall(
            f"POST /wp-login.php HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 10\r\n\r\nx".encode()
        )
        with request.urlopen(origin + "/wp-login.php", timeout=5) as response:
            assert response.status == 200


def check_rest_terms(client, origin, post_id, profile):
    with client.open(origin + "/wp-admin/admin-ajax.php?action=rest-nonce", timeout=10) as response:
        nonce = response.read().decode()
    headers = {"Content-Type": "application/json", "X-WP-Nonce": nonce}
    terms = {}
    for taxonomy in ("categories", "tags"):
        ids = []
        for name in ("Zebra smoke term", "Alpha smoke term"):
            create = request.Request(
                f"{origin}/wp-json/wp/v2/{taxonomy}", data=json.dumps({"name": name}).encode(), headers=headers,
            )
            with client.open(create, timeout=10) as response:
                assert response.status == 201
                ids.append(json.load(response)["id"])
        terms[taxonomy] = list(reversed(ids))

    url = f"{origin}/wp-json/wp/v2/posts/{post_id}"
    assignments = {name: list(reversed(ids)) for name, ids in terms.items()}
    update = request.Request(url, data=json.dumps(assignments).encode(), headers=headers)
    with client.open(update, timeout=10) as response:
        payload = json.load(response)
        assert all(payload[name] == ids for name, ids in terms.items())
        summarize_sql("REST taxonomy update", profile, int(response.headers["x-pagefeather-sql-requests"]))
    with client.open(url + "?_fields=categories,tags", timeout=10) as response:
        assert json.load(response) == terms
        summarize_sql("REST taxonomy read", profile, int(response.headers["x-pagefeather-sql-requests"]))

    clear = request.Request(url, data=b'{"tags":[]}', headers=headers)
    with client.open(clear, timeout=10) as response:
        payload = json.load(response)
        assert payload["tags"] == [] and payload["categories"] == terms["categories"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--http-sql", action="store_true")
    parser.add_argument("--local-sql-mode", action="store_true")
    parser.add_argument("--profile-sql", action="store_true")
    parser.add_argument("--no-option-prime", action="store_true")
    parser.add_argument("--no-schema-prefetch", action="store_true")
    parser.add_argument("--prime-rest-terms", action="store_true")
    parser.add_argument("--prefetch-driver-version", action="store_true")
    args = parser.parse_args()
    if (args.profile_sql or args.no_option_prime or args.no_schema_prefetch or args.prefetch_driver_version) and not args.http_sql:
        parser.error("Profiling and SQL optimization switches require --http-sql")
    if args.prime_rest_terms and not args.profile_sql:
        parser.error("--prime-rest-terms requires --http-sql --profile-sql")
    if args.prefetch_driver_version and not args.profile_sql:
        parser.error("--prefetch-driver-version requires --profile-sql to verify the batch")
    if args.local_sql_mode and not args.http_sql:
        parser.error("--local-sql-mode requires --http-sql")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    password = secrets.token_hex(24)
    with contextlib.ExitStack() as stack:
        data = str(Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="pagefeather-deno-test-"))).resolve())
        profile = Path(data) / "sql-profile.jsonl" if args.profile_sql else None
        serve_env = os.environ.copy()
        sql_address = None
        if args.http_sql:
            serve_env[SQL_TOKEN_ENV] = secrets.token_hex(32)
            sql_address = stack.enter_context(http_sql_fixture(data, profile, serve_env))
        backend = [f"http://{sql_address}/v2/pipeline"] if sql_address else []
        if args.local_sql_mode:
            backend.append("--local-sql-mode")
        if args.no_option_prime:
            backend.append("--no-option-prime")
        if args.no_schema_prefetch:
            backend.append("--no-schema-prefetch")
        if args.prime_rest_terms:
            backend.append("--prime-rest-terms")
        if args.prefetch_driver_version:
            backend.append("--prefetch-driver-version")
        server_address = f"127.0.0.1:{port}"
        network = f"--allow-net={server_address},{sql_address}" if sql_address else f"--allow-net={server_address}"
        command = [
            DENO, "run", "--no-prompt", "--node-modules-dir=manual",
            f"--allow-read=.,{data}", f"--allow-write={data}",
        ]
        env_access = "--allow-env=NODE_ENV"
        if sql_address:
            env_access += f",{SQL_TOKEN_ENV}"
        serve_command = [*command, env_access, network, "deno/serve.mjs"]
        install_command = [
            *command, env_access + ",PAGEFEATHER_ADMIN_PASSWORD,PAGEFEATHER_ADMIN_EMAIL,PAGEFEATHER_SITE_TITLE",
            *([f"--allow-net={sql_address}"] if sql_address else []), "deno/serve.mjs", "install",
        ]
        install_env = {**serve_env, "PAGEFEATHER_ADMIN_PASSWORD": password}
        public_data = Path(data) / "public"
        public_data.mkdir()
        public_data.chmod(0o755)
        rejected = subprocess.run(
            [*install_command, str(public_data), str(port), *backend], cwd=RUNTIME, env=install_env,
            capture_output=True, text=True,
        )
        assert rejected.returncode != 0 and "site data directory" in rejected.stderr
        assert not (public_data / "wordpress.sqlite").exists()

        subprocess.run([*install_command, data, str(port), *backend], check=True, cwd=RUNTIME, env=install_env)
        assert stat.S_IMODE((Path(data) / "wordpress.sqlite").stat().st_mode) == 0o600

        cookies = http.cookiejar.CookieJar()
        client = request.build_opener(request.HTTPCookieProcessor(cookies))
        title = "Published through Deno"
        with serving(serve_command, data, port, backend, serve_env):
            check_body_limits(port, origin)
            with client.open(origin + "/wp-login.php", timeout=10):
                pass
            form = parse.urlencode({
                "log": "admin", "pwd": password, "testcookie": "1",
                "redirect_to": origin + "/wp-admin/",
            }).encode()
            with client.open(origin + "/wp-login.php", data=form, timeout=10) as response:
                assert parse.urlsplit(response.url).path == "/wp-admin/"
                assert any(cookie.name.startswith("wordpress_logged_in_") for cookie in cookies)
            with client.open(origin + "/wp-admin/admin-ajax.php?action=rest-nonce", timeout=10) as response:
                nonce = response.read().decode()
                assert len(nonce) == 10

            publish = request.Request(
                origin + "/wp-json/wp/v2/posts",
                data=json.dumps({"title": title, "status": "publish"}).encode(),
                headers={"Content-Type": "application/json", "X-WP-Nonce": nonce},
            )
            with client.open(publish, timeout=10) as response:
                assert response.status == 201
                post = json.load(response)
                assert post["status"] == "publish"
                if sql_address:
                    sql_calls = int(response.headers["x-pagefeather-sql-requests"])
                    assert sql_calls > 0
                    print(f"Post publish: {sql_calls} SQL HTTP requests", flush=True)
                    if profile:
                        summarize_sql("post publish", profile, sql_calls, args.prefetch_driver_version)
            if profile:
                for index in range(2, 4):
                    subsequent = request.Request(
                        origin + "/wp-json/wp/v2/posts",
                        data=json.dumps({"title": f"{title} {index}", "status": "publish"}).encode(),
                        headers={"Content-Type": "application/json", "X-WP-Nonce": nonce},
                    )
                    with client.open(subsequent, timeout=10) as response:
                        assert response.status == 201
                        response.read()
                        sql_calls = int(response.headers["x-pagefeather-sql-requests"])
                        summarize_sql(f"post publish {index}", profile, sql_calls, args.prefetch_driver_version)
            upload = request.Request(
                origin + "/wp-json/wp/v2/media",
                data=PNG,
                headers={
                    "Content-Type": "image/png",
                    "Content-Disposition": 'attachment; filename="deno-smoke.png"',
                    "X-WP-Nonce": nonce,
                },
            )
            with client.open(upload, timeout=10) as response:
                assert response.status == 201
                attachment = json.load(response)
                if profile:
                    sql_calls = int(response.headers["x-pagefeather-sql-requests"])
                    summarize_sql("image upload", profile, sql_calls, args.prefetch_driver_version)

            with client.open(origin + "/wp-includes/js/jquery/jquery.min.js", timeout=10) as response:
                assert "javascript" in response.headers["Content-Type"]
                assert response.headers["X-Content-Type-Options"] == "nosniff"
                assert response.headers["x-pagefeather-sql-requests"] is None
            try:
                client.open(origin + "/wp-admin/install.php", timeout=10)
            except error.HTTPError as rejected:
                assert rejected.code == 403
            else:
                raise AssertionError("The HTTP installer must be refused")
            print("Installed, logged in, published a post, uploaded an image, and served a core asset", flush=True)

        with serving(serve_command, data, port, backend, serve_env):
            with client.open(origin + f"/wp-json/wp/v2/posts/{post['id']}", timeout=10) as response:
                assert json.load(response)["title"]["rendered"] == title
                if sql_address:
                    sql_calls = int(response.headers["x-pagefeather-sql-requests"])
                    print(f"Cold post read: {sql_calls} SQL HTTP requests", flush=True)
                    if profile:
                        summarize_sql("cold post read", profile, sql_calls, args.prefetch_driver_version)
            with client.open(origin + "/wp-admin/", timeout=10) as response:
                assert parse.urlsplit(response.url).path == "/wp-admin/"
            with client.open(attachment["source_url"], timeout=10) as response:
                assert response.headers["Content-Type"] == "image/png"
                assert response.read() == PNG
                etag = response.headers["ETag"]
            partial = request.Request(attachment["source_url"], headers={"Range": "bytes=0-7"})
            with client.open(partial, timeout=10) as response:
                assert response.status == 206
                assert response.headers["Content-Range"] == f"bytes 0-7/{len(PNG)}"
                assert response.read() == PNG[:8]
            cached = request.Request(attachment["source_url"], headers={"If-None-Match": etag})
            try:
                client.open(cached, timeout=10)
            except error.HTTPError as rejected:
                assert rejected.code == 304
            else:
                raise AssertionError("A matching media ETag must return 304")
            print("Post, login session, and original image survived restart", flush=True)
            if profile:
                check_rest_terms(client, origin, post["id"], profile)


if __name__ == "__main__":
    main()
