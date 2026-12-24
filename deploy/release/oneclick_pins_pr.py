#!/usr/bin/env python3
"""The pull-request job of .github/workflows/oneclick-pins.yml (#4553).

Env: TAG, PIN_MANIFEST, PIN_A_MANIFEST (checked again here by pattern) and GH_APP_PRIVATE_KEY.
It changes only the three lines of deploy/oneclick/wrangler.toml, on a branch of its own, and opens
one pull request with the GitHub App. It never approves, enables auto-merge, merges or writes to main.
One pull request per tag: none is added while one is open, or while a closed one still has its
branch. Delete the branch release-pins/<tag> to run a closed tag again. A run that failed part
way is safe to run again.

The App identity and the secret pin are the ones of the conformance results PR (tests/conformance).
This caller asks the installation token for contents and pull requests only.
"""
import base64
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
for _d in ("round", "broker"):
    sys.path.insert(0, os.path.join(ROOT, "tests", "conformance", _d))

REPO = "skyphusion-labs/pagefeather"
FILE = "deploy/oneclick/wrangler.toml"
BASE = "main"
PERMS = {"contents": "write", "pull_requests": "write"}
KEYS = ("BUNDLE_VERSION", "BUNDLE_MANIFEST_SHA256", "A_BUNDLE_MANIFEST_SHA256")
TAG_RE = re.compile(r"v[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}")
SHA_RE = re.compile(r"[0-9a-f]{64}")


class Stop(Exception):
    """A fixed code."""


def _line(key):
    return re.compile(r'^%s = "([^"\n]*)"$' % key, re.M)


def set_pins(text, tag, sha, a_sha):
    """The new file text, or None when the tag is not newer than the pinned release."""
    now = {}
    for k in KEYS:
        found = _line(k).findall(text)
        if len(found) != 1:
            raise Stop("PIN_LINES")
        now[k] = found[0]
    if any(now.values()):
        if not all(now.values()) or not TAG_RE.fullmatch(now["BUNDLE_VERSION"]):
            raise Stop("PINS_ON_MAIN_BAD")
        if [int(x) for x in tag[1:].split(".")] <= [int(x) for x in now["BUNDLE_VERSION"][1:].split(".")]:
            return None
    for k, v in zip(KEYS, (tag, sha, a_sha)):
        text = _line(k).sub(lambda _m, k=k, v=v: '%s = "%s"' % (k, v), text)
    return text


def body(tag):
    return ("Sets `BUNDLE_VERSION`, `BUNDLE_MANIFEST_SHA256` and `A_BUNDLE_MANIFEST_SHA256` in `%s` from release %s.\n\n"
            "Written by the oneclick-pins workflow. It checked both manifests against the sums files of the release and verified the attestation of those files. "
            "The release is not finished until this pull request has merged.\n\nRefs #4553.\n\n"
            "## Rehearsal\n\nrehearsal: none -- three release settings, compared with the sums files of the release by CI\n" % (FILE, tag))


def open_pins_pr(api, tag, sha, a_sha):
    """Returns the words to print. `api(method, path, body) -> (status, json)`."""
    if not (TAG_RE.fullmatch(tag) and SHA_RE.fullmatch(sha) and SHA_RE.fullmatch(a_sha)):
        raise Stop("INPUT_BAD")   # before any API call
    r = "/repos/%s" % REPO
    branch = "release-pins/%s" % tag

    def call(method, path, want, data=None, code="API"):
        c, d = api(method, r + path, data)
        if c not in want:
            raise Stop(code)
        return c, d

    def read(ref):
        _, d = call("GET", "/contents/%s?ref=%s" % (FILE, ref), (200,), code="API_READ")
        return base64.b64decode(d["content"]).decode(), d["sha"]

    _, prs = call("GET", "/pulls?head=%s:%s&state=all&per_page=100" % (REPO.split("/")[0], branch), (200,), code="API_PULLS")
    if not isinstance(prs, list):
        raise Stop("API_PULLS")
    have_branch, _ = call("GET", "/git/ref/heads/%s" % branch, (200, 404), code="API_BRANCH")
    # GitHub lists a closed pull request here after its branch is deleted, so the branch decides.
    for pr in prs:
        if pr["state"] == "open" or have_branch == 200:
            return "a pull request for %s exists already: #%d (%s); nothing to do" % (tag, pr["number"], pr["state"])
    _, ref = call("GET", "/git/ref/heads/%s" % BASE, (200,), code="API_BASE_REF")
    head = ref["object"]["sha"]
    text, _ = read(head)
    want = set_pins(text, tag, sha, a_sha)
    if want is None:
        return "%s is not newer than the release pinned on %s; nothing to do" % (tag, BASE)
    if have_branch == 404:
        call("POST", "/git/refs", (201,), {"ref": "refs/heads/" + branch, "sha": head}, "API_BRANCH")
    else:   # a run that stopped part way: the branch may hold our one file and nothing else
        _, cmp_ = call("GET", "/compare/%s...%s" % (BASE, branch), (200,), code="API_COMPARE")
        if [f["filename"] for f in cmp_["files"]] not in ([], [FILE]):
            raise Stop("BRANCH_HAS_OTHER_CHANGES")
    have, blob = read(branch)
    if have != want:
        call("PUT", "/contents/%s" % FILE, (200, 201), {"message": "chore(release): set the one-click download settings to %s" % tag, "branch": branch, "sha": blob,
                                                        "content": base64.b64encode(want.encode()).decode()}, "API_COMMIT")
    _, pr = call("POST", "/pulls", (201,), {"title": "chore(release): set the one-click download settings to %s" % tag, "head": branch, "base": BASE, "body": body(tag)}, "API_PR")
    return "opened #%d" % pr["number"]


def main(environ=None, api=None):
    environ = os.environ if environ is None else environ
    args = [environ.get(n, "") for n in ("TAG", "PIN_MANIFEST", "PIN_A_MANIFEST")]
    if api is None:
        import app_auth
        import collect_main
        import pins
        try:
            key = pins.load_secrets(collect_main.PR_SECRETS, environ)["GH_APP_PRIVATE_KEY"]
        except Exception:
            print("oneclick-pins: PIN_REFUSED GH_APP_PRIVATE_KEY")
            return 1
    try:
        if not (TAG_RE.fullmatch(args[0]) and SHA_RE.fullmatch(args[1]) and SHA_RE.fullmatch(args[2])):
            raise Stop("INPUT_BAD")
        api = api or app_auth.installation_api(collect_main.GH_APP_ID, key, REPO, perms=PERMS)
        print("oneclick-pins: " + open_pins_pr(api, *args))
    except (Stop, ValueError) as e:
        print("oneclick-pins: %s" % e)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
