#!/usr/bin/env python3
"""The rehearsal gate (#3474): a pull request that changes the conformance box, the round or the Azure MySQL module
must show a run of the changed code against the real dependency, or say why it cannot.

  python3 -I tests/ci/rehearsal_gate.py --event "$GITHUB_EVENT_PATH" --files "$RUNNER_TEMP/changed-files.nul"

Why: changes to tests/conformance, tools/box and deploy/azure-mysql merged on stub tests alone, then failed live in a
canary that takes about 20 minutes. A stub encodes the author's own assumption. A rehearsal runs the changed code
against the real dependency (real WordPress, real Azure MySQL, real Cloudflare API, on conformance-owned or throwaway
resources), outside a full round, and pastes the exit codes and read-backs.

WHEN IT APPLIES. A pull request is covered when at least one changed path is under tests/conformance/, tools/box/ or
deploy/azure-mysql/ AND is not exempt. A path is exempt when it is a docs file (any *.md, or anything under docs/) or a
test file (*_test.py, *-test.*, *.test.*, *.tftest.hcl, or anything under tools/box/tests/ or deploy/azure-mysql/tests/).
A pull request whose covered paths are all exempt is not covered and passes. Renames count on both sides.

WHAT IT REQUIRES. The pull request body has a `## Rehearsal` heading (a level 2 heading, case-insensitive). In that
section, outside any fence, EITHER
  1. a line `rehearsal-target: <what real dependency>` AND at least one fenced block (``` or ~~~) that holds at least one
     non-blank line (the pasted run), OR
  2. a line `rehearsal: none -- <reason>` (the reason is at least 10 characters; no block is needed).
HTML comments are removed first, so the unfilled template (placeholders and comments) fails. A value in angle brackets
(`<what real dependency>`) is a placeholder and fails.

THE BODY IS UNTRUSTED. It is read from the event payload JSON by this script, never put in a shell `run:`, and never
echoed back: a failure message names the rule, not the text.

This script measures the body and the path list. It cannot tell a true paste from an invented one; review does that.
Exit 0: pass, not covered, or a merge_group event (GITHUB_EVENT_NAME). Exit 1: red. Exit 2: could not measure (bad input).
"""
import argparse
import json
import os
import re
import sys

COVERED = ("tests/conformance/", "tools/box/", "deploy/azure-mysql/")
TEST_DIRS = ("tools/box/tests/", "deploy/azure-mysql/tests/")
TEST_NAME = re.compile(r"(_test\.py|-test\.[^/]+|\.test\.[^/]+|\.tftest\.hcl)$")
HEADING = re.compile(r"^\s{0,3}##\s+rehearsal\s*#*\s*$", re.IGNORECASE)
ANY_H12 = re.compile(r"^\s{0,3}#{1,2}(\s|$)")
FENCE = re.compile(r"^\s{0,3}(`{3,}|~{3,})")
TARGET = re.compile(r"^\s*rehearsal-target:[ \t]*(.*?)\s*$", re.IGNORECASE)
NONE = re.compile(r"^\s*rehearsal:[ \t]*none[ \t]+--[ \t]+(.*?)\s*$", re.IGNORECASE)
COMMENT = re.compile(r"<!--.*?-->", re.DOTALL)
PLACEHOLDER = re.compile(r"^<[^>]*>$")


def is_exempt(path):
    """True for a docs file or a test file."""
    base = path.rsplit("/", 1)[-1]
    if path.endswith(".md") or path.startswith("docs/"):
        return True
    if path.startswith(TEST_DIRS):
        return True
    return bool(TEST_NAME.search(base))


def covered_paths(files):
    """The changed paths that make the pull request covered."""
    return [f for f in files if f.startswith(COVERED) and not is_exempt(f)]


def applies(files):
    return bool(covered_paths(files))


def toggle(fence, mark):
    """The open fence after a fence line: (char, length) or None. A fence closes on the same char at least as long."""
    if fence is None:
        return (mark[0], len(mark))
    if mark[0] == fence[0] and len(mark) >= fence[1]:
        return None
    return fence


