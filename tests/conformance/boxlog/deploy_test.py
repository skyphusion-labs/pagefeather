#!/usr/bin/env python3
"""deploy.py against fakes (pagefeather #3322, ernst TM-BS1219 N4, N13). python3 -I tests/conformance/boxlog/deploy_test.py"""
import io
import json
import os
import sys
import tempfile
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import deploy as D  # noqa: E402
import pins  # noqa: E402

TOKEN = "t0ken-" + "q" * 34
TMP = tempfile.mkdtemp(prefix="boxlog-deploy-test-")
PINS = os.path.join(TMP, "pins.json")
json.dump({D.SECRET: [pins.pin_of(D.SECRET, TOKEN)]}, open(PINS, "w"))
BUNDLE = b"export default {};\n"
BND = b"424476259f1f9bdc1284b6575e0e15fd05d010a0d70681dc48b181853cb2"   # the live answer's boundary shape (2026-12-19)


def mp(*parts, bnd=BND):
    """A content/v2 answer in the live shape: multipart/form-data, one part per (name, bytes)."""
    out = b""
    for name, data in parts:
        out += b"--" + bnd + b'\r\nContent-Disposition: form-data; name="' + name + b'"; filename="' + name + b'"\r\nContent-Type: application/javascript+module\r\n\r\n' + data + b"\r\n"
    return out + b"--" + bnd + b"--\r\n"


LIVE = mp((b"index.js", BUNDLE))
FAILS = []


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


GOOD_SETTINGS = {"tail_consumers": [], "streaming_tail_consumers": [], "logpush": False, "observability": {"enabled": True, "logs": {"invocation_logs": False}},
                 "bindings": [{"type": "kv_namespace", "name": "BOXLOG_LIVE", "namespace_id": D.C.KV_NAMESPACE_ID}, {"type": "ratelimit", "name": "BOXLOG_RATE", "namespace_id": "3322"}]}


def with_(**kw):
    d = json.loads(json.dumps(GOOD_SETTINGS))
    d.update(kw)
    return d


VID = "2ec555b4-cf05-4110-b90e-2e81a3ebf84f"


def rec(**kw):
    d = {"version": 1, "type": "version-upload", "worker_name": D.C.SCRIPT, "worker_tag": "t" * 32, "version_id": VID}
    d.update(kw)
    return json.dumps(d).encode()


SESSION = json.dumps({"version": "1", "type": "wrangler-session", "wrangler_version": "4.107.0"}).encode()
GOOD_OUT = SESSION + b"\n" + rec() + b"\n"
GOOD_SUB = {"enabled": True, "previews_enabled": False}


class Fake:
    def __init__(self, dry=0, dep=0, status=200, body=LIVE, write=True, settings=None, sstatus=200, up=0, out=GOOD_OUT, sub=None, substatus=200, poststatus=200, deps=None, depstatus=200):
        self.settings, self.sstatus = GOOD_SETTINGS if settings is None else settings, sstatus
        self.deps, self.depstatus = {"deployments": [{"versions": [{"version_id": VID, "percentage": 100.0}]}]} if deps is None else deps, depstatus
        self.up, self.out, self.sub, self.substatus, self.poststatus = up, out, GOOD_SUB if sub is None else sub, substatus, poststatus
        self.calls, self.dry, self.dep, self.status, self.body, self.write, self.envs = [], dry, dep, status, body, write, []

    def wrangler(self, args, env):
        self.calls.append(args)
        self.envs.append(env)
        if "--dry-run" in args:
            if self.write:
                open(os.path.join(args[3], "index.js"), "wb").write(BUNDLE)
            return self.dry
        if args == ["versions", "upload"]:
            if self.out is not None:
                open(env["WRANGLER_OUTPUT_FILE_PATH"], "wb").write(self.out)
            return self.up
        return self.dep

    def post(self, url, token, obj):
        self.calls.append(["POST", url, obj])
        return self.poststatus

    def get(self, url, token):
        self.calls.append(["GET", url])
        if url.endswith("/settings"):
            return self.sstatus, json.dumps({"result": self.settings}).encode()
        if url.endswith("/deployments"):
            return self.depstatus, json.dumps({"result": self.deps}).encode()
        if url.endswith("/subdomain"):
            return self.substatus, json.dumps({"result": self.sub}).encode()
        return self.status, self.body


