#!/usr/bin/env python3
"""The GitHub App identity of the results-PR job (#2762; ernst TM-CA1216 MUST 23, 25a).

installation_api(app_id, pem, repo, perms=PERMS) -> api(method, path, body) -> (status, json). A caller that needs less passes its own `perms` (#4553). The App JWT (RS256) is signed by `openssl dgst -sha256 -sign` on a mode 600 temp file of the key,
removed at once. The installation token is asked for ONE repository and only contents, pull requests and issues write (never `workflows`), is masked with ::add-mask:: before use, and
lives for the job. The key is never printed. Stdlib plus the openssl binary of ubuntu-latest.
"""
import base64
import json
import os
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

API = "https://api.github.com"
PERMS = {"contents": "write", "pull_requests": "write", "issues": "write"}


def _b64(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def make_jwt(app_id, pem, now=None, sign=None):
    t = int(now if now is not None else time.time())
    head = _b64(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
    body = _b64(json.dumps({"iat": t - 30, "exp": t + 540, "iss": app_id}, separators=(",", ":")).encode())
    msg = ("%s.%s" % (head, body)).encode()
    return "%s.%s" % (msg.decode(), _b64((sign or _openssl_sign)(pem, msg)))


def _openssl_sign(pem, msg):
    d = tempfile.mkdtemp(prefix="pf-app-", dir=os.environ.get("RUNNER_TEMP") or None)
    p = os.path.join(d, "k")
    try:
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(pem)
        r = subprocess.run(["openssl", "dgst", "-sha256", "-sign", p], input=msg, capture_output=True, timeout=30)
        if r.returncode != 0 or not r.stdout:
            raise ValueError("APP_SIGN_FAILED")
        return r.stdout
    finally:
        try:
            os.unlink(p)
            os.rmdir(d)
        except OSError:
            pass


def _call(method, path, body, token, opener=None):
    req = urllib.request.Request(API + path, data=(json.dumps(body).encode() if body is not None else None), method=method,
                                 headers={"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "conformance-collect/1"})
    try:
        with (opener or urllib.request.urlopen)(req, timeout=60) as x:
            raw = x.read()
            return x.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        return e.code, {}
    except Exception:
        return 0, {}


def installation_api(app_id, pem, repo, opener=None, sign=None, perms=None):
    perms = PERMS if perms is None else perms
    if not perms:   # an empty set must never become the wider default
        raise ValueError("APP_PERMS_EMPTY")
    jwt = make_jwt(app_id, pem, sign=sign)
    c, d = _call("GET", "/repos/%s/installation" % repo, None, jwt, opener)
    if c != 200 or not isinstance(d.get("id"), int):
        raise ValueError("APP_NOT_INSTALLED")
    name = repo.split("/")[1]
    c, d = _call("POST", "/app/installations/%d/access_tokens" % d["id"], {"repositories": [name], "permissions": perms}, jwt, opener)
    if c != 201 or not isinstance(d.get("token"), str):
        raise ValueError("APP_TOKEN_FAILED")
    tok = d["token"]
    print("::add-mask::" + tok)   # MUST 25a: masked before any other use; never printed again
    return lambda method, path, body=None: _call(method, path, body, tok, opener)
