#!/usr/bin/env python3
"""Tests of the sha gate (ernst TM-CA1216 MUST 3; #2761 item 2). Real git repos under TMPDIR, no network.

    python3 -I tests/conformance/round/sha_test.py

The red cases of #2761: a fork sha (a commit this clone does not hold), a branch sha with no approval (merged False, so the workflow needs
conformance-unmerged), a sha below the floor. Each has a control: the same call with the good sha answers the other way.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import sha as S  # noqa: E402
from kinds import Refused  # noqa: E402

FAILS = []


def ok(m):
    print("ok   " + m)


def bad(m):
    print("FAIL " + m)
    FAILS.append(m)


def check(label, cond):
    (ok if cond else bad)(label)


def refuses(label, code, fn, *a, **k):
    try:
        fn(*a, **k)
    except Refused as e:
        check("%s (%s)" % (label, e.code), e.code == code)
        return e
    bad("%s: no refusal" % label)


T = tempfile.mkdtemp(prefix="round-sha-test-")
ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": T, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull, "LC_ALL": "C"}


def git(repo, *args):
    r = subprocess.run(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"] + list(args),
                       env=ENV, capture_output=True, text=True)
    assert r.returncode == 0, (args, r.stderr)
    return r.stdout.strip()


def commit(repo, msg):
    git(repo, "commit", "-q", "--allow-empty", "-m", msg)
    return git(repo, "rev-parse", "HEAD")


try:
    repo = os.path.join(T, "repo; touch pwned")   # a path with a space and a semicolon: an argv list handles it, a shell would not
    os.makedirs(repo)
    git(repo, "init", "-q")
    A = commit(repo, "a")           # below the floor
    B = commit(repo, "b")           # the floor
    C = commit(repo, "c")           # merged, above the floor
    git(repo, "update-ref", "refs/remotes/origin/main", C)
    git(repo, "checkout", "-q", "-b", "side", B)
    D = commit(repo, "d")           # a branch commit above the floor, not on main
    git(repo, "checkout", "-q", "--orphan", "other")
    E = commit(repo, "e")           # an unrelated history: not above the floor
    git(repo, "checkout", "-q", "main")
    FORK = "1" * 40                 # a commit this clone does not hold (a fork commit GitHub serves inside the parent)

    # the pinned floor constant
    check("FLOOR_SHA is 40 lowercase hex", S.is_sha(S.FLOOR_SHA) and S.is_sha(S.FLOOR_SHA_PLACEHOLDER))
    check("FLOOR_SHA is pinned (the #2780 squash on main) and floor_is_pinned says so", S.FLOOR_SHA == "cc6e36e6c161a922d1b13e6fd9c4e72131b30b36" and S.floor_is_pinned())
    refuses("the placeholder floor refuses every sha (the workflow cannot run by accident)", "FLOOR_UNPINNED", S.check_sha, repo, C, floor=S.FLOOR_SHA_PLACEHOLDER)
    refuses("the shipped floor, not held by this clone, refuses a sha as not above it", "SHA_NOT_ABOVE_FLOOR", S.check_sha, repo, C)
    check("floor_is_pinned is true for a real floor", S.floor_is_pinned(B))

    # shape
    for s in (None, "", "abc", C[:39], C + "0", C.upper(), C + "\n", "g" * 40, "-" * 40, C + "; touch x", 123, [C]):
        refuses("check_sha refuses the shape %r" % (s if not isinstance(s, str) or len(s) < 12 else s[:8] + "..."), "SHA_BAD", S.check_sha, repo, s, floor=B)
    check("is_sha accepts the good shape", S.is_sha(C))

    # the three red cases, each with its control
    check("control: C is merged and above the floor", S.is_merged(repo, C) and S.above_floor(repo, C, B))
    check("the floor itself counts as above the floor", S.above_floor(repo, B, B))
    check("merged sha answers merged", S.check_sha(repo, C, floor=B) == "merged")
    check("a branch sha is not merged (the workflow then needs conformance-unmerged)", S.is_merged(repo, D) is False and S.check_sha(repo, D, floor=B) == "unmerged")
    check("a sha below the floor is not above it", S.above_floor(repo, A, B) is False)
    refuses("a sha below the floor is refused", "SHA_NOT_ABOVE_FLOOR", S.check_sha, repo, A, floor=B)
    refuses("an unrelated history is refused as not above the floor", "SHA_NOT_ABOVE_FLOOR", S.check_sha, repo, E, floor=B)
    check("a fork sha (not held by the clone) is not merged and not above the floor", S.is_merged(repo, FORK) is False and S.above_floor(repo, FORK, B) is False)
    refuses("a fork sha is refused", "SHA_NOT_ABOVE_FLOOR", S.check_sha, repo, FORK, floor=B)
    check("a floor this clone does not hold makes every sha not above it", S.above_floor(repo, C, FORK) is False)

    # a tag or a branch named origin/main must not shadow the remote-tracking branch (ernst r2766 blocking 1): D is unmerged and stays unmerged
    check("the default main ref is the FULL name", S.MAIN_REF == "refs/remotes/origin/main")
    git(repo, "tag", "origin/main", D)
    check("instrument: the SHORT name origin/main now resolves to the planted tag, so the old default would have said merged", S.is_merged(repo, D, "origin/main") is True)
    check("a TAG named origin/main on an unmerged commit reads unmerged", S.is_merged(repo, D) is False and S.check_sha(repo, D, floor=B) == "unmerged")
    git(repo, "tag", "-d", "origin/main")
    git(repo, "branch", "origin/main", D)
    check("instrument: the short name resolves to the planted branch too", S.is_merged(repo, D, "origin/main") is True)
    check("a BRANCH named origin/main on an unmerged commit reads unmerged", S.is_merged(repo, D) is False and S.check_sha(repo, D, floor=B) == "unmerged")
    git(repo, "branch", "-D", "origin/main")
    check("control: with the shadows gone a merged sha still reads merged", S.check_sha(repo, C, floor=B) == "merged")

    # first-parent: the commits of a PR that landed by a merge commit are reachable from main but were never the reviewed head
    git(repo, "merge", "-q", "--no-ff", "side", "-m", "merge side")
    MC = git(repo, "rev-parse", "HEAD")
    git(repo, "update-ref", "refs/remotes/origin/main", MC)
    check("instrument: D is now an ancestor of main", subprocess.run(["git", "-C", repo, "merge-base", "--is-ancestor", D, MC], env=ENV).returncode == 0)
    check("a middle commit of a merge-commit landing reads unmerged", S.is_merged(repo, D) is False and S.check_sha(repo, D, floor=B) == "unmerged")
    check("the merge commit and the first-parent commits read merged", S.check_sha(repo, MC, floor=B) == "merged" and S.check_sha(repo, C, floor=B) == "merged")
    SQ = commit(repo, "squash landing")   # what the merge queue does: one commit on the line
    git(repo, "update-ref", "refs/remotes/origin/main", SQ)
    check("a squash-landed commit (on the first-parent line) reads merged", S.check_sha(repo, SQ, floor=B) == "merged")

    # the instrument and the environment
    refuses("a path that is not a git repo is GIT_FAILED, not 'unmerged'", "GIT_FAILED", S.is_merged, os.path.join(T, "nope"), C)
    refuses("a missing origin/main is MAIN_REF_MISSING, not 'unmerged'", "MAIN_REF_MISSING", S.is_merged, repo, C, "refs/remotes/origin/nothere")
    check("no shell was started by the planted path (no 'pwned' file)", not os.path.exists(os.path.join(os.getcwd(), "pwned")) and not os.path.exists(os.path.join(T, "pwned")))
    src = open(os.path.join(HERE, "sha.py")).read()
    check("sha.py never starts a shell", "shell=True" not in src and "os.system" not in src and "Popen" not in src)
    e = refuses("a refusal never echoes the sha", "SHA_BAD", S.check_sha, repo, "x" * 40 + "SECRETVALUE", floor=B)
    check("the refusal text holds no input value", e is not None and "SECRETVALUE" not in str(e))
finally:
    shutil.rmtree(T, ignore_errors=True)

print("sha_test: %d failure(s)" % len(FAILS))
sys.exit(1 if FAILS else 0)
