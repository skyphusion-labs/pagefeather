"""Exercise a disposable Pagefeather WordPress site on Bunny Edge Scripting."""
import argparse
from contextlib import closing
import http.cookiejar
import json
from pathlib import Path
import re
import time
from urllib import error, parse, request


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--password-file", type=Path, required=True)
    args = parser.parse_args()
    url = parse.urlsplit(args.origin)
    if (
        url.scheme != "https" or not re.fullmatch(r"[a-z0-9-]+\.bunny\.run", url.hostname or "")
        or url.username or url.password or url.port or url.path not in ("", "/") or url.query or url.fragment
    ):
        parser.error("Use the disposable script's HTTPS bunny.run origin")
    origin = args.origin.rstrip("/")
    token = args.token_file.read_text().strip()
    password = args.password_file.read_text().strip()
    if not token or not password:
        parser.error("The credential files must be nonempty")
    cookies = http.cookiejar.CookieJar()
    client = request.build_opener(NoRedirect(), request.HTTPCookieProcessor(cookies))
    sample = str(time.time_ns())

    def hit(label, path, data=None, headers=None, expected=200):
        outgoing = {"X-Pagefeather-Probe": token, "Cache-Control": "no-cache", **(headers or {})}
        req = request.Request(origin + path, data=data, headers=outgoing)
        started = time.monotonic()
        try:
            response = client.open(req, timeout=55)
        except error.HTTPError as failure:
            response = failure
        with closing(response):
            if response.code != expected:
                raise RuntimeError(f"{label}: HTTP {response.code}, expected {expected}")
            sql = int(response.headers["x-pagefeather-sql-requests"])
            assets = int(response.headers["x-pagefeather-asset-requests"])
            wasm = int(response.headers["x-pagefeather-wasm-bytes"])
            cold = int(response.headers["x-pagefeather-probe-cold"])
            boot = int(response.headers["x-pagefeather-boot-ms"])
            body = response.read()
        elapsed = round(1000 * (time.monotonic() - started))
        print(
            f"{label}: HTTP {expected}, {sql} SQL + {assets} asset calls, "
            f"cold={cold}, boot={boot} ms, {wasm / (1024**2):.1f} MiB Wasm, {elapsed} ms wall",
            flush=True,
        )
        if sql + assets > 50:
            raise RuntimeError(f"{label}: exceeded Bunny's 50-subrequest limit")
        return body

    assert b"Hello world!" in hit("home", "/?probe=" + sample)
    posts = json.loads(hit("REST collection", "/?rest_route=/wp/v2/posts&probe=" + sample))
    assert any(post["title"]["rendered"] == "Hello world!" for post in posts)
    hit("login form", "/wp-login.php?probe=" + sample)
    form = parse.urlencode(
        {"log": "admin", "pwd": password, "testcookie": "1", "redirect_to": origin + "/wp-admin/"}
    ).encode()
    hit("login", "/wp-login.php", form, expected=302)
    assert any(cookie.name.startswith("wordpress_logged_in_") for cookie in cookies)
    nonce = hit("REST nonce", "/wp-admin/admin-ajax.php?action=rest-nonce&probe=" + sample).decode()
    assert len(nonce) == 10
    headers = {"X-WP-Nonce": nonce, "Content-Type": "application/json"}
    title = "Bunny fixture " + sample
    publish = json.dumps({"title": title, "status": "publish"}).encode()
    post = json.loads(hit("publish", "/?rest_route=/wp/v2/posts", publish, headers, expected=201))
    assert post["status"] == "publish"
    saved = json.loads(hit("published read", f"/?rest_route=/wp/v2/posts/{post['id']}&probe={sample}"))
    assert saved["id"] == post["id"] and saved["title"]["rendered"] == title


if __name__ == "__main__":
    main()
