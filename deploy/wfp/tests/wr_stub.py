#!/usr/bin/env python3
"""#2671: a stand-in Wrangler for the tests that run the real deploy/wfp scripts (down.sh, site.sh, up.sh).

Those scripts call "$ROOT/deploy/wr" by a fixed path, and since #2661 that path leads to the REAL installed Wrangler. A test that
runs `down.sh` and stops it at a marker line can leave a real `wrangler delete --name wp-probe --force` behind, and on a seat or
runner that is logged in (or has a Cloudflare token in the environment) that command deletes a real Worker. So a test never runs
the scripts in the real tree. It runs a MIRROR of deploy/ in its temp dir, in which deploy/wr is this stub, there is no
node_modules, and wrangler and npx on PATH are this stub too. The stub records its argv to $WR_STUB_LOG and exits 0.

Used by importlib (the tests run with python3 -I, which drops the script directory from sys.path):

    spec = importlib.util.spec_from_file_location("wr_stub", os.path.join(HERE, "wr_stub.py"))

    m = wr_stub.make_mirror(tmpdir)       # m["wfp"], m["env"] (add these to the child env), m["log"], m["bin"]
    wr_stub.require_only_stub(m, env)     # exits 1 BEFORE the script runs when anything else could run
"""
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REAL_DEPLOY = os.path.normpath(os.path.join(HERE, "..", ".."))
REAL_RUNTIME = os.path.normpath(os.path.join(REAL_DEPLOY, "..", "runtime"))
SIGNATURE = "# PF-WR-STUB (#2671): records its argv and exits 0; it never runs Wrangler"
STUB = """#!/bin/sh
%s
printf '%%s\\n' "$*" >> "${WR_STUB_LOG:?WR_STUB_LOG unset}"
exit 0
""" % SIGNATURE


def make_mirror(tmp):
    """A copy of deploy/ under tmp with the stub as deploy/wr. Returns {root, wfp, bin, log, env}."""
    root = os.path.join(tmp, "mirror")
    binp = os.path.join(tmp, "stubbin")
    log = os.path.join(tmp, "wr-stub.log")
    shutil.copytree(REAL_DEPLOY, os.path.join(root, "deploy"),
                    ignore=shutil.ignore_patterns("node_modules", "__pycache__", ".terraform", "*.tfstate*"))
    os.makedirs(binp, exist_ok=True)
    open(log, "w").close()
    for path in (os.path.join(root, "deploy", "wr"),) + tuple(os.path.join(binp, n) for n in ("wrangler", "npx")):
        with open(path, "w") as f:
            f.write(STUB)
        os.chmod(path, 0o755)
    return {"root": root, "wfp": os.path.join(root, "deploy", "wfp"), "bin": binp, "log": log,
            "env": {"WR_STUB_LOG": log, "APP": REAL_RUNTIME}}


_scanned = {}


def problems(m, env):
    """Every way something other than the stub could run. Empty when nothing can. The mirror walk is done once per mirror."""
    bad = []
    wr = os.path.join(m["root"], "deploy", "wr")
    try:
        first = open(wr).read().splitlines()[1]
    except (OSError, IndexError):
        first = ""
    if first != SIGNATURE:
        bad.append("%s is not the stub (its second line is %r)" % (wr, first))
    nm = os.path.join(m["root"], "deploy", "tools", "node_modules")
    if os.path.exists(nm):
        bad.append("the mirror holds %s, so a real Wrangler is installed in it" % nm)
    if "WR" in env:
        bad.append("WR is set in the child env (%s); the scripts must use $ROOT/deploy/wr of the mirror" % env["WR"])
    for tool in ("wrangler", "npx"):
        got = shutil.which(tool, path=env.get("PATH", ""))
        if got != os.path.join(m["bin"], tool):
            bad.append("%s on the child PATH is %s, not the stub" % (tool, got))
    # the other ways to a real Wrangler: an installed copy anywhere in the mirror, or a script that names the real tree by path
    for d, dirs, files in (os.walk(m["root"]) if m["root"] not in _scanned else ()):
        if os.path.join("node_modules", ".bin") in d or "wrangler" in files and d.endswith(os.path.join(".bin")):
            bad.append("an installed Wrangler is in the mirror: %s" % d)
        for n in files:
            if n.endswith((".sh", ".py")) or n == "site":
                try:
                    text = open(os.path.join(d, n), errors="replace").read()
                except OSError:
                    continue
                if REAL_DEPLOY in text and os.path.join(d, n) != os.path.join(m["wfp"], "tests", "wr_stub.py"):
                    bad.append("%s names the real tree %s" % (os.path.join(d, n), REAL_DEPLOY))
    _scanned[m["root"]] = True
    for k in env:
        if k.startswith("CF_") or k.startswith("CLOUDFLARE_") and k != "CLOUDFLARE_API_TOKEN":
            bad.append("%s is in the child env" % k)
    if env.get("CLOUDFLARE_API_TOKEN", "t") != "t":
        bad.append("CLOUDFLARE_API_TOKEN in the child env is not the fake 't'")
    return bad


def require_only_stub(m, env):
    """Stop the whole test, red, before anything runs, when something other than the stub could run."""
    first_time = m["root"] not in _scanned
    bad = problems(m, env)
    if bad:
        print("FAIL a real Wrangler could run from this test; nothing was started:")
        for b in bad:
            print("  - " + b)
        sys.exit(1)
    if first_time:
        print("PASS only the stub Wrangler can run (deploy/wr of the mirror, wrangler and npx on PATH; no node_modules; no CF_* env)")
