#!/usr/bin/env python3
"""The Cloudflare API audit (#2078): no raw HTTP call in a deploy file that talks to the Cloudflare API.

Every Cloudflare API call under deploy/ goes through one retrying helper: cf_curl (deploy/lib/cf-api.sh), or api() in
deploy/wfp/lib.sh, which calls it; cf_retry.urlopen (deploy/lib/cf_retry.py); cfRetryFetch or cfFetch
(deploy/provision/cf.mjs). This test fails on any other HTTP call in a file that can reach the Cloudflare API, so a
new raw call cannot land.

  A file is in scope when it is under deploy/, is shell, Python or JavaScript, is not a test (tests/, *-test.*,
  *_test.py), is not under node_modules, and is not under deploy/oneclick/vendor/ (byte-identical copies of
  deploy/provision, held to their source by deploy/provision/tests/vendor-sync-test.mjs). It talks to the Cloudflare API
  when it names api.cloudflare.com/client/v4, CLOUDFLARE_API_TOKEN, or a base variable that holds that URL (CF_API,
  WFP_API, CF_API_BASE, C1_API, C1_CF_API, PURGE_BUDGET_API, DOCTOR_API_BASE).
  A raw call is a line, not a comment, with: curl or curl_cfg followed by an option, a quote or a $ (not cf_curl); urlopen( (not
  cf_retry.urlopen), build_opener(, HTTPConnection( or HTTPSConnection(; fetch( or fetchImpl( (not cfFetch or
  cfRetryFetch).
  Each raw call must match an entry of deploy/tests/cf-api-allowlist.txt: `<file> | <text on the line> | <reason>`.
  Every entry needs a reason and must still match a line (a stale entry fails too).

  python3 -I deploy/tests/cf-api-audit.py             check the repo
  python3 -I deploy/tests/cf-api-audit.py --list      print every raw call, allowed or not
  python3 -I deploy/tests/cf-api-audit.py --self-test the audit finds a planted raw call and a stale entry
"""
import os
import re
import shutil
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ALLOW = os.path.join("deploy", "tests", "cf-api-allowlist.txt")
CF_TELL = re.compile(r"api\.cloudflare\.com/client/v4|CLOUDFLARE_API_TOKEN|\b(CF_API|WFP_API|CF_API_BASE|C1_API|C1_CF_API|PURGE_BUDGET_API|DOCTOR_API_BASE)\b")
SH_CALL = re.compile(r"(^|[\s;&|(`$\"'{])(curl|curl_cfg)\s+[-\"$]")
PY_CALL = re.compile(r"(?<!cf_retry\.)\burlopen\(|\bbuild_opener\(|\bHTTPS?Connection\(")
JS_CALL = re.compile(r"(?<![\w.])fetch\(|\bfetchImpl\(")
SKIP_DIRS = ("node_modules", "tests", "test")


def kind(path):
    if path.endswith((".sh", ".bash")):
        return "sh"
    if path.endswith(".py"):
        return "py"
    if path.endswith((".mjs", ".js", ".cjs")):
        return "js"
    if "." not in os.path.basename(path):
        try:
            first = open(path, "rb").readline()
        except OSError:
            return None
        if first.startswith(b"#!"):
            if b"python" in first:
                return "py"
            if b"sh" in first:
                return "sh"
            if b"node" in first:
                return "js"
    return None


def in_scope(rel):
    parts = rel.split("/")
    if any(p in SKIP_DIRS for p in parts[:-1]):
        return False
    if rel.startswith("deploy/oneclick/vendor/"):
        return False
    b = parts[-1]
    return not (re.search(r"[-_]test\.[a-z]+$", b) or b.startswith("test_"))


def raw_calls(root):
    out = []
    for d, dirs, files in os.walk(os.path.join(root, "deploy")):
        dirs[:] = sorted(x for x in dirs if x != "node_modules")
        for f in sorted(files):
            p = os.path.join(d, f)
            rel = os.path.relpath(p, root).replace(os.sep, "/")
            k = kind(p)
            if not k or not in_scope(rel):
                continue
            try:
                text = open(p, encoding="utf-8").read()
            except (OSError, UnicodeDecodeError):
                continue
            if not CF_TELL.search(text):
                continue
            for n, line in enumerate(text.splitlines(), 1):
                s = line.strip()
                if not s or s.startswith("#") or s.startswith("//") or s.startswith("*"):
                    continue
                if k == "sh":
                    hit = SH_CALL.search(line.replace("cf_curl", "cf-curl"))
                elif k == "py":
                    hit = PY_CALL.search(line) or (re.search(r"curl ", line) and SH_CALL.search(line))
                else:
                    hit = JS_CALL.search(line)
                if hit:
                    out.append((rel, n, line.strip()))
    return out


