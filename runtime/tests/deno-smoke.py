"""Exercise the local Deno entry point against the prepared WordPress build."""
import argparse
import base64
import contextlib
import http.client
import http.cookiejar
import json
import os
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
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6XbENkAAAAASUVORK5CYII="
)


@contextlib.contextmanager
def serving(command, data, port, origin, backend):
    process = subprocess.Popen([*command, "serve", data, str(port), *backend], cwd=RUNTIME)
    try:
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError(f"Deno server exited with status {process.returncode}")
            try:
                with request.urlopen(origin + "/wp-login.php", timeout=1):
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
def http_sql_fixture(data):
    process = subprocess.Popen(
        [
            sys.executable, "-I", Path(__file__).with_name("deno-hrana-fixture.py"),
            Path(data) / "http.sqlite",
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        port = int(process.stdout.readline())
        yield f"127.0.0.1:{port}"
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=10)
        process.stdout.close()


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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--http-sql", action="store_true")
    args = parser.parse_args()
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    password = secrets.token_hex(24)
    with contextlib.ExitStack() as stack:
        data = str(Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="pagefeather-deno-test-"))).resolve())
        sql_address = stack.enter_context(http_sql_fixture(data)) if args.http_sql else None
        backend = [f"http://{sql_address}/v2/pipeline"] if sql_address else []
        server_address = f"127.0.0.1:{port}"
        network = f"--allow-net={server_address},{sql_address}" if sql_address else f"--allow-net={server_address}"
        command = [
            DENO, "run", "--no-prompt", "--node-modules-dir=manual",
            f"--allow-read=.,{data}", f"--allow-write={data}",
        ]
        serve_command = [
            *command, "--allow-env=NODE_ENV", network, "deno/serve.mjs",
        ]
        install_command = [
            *command, "--allow-env=NODE_ENV,PAGEFEATHER_ADMIN_PASSWORD,PAGEFEATHER_ADMIN_EMAIL,PAGEFEATHER_SITE_TITLE",
            *([f"--allow-net={sql_address}"] if sql_address else []), "deno/serve.mjs", "install",
        ]
        install_env = {**os.environ, "PAGEFEATHER_ADMIN_PASSWORD": password}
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
        with serving(serve_command, data, port, origin, backend):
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

        with serving(serve_command, data, port, origin, backend):
            with client.open(origin + f"/wp-json/wp/v2/posts/{post['id']}", timeout=10) as response:
                assert json.load(response)["title"]["rendered"] == title
                if sql_address:
                    print(f"Cold post read: {response.headers['x-pagefeather-sql-requests']} SQL HTTP requests", flush=True)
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


if __name__ == "__main__":
    main()
