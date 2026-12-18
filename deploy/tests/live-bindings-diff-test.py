#!/usr/bin/env python3
"""deploy/live-bindings-diff.py on fixtures (#3003): offline, no network, no token. Each case writes a rendered toml and a
live bindings JSON, runs the helper with --live-json, and checks the exit code and the printed lines. LBD_HELPER points
the test at another copy of the helper (a deliberately broken one must turn a case red).

  python3 -I deploy/tests/live-bindings-diff-test.py
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.environ.get("LBD_HELPER") or os.path.join(HERE, "..", "live-bindings-diff.py")
fails = 0

TOML = """name = "pagefeather"
main = "index.js"
compatibility_date = "2026-01-01"
send_email = [{ name = "EMAIL", allowed_sender_addresses = ["wordpress@example.org"] }]
[assets]
directory = "build/public"
binding = "ASSETS"
[cache]
enabled = true
[vars]
SITE_ORIGIN = "https://example.org"
PHP_ENV = '{"USE_ZEND_ALLOC":"0"}'
[images]
binding = "IMAGES"
[ai]
binding = "AI"
[[r2_buckets]]
binding = "MEDIA"
bucket_name = "m"
[[durable_objects.bindings]]
name = "PHP_RUNTIME"
class_name = "PhpRuntime"
[[migrations]]
tag = "v1"
new_sqlite_classes = ["PhpRuntime"]
[[hyperdrive]]
binding = "HYPERDRIVE"
id = "abc"
[[kv_namespaces]]
binding = "OC"
id = "kv1"
[version_metadata]
binding = "CF_VERSION_METADATA"
"""
LIVE = [
    {"type": "send_email", "name": "EMAIL"},
    {"type": "assets", "name": "ASSETS"},
    {"type": "plain_text", "name": "SITE_ORIGIN", "text": "https://example.org"},
    {"type": "plain_text", "name": "PHP_ENV", "text": '{"USE_ZEND_ALLOC":"0"}'},
    {"type": "images", "name": "IMAGES"},
    {"type": "ai", "name": "AI"},
    {"type": "r2_bucket", "name": "MEDIA", "bucket_name": "m"},
    {"type": "durable_object_namespace", "name": "PHP_RUNTIME", "class_name": "PhpRuntime"},
    {"type": "hyperdrive", "name": "HYPERDRIVE", "id": "abc"},
    {"type": "kv_namespace", "name": "OC", "namespace_id": "kv1"},
    {"type": "version_metadata", "name": "CF_VERSION_METADATA"},
]


def run(toml, live, wrap=True):
    with tempfile.TemporaryDirectory() as d:
        t, j = os.path.join(d, "w.toml"), os.path.join(d, "live.json")
        open(t, "w").write(toml)
        open(j, "w").write(json.dumps({"success": True, "result": {"resources": {"bindings": live}}} if wrap else live))
        env = {"PATH": os.environ.get("PATH", "")}  # no token, no account: --live-json must not need them
        p = subprocess.run([sys.executable, "-I", HELPER, "pagefeather", "--toml", t, "--live-json", j],
                           capture_output=True, text=True, env=env)
        return p.returncode, p.stdout + p.stderr


def check(name, got, want):
    global fails
    if got == want:
        print("ok   " + name)
    else:
        fails += 1
        print("FAIL %s: got %r, want %r" % (name, got, want))


def case(name, toml, live, code, *has, lacks=()):
    rc, out = run(toml, live)
    check(name + " exit", rc, code)
    for s in has:
        check(name + " prints " + s, s in out, True)
    for s in lacks:
        check(name + " does not print " + s, s in out, False)


case("match", TOML, LIVE, 0, "0 difference(s)")
# a bare bindings list, and the result object, read the same as the whole API body
check("bare list exit", run(TOML, LIVE, wrap=False)[0], 0)
# the 2026-12-18 miss: send_email declared in the toml, absent live
case("send_email missing live", TOML, [b for b in LIVE if b["name"] != "EMAIL"], 1,
     "missing live: EMAIL (send_email)")
# send_email live, absent from the toml
case("send_email extra live", TOML.replace('send_email = [{ name = "EMAIL", allowed_sender_addresses = ["wordpress@example.org"] }]\n', ""),
     LIVE, 1, "extra live: EMAIL (send_email)")
case("missing binding", TOML, [b for b in LIVE if b["name"] != "MEDIA"], 1, "missing live: MEDIA (r2_bucket)")
case("extra binding", TOML, LIVE + [{"type": "kv_namespace", "name": "STALE", "namespace_id": "x"}], 1,
     "extra live: STALE (kv_namespace)")
case("changed var", TOML, [dict(b, text="https://old.example.org") if b["name"] == "SITE_ORIGIN" else b for b in LIVE], 1,
     "var differs: SITE_ORIGIN", "https://old.example.org")
case("type changed", TOML, [dict(b, type="plain_text", text="x") if b["name"] == "AI" else b for b in LIVE], 1,
     "type differs: AI is ai in the toml, plain_text live")
case("json var", TOML.replace("[vars]\n", "[vars]\nFLAGS = { a = 1 }\n"), LIVE + [{"type": "json", "name": "FLAGS", "json": {"a": 1}}], 0)
case("json var changed", TOML.replace("[vars]\n", "[vars]\nFLAGS = { a = 1 }\n"), LIVE + [{"type": "json", "name": "FLAGS", "json": {"a": 2}}], 1,
     "var differs: FLAGS")
case("unknown toml section", TOML + '\n[frobnicator]\nbinding = "F"\n', LIVE, 2, "could not measure", "frobnicator")
case("secret kept", TOML, LIVE + [{"type": "secret_text", "name": "DB_PASSWORD"}], 0,
     "secret kept: DB_PASSWORD", "0 difference(s)")
# a secret live under a name the toml declares as a var is a type difference, never a silent pass
case("secret under a var name", TOML, [{"type": "secret_text", "name": "SITE_ORIGIN"} if b["name"] == "SITE_ORIGIN" else b for b in LIVE], 1,
     "type differs: SITE_ORIGIN is plain_text in the toml, secret_text live")
# a secret's value never appears, even when the live JSON carries one
case("secret value not printed", TOML, LIVE + [{"type": "secret_text", "name": "DB_PASSWORD", "text": "hunter2-VALUE"}], 0,
     "secret kept: DB_PASSWORD", lacks=("hunter2-VALUE",))
# the argument names one Worker, the toml another: could not measure, never a diff against the wrong Worker
rc, out = run(TOML.replace('name = "pagefeather"', 'name = "other-worker"', 1), LIVE)
check("name mismatch exit", rc, 2)
check("name mismatch prints", "could not measure: argument names pagefeather, the toml names other-worker" in out, True)
rc, out = run(TOML, {"nope": 1}, wrap=False)
check("no bindings list exit", rc, 2)

# The API path: cf_retry.urlopen raising what urllib raises (after its retries) is exit 2, not a traceback and not a pass.
import contextlib
import importlib.util
import io
import urllib.error

spec = importlib.util.spec_from_file_location("lbd", HELPER)
lbd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lbd)


def api_case(name, raiser, want_rc, want_text):
    def fake(req, *a, **k):
        raise raiser()
    lbd.cf_retry.urlopen = fake
    os.environ["CLOUDFLARE_API_TOKEN"] = "tok-SECRET-3003"
    os.environ["CLOUDFLARE_ACCOUNT_ID"] = "0123abcd"
    with tempfile.TemporaryDirectory() as d:
        t = os.path.join(d, "w.toml")
        open(t, "w").write(TOML)
        err, out = io.StringIO(), io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(out):
            rc = lbd.main(["pagefeather", "--toml", t])
    check(name + " exit", rc, want_rc)
    check(name + " prints " + want_text, want_text in err.getvalue(), True)
    check(name + " does not print the token", "tok-SECRET-3003" in err.getvalue() + out.getvalue(), False)


api_case("HTTPError from the API", lambda: urllib.error.HTTPError("https://x/", 403, "no", None, None), 2, "HTTP 403")
api_case("URLError from the API", lambda: urllib.error.URLError("refused"), 2, "failed: URLError")
# the helper calls the retrying helper, not urllib.request.urlopen
check("the helper does not call urllib.request.urlopen", "urllib.request.urlopen" in open(HELPER).read(), False)
print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
