#!/usr/bin/env python3
"""Deploy pf-box-log and read it back (pagefeather #3322, epic #3327, ernst TM-BS1219 N4, N12, N13).

Run by the `boxlog-deploy` job of .github/workflows/conformance-start.yml, before the START job. That job holds ONE secret,
CF_BOXLOG_DEPLOY_TOKEN, and nothing else. Steps: the secret through its pin (pins.load_secret), wrangler at the version of
the Worker's own lockfile (installed by `npm ci --ignore-scripts`, called by path, never npx) builds a bundle with --dry-run, uploads a
version (`versions upload`) and deploys that one version at 100% (`versions deploy`), the deployed script is read back (content/v2, a multipart answer with one module part) and compared byte for byte with the bundle, and its settings are read back (N14: no tail consumer, no logpush, invocation logs off, exactly the two bindings), and the Worker's own workers.dev state is read back (on, no previews). The job result is ONE word on the step output
`result`: `ok` or `failed`. It never fails the job: a failed deploy means no stream for the round, never a stream through an old Worker (N4).
The output holds no wrangler text, no API text and no value: only `result` and a fixed code on stdout.

Why two version commands, not `wrangler deploy` (pf#3562): the token is `Individual Workers Editor` on pf-box-log only. With
`workers_dev = true`, `wrangler deploy` also reads the ACCOUNT subdomain (GET /accounts/{id}/workers/subdomain), which an
Editor token on one Worker cannot read (code 10000, measured 2026-12-20). `versions upload` reads it too while the Worker's
version previews are on, so deploy.py first sets the Worker's own workers.dev state (POST .../scripts/pf-box-log/subdomain,
on, previews off), which the Editor token may do. Then `versions upload` and `versions deploy` make no account-level call. The version id comes from wrangler's ND-JSON output file
(WRANGLER_OUTPUT_FILE_PATH, record type `version-upload`), never from its text.

  python3 -I tests/conformance/boxlog/deploy.py
"""
import email
import email.policy
import hashlib
import http.client
import json
import os
import re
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
OUTPUT_MAX = 1 << 16
VERSION_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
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
    except (urllib.error.URLError, OSError, http.client.HTTPException):   # IncompleteRead, BadStatusLine: never out of deploy() (N4)
        return 0, b""


