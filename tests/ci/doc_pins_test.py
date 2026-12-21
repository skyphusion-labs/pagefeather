#!/usr/bin/env python3
"""#3303: tests for tests/ci/doc_pins.py. Each case builds a small repo, runs the check, and asserts the exit code and the
failure line. Every failure class has a control that passes, so a check that always fails, or always passes, is caught.
Standard library only.

    python3 -I tests/ci/doc_pins_test.py
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CHECK = os.path.join(HERE, "doc_pins.py")
TABLE = {"0.6.0": {"verbs": ["worker", "wfp"], "flags": {"worker": ["--delete-data", "--kind", "--token-file"], "wfp": ["--zone-name", "--yes"]}, "open_help": ["wfp"]}}
runs = fails = 0


def repo(d, doc, pkg="0.6.0", table=TABLE):
    os.makedirs(os.path.join(d, "docs", "guide"))
    os.makedirs(os.path.join(d, "tests", "ci"))
    with open(os.path.join(d, "package.json"), "w") as f:
        json.dump({"version": pkg}, f)
    with open(os.path.join(d, "tests", "ci", "pagefeather-release-verbs.json"), "w") as f:
        json.dump(table, f)
    with open(os.path.join(d, "docs", "guide", "x.md"), "w") as f:
        f.write(doc)
    with open(os.path.join(d, "README.md"), "w") as f:
        f.write("# r\n")


def case(name, doc, want_fail, needle=None, **kw):
    global runs, fails
    runs += 1
    with tempfile.TemporaryDirectory(prefix="docpins-") as d:
        repo(d, doc, **kw)
        p = subprocess.run([sys.executable, "-I", CHECK, d], capture_output=True, text=True)
    if os.path.lexists(d):
        raise AssertionError(f"{name}: doc pins scratch directory remains")
    out = p.stdout + p.stderr
    ok = (p.returncode == 1) == want_fail and (needle is None or needle in out)
    if not ok:
        fails += 1
        print(f"FAIL {name}: exit {p.returncode}, wanted {'1' if want_fail else '0'}, needle {needle!r}\n{out}")
    else:
        print(f"ok   {name}")


case("control: a released verb and flags", "npx --yes pagefeather@0.6.0 worker add --kind a my-site --token-file ./t\n", False)
case("a verb the release does not have", "npx pagefeather@0.6.0 site add my-blog\n", True, "has no verb 'site'")
case("a flag the release does not print", "npx pagefeather@0.6.0 worker remove my-blog --delete-data --confirm my-blog\n", True, "flag --confirm")
case("a placeholder pin", "npx pagefeather@<version> worker list\n", True, "is not a version")
case("a pin newer than package.json", "npx pagefeather@0.7.0 site add my-blog\n", True, "is not released")
case("control: a newer pin in a not-released block",
     "<!-- not-released:begin -->\nFrom 0.7.0 (not released yet): `npx pagefeather@0.7.0 site add my-blog`.\n<!-- not-released:end -->\n", False)
case("a not-released block that does not say so",
     "<!-- not-released:begin -->\nnpx pagefeather@0.7.0 site add my-blog\n<!-- not-released:end -->\n", True, "must say 'not released yet'")
case("a released pin hidden in a not-released block",
     "<!-- not-released:begin -->\nNot released yet.\nnpx pagefeather@0.6.0 site add my-blog\n<!-- not-released:end -->\n", True, "move the line out")
case("a block that is never closed", "<!-- not-released:begin -->\nNot released yet.\n", True, "do not pair up")
case("control: a flag of a verb with an open flag list is not checked", "npx pagefeather@0.6.0 wfp site add --hyperdrive x\n", False)
case("a flag on a continuation line", "npx pagefeather@0.6.0 worker add \\\n  --bogus x\n", True, "flag --bogus")
case("an inline span ends at its backtick (the prose flag is not read)", "Run `npx pagefeather@0.6.0 worker list` and use --bogus later.\n", False)
case("a pipe ends the command", "npx pagefeather@0.6.0 worker list | grep --bogus x\n", False)
case("control: an older pin that is not in the table is UNCHECKED, not a failure", "npx pagefeather@0.5.0 worker add --kind a x\n", False, "UNCHECKED")
case("the package.json version missing from the table is UNCHECKED", "npx pagefeather@0.7.0 worker list\n", False, "UNCHECKED", pkg="0.7.0")
case("a verb after a leading flag is read", "npx pagefeather@0.6.0 --version\n", False)

# #3428: release_verbs.py reads sub-verbs from the usage line when a help has no `commands:` section (0.7.0 `site --help`).
sys.path.insert(0, HERE)
import release_verbs  # noqa: E402


def subs(name, text, verb, want):
    global runs, fails
    runs += 1
    got = release_verbs.usage_subverbs(text, verb)
    if got == want:
        print(f"ok   {name}")
    else:
        fails += 1
        print(f"FAIL {name}: got {got}, wanted {want}")


SITE_HELP = "usage: pagefeather site <add|list|status|check|remove> [<site>] [--edge <edge>] [options]\n  --edge <cloudflare|bunny>   default cloudflare\n"
subs("a usage-line-only help gives the verbs of its alternation", SITE_HELP, "site", ["add", "check", "list", "remove", "status"])
subs("a plain word after the verb is a sub-verb, a <placeholder> and a flag are not",
     "usage: pagefeather db create <planetscale|azure> --name <n>\n       pagefeather db attach <external|aws> --name <n>\n       pagefeather db <name> --x\n", "db", ["attach", "create"])
subs("control: another verb's usage line is not read", SITE_HELP, "edge", [])
subs("an alternation after a plain word is not split into sub-verbs", "usage: pagefeather auth cloudflare <login|status> [--json]\n", "auth", ["cloudflare"])

print(f"doc_pins_test: {runs} case(s), {fails} failure(s)")
sys.exit(1 if fails else 0)
