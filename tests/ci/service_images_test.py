#!/usr/bin/env python3
"""#3713: tests for tests/ci/service_images.py: the repo passes, and each planted defect fails by name.

    python3 -I tests/ci/service_images_test.py
"""
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CHECK = os.path.join(HERE, "service_images.py")
REF = "ghcr.io/skyphusion-labs/x:1"
DIG = "sha256:" + "a" * 64
PIN = "%s@%s" % (REF, DIG)
LINE = "%s %s up.example/x\n" % (REF, DIG)
WF = "jobs:\n  a:\n    services:\n      db:\n        image: %s\n"
fails = 0


def case(name, wf, needle=None, listed=LINE):
    global fails
    with tempfile.TemporaryDirectory(prefix="svcimg-") as d:
        os.makedirs(os.path.join(d, ".github", "workflows"))
        os.makedirs(os.path.join(d, "tests", "ci"))
        with open(os.path.join(d, ".github", "workflows", "w.yml"), "w") as f:
            f.write(wf)
        with open(os.path.join(d, "tests", "ci", "service-images.txt"), "w") as f:
            f.write(listed)
        report(name, subprocess.run([sys.executable, "-I", CHECK, d], capture_output=True, text=True), needle)


def report(name, p, needle):
    global fails
    out = p.stdout + p.stderr
    ok = p.returncode == (1 if needle else 0) and (needle or "service-images: ok") in out
    fails += not ok
    print("%s %s%s" % ("ok  " if ok else "FAIL", name, "" if ok else ": exit %d\n%s" % (p.returncode, out)))


report("this repo", subprocess.run([sys.executable, "-I", CHECK], capture_output=True, text=True), None)
case("control: the pinned mirror image", WF % PIN)
case("control: quoted, with a comment", WF % ('"%s" # why' % PIN))
case("the old ECR Public image", WF % PIN + WF % "public.ecr.aws/docker/library/mysql:8.4", "`public.ecr.aws/docker/library/mysql:8.4` is not a pinned")
case("a Docker Hub image", WF % PIN + WF % "mysql:8.4", "`mysql:8.4` is not a pinned")
case("the mirror with a tag only", WF % REF, "is not a pinned")
case("the mirror with another digest", WF % PIN.replace("a" * 64, "b" * 64), "is not a pinned")
case("a job container", WF % PIN + "    container: node:22\n", "container `node:22` is not a pinned")
case("a flow mapping", WF % PIN + "    services: {db: {image: x}}\n", "services `{db: {image: x}}` is not a pinned")
case("a listed image that no workflow uses", WF % PIN, "is in no workflow", LINE + LINE.replace(":1 ", ":2 "))
case("a list line with no digest", WF % PIN, "service-images.txt:2: want", LINE + "ghcr.io/skyphusion-labs/y:1 latest up\n")
case("no image at all", "jobs: x\n", "could not measure", "# none\n")
print("service_images_test: %s" % ("FAIL, %d case(s)" % fails if fails else "ok"))
sys.exit(1 if fails else 0)
