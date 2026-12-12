"""Exercise the local Deno entry point against the prepared WordPress build."""
import base64
import contextlib
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
from urllib import error, parse, request

RUNTIME = Path(__file__).resolve().parents[1]
DENO = os.environ.get("DENO", "deno")
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6XbENkAAAAASUVORK5CYII="
)


@contextlib.contextmanager
def serving(command, data, port, origin):
    process = subprocess.Popen([*command, "serve", data, str(port)], cwd=RUNTIME)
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


def main():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    password = secrets.token_hex(24)
    with tempfile.TemporaryDirectory(prefix="pagefeather-deno-test-") as data:
        command = [
            DENO, "run", "--node-modules-dir=manual", "--allow-read",
            f"--allow-write={data}", "--allow-env", f"--allow-net=127.0.0.1:{port}", "deno/serve.mjs",
        ]
        subprocess.run(
            [*command, "install", data, str(port)], check=True, cwd=RUNTIME,
            env={**os.environ, "PAGEFEATHER_ADMIN_PASSWORD": password},
        )

        cookies = http.cookiejar.CookieJar()
        client = request.build_opener(request.HTTPCookieProcessor(cookies))
        title = "Published through Deno"
        with serving(command, data, port, origin):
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
            try:
                client.open(origin + "/wp-admin/install.php", timeout=10)
            except error.HTTPError as rejected:
                assert rejected.code == 403
            else:
                raise AssertionError("The HTTP installer must be refused")
            print("Installed, logged in, published a post, uploaded an image, and served a core asset", flush=True)

        with serving(command, data, port, origin):
            with client.open(origin + f"/wp-json/wp/v2/posts/{post['id']}", timeout=10) as response:
                assert json.load(response)["title"]["rendered"] == title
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