def go(f, environ=None, pins_path=PINS):
    return D.deploy({"PATH": "/usr/bin", "HOME": "/h", D.SECRET: TOKEN} if environ is None else environ, f.wrangler, f.get, pins_path, TMP, f.post)


def go_calls_tail():
    x = Fake()
    go(x)
    return [c[1].rsplit("/", 1)[1] for c in x.calls[-3:]] == ["v2", "settings", "subdomain"] and x.calls[-1][1].endswith("/workers/scripts/%s/subdomain" % D.C.SCRIPT)


f = Fake()
check("a good deploy reads back the same bytes: ok", go(f) == ("ok", "BOXLOG_DEPLOYED"))
check("it builds, uploads a version, deploys THAT version at 100%, then reads the script of the constant account and name (pf#3562)",
      [c[0:2] for c in f.calls][:4] == [["deploy", "--dry-run"], ["POST", "https://api.cloudflare.com/client/v4/accounts/%s/workers/scripts/%s/subdomain" % (D.C.ACCOUNT, D.C.SCRIPT)], ["versions", "upload"], ["versions", "deploy"]]
      and f.calls[1][2] == {"enabled": True, "previews_enabled": False} and f.calls[3] == ["versions", "deploy", VID + "@100%", "-y"] and f.calls[-3] == ["GET", "https://api.cloudflare.com/client/v4/accounts/%s/workers/scripts/%s/content/v2" % (D.C.ACCOUNT, D.C.SCRIPT)])
check("the dry-run build gets no token at all (pf#3354)", "CLOUDFLARE_API_TOKEN" not in f.envs[0] and f.envs[1].get("CLOUDFLARE_API_TOKEN") == TOKEN and f.envs[2].get("CLOUDFLARE_API_TOKEN") == TOKEN)
fk = Fake(poststatus=403)
check("a refused subdomain set is failed at the subdomain step, before any upload", go(fk) == ("failed", "BOXLOG_DEPLOY_FAILED:subdomain") and not any(c[:1] == ["versions"] for c in fk.calls))
check("only the upload gets an output file, and it is inside the run's temp dir", "WRANGLER_OUTPUT_FILE_PATH" not in f.envs[0] and "WRANGLER_OUTPUT_FILE_PATH" not in f.envs[2]
      and f.envs[1]["WRANGLER_OUTPUT_FILE_PATH"].startswith(TMP + os.sep))
check("no call is `wrangler deploy` itself (it reads the account subdomain, pf#3562)", ["deploy"] not in f.calls and not any(c[:1] == ["deploy"] and "--dry-run" not in c for c in f.calls))
check("wrangler gets the token and the constant account and no other secret-shaped variable",
      all(set(e) <= {"PATH", "HOME", "TMPDIR", "RUNNER_TEMP", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "WRANGLER_SEND_METRICS", "CI", "NO_COLOR", "WRANGLER_OUTPUT_FILE_PATH"} and e["CLOUDFLARE_ACCOUNT_ID"] == D.C.ACCOUNT for e in f.envs))
