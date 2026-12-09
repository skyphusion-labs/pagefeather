#!/usr/bin/env python3
"""#1889 A1: no file on the up.sh path names a Skyphusion zone, account or subdomain, as a value OR in a comment.

  python3 -I deploy/wfp/tests/no-skyphusion-defaults-test.py

The path is every file of deploy/wfp (lib.sh, up.sh, down.sh, site.sh, site, kind-a.sh, check.py, both Terraform roots, the
templates and the guide) except tests/, results/ and reference.env, plus every file lib.sh, up.sh, site.sh, site, down.sh and
kind-a.sh source from outside deploy/wfp. reference.env is the ONE file allowed to name them. Comments are scanned too (no
attempt to tell a comment from a value: the comments are worded without the names).

The test then PUTS EACH DEFAULT BACK, one at a time, in a copy of the scanned files, and requires the scan to go red on it:
the old saas_zone_id default, the old saas_fallback_hostname default, the old lib.sh WFP_SUBDOMAIN default, the old check.py
WFP_SUBDOMAIN default (the four defaults of the issue), and the account and phase B zone ids of reference.env.
"""
import os
import re
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
NAMES = {
    "the SaaS zone id": "a18f75d980042a17bec427edc6b04592",
    "skyphusionwp.dev": "skyphusionwp.dev",
    "skyphusion.org": "skyphusion.org",
    "the reference account id": "fabcb25d9c7eb087110ec474a03e50d2",
    "the phase B test zone id": "3b58b52bd324332fb56b3ab685588c76",
}
SKIP_DIRS = {"tests", "results", "node_modules", ".terraform", "gen", ".git"}
ENTRIES = ["lib.sh", "up.sh", "down.sh", "site.sh", "site", "kind-a.sh"]
SRC_RE = re.compile(r'^\s*\.\s+"?\$(?:\{?WFP\}?|\{?ROOT\}?)/([A-Za-z0-9_./-]+)"?', re.M)

fails = 0


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-500:] + ")") if detail else ""))
        fails += 1


def path_files(root):
    """Relative paths of every file on the up.sh path under root."""
    out = set()
    base = os.path.join(root, "deploy", "wfp")
    for d, dirs, files in os.walk(base):
        dirs[:] = [x for x in dirs if x not in SKIP_DIRS]
        for f in files:
            rel = os.path.relpath(os.path.join(d, f), root)
            if rel != os.path.join("deploy", "wfp", "reference.env"):
                out.add(rel)
    for e in ENTRIES:
        p = os.path.join(base, e)
        if not os.path.isfile(p):
            continue
        text = open(p, encoding="utf-8", errors="replace").read()
        for m in SRC_RE.finditer(text):
            frag = m.group(1)
            # $WFP/../x is deploy/x; $ROOT/x is x
            rel = os.path.normpath(os.path.join("deploy", "wfp", frag)) if "$WFP" in m.group(0) or "${WFP}" in m.group(0) else os.path.normpath(frag)
            if os.path.isfile(os.path.join(root, rel)):
                out.add(rel)
    return sorted(out)


def scan(root, files):
    hits = []
    for rel in files:
        text = open(os.path.join(root, rel), encoding="utf-8", errors="replace").read()
        for label, name in NAMES.items():
            if name in text:
                hits.append("%s: %s" % (rel, label))
    return hits


files = path_files(ROOT)
for must in ("deploy/wfp/lib.sh", "deploy/wfp/up.sh", "deploy/wfp/check.py", "deploy/wfp/terraform/shared/saas-home.tf", "deploy/wfp/terraform/shared/waf.tf",
             "deploy/wfp/terraform/site/main.tf", "deploy/wfp/site", "deploy/wfp/site.sh", "deploy/wfp/kind-a.sh", "deploy/wfp/README.md", "deploy/object-time.sh", "deploy/lib/provider.sh"):
    ok("the scan covers " + must, must in files, len(files))
ok("the scan does not cover reference.env (the one allowed file)", "deploy/wfp/reference.env" not in files)
hits = scan(ROOT, files)
ok("no file on the up.sh path (%d files) names a Skyphusion zone, account or subdomain" % len(files), not hits, hits)
ref = open(os.path.join(ROOT, "deploy", "wfp", "reference.env"), encoding="utf-8").read()
ok("reference.env carries the reference values (so the scan has something to keep out)", all(v in ref for v in NAMES.values()))

# The control: put each old default back, one at a time, in a COPY, and require red.
MUT = [
    ("the old saas_zone_id default", "deploy/wfp/terraform/shared/saas-home.tf", "default     = \"\"\n  description = \"The Cloudflare for SaaS home zone", "default     = \"a18f75d980042a17bec427edc6b04592\"\n  description = \"The Cloudflare for SaaS home zone", "the SaaS zone id"),
    ("the old saas_fallback_hostname default", "deploy/wfp/terraform/shared/saas-home.tf", "default     = \"\"\n  description = \"The Cloudflare for SaaS fallback origin", "default     = \"fallback.skyphusionwp.dev\"\n  description = \"The Cloudflare for SaaS fallback origin", "skyphusionwp.dev"),
    ("the old lib.sh WFP_SUBDOMAIN default", "deploy/wfp/lib.sh", "WFP_SUBDOMAIN=${WFP_SUBDOMAIN:-}", "WFP_SUBDOMAIN=${WFP_SUBDOMAIN:-wfp-test.skyphusion.org}", "skyphusion.org"),
    ("the old check.py WFP_SUBDOMAIN default", "deploy/wfp/check.py", 'os.environ.get("WFP_SUBDOMAIN", "")', 'os.environ.get("WFP_SUBDOMAIN", "wfp-test.skyphusion.org")', "skyphusion.org"),
    ("the reference account id as a need_account fallback", "deploy/wfp/lib.sh", "ACCOUNT_ID=${ACCOUNT_ID:-${CLOUDFLARE_ACCOUNT_ID:-}}", "ACCOUNT_ID=${ACCOUNT_ID:-${CLOUDFLARE_ACCOUNT_ID:-fabcb25d9c7eb087110ec474a03e50d2}}", "the reference account id"),
    ("the phase B test zone id as a WFP_ZONE_ID fallback", "deploy/wfp/lib.sh", 'if [ -n "${WFP_ZONE_ID:-}" ]; then export TF_VAR_zone_id=$WFP_ZONE_ID; fi', 'export TF_VAR_zone_id=${WFP_ZONE_ID:-3b58b52bd324332fb56b3ab685588c76}', "the phase B test zone id"),
]
tmp = tempfile.mkdtemp(prefix="no-skyphusion-defaults.")
try:
    for label, rel, old, new, want in MUT:
        shutil.rmtree(tmp, ignore_errors=True)
        for f in files:
            dst = os.path.join(tmp, f)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy(os.path.join(ROOT, f), dst)
        p = os.path.join(tmp, rel)
        text = open(p, encoding="utf-8").read()
        if old not in text:
            ok("control: %s: the line to mutate is there" % label, False, rel)
            continue
        open(p, "w", encoding="utf-8").write(text.replace(old, new, 1))
        got = scan(tmp, files)
        ok("RED when %s is put back (%s)" % (label, "; ".join(got)), any(h.startswith(rel + ":") and want in h for h in got), got)
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print("all passed" if not fails else "%d failed" % fails)
sys.exit(1 if fails else 0)
