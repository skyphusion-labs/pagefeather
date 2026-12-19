#!/usr/bin/env python3
"""Deploy pf-box-log and read it back (pagefeather #3322, epic #3327, ernst TM-BS1219 N4, N12, N13).

Run by the `boxlog-deploy` job of .github/workflows/conformance-start.yml, before the START job. That job holds ONE secret,
CF_BOXLOG_DEPLOY_TOKEN, and nothing else. Steps: the secret through its pin (pins.load_secret), wrangler at the version of
the Worker's own lockfile (installed by `npm ci --ignore-scripts`, called by path, never npx) builds a bundle with --dry-run, deploys,
and the deployed script is read back and compared byte for byte with the bundle. The job result is ONE word on the step output
`result`: `ok` or `failed`. It never fails the job: a failed deploy means no stream for the round, never a stream through an old Worker (N4).
The output holds no wrangler text, no API text and no value: only `result` and a fixed code on stdout.

  python3 -I tests/conformance/boxlog/deploy.py
"""
import hashlib
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
import contract as C  # noqa: E402
import pins  # noqa: E402
from parallel import Refused  # noqa: E402

SECRET = "CF_BOXLOG_DEPLOY_TOKEN"
WORKER_DIR = os.path.join(HERE, "worker")
WRANGLER = os.path.join(WORKER_DIR, "node_modules", ".bin", "wrangler")
WRANGLER_TIMEOUT = 300
HTTP_TIMEOUT = 30
READBACK_MAX = 1 << 20
API = "https://api.cloudflare.com/client/v4"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):   # the token goes to one host and follows nothing
        return None


def http_get(url, token):
    """(status, bytes) of a GET with the token. No redirect, a size cap, a timeout. A network failure is (0, b'')."""
    rq = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
    try:
        with urllib.request.build_opener(_NoRedirect).open(rq, timeout=HTTP_TIMEOUT) as r:
            return r.status, r.read(READBACK_MAX + 1)
    except urllib.error.HTTPError as e:
        return e.code, b""
    except (urllib.error.URLError, OSError):
        return 0, b""


def run_wrangler(args, env):
    """Exit code of wrangler. Its output is discarded: it is never printed (a deploy log is not ours to relay)."""
    try:
        return subprocess.run([WRANGLER] + args, cwd=WORKER_DIR, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=WRANGLER_TIMEOUT).returncode
    except (OSError, subprocess.TimeoutExpired):
        return 127


def wrangler_env(token, environ):
    env = {k: environ[k] for k in ("PATH", "HOME", "TMPDIR", "RUNNER_TEMP") if environ.get(k)}
    env.update({"CLOUDFLARE_API_TOKEN": token, "CLOUDFLARE_ACCOUNT_ID": C.ACCOUNT, "WRANGLER_SEND_METRICS": "false", "CI": "1", "NO_COLOR": "1"})
    return env


def deploy(environ, wrangler=run_wrangler, get=http_get, pins_path=None, outdir=None):
    """Returns (result, code): ("ok", "BOXLOG_DEPLOYED") or ("failed", "BOXLOG_DEPLOY_FAILED:<step>"). Never raises."""
    try:
        token = pins.load_secret(SECRET, environ, pins_path)
    except Refused:
        return "failed", "BOXLOG_DEPLOY_FAILED:pin"
    env = wrangler_env(token, environ)
    with tempfile.TemporaryDirectory(prefix="boxlog-dry-", dir=outdir) as out:
        if wrangler(["deploy", "--dry-run", "--outdir", out], env) != 0:
            return "failed", "BOXLOG_DEPLOY_FAILED:build"
        try:
            with open(os.path.join(out, "index.js"), "rb") as fh:
                want = fh.read()
        except OSError:
            return "failed", "BOXLOG_DEPLOY_FAILED:build"
        if not want:
            return "failed", "BOXLOG_DEPLOY_FAILED:build"
        if wrangler(["deploy"], env) != 0:
            return "failed", "BOXLOG_DEPLOY_FAILED:deploy"
        status, got = get("%s/accounts/%s/workers/scripts/%s/content/v2" % (API, C.ACCOUNT, C.SCRIPT), token)
    if status != 200 or hashlib.sha256(got).digest() != hashlib.sha256(want).digest():
        return "failed", "BOXLOG_DEPLOY_FAILED:readback"
    return "ok", "BOXLOG_DEPLOYED"


def main():
    result, code = deploy(os.environ)
    print("boxlog deploy: %s (%s)" % (result, code))
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write("result=%s\n" % result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