for label, st in (("a tail consumer left by an older round", with_(tail_consumers=[{"service": "x"}])), ("a streaming tail consumer", with_(streaming_tail_consumers=[{"service": "x"}])),
                  ("logpush on", with_(logpush=True)), ("invocation logs on", with_(observability={"logs": {"invocation_logs": True}})), ("invocation logs not stated", with_(observability={})),
                  ("an extra binding", with_(bindings=GOOD_SETTINGS["bindings"] + [{"type": "plain_text", "name": "X"}])), ("a missing binding", with_(bindings=GOOD_SETTINGS["bindings"][:1])),
                  ("a KV binding to another namespace", with_(bindings=[dict(GOOD_SETTINGS["bindings"][0], namespace_id="0" * 32), GOOD_SETTINGS["bindings"][1]])), ("settings that are not a dict", "x")):
    check("%s is failed at the settings step" % label, go(Fake(settings=st)) == ("failed", "BOXLOG_DEPLOY_FAILED:settings"))
check("a settings read that is not 200 is failed at the settings step", go(Fake(sstatus=500)) == ("failed", "BOXLOG_DEPLOY_FAILED:settings"))
check("the script, then settings, then the subdomain are read (the last three calls)", go_calls_tail())
fd = Fake()
go(fd)
check("the deployment is read right after `versions deploy`, before the content read-back", [c[1].rsplit("/", 1)[1] for c in fd.calls if c[0] == "GET"] == ["deployments", "v2", "settings", "subdomain"])
for label, fk in (("two versions in the newest deployment", Fake(deps={"deployments": [{"versions": [{"version_id": VID, "percentage": 50}, {"version_id": "3" * 8 + VID[8:], "percentage": 50}]}]})),
                  ("the uploaded version at 100 plus a second version", Fake(deps={"deployments": [{"versions": [{"version_id": VID, "percentage": 100}, {"version_id": "3" * 8 + VID[8:], "percentage": 0}]}]})),
                  ("another version id", Fake(deps={"deployments": [{"versions": [{"version_id": "3" * 8 + VID[8:], "percentage": 100}]}]})),
                  ("99 percent", Fake(deps={"deployments": [{"versions": [{"version_id": VID, "percentage": 99}]}]})),
                  ("a percentage of true", Fake(deps={"deployments": [{"versions": [{"version_id": VID, "percentage": True}]}]})),
                  ("no deployment", Fake(deps={"deployments": []})), ("an answer that is not a dict", Fake(deps="x")),
                  ("a deployments read that is not 200", Fake(depstatus=403))):
    check("%s is failed at the deployment step" % label, go(fk) == ("failed", "BOXLOG_DEPLOY_FAILED:deployment"))
import http.client  # noqa: E402
import urllib.request as _ur  # noqa: E402


class _Boom:
    def __init__(self, exc):
        self.exc = exc

    def open(self, *a, **k):
        raise self.exc


_real = _ur.build_opener
for exc in (http.client.IncompleteRead(b"x"), http.client.BadStatusLine("x"), http.client.RemoteDisconnected("x")):
    _ur.build_opener = lambda *a, _e=exc, **k: _Boom(_e)
    try:
        g, p_ = D.http_get("https://api.cloudflare.com/x", TOKEN), D.http_post_json("https://api.cloudflare.com/x", TOKEN, {})
        check("%s in a GET and a POST is a failed call, never an exception (ernst S2 on #3563)" % type(exc).__name__, g == (0, b"") and p_ == 0)
    except Exception as e:   # noqa: BLE001
        check("%s in a GET and a POST is a failed call, never an exception (ernst S2 on #3563): raised %s" % (type(exc).__name__, type(e).__name__), False)
_ur.build_opener = _real
for label, fk in (("workers.dev off", Fake(sub={"enabled": False, "previews_enabled": False})), ("previews on", Fake(sub={"enabled": True, "previews_enabled": True})),
                  ("previews not stated", Fake(sub={"enabled": True})), ("a subdomain answer that is not a dict", Fake(sub="x")),
                  ("a subdomain read that is not 200", Fake(substatus=403))):
    check("%s is failed at the subdomain step" % label, go(fk) == ("failed", "BOXLOG_DEPLOY_FAILED:subdomain"))
