#!/usr/bin/env python3
"""The sha gate of START as pure functions (ernst TM-CA1216 MUST 3; #2761 item 2).

A sha is DATA, never code run on the runner (MUST 4). The first job (no secret, no environment) calls check_sha:

  1. 40 lowercase hex                                  else Refused SHA_BAD
  2. the floor is pinned                               else Refused FLOOR_UNPINNED
  3. the floor is an ancestor of (or equal to) the sha else Refused SHA_NOT_ABOVE_FLOOR. A commit this clone does not hold (a fork commit that
     GitHub serves inside the parent repo, a typo) reads here as "not above the floor": git cannot name it, so it is refused, never waved through.
  4. the sha is on the FIRST-PARENT line of refs/remotes/origin/main   "merged" (one click), else "unmerged" (the job in environment conformance-unmerged must pass first)

Every git call is an argv list, no shell, a scrubbed environment, and only a validated 40-hex sha ever reaches it.
Stdlib only; runs under `python3 -I`.
"""
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from kinds import Refused, SHA_RE  # noqa: E402

# The pinned floor: the commit where this sprint's box and scan code lands. NOT PINNED YET. The lead pins it when the box code lands (#2758 item 4); until then
# every check_sha refuses with FLOOR_UNPINNED, so a workflow built on this file cannot run by accident. The placeholder is 40 hex on purpose so the shape test holds.
FLOOR_SHA_PLACEHOLDER = "0" * 40
FLOOR_SHA = "d273d4bad52508bca4c575541cd55691a5a5d8d4"   # #3670 squash on main: the first main commit where Browser Run reports the device memory WordPress 7.2 needs, so wp media rows are valid (lead lt1218, 2026-12-21; was cc6e36e6, #2780)
# The FULL ref name. A short name like origin/main is resolved tags first, then heads, then remotes, so a tag or branch named origin/main would shadow the real
# remote-tracking branch and make an unreviewed commit read "merged" (ernst r2766 blocking 1). Nothing can shadow refs/remotes/.
MAIN_REF = "refs/remotes/origin/main"
_GIT_TIMEOUT_S = 60


def is_sha(s):
    """40 lowercase hex, nothing else (fullmatch: no trailing newline, no upper case, no short form)."""
    return isinstance(s, str) and SHA_RE.fullmatch(s) is not None


def floor_is_pinned(floor=None):
    return (FLOOR_SHA if floor is None else floor) != FLOOR_SHA_PLACEHOLDER


def _git(repo, args):
    """Runs git with an argv list; returns the exit status. A missing git, a timeout or a bad repo path is a Refused GIT_FAILED, never a False."""
    env = {"PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0", "HOME": os.environ.get("TMPDIR", "/tmp")}
    try:
        return subprocess.run(["git", "-C", repo] + args, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              timeout=_GIT_TIMEOUT_S).returncode
    except (OSError, subprocess.SubprocessError):
        raise Refused("GIT_FAILED", "git could not run")


def _require_repo(repo):
    if _git(repo, ["rev-parse", "--git-dir"]) != 0:
        raise Refused("GIT_FAILED", "the repo path is not a git repo")


def _is_ancestor(repo, older, newer):
    """True when `older` is an ancestor of (or equal to) `newer`. git exits 0 yes, 1 no, 128 for a commit it cannot name: that is NO (a commit not held is not above anything)."""
    _require_repo(repo)
    return _git(repo, ["merge-base", "--is-ancestor", older, newer]) == 0


def _first_parent_line(repo, ref):
    """The commits on the first-parent line of ref, as a set of shas. main is squash-merged by the queue, so every reviewed head is a first-parent commit; the middle
    commits of a PR that landed by a merge commit are reachable but not first-parent, and read "unmerged" here (a rebase merge puts its commits on the line: a stated limit)."""
    env = {"PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0", "HOME": os.environ.get("TMPDIR", "/tmp")}
    try:
        r = subprocess.run(["git", "-C", repo, "rev-list", "--first-parent", ref], env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=_GIT_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError):
        raise Refused("GIT_FAILED", "git could not run")
    if r.returncode != 0:
        raise Refused("GIT_FAILED", "git could not list the first-parent line of main")
    return set(r.stdout.split())


def is_merged(repo, sha, main_ref=MAIN_REF):
    """MUST 3: sha is on the first-parent line of main (the full ref). False for a sha that is not 40 hex or that the clone does not hold."""
    if not is_sha(sha):
        return False
    _require_repo(repo)
    if _git(repo, ["rev-parse", "--verify", "--quiet", main_ref + "^{commit}"]) != 0:
        raise Refused("MAIN_REF_MISSING", "origin/main is not in this clone (a shallow or wrong checkout reads every sha as unmerged)")
    return sha in _first_parent_line(repo, main_ref)


def above_floor(repo, sha, floor=None):
    """MUST 3: the floor commit is an ancestor of (or equal to) sha. False when either is not 40 hex or not held."""
    floor = FLOOR_SHA if floor is None else floor
    return is_sha(sha) and is_sha(floor) and _is_ancestor(repo, floor, sha)


def check_sha(repo, sha, floor=None, main_ref=MAIN_REF):
    """Returns "merged" or "unmerged"; raises Refused for a sha that may not run at all. Never echoes the sha."""
    floor = FLOOR_SHA if floor is None else floor
    if not is_sha(sha):
        raise Refused("SHA_BAD", "the sha is not 40 lowercase hex")
    if not is_sha(floor) or not floor_is_pinned(floor):
        raise Refused("FLOOR_UNPINNED", "the floor commit is not pinned")
    if not above_floor(repo, sha, floor):
        raise Refused("SHA_NOT_ABOVE_FLOOR", "the sha is not a descendant of the floor commit, or this clone does not hold it")
    return "merged" if is_merged(repo, sha, main_ref) else "unmerged"
