#!/usr/bin/env python3
"""The text of every planned job and its sha256 (#2761 item 1). Port of the lead kit render.py.

  render_jobs(plan, conformance_dir=None) -> {job name: (text, sha256 hex)}
  check_receipt(rendered, receipt_jobs)   -> list of (code, job, text); empty means every hash equals the preflight receipt

The text comes from preflight.build_text, the one function that makes what a box is given. preflight.py is NOT edited and is not imported here:
importing it blocks the network in the importing process (its offline guard), so a child process `python3 -I -c` imports it, reads the plan from stdin
and writes {name: text} as JSON to stdout. build_text(job, plan_dir) uses plan_dir only for a job with a `script`; every job of this planner has `inputs`
instead, so plan_dir is an empty temporary directory under TMPDIR and no lead directory is needed. The child gets a scrubbed environment (no secret reaches it).

  python3 -I render.py --plan plan.json --receipt preflight-receipt.json --out DIR      writes DIR/<job>.sh; exit 1 on any mismatch
"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from kinds import Refused, safe  # noqa: E402
import plan as P  # noqa: E402

CONFORMANCE_DIR = os.path.dirname(HERE)   # tests/conformance, where preflight.py and box-job.sh live

_CHILD = r"""
import json, sys, tempfile
sys.path.insert(0, sys.argv[1])
import preflight
plan = json.load(sys.stdin)
with tempfile.TemporaryDirectory() as d:
    out = {j["name"]: preflight.build_text(j, d) for j in plan["jobs"]}
sys.stdout.write(json.dumps(out))
"""


def render_jobs(plan, conformance_dir=None):
    P.validate_plan(plan)   # never render a plan that was not checked
    cd = conformance_dir or CONFORMANCE_DIR
    env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "LANG": "C"}
    if os.environ.get("TMPDIR"):
        env["TMPDIR"] = os.environ["TMPDIR"]
    try:
        r = subprocess.run([sys.executable, "-I", "-c", _CHILD, cd], input=json.dumps(plan), capture_output=True, text=True, env=env, timeout=300)
    except (OSError, subprocess.SubprocessError):
        raise Refused("RENDER_FAILED", "the render child could not run")
    if r.returncode != 0:
        raise Refused("RENDER_FAILED", "preflight.build_text failed in the render child")   # its stderr is not echoed
    try:
        texts = json.loads(r.stdout)
    except ValueError:
        raise Refused("RENDER_FAILED", "the render child answered with something that is not JSON")
    out = {}
    for j in plan["jobs"]:
        t = texts.get(j["name"])
        if not isinstance(t, str) or not t:
            raise Refused("RENDER_EMPTY", "a job rendered no text", j["name"])
        # the header must carry PF_SHA exactly (a box without it dies at exit 9)
        if ("PF_SHA='%s'" % j["inputs"]["PF_SHA"]) not in t.splitlines():
            raise Refused("RENDER_NO_PF_SHA", "the rendered text lacks the PF_SHA header line", j["name"])
        # and MODE exactly (#3376): a box without it takes the default round and a canary would never fail fast
        if ("MODE='%s'" % j["inputs"]["MODE"]) not in t.splitlines():
            raise Refused("RENDER_NO_MODE", "the rendered text lacks the MODE header line", j["name"])
        out[j["name"]] = (t, hashlib.sha256(t.encode()).hexdigest())
    return out


def check_receipt(rendered, receipt_jobs):
    """The preflight receipt holds {job: sha256}. Every rendered job must match, and the receipt may hold no job the plan lacks."""
    bad = []
    for n, (_, h) in sorted(rendered.items()):
        if receipt_jobs.get(n) != h:
            bad.append(("RECEIPT_MISMATCH", n, "the rendered text does not hash to the receipt" if n in receipt_jobs else "the receipt has no entry for this job"))
    for n in sorted(set(receipt_jobs) - set(rendered)):
        bad.append(("RECEIPT_EXTRA", safe(n), "the receipt names a job that is not in the plan"))
    return bad


def main(argv):
    a = dict(zip(argv[0::2], argv[1::2]))
    if not all(k in a for k in ("--plan", "--receipt", "--out")):
        print(__doc__)
        return 2
    try:
        plan = json.load(open(a["--plan"]))
        want = json.load(open(a["--receipt"]))["receipt"]["jobs"]
        rendered = render_jobs(plan)
    except (OSError, ValueError, KeyError, TypeError):
        print("REFUSED FILE_BAD: the plan or the receipt is unreadable or has the wrong shape")
        return 1
    except Refused as e:
        print("REFUSED %s" % e)
        return 1
    os.makedirs(a["--out"], exist_ok=True)
    for n, (t, h) in sorted(rendered.items()):
        with open(os.path.join(a["--out"], n + ".sh"), "w") as f:
            f.write(t)
        print("%s %s %s" % (n, h[:12], "ok" if want.get(n) == h else "BAD"))
    bad = check_receipt(rendered, want)
    for code, n, text in bad:
        print("FAIL %s [%s] %s" % (code, safe(n), text))
    print("render %s %d jobs" % ("PASS" if not bad else "FAIL %d" % len(bad), len(rendered)))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