for label, fk in (("an upload failure", Fake(up=1)), ("no output file", Fake(out=None)), ("an output file with no upload record", Fake(out=SESSION + b"\n")),
                  ("two upload records", Fake(out=GOOD_OUT + rec(version_id="3" * 8 + VID[8:]) + b"\n")), ("an upload record of another Worker", Fake(out=rec(worker_name="pf-purge-budget") + b"\n")),
                  ("a version id that is not a uuid", Fake(out=rec(version_id="x@100% -y") + b"\n")), ("a version id that is not a string", Fake(out=rec(version_id=7) + b"\n")),
                  ("a line that is not JSON", Fake(out=GOOD_OUT + b"oops\n")), ("an output file over the cap", Fake(out=GOOD_OUT + b" " * (D.OUTPUT_MAX + 1)))):
    fk_calls = (go(fk), fk.calls)
    check("%s is failed at the upload step, before any deploy" % label, fk_calls[0] == ("failed", "BOXLOG_DEPLOY_FAILED:upload") and not any(c[:2] == ["versions", "deploy"] for c in fk_calls[1]))
for label, fk, want in (("a build failure", Fake(dry=1), "build"), ("a missing bundle", Fake(write=False), "build"), ("a deploy failure", Fake(dep=1), "deploy"),
                        ("a read-back that is not 200", Fake(status=404), "readback"), ("a read-back of other bytes (an older Worker)", Fake(body=b"old"), "readback"),
                        ("a read-back of an empty body", Fake(body=b""), "readback"),
                        ("a raw read-back that is not multipart, even of the same bytes", Fake(body=BUNDLE), "readback"),
                        ("a multipart read-back of other bytes", Fake(body=mp((b"index.js", b"old"))), "readback"),
                        ("a multipart read-back with an extra module part", Fake(body=mp((b"index.js", BUNDLE), (b"tap.js", b"x"))), "readback"),
                        ("a multipart read-back whose one part has another name", Fake(body=mp((b"other.js", BUNDLE))), "readback"),
                        ("a multipart read-back whose one part is empty", Fake(body=mp((b"index.js", b""))), "readback"),
                        ("a multipart read-back with a bad boundary", Fake(body=mp((b"index.js", BUNDLE), bnd=b"a b\x00")), "readback"),
                        ("a multipart read-back that never closes", Fake(body=LIVE[:-len(BND) - 6]), "readback"),
                        ("a read-back over the size cap", Fake(body=mp((b"index.js", BUNDLE + b" " * (D.READBACK_MAX + 1)))), "readback")):
    r = go(fk)
    check("%s is failed, not an exception, and names its step" % label, r == ("failed", "BOXLOG_DEPLOY_FAILED:" + want))
check("a failed build never reaches the upload or the deploy", len([c for c in (lambda x: (go(x), x.calls)[1])(Fake(dry=1)) if c[:1] == ["versions"]]) == 0)
for label, environ in (("a missing token", {"PATH": "/usr/bin"}), ("an empty token", {D.SECRET: ""}), ("a token that is not pinned", {D.SECRET: TOKEN + "x"})):
    fk = Fake()
    check("%s is failed at the pin, before wrangler and before any call" % label, go(fk, environ) == ("failed", "BOXLOG_DEPLOY_FAILED:pin") and fk.calls == [])
fk = Fake()
check("no pin file entry is failed at the pin (the lead adds the pin when it mints)", go(fk, pins_path=os.path.join(TMP, "nope.json")) == ("failed", "BOXLOG_DEPLOY_FAILED:pin") and fk.calls == [])
buf = io.StringIO()
os.environ[D.SECRET] = "x"
out_file = os.path.join(TMP, "out")
os.environ["GITHUB_OUTPUT"] = out_file
with redirect_stdout(buf):
    rc = D.main()
check("main exits 0 on a failed deploy (the round goes on) and writes result=failed", rc == 0 and open(out_file).read() == "result=failed\n")
check("what main prints holds no token", TOKEN not in buf.getvalue() and "x" * 3 not in buf.getvalue().replace("boxlog", ""))
print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)
