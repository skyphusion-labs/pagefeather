#!/usr/bin/env python3
"""The base commit that a CI run compares its checkout with (#5041).

`github.event.pull_request.base.sha` is not that commit. For a pull request that was open before the newest commits of the base branch,
it is an older one, while the checkout is the merge of the pull request with the newest one. A comparison of the two then holds the
commits of other people as changes of this pull request.

  pull_request       the first parent of the checked-out merge commit. HEAD must be a merge of two parents and its second parent must be
                     PR_HEAD_SHA, the head of the pull request. The commit is fetched when the checkout does not hold it.
  merge_group        MG_BASE_SHA, the base of the group.
  schedule, workflow_dispatch
                     no base: an empty line.

Each other event, and each state that cannot be read, is refused: exit 2 and one line on stderr. Never a pass, never a guess.

CLI: python3 -I tests/ci/merge_base_sha.py    in the checkout; reads GITHUB_EVENT_NAME, PR_HEAD_SHA and MG_BASE_SHA
"""
import os
import re
import subprocess
import sys

NO_BASE_EVENTS = ("schedule", "workflow_dispatch")
FETCH_TRIES = 4   # github.com drops a connection now and then (#3084)
_SHA = re.compile(r"[0-9a-f]{40}")


def _git(root, *args):
    try:
        return subprocess.run(["git", "-C", root] + list(args), capture_output=True, timeout=300)
    except (OSError, subprocess.TimeoutExpired) as e:
        return subprocess.CompletedProcess(args, 124, b"", str(e).encode())


def base_sha(root, env):
    """(sha, None), or ("", None) for an event that has no base, or ("", why it is refused)."""
    event = env.get("GITHUB_EVENT_NAME", "")
    if event in NO_BASE_EVENTS:
        return "", None
    if event == "merge_group":
        sha = env.get("MG_BASE_SHA", "")
        if not _SHA.fullmatch(sha):
            return "", "MG_BASE: MG_BASE_SHA is not a commit sha"
        return sha, None
    if event != "pull_request":
        return "", "EVENT: no rule for the base of the event %r" % event
    head = env.get("PR_HEAD_SHA", "")
    if not _SHA.fullmatch(head):
        return "", "PR_HEAD: PR_HEAD_SHA is not a commit sha"
    # cat-file shows the parents that the commit names, also in a shallow clone, where rev-list hides them.
    got = _git(root, "cat-file", "commit", "HEAD")
    if got.returncode != 0:
        return "", "HEAD: HEAD cannot be read as a commit"
    header = got.stdout.split(b"\n\n", 1)[0].decode("utf-8", "replace")
    parents = [line[len("parent "):] for line in header.split("\n") if line.startswith("parent ")]
    if len(parents) != 2 or not all(_SHA.fullmatch(p) for p in parents):
        return "", "NOT_A_MERGE: HEAD has %d parent(s), not the 2 of the merge checkout of a pull request" % len(parents)
    if parents[1] != head:
        return "", "OTHER_HEAD: the second parent of HEAD is not the head of the pull request"
    base = parents[0]
    if _git(root, "cat-file", "-e", base + "^{commit}").returncode != 0:
        for _ in range(FETCH_TRIES):
            if _git(root, "fetch", "-q", "--no-tags", "--depth=1", "origin", base).returncode == 0:
                break
        if _git(root, "cat-file", "-e", base + "^{commit}").returncode != 0:
            return "", "ABSENT: the first parent of HEAD is not in the checkout and cannot be fetched"
    return base, None


def main():
    sha, why = base_sha(os.getcwd(), os.environ)
    if why:
        print("merge_base_sha: refused: " + why, file=sys.stderr)
        return 2
    print(sha)
    return 0


if __name__ == "__main__":
    sys.exit(main())
