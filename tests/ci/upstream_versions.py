#!/usr/bin/env python3
"""Open an issue when WordPress or WooCommerce has a newer release than the pin in runtime/build.sh (#5047).

It opens issues only. It never pushes, opens no pull request, downloads no release and names no hash (threat model TM-CF1229,
SM-17 and N18). Upstream text is never printed and never copied into an issue: a version is parsed to integers, and every
title and body is made from those integers. A failure is a red run with a fixed code, never "nothing to do".

  python3 -I tests/ci/upstream_versions.py --repo OWNER/NAME [--dry-run]

--dry-run reads upstream and looks up the issues, prints the titles it would open, and creates nothing.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BUILD = os.path.join(ROOT, "runtime", "build.sh")
API = "https://api.wordpress.org/"
CORE_URL = API + "core/version-check/1.7/"
WOO_URL = API + "plugins/info/1.2/?action=plugin_information&slug=woocommerce"
USER_AGENT = "upstream-version-check"
MAX_BYTES = 4 * 1024 * 1024  # the plugin answer was 119 KiB on 2026-12-29
READ_SECONDS = 60
ASSIGNEE = "skyphusion-mackaye"

RELEASE = re.compile(r"[0-9]{1,4}(\.[0-9]{1,4}){1,3}")
PRERELEASE = re.compile(r"[0-9]{1,4}(\.[0-9]{1,4}){1,3}-(alpha|beta|rc|dev)([.-]?[0-9]{1,4})?", re.IGNORECASE)


class Red(Exception):
    """A fixed code. It never carries upstream text."""


def parse(text):
    """A release as a tuple of integers, None for a pre-release, UPSTREAM_PARSE for anything else."""
    if isinstance(text, str):
        if RELEASE.fullmatch(text):
            return tuple(int(p) for p in text.split("."))
        if PRERELEASE.fullmatch(text):
            return None
    raise Red("UPSTREAM_PARSE")


def release(text):
    v = parse(text)
    if v is None:
        raise Red("UPSTREAM_PARSE")
    return v


def key(v):
    return v + (0,) * (4 - len(v))


def show(v):
    return ".".join(str(p) for p in v)


def read_pin(build_text, name):
    found = re.findall(r"^%s=(.*)$" % name, build_text, re.MULTILINE)
    if len(found) != 1 or not RELEASE.fullmatch(found[0]):
        raise Red("UPSTREAM_PIN")
    return tuple(int(p) for p in found[0].split("."))


def fetch(url):
    """The body of one upstream answer, bounded in time and size."""
    end = time.monotonic() + READ_SECONDS
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=30) as res:
            if res.status != 200 or not res.geturl().startswith(API):
                raise Red("UPSTREAM_FETCH")
            body = b""
            while True:
                chunk = res.read1(65536)
                if not chunk:
                    return body
                body += chunk
                if len(body) > MAX_BYTES or time.monotonic() > end:
                    raise Red("UPSTREAM_FETCH")
    except Red:
        raise
    except Exception:
        raise Red("UPSTREAM_FETCH")


def load(body):
    try:
        data = json.loads(body)
    except (ValueError, RecursionError):
        raise Red("UPSTREAM_PARSE")
    if not isinstance(data, dict):
        raise Red("UPSTREAM_PARSE")
    return data


def core_versions(body):
    """(newest stable release, every release listed) from core/version-check."""
    offers = load(body).get("offers")
    if not isinstance(offers, list) or not offers or not all(isinstance(o, dict) for o in offers):
        raise Red("UPSTREAM_PARSE")
    found = [v for v in (parse(o.get("version")) for o in offers) if v is not None]
    if not found:
        raise Red("UPSTREAM_PARSE")
    return max(found, key=key), found


def woo_versions(body):
    """(newest stable release, every release listed) from the plugin information answer."""
    data = load(body)
    listed = data.get("versions")
    if not isinstance(listed, dict) or not listed:
        raise Red("UPSTREAM_PARSE")
    found = [v for v in (parse(k) for k in listed if k != "trunk") if v is not None]
    return release(data.get("version")), found


def newer(pin, stable, found):
    """[(kind, version)]: the newest patch on the pinned branch first, then the newest stable release."""
    on_branch = [v for v in found if v[:2] == pin[:2]]
    if not on_branch:
        raise Red("UPSTREAM_NO_BRANCH")
    patch = max(on_branch, key=key)
    if key(patch) < key(pin) or key(stable) < key(pin):
        raise Red("UPSTREAM_LOWER")
    out = []
    if key(patch) > key(pin):
        out.append(("patch", patch))
    if key(stable) > key(pin) and key(stable) != key(patch):
        out.append(("stable", stable))
    return out


def title(product, kind, v):
    if kind == "patch":
        return "upstream: %s %s is a new patch release on the pinned branch %d.%d" % (product, show(v), v[0], v[1])
    return "upstream: %s %s is a new stable release" % (product, show(v))


def body_text(product, kind, v, pin, names):
    version_name, hash_name = names
    lines = [
        "The daily watcher (`.github/workflows/upstream-versions.yml`) found %s %s upstream. `runtime/build.sh` pins %s." % (product, show(v), show(pin)),
        "",
        "This is a patch release on the pinned branch, so it is the more urgent kind." if kind == "patch"
        else "This is the newest stable release, outside the pinned branch or above its newest patch.",
        "",
        "To take it, a person changes `%s` and `%s` in a reviewed pull request. The pull request records two downloads, made at" % (version_name, hash_name),
        "different times (the author and a CI job), that have the same hash.",
    ]
    if product == "WordPress":
        lines.append("For WordPress, the download also agrees with the `.sha1` file that wordpress.org publishes.")
    lines += ["", "The watcher does not download the release and does not give a hash.", "",
              "To decline this version, close the issue. The watcher does not open it again."]
    return "\n".join(lines) + "\n"


def gh(args, stdin=None):
    return subprocess.run(["gh"] + args, input=stdin, capture_output=True, text=True, timeout=60)


def exists(run, repo, wanted):
    """An issue with exactly this title, open or closed."""
    try:
        res = run(["issue", "list", "--repo", repo, "--state", "all", "--search", '"%s" in:title' % wanted, "--json", "title", "--limit", "100"])
        if res.returncode != 0:
            raise Red("UPSTREAM_LOOKUP")
        return any(i["title"] == wanted for i in json.loads(res.stdout))
    except Red:
        raise
    except Exception:
        raise Red("UPSTREAM_LOOKUP")


def create(run, repo, wanted, text):
    try:
        res = run(["issue", "create", "--repo", repo, "--title", wanted, "--assignee", ASSIGNEE, "--body-file", "-"], text)
    except Exception:
        raise Red("UPSTREAM_CREATE")
    if res.returncode != 0:
        raise Red("UPSTREAM_CREATE")


PRODUCTS = (
    ("WordPress", CORE_URL, core_versions, ("WP_VERSION", "WP_SHA1")),
    ("WooCommerce", WOO_URL, woo_versions, ("WOO_VERSION", "WOO_SHA256")),
)


def watch(repo, dry_run, build_text, get=fetch, run=gh, out=print):
    """Exit status. One product that fails does not stop the other."""
    failed = 0
    for product, url, versions, names in PRODUCTS:
        try:
            pin = read_pin(build_text, names[0])
            found = newer(pin, *versions(get(url)))
            if not found:
                out("%s: pin %s, nothing newer" % (product, show(pin)))
            for kind, v in found:
                wanted = title(product, kind, v)
                # One issue for each version: a version that already has an issue of either kind stays quiet.
                if any(exists(run, repo, title(product, k, v)) for k in ("patch", "stable")):
                    out("%s: an issue is there already for %s" % (product, show(v)))
                elif dry_run:
                    out("would open: %s" % wanted)
                else:
                    create(run, repo, wanted, body_text(product, kind, v, pin, names))
                    out("opened: %s" % wanted)
        except Red as e:
            failed = 1
            out("::error::upstream_versions %s: %s" % (product, e.args[0]))
    return failed


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--repo", required=True)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    try:
        with open(BUILD, encoding="utf-8") as f:
            text = f.read()
    except (OSError, UnicodeError):
        print("::error::upstream_versions: UPSTREAM_PIN")
        return 1
    return watch(a.repo, a.dry_run, text)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