def http_post_json(url, token, obj):
    """status of a JSON POST with the token. Same rules as http_get. A network failure is 0."""
    rq = urllib.request.Request(url, data=json.dumps(obj).encode(), method="POST", headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        with urllib.request.build_opener(_NoRedirect).open(rq, timeout=HTTP_TIMEOUT) as r:
            r.read(READBACK_MAX + 1)
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except (urllib.error.URLError, OSError, http.client.HTTPException):
        return 0


SUBDOMAIN_STATE = {"enabled": True, "previews_enabled": False}


def run_wrangler(args, env):
    """Exit code of wrangler. Its output is discarded: it is never printed (a deploy log is not ours to relay)."""
    try:
        return subprocess.run([WRANGLER] + args, cwd=WORKER_DIR, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=WRANGLER_TIMEOUT).returncode
    except (OSError, subprocess.TimeoutExpired):
        return 127


def wrangler_env(token, environ, output_file=None):
    """The deploy env. token None is the dry-run build env: the build needs no credential (pf#3354). output_file is where
    wrangler writes its ND-JSON records (the upload's version id)."""
    env = {k: environ[k] for k in ("PATH", "HOME", "TMPDIR", "RUNNER_TEMP") if environ.get(k)}
    if token is not None:
        env["CLOUDFLARE_API_TOKEN"] = token
    if output_file is not None:
        env["WRANGLER_OUTPUT_FILE_PATH"] = output_file
    env.update({"CLOUDFLARE_ACCOUNT_ID": C.ACCOUNT, "WRANGLER_SEND_METRICS": "false", "CI": "1", "NO_COLOR": "1"})
    return env


BOUNDARY = re.compile(rb"[0-9A-Za-z'()+_,./:=?-]{1,70}")


def readback_module(body):
    """The bytes of the deployed module, or None. content/v2 answers multipart/form-data with one part per module (measured
    live on 2026-12-19, wrangler 4.107.0: one part, form-data name "index.js", type application/javascript+module). The
    answer must hold exactly ONE part, named index.js: an extra module part would be code the dry-run bundle never had."""
    if not isinstance(body, bytes) or len(body) > READBACK_MAX or not body.startswith(b"--"):
        return None
    nl = body.find(b"\r\n")
    if nl < 3 or not BOUNDARY.fullmatch(body[2:nl]):
        return None
    try:
        msg = email.message_from_bytes(b'Content-Type: multipart/form-data; boundary="' + body[2:nl] + b'"\r\n\r\n' + body, policy=email.policy.HTTP)
        if not msg.is_multipart() or msg.defects:
            return None
        parts = list(msg.iter_parts())
        if len(parts) != 1 or parts[0].get_param("name", header="content-disposition") != "index.js" or parts[0].is_multipart():
            return None
        got = parts[0].get_payload(decode=True)
    except Exception:   # a hostile or odd answer is a failed read-back, never an exception out of deploy()
        return None
    return got if isinstance(got, bytes) and got else None


def uploaded_version(path):
    """The version id of the ONE `version-upload` record for C.SCRIPT in wrangler's ND-JSON output file, or None."""
    try:
        with open(path, "rb") as fh:
            raw = fh.read(OUTPUT_MAX + 1)
    except OSError:
        return None
    if len(raw) > OUTPUT_MAX:
        return None
    found = []
    for line in raw.splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            return None
        if isinstance(rec, dict) and rec.get("type") == "version-upload":
            found.append(rec)
    if len(found) != 1 or found[0].get("worker_name") != C.SCRIPT:
        return None
    vid = found[0].get("version_id")
    return vid if isinstance(vid, str) and VERSION_ID.fullmatch(vid) else None


def subdomain_problem(body):
    """The Worker's own workers.dev state, read back: on (boxes post to that one URL) and no version previews."""
    try:
        r = json.loads(body)["result"]
    except (ValueError, KeyError, TypeError):
        return "unreadable"
    if not isinstance(r, dict) or r.get("enabled") is not True or r.get("previews_enabled") is not False:
        return "subdomain"
    return None


def deployment_problem(body, vid):
    """The newest deployment holds exactly ONE version, the one just uploaded, at 100%. A wrangler exit code alone does not
    prove which version serves (ernst S1 on #3563)."""
    try:
        deps = json.loads(body)["result"]["deployments"]
    except (ValueError, KeyError, TypeError):
        return "unreadable"
    if not isinstance(deps, list) or not deps or not isinstance(deps[0], dict):
        return "deployment"
    vs = deps[0].get("versions")
    if not isinstance(vs, list) or len(vs) != 1 or not isinstance(vs[0], dict):
        return "deployment"
    if vs[0].get("version_id") != vid or vs[0].get("percentage") not in (100, 100.0) or isinstance(vs[0].get("percentage"), bool):
        return "deployment"
    return None


def settings_problem(body):
    """N14: the deployed Worker's settings, read back. None when clean, else a reason word. A tail consumer or a logpush left by an
    older round would copy every boxline out of Workers Logs, and a bytes-only read-back cannot see either."""
    try:
        r = json.loads(body)["result"]
    except (ValueError, KeyError, TypeError):
        return "unreadable"
    if not isinstance(r, dict):
        return "unreadable"
    for k in ("tail_consumers", "streaming_tail_consumers"):
        if r.get(k) not in (None, []):
            return k
    if r.get("logpush") not in (None, False):
        return "logpush"
    logs = (r.get("observability") or {}).get("logs") or {}
    if logs.get("invocation_logs") is not False:
        return "invocation_logs"
    want = {("kv_namespace", "BOXLOG_LIVE"), ("ratelimit", "BOXLOG_RATE")}
    bindings = r.get("bindings")
    if not isinstance(bindings, list) or not all(isinstance(b, dict) for b in bindings):
        return "bindings"
    if {(b.get("type"), b.get("name")) for b in bindings} != want or len(bindings) != len(want):
        return "bindings"
    if [b.get("namespace_id") for b in bindings if b.get("type") == "kv_namespace"] != [C.KV_NAMESPACE_ID]:
        return "bindings"
    return None


def deploy(environ, wrangler=run_wrangler, get=http_get, pins_path=None, outdir=None, post=http_post_json):
    """Returns (result, code): ("ok", "BOXLOG_DEPLOYED") or ("failed", "BOXLOG_DEPLOY_FAILED:<step>"). Never raises."""
    try:
        token = pins.load_secret(SECRET, environ, pins_path)
    except Refused:
        return "failed", "BOXLOG_DEPLOY_FAILED:pin"
    env = wrangler_env(token, environ)
    with tempfile.TemporaryDirectory(prefix="boxlog-dry-", dir=outdir) as out:
        if wrangler(["deploy", "--dry-run", "--outdir", out], wrangler_env(None, environ)) != 0:
            return "failed", "BOXLOG_DEPLOY_FAILED:build"
        try:
            with open(os.path.join(out, "index.js"), "rb") as fh:
                want = fh.read()
        except OSError:
            return "failed", "BOXLOG_DEPLOY_FAILED:build"
        if not want:
            return "failed", "BOXLOG_DEPLOY_FAILED:build"
        if post("%s/accounts/%s/workers/scripts/%s/subdomain" % (API, C.ACCOUNT, C.SCRIPT), token, SUBDOMAIN_STATE) != 200:
            return "failed", "BOXLOG_DEPLOY_FAILED:subdomain"
        outfile = os.path.join(out, "wrangler-output.ndjson")
        if wrangler(["versions", "upload"], wrangler_env(token, environ, outfile)) != 0:
            return "failed", "BOXLOG_DEPLOY_FAILED:upload"
        vid = uploaded_version(outfile)
        if vid is None:
            return "failed", "BOXLOG_DEPLOY_FAILED:upload"
        if wrangler(["versions", "deploy", vid + "@100%", "-y"], env) != 0:
            return "failed", "BOXLOG_DEPLOY_FAILED:deploy"
        status, body = get("%s/accounts/%s/workers/scripts/%s/deployments" % (API, C.ACCOUNT, C.SCRIPT), token)
        if status != 200 or deployment_problem(body, vid) is not None:
            return "failed", "BOXLOG_DEPLOY_FAILED:deployment"
        status, got = get("%s/accounts/%s/workers/scripts/%s/content/v2" % (API, C.ACCOUNT, C.SCRIPT), token)
    got = readback_module(got) if status == 200 else None
    if got is None or hashlib.sha256(got).digest() != hashlib.sha256(want).digest():
        return "failed", "BOXLOG_DEPLOY_FAILED:readback"
    status, body = get("%s/accounts/%s/workers/scripts/%s/settings" % (API, C.ACCOUNT, C.SCRIPT), token)
    if status != 200 or settings_problem(body) is not None:
        return "failed", "BOXLOG_DEPLOY_FAILED:settings"
    status, body = get("%s/accounts/%s/workers/scripts/%s/subdomain" % (API, C.ACCOUNT, C.SCRIPT), token)
    if status != 200 or subdomain_problem(body) is not None:
        return "failed", "BOXLOG_DEPLOY_FAILED:subdomain"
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
