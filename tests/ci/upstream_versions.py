#!/usr/bin/env python3
"""Open an issue when WordPress or WooCommerce has a newer release than the pin in runtime/build.sh (#5047).

It opens issues only. It never pushes, opens no pull request, downloads no release and names no hash (threat model TM-CF1229,
SM-17 and N18). Upstream text is never printed and never copied into an issue: a version is parsed to integers, and every
title and body is made from those integers. A failure is a red run with a fixed code, never "nothing to do". A red end also makes sure that one
open issue says so (RED_TITLE). Only issues that the workflow's own bot opened count: anybody can open an issue with a fixed title.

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
BOT = "app/github-actions"  # the author.login that gh gives for an issue a workflow opened (measured on #4858)
RED_TITLE = "upstream: the watcher run is red"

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


def readable(text):
    """(release or None, this entry did not parse). One unknown entry does not hide the others."""
    try:
        return parse(text), False
    except Red:
        return None, True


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
    """(newest stable release, every release listed, an entry did not parse) from core/version-check."""
    offers = load(body).get("offers")
    if not isinstance(offers, list) or not offers:
        raise Red("UPSTREAM_PARSE")
    read = [readable(o.get("version") if isinstance(o, dict) else None) for o in offers]
    found = [v for v, _ in read if v is not None]
    return (max(found, key=key) if found else None), found, any(bad for _, bad in read)


def woo_versions(body):
    """(newest stable release or None, every release listed, an entry did not parse) from the plugin information answer."""
    data = load(body)
    listed = data.get("versions")
    if not isinstance(listed, dict) or not listed:
        raise Red("UPSTREAM_PARSE")
    read = [readable(k) for k in listed if k != "trunk"]
    stable, _ = readable(data.get("version"))
    return stable, [v for v, _ in read if v is not None], stable is None or any(bad for _, bad in read)


def newer(pin, stable, found):
    """[(kind, version)]: the newest patch on the pinned branch first, then the newest stable release."""
    on_branch = [v for v in found if v[:2] == pin[:2]]
    if not on_branch:
        raise Red("UPSTREAM_NO_BRANCH")
    patch = max(on_branch, key=key)
    if key(patch) < key(pin) or (stable is not None and key(stable) < key(pin)):
        raise Red("UPSTREAM_LOWER")
    out = []
    if key(patch) > key(pin):
        out.append(("patch", patch))
    if stable is not None and key(stable) > key(pin) and key(stable) != key(patch):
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


def exists(run, repo, wanted, state="all"):
    """An issue with exactly this title that the workflow's bot opened. Another author's issue does not count."""
    try:
        res = run(["issue", "list", "--repo", repo, "--state", state, "--search", '"%s" in:title author:%s' % (wanted, BOT), "--json", "title,author", "--limit", "100"])
        if res.returncode != 0:
            raise Red("UPSTREAM_LOOKUP")
        found = [(i["title"], i["author"]["login"], i["author"]["is_bot"]) for i in json.loads(res.stdout)]
        return any(t == wanted and login == BOT and is_bot is True for t, login, is_bot in found)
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


def red_text(failures):
    lines = ["The daily watcher (`.github/workflows/upstream-versions.yml`) ended red. It can miss a new release until this is fixed.", ""]
    lines += ["- %s: `%s`" % f for f in failures]
    lines += ["", "Read the log of the last run. Close this issue after the cause is fixed. If a later run is red, the watcher opens a new one."]
    return "\n".join(lines) + "\n"


def alert(repo, dry_run, failures, run, out):
    """One open issue for a red watcher. No comment on a later day. If this fails, the red run is all there is."""
    try:
        if exists(run, repo, RED_TITLE, state="open"):
            out("an open issue says already that the watcher is red")
        elif dry_run:
            out("would open: %s" % RED_TITLE)
        else:
            create(run, repo, RED_TITLE, red_text(failures))
            out("opened: %s" % RED_TITLE)
    except Red as e:
        out("::error::upstream_versions alert: %s" % e.args[0])


def watch(repo, dry_run, build_text, get=fetch, run=gh, out=print):
    """Exit status. One product that fails does not stop the other."""
    failures = []

    def fail(product, code):
        failures.append((product, code))
        out("::error::upstream_versions %s: %s" % (product, code))

    for product, url, versions, names in PRODUCTS:
        try:
            pin = read_pin(build_text, names[0])
            stable, listed, unread = versions(get(url))
            if unread:
                fail(product, "UPSTREAM_PARSE")  # what did parse is still reported below
            found = newer(pin, stable, listed)
            if not found and not unread:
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
            fail(product, e.args[0])
        except Exception:
            fail(product, "UPSTREAM_INTERNAL")  # no traceback: it can hold upstream text
    if failures:
        alert(repo, dry_run, failures, run, out)
    return 1 if failures else 0


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--repo", required=True)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    try:
        with open(BUILD, encoding="utf-8") as f:
            text = f.read()
    except (OSError, UnicodeError):
        text = ""  # each product is then UPSTREAM_PIN, with the alert issue
    return watch(a.repo, a.dry_run, text)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