def read_allow(root):
    entries, bad = [], []
    p = os.path.join(root, ALLOW)
    for n, line in enumerate(open(p, encoding="utf-8").read().splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        f = [x.strip() for x in line.split(" | ", 2)]
        if len(f) != 3 or not all(f):
            bad.append("%s:%d: not `<file> | <text> | <reason>`: %s" % (ALLOW, n, line))
            continue
        entries.append({"file": f[0], "text": f[1], "reason": f[2], "line": n, "used": 0})
    return entries, bad


def audit(root, verbose=False):
    calls = raw_calls(root)
    entries, problems = read_allow(root)
    for rel, n, s in calls:
        e = next((e for e in entries if e["file"] == rel and e["text"] in s), None)
        if e:
            e["used"] += 1
            if verbose:
                print("allowed  %s:%d (%s): %s" % (rel, n, e["reason"], s[:160]))
        else:
            problems.append("raw Cloudflare-file call outside the helpers: %s:%d: %s" % (rel, n, s[:200]))
    for e in entries:
        if not e["used"]:
            problems.append("%s:%d: stale entry, it matches no line: %s | %s" % (ALLOW, e["line"], e["file"], e["text"]))
    return calls, problems


def self_test():
    fails = 0
    t = tempfile.mkdtemp(prefix="cfaudit.")
    try:
        os.makedirs(os.path.join(t, "deploy", "tests"))
        os.makedirs(os.path.join(t, "deploy", "x", "tests"))
        w = lambda rel, s: open(os.path.join(t, rel), "w").write(s)
        w("deploy/a.sh", '#!/bin/bash\nAPI=https://api.cloudflare.com/client/v4\nout=$(curl -q -s "$API/zones")\n# curl in a comment\ncf_curl -s "$API/x"\n')
        w("deploy/b.py", 'import os\nT = os.environ["CLOUDFLARE_API_TOKEN"]\nurllib.request.urlopen(req)\ncf_retry.urlopen(req)\n')
        w("deploy/c.mjs", "const API = 'https://api.cloudflare.com/client/v4';\nawait fetch(API);\nawait cfRetryFetch(API, {});\n")
        w("deploy/d.sh", '#!/bin/bash\ncurl -q -s https://example.com/\n')  # no Cloudflare tell: out of scope
        w("deploy/x/tests/e.sh", '#!/bin/bash\ncurl -q -s https://api.cloudflare.com/client/v4/x\n')  # a test: out of scope
        w(ALLOW, "deploy/c.mjs | await fetch(API) | self-test entry\ndeploy/a.sh | no such text | stale\n")
        calls, problems = audit(t)
        got = sorted((r, n) for r, n, _ in calls)
        want = [("deploy/a.sh", 3), ("deploy/b.py", 3), ("deploy/c.mjs", 2)]
        if got != want:
            fails += 1
            print("FAIL self-test: raw calls %r, want %r" % (got, want))
        flagged = sorted(p.split(": ")[1] for p in problems if p.startswith("raw "))
        if flagged != ["deploy/a.sh:3", "deploy/b.py:3"]:
            fails += 1
            print("FAIL self-test: flagged %r" % flagged)
        if not any("stale entry" in p for p in problems):
            fails += 1
            print("FAIL self-test: a stale allowlist entry was not flagged")
    finally:
        shutil.rmtree(t)
    print("cf-api-audit self-test: %d failure(s)" % fails)
    return fails


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(1 if self_test() else 0)
    calls, problems = audit(ROOT, verbose="--list" in sys.argv)
    for p in problems:
        print("FAIL " + p)
    print("cf-api audit: %d raw call(s) in Cloudflare files, %d problem(s)" % (len(calls), len(problems)))
    sys.exit(1 if problems else 0)
