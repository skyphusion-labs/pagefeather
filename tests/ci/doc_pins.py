#!/usr/bin/env python3
"""A doc must not give a `npx pagefeather@<version>` command that the version it pins cannot run (#3303).

The 0.6.0 docs told a newcomer to run `npx pagefeather@0.6.0 site add ...`. npm 0.6.0 has no `site` verb: the repo was ahead of
npm, and the docs followed the repo. This check reads every pinned command in README.md and docs/guide/**/*.md and fails on:

  1. A pin that is not a version (`<version>`, `latest`). A pin names one release, so the docs cannot say "the current one".
  2. A pin of a version NEWER than package.json (a release that is not out yet), unless the line is inside a block
        <!-- not-released:begin -->  ...  <!-- not-released:end -->
     and that block says "not released yet". Inside a block every pin must be newer than package.json, so a block cannot
     hide a released command.
  3. A pin of a version listed in tests/ci/pagefeather-release-verbs.json whose verb, or one of whose flags, that release does
     not print in its own --help. That file is written by tests/ci/release_verbs.py from the PUBLISHED tarball, not from the repo.

What it cannot see (stated, not wished away): it reads the verb and the flags, not the value of a flag or the order of
arguments; and not the flags of a verb whose --help ends a flag list with "..." (the file lists those verbs under open_help;
0.6.0: wfp), and not a command that a doc builds in a variable. A pin of an older version that is not in the file is printed
as UNCHECKED and passes (history rows such as "version 0.5.0 exited 1"). A pin of the version in package.json that is not
in the file also prints UNCHECKED: the release bump comes before the publish, so the file cannot hold it yet. Run
release_verbs.py after the publish.

  python3 -I tests/ci/doc_pins.py [root]      exit 1 on a failure; prints the denominator
"""
import glob
import json
import os
import re
import shlex
import sys

PIN = re.compile(r"npx\s+(?:(?:--yes|-y)\s+)*pagefeather@(\S+)")
VERSION = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
BEGIN = "<!-- not-released:begin -->"
END = "<!-- not-released:end -->"
ALWAYS = {"--help", "--version"}
STOP = ("|", "||", "&&", ";", ">", ">>", "2>&1", "<")


def vtuple(v):
    return tuple(int(x) for x in VERSION.match(v).groups())


def doc_files(root):
    files = [os.path.join(root, "README.md")]
    files += sorted(glob.glob(os.path.join(root, "docs", "guide", "**", "*.md"), recursive=True))
    return [f for f in files if os.path.isfile(f)]


def commands(lines):
    """Yield (line number, in_block, version token, tokens after the pin). Joins `\\` continuations; cuts an inline span at its backtick."""
    in_block = False
    i = 0
    while i < len(lines):
        raw = lines[i]
        s = raw.strip()
        if s == BEGIN:
            in_block = True
        elif s == END:
            in_block = False
        m = PIN.search(raw)
        if m:
            text = raw[m.start():]
            n = i
            while text.rstrip().endswith("\\") and n + 1 < len(lines):
                n += 1
                text = text.rstrip()[:-1] + " " + lines[n].strip()
            if "`" in text:
                text = text.split("`", 1)[0]
            try:
                toks = shlex.split(text, comments=True)
            except ValueError:
                toks = text.split()
            # toks: npx [--yes] pagefeather@V verb ...
            k = 0
            while toks[k] in ("npx", "--yes", "-y"):
                k += 1
            ver = toks[k].split("@", 1)[1].rstrip(".,:;)")
            rest = []
            for t in toks[k + 1:]:
                if t in STOP or t.startswith(("|", "&&", ";", ">")):
                    break
                rest.append(t)
            yield i + 1, in_block, ver, rest
        i += 1


def check(root):
    errors, unchecked = [], []
    pkg = json.load(open(os.path.join(root, "package.json")))["version"]
    table_path = os.path.join(root, "tests", "ci", "pagefeather-release-verbs.json")
    table = json.load(open(table_path)) if os.path.exists(table_path) else {}
    seen = 0
    blocks = 0
    for path in doc_files(root):
        rel = os.path.relpath(path, root)
        lines = open(path, encoding="utf-8").read().split("\n")
        begins = [n for n, l in enumerate(lines) if l.strip() == BEGIN]
        ends = [n for n, l in enumerate(lines) if l.strip() == END]
        if len(begins) != len(ends) or any(e < b for b, e in zip(begins, ends)) or any(b2 < e1 for e1, b2 in zip(ends, begins[1:])):
            errors.append(f"{rel}: the {BEGIN} and {END} markers do not pair up")
        for b, e in zip(begins, ends):
            blocks += 1
            if "not released yet" not in " ".join(lines[b:e + 1]).lower():
                errors.append(f"{rel}:{b + 1}: a not-released block must say 'not released yet' in plain words")
        for ln, in_block, ver, rest in commands(lines):
            seen += 1
            where = f"{rel}:{ln}"
            if not VERSION.match(ver):
                errors.append(f"{where}: pagefeather@{ver} is not a version. Pin one release, such as pagefeather@{pkg}.")
                continue
            newer = vtuple(ver) > vtuple(pkg)
            if in_block:
                if not newer:
                    errors.append(f"{where}: pagefeather@{ver} is released (package.json is {pkg}); move the line out of the not-released block")
                continue
            if newer:
                errors.append(f"{where}: pagefeather@{ver} is newer than package.json ({pkg}), so it is not released. Put the line in a not-released block.")
                continue
            entry = table.get(ver)
            if not entry:
                unchecked.append(f"{where}: pagefeather@{ver} is not in {os.path.relpath(table_path, root)}")
                continue
            verb = next((t for t in rest if not t.startswith("-")), None)
            first = rest[0] if rest else None
            if first is not None and not first.startswith("-") and first not in entry["verbs"]:
                errors.append(f"{where}: pagefeather@{ver} has no verb '{first}'. It has: {' '.join(entry['verbs'])}")
                continue
            allowed = set(entry["flags"].get(verb, [])) | ALWAYS if verb else ALWAYS
            if verb in entry.get("open_help", []):
                continue  # its --help ends a flag list with "...": the flags cannot be checked from it
            for t in rest:
                if t.startswith("--"):
                    name = t.split("=", 1)[0]
                    if name not in allowed and re.fullmatch(r"--[a-z][a-z0-9-]*", name):
                        errors.append(f"{where}: pagefeather@{ver} {verb or ''} does not print the flag {name} in its --help")
    print(f"doc_pins: {seen} pinned command(s) in {len(doc_files(root))} file(s), {blocks} not-released block(s), package.json {pkg}, "
          f"releases in the table: {' '.join(sorted(table)) or 'none'}")
    for u in unchecked:
        print(f"UNCHECKED {u}")
    for e in errors:
        print(f"FAIL {e}")
    return 1 if errors else 0


if __name__ == "__main__":
    root = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    sys.exit(check(root))