def section(body):
    """The lines of the `## Rehearsal` section, or None when there is no such heading.

    The section runs to the next level 1 or 2 heading outside a fence, or to the end of the body.
    """
    text = COMMENT.sub("", (body or "").replace("\r\n", "\n").replace("\r", "\n"))
    lines = text.split("\n")
    out = None
    fence = None
    for line in lines:
        m = FENCE.match(line)
        if m:
            fence = toggle(fence, m.group(1))
        if out is None:
            if fence is None and HEADING.match(line):
                out = []
            continue
        if fence is None and not m and ANY_H12.match(line):
            break
        out.append(line)
    return out


def judge(body):
    """Return a list of problems with the body; empty means pass."""
    sec = section(body)
    if sec is None:
        return ["no `## Rehearsal` section"]
    target = None
    none_reason = None
    blocks = []  # the non-blank line count of each fenced block
    fence = None
    count = 0
    for line in sec:
        m = FENCE.match(line)
        if m:
            was = fence
            fence = toggle(fence, m.group(1))
            if was is None and fence is not None:
                count = 0
            elif was is not None and fence is None:
                blocks.append(count)
            elif was is not None:
                count += 1  # a shorter or different fence line inside a fence is content
            continue
        if fence is not None:
            if line.strip():
                count += 1
            continue
        t = TARGET.match(line)
        if t and target is None:
            target = t.group(1)
        n = NONE.match(line)
        if n and none_reason is None:
            none_reason = n.group(1)
    if fence is not None:
        blocks.append(count)  # an unclosed fence runs to the end of the section
    problems = []
    if target is not None and (not target or PLACEHOLDER.match(target)):
        problems.append("`rehearsal-target:` is empty or still a placeholder")
        target = None
    if none_reason is not None and (len(none_reason) < 10 or PLACEHOLDER.match(none_reason)):
        problems.append("`rehearsal: none --` has no reason of at least 10 characters")
        none_reason = None
    if target is None and none_reason is None:
        if not problems:
            problems.append("no `rehearsal-target: <what real dependency>` line and no `rehearsal: none -- <reason>` line")
        return problems
    if target is not None:
        if not blocks:
            problems.append("`rehearsal-target:` is given but there is no fenced block with the pasted run")
        elif not any(c > 0 for c in blocks):
            problems.append("every fenced block in the Rehearsal section is empty")
    return problems


def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument("--event", required=True, help="path to the event payload JSON ($GITHUB_EVENT_PATH)")
    ap.add_argument("--files", required=True, help="NUL-separated changed paths (git diff --name-only -z --no-renames)")
    a = ap.parse_args(argv)
    try:
        with open(a.event, encoding="utf-8") as f:
            event = json.load(f)
        with open(a.files, "rb") as f:
            files = [p for p in f.read().decode("utf-8", "surrogateescape").split("\0") if p]
    except (OSError, ValueError) as e:
        print("::error::rehearsal-gate could not measure: %s" % type(e).__name__)
        return 2
    pr = event.get("pull_request") if isinstance(event, dict) else None
    if not isinstance(pr, dict):
        # Only a merge_group event may pass without a pull_request: the PR was judged when it was open and the queue only
        # needs a green context. Any other event without one is a payload we do not understand, so it never passes.
        if os.environ.get("GITHUB_EVENT_NAME") == "merge_group":
            print("rehearsal-gate: merge_group event; the pull request was judged at its head")
            return 0
        print("::error::rehearsal-gate could not measure: no pull_request in the event and the event is not merge_group")
        return 2
    hit = covered_paths(files)
    print("rehearsal-gate: %d changed path(s), %d covered and not exempt" % (len(files), len(hit)))
    if not hit:
        print("rehearsal-gate: not covered, no rehearsal needed")
        return 0
    for p in hit[:10]:
        print("  covered: " + p)
    body = pr.get("body")
    if body is not None and not isinstance(body, str):
        print("::error::rehearsal-gate could not measure: body is not text")
        return 2
    problems = judge(body)
    if not problems:
        print("rehearsal-gate: the pull request body carries a rehearsal")
        return 0
    for p in problems:
        print("::error::rehearsal-gate: " + p)
    print("rehearsal-gate: RED. See the Rehearsal rule in AGENTS.md: a run of the changed code against the real dependency,")
    print("with exit codes and read-backs pasted, or `rehearsal: none -- <reason>`. Edit the body; the check runs again.")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
