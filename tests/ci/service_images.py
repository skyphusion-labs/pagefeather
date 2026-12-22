#!/usr/bin/env python3
"""The service images of the workflows come from our GHCR mirror, pinned by digest (#3713).

An anonymous pull from a public registry has a data limit for each runner address. When it is reached, "Initialize containers"
fails, no test runs, and the merge queue drops the pull request. So each `image:` and `container:` value in a workflow must
be a line of tests/ci/service-images.txt, as `mirror:tag@digest`, and each line there must be in use.

  python3 -I tests/ci/service_images.py [ROOT]     check the repo, offline (exit 1 on a failure)
  python3 -I tests/ci/service_images.py --resolve  read each listed digest from GHCR with no credentials, as a runner does
Standard library only, so the workflows are read by line: a flow mapping (`services: {`) is refused, not parsed.
"""
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
LIST = "tests/ci/service-images.txt"
MIRROR = "ghcr.io/skyphusion-labs/"
KEY = re.compile(r"""^\s*(?:-\s+)?["']?(image|container|services)["']?\s*:(?:\s+(.*?))?\s*$""")
ACCEPT = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json"


def pins(root):
    """[(mirror:tag, digest)] of the list, and its errors."""
    out, errs = [], []
    with open(os.path.join(root, LIST), encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            if not line.strip() or line.startswith("#"):
                continue
            w = line.split()
            if len(w) != 3 or not re.fullmatch(re.escape(MIRROR) + r"[a-z0-9-]+:[\w.-]+", w[0]) or not re.fullmatch(r"sha256:[0-9a-f]{64}", w[1]):
                errs.append("%s:%d: want `%s<name>:<tag> sha256:<64 hex> <upstream>`" % (LIST, n, MIRROR))
            else:
                out.append((w[0], w[1]))
    return out, errs


def check(root):
    listed, errs = pins(root)
    want = {"%s@%s" % p for p in listed}
    used = set()
    d = os.path.join(root, ".github", "workflows")
    for name in sorted(os.listdir(d)):
        if not name.endswith((".yml", ".yaml")):
            continue
        with open(os.path.join(d, name), encoding="utf-8") as f:
            for n, line in enumerate(f, 1):
                m = KEY.match(line)
                if not m:
                    continue
                value = re.sub(r"(^|\s+)#.*$", "", m.group(2) or "").strip("\"'")
                if not value:
                    continue
                if value in want:
                    used.add(value)
                else:
                    errs.append("%s:%d: %s `%s` is not a pinned mirror image of %s" % (name, n, m.group(1), value, LIST))
    errs += ["%s: `%s` is in no workflow" % (LIST, v) for v in sorted(want - used)]
    return errs, len(used)


def resolve(root):
    listed, errs = pins(root)
    for ref, digest in listed:
        repo = ref[len("ghcr.io/"):].rsplit(":", 1)[0]
        try:
            with urllib.request.urlopen("https://ghcr.io/token?service=ghcr.io&scope=repository:%s:pull" % repo, timeout=20) as r:
                token = json.load(r)["token"]
            req = urllib.request.Request("https://ghcr.io/v2/%s/manifests/%s" % (repo, digest), headers={"Authorization": "Bearer " + token, "Accept": ACCEPT})
            with urllib.request.urlopen(req, timeout=20) as r:
                got = "sha256:" + hashlib.sha256(r.read()).hexdigest()
        except (urllib.error.URLError, OSError) as e:
            errs.append("%s@%s does not resolve with no credentials: %s" % (ref, digest, e))
            continue
        if got != digest:
            errs.append("%s: got %s, want %s" % (ref, got, digest))
        else:
            print("resolved %s@%s" % (ref, digest))
    return errs, len(listed)


def main(argv):
    live = "--resolve" in argv
    rest = [a for a in argv if a != "--resolve"]
    errs, n = (resolve if live else check)(rest[0] if rest else ROOT)
    if not n:
        errs.append("no image found: could not measure")
    for e in errs:
        print("service-images FAIL: " + e, file=sys.stderr)
    if not errs:
        print("service-images: ok, %d image(s)" % n)
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
