#!/usr/bin/env python3
"""Tests for tests/ci/rehearsal_gate.py (#3474): which paths are covered, which bodies pass, the CLI exit codes, and
mutants that must turn the cases red.

  python3 -I tests/ci/rehearsal_gate_test.py            the cases, then the mutants
  python3 -I tests/ci/rehearsal_gate_test.py --cases    the cases only
  python3 -I tests/ci/rehearsal_gate_test.py --module P the cases against the module file P (the mutant runner uses this)

The mutants are tiny and run in about a second, but the repo rule is that mutation loops run in GitHub CI, not on a
laptop (AGENTS.md): locally, run --cases, and at most one hand red/green proof with --module.
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "rehearsal_gate.py")


def load(path):
    spec = importlib.util.spec_from_file_location("rehearsal_gate_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


FAILS = []


def check(name, got, want):
    if got == want:
        print("PASS " + name)
    else:
        print("FAIL %s: got %r, want %r" % (name, got, want))
        FAILS.append(name)


GOOD = """## What and why

x

## Rehearsal

rehearsal-target: real Azure MySQL flexible server on the conformance subscription

```
$ python3 tools/box/box.py db-check; echo exit=$?
ok
exit=0
```

## Issue

Closes #1
"""

NONE_OK = "## Rehearsal\n\nrehearsal: none -- the change only renames a log line, no dependency is touched\n"


def run_cases(mod):
    p = mod.judge
    # covered paths
    check("covered: a box script", mod.applies(["tools/box/box.py"]), True)
    check("covered: a round script", mod.applies(["tests/conformance/runner.py"]), True)
    check("covered: terraform", mod.applies(["deploy/azure-mysql/main.tf"]), True)
    check("covered: a tfvars file", mod.applies(["deploy/azure-mysql/test.tfvars"]), True)
    check("covered: a sh file named like a helper", mod.applies(["tests/conformance/vps-run.sh"]), True)
    check("not covered: elsewhere", mod.applies(["docs/engineering/conformance.md", "tests/ci/ci_split.py"]), False)
    check("not covered: a lookalike prefix", mod.applies(["tools/boxes/x.py", "tests/conformance2/x.py"]), False)
    check("not covered: empty diff", mod.applies([]), False)
    # exempt paths
    check("exempt: README.md", mod.applies(["tools/box/README.md"]), False)
    check("exempt: any .md", mod.applies(["tests/conformance/notes.md"]), False)
    check("exempt: _test.py", mod.applies(["tests/conformance/runner_test.py"]), False)
    check("exempt: -test.py", mod.applies(["tests/conformance/serial-flow-test.py"]), False)
    check("exempt: -test.sh", mod.applies(["tests/conformance/box-job-test.sh"]), False)
    check("exempt: .test.mjs", mod.applies(["tests/conformance/browser-run.test.mjs"]), False)
    check("exempt: .tftest.hcl", mod.applies(["deploy/azure-mysql/tests/a.tftest.hcl"]), False)
    check("exempt: tools/box/tests dir", mod.applies(["tools/box/tests/fixture.json"]), False)
    check("exempt: deploy/azure-mysql/tests dir", mod.applies(["deploy/azure-mysql/tests/x.sh"]), False)
    check("covered: a test file plus a real file", mod.applies(["tests/conformance/runner_test.py", "tools/box/box.py"]), True)
    check("covered: a file that only has test in the middle", mod.applies(["tests/conformance/test-runner.py"]), True)
    check("covered: a dir named like a test file", mod.applies(["tools/box/jobs/x-test.d/run.sh"]), True)
    # the body
    check("body: good", p(GOOD), [])
    check("body: none with reason", p(NONE_OK), [])
    check("body: CRLF line endings", p(GOOD.replace("\n", "\r\n")), [])
    check("body: heading case-insensitive", p(GOOD.replace("## Rehearsal", "## REHEARSAL")), [])
    check("body: tilde fence", p(GOOD.replace("```", "~~~")), [])
    check("body: section last in the body", p("## Rehearsal\nrehearsal-target: real WordPress\n```\nexit=0\n```"), [])
    check("body: None body", len(p(None)), 1)
    check("body: empty body", len(p("")), 1)
    check("body: no section", len(p("## What and why\n\nx\n")), 1)
    check("body: heading is level 3", len(p(GOOD.replace("## Rehearsal", "### Rehearsal"))), 1)
    check("body: heading in prose", len(p("see the Rehearsal section\nrehearsal-target: x\n```\na\n```\n")), 1)
    check("body: missing target line", len(p("## Rehearsal\n\n```\nexit=0\n```\n")), 1)
    check("body: empty block", len(p("## Rehearsal\nrehearsal-target: real WordPress\n```\n\n   \n```\n")), 1)
    check("body: no block", len(p("## Rehearsal\nrehearsal-target: real WordPress\n")), 1)
    check("body: empty target", len(p("## Rehearsal\nrehearsal-target:\n```\nexit=0\n```\n")), 1)
    check("body: placeholder target", len(p("## Rehearsal\nrehearsal-target: <what real dependency>\n```\nexit=0\n```\n")), 1)
    check("body: none, short reason", len(p("## Rehearsal\nrehearsal: none -- n/a\n")), 1)
    check("body: none, no reason", len(p("## Rehearsal\nrehearsal: none --\n")), 1)
    check("body: none, placeholder reason", len(p("## Rehearsal\nrehearsal: none -- <reason, at least ten characters>\n")), 1)
    check("body: none without the dashes", len(p("## Rehearsal\nrehearsal: none because nothing to run here\n")), 1)
    check("body: template untouched",
          len(p("## Rehearsal\n\n<!--\nrehearsal-target: x\n```\nexit=0\n```\n-->\n")), 1)
    check("body: target only inside a fence does not count",
          len(p("## Rehearsal\n```\nrehearsal-target: real WordPress\nexit=0\n```\n")), 1)
    check("body: target after the next heading does not count",
          len(p("## Rehearsal\n```\nexit=0\n```\n## Issue\nrehearsal-target: real WordPress\n")), 1)
    check("body: block after the next heading does not count",
          len(p("## Rehearsal\nrehearsal-target: real WordPress\n## Issue\n```\nexit=0\n```\n")), 1)
    check("body: a hash line inside the fence does not end the section",
          p("## Rehearsal\nrehearsal-target: real WordPress\n```\n## not a heading\nexit=0\n```\n"), [])
    check("body: one empty and one full block", p("## Rehearsal\nrehearsal-target: real WordPress\n```\n```\n```\nexit=0\n```\n"), [])
    check("body: heading inside a fence elsewhere is not the section",
          len(p("```\n## Rehearsal\nrehearsal-target: real WordPress\n```\nexit=0\n```\n")), 1)
    check("body: 4-backtick fence holds a 3-backtick line",
          p("## Rehearsal\nrehearsal-target: real WordPress\n````\n```\nexit=0\n````\n"), [])
    # the CLI
    with tempfile.TemporaryDirectory() as d:
        def cli(event, files, raw_event=None, name="pull_request"):
            ev = os.path.join(d, "event.json")
            fl = os.path.join(d, "files.nul")
            with open(ev, "w") as f:
                f.write(raw_event if raw_event is not None else json.dumps(event))
            with open(fl, "wb") as f:
                f.write(("\0".join(files) + ("\0" if files else "")).encode())
            r = subprocess.run([sys.executable, "-I", mod.__file__, "--event", ev, "--files", fl],
                               capture_output=True, text=True,
                               env=dict(os.environ, GITHUB_EVENT_NAME=name))
            return r.returncode, r.stdout + r.stderr

        hot = ["tools/box/box.py", "README.md"]
        check("cli: covered, good body, exit 0", cli({"pull_request": {"body": GOOD}}, hot)[0], 0)
        check("cli: covered, no section, exit 1", cli({"pull_request": {"body": "x"}}, hot)[0], 1)
        check("cli: covered, null body, exit 1", cli({"pull_request": {"body": None}}, hot)[0], 1)
        check("cli: not covered, empty body, exit 0", cli({"pull_request": {"body": ""}}, ["ci/other.txt"])[0], 0)
        check("cli: test-only, empty body, exit 0", cli({"pull_request": {"body": ""}}, ["tools/box/box_test.py"])[0], 0)
        check("cli: no files, exit 0", cli({"pull_request": {"body": ""}}, [])[0], 0)
        check("cli: merge_group event, exit 0", cli({"merge_group": {}}, hot, name="merge_group")[0], 0)
        check("cli: no pull_request on a pull_request event, exit 2", cli({"merge_group": {}}, hot)[0], 2)
        check("cli: empty payload on a pull_request event, exit 2", cli({}, hot)[0], 2)
        check("cli: no pull_request on an unknown event, exit 2", cli({}, hot, name="push")[0], 2)
        check("cli: unreadable event, exit 2", cli(None, hot, raw_event="{not json")[0], 2)
        check("cli: body not text, exit 2", cli({"pull_request": {"body": 5}}, hot)[0], 2)
        check("cli: missing event file, exit 2",
              subprocess.run([sys.executable, "-I", mod.__file__, "--event", os.path.join(d, "none"),
                              "--files", os.path.join(d, "none")], capture_output=True).returncode, 2)
        evil = "## Rehearsal\n::error::INJECTED $(touch pwned) `id`\n"
        rc, out = cli({"pull_request": {"body": evil}}, hot)
        check("cli: hostile body is red", rc, 1)
        check("cli: hostile body is never echoed", "INJECTED" in out or "pwned" in out, False)
        check("cli: a path with a space and a newline is read whole",
              cli({"pull_request": {"body": ""}}, ["other dir/a b\nc.txt"])[0], 0)


# Mutants: (name, text to find exactly once, replacement). Each must turn the cases red.
MUTANTS = [
    ("covers nothing", 'COVERED = ("tests/conformance/", "tools/box/", "deploy/azure-mysql/")', 'COVERED = ("zz/",)'),
    ("drops the azure-mysql root", '"tools/box/", "deploy/azure-mysql/")\nTEST_DIRS', '"tools/box/")\nTEST_DIRS'),
    ("docs not exempt", 'if path.endswith(".md") or path.startswith("docs/"):', 'if False:'),
    ("tests not exempt", 'return bool(TEST_NAME.search(base))', 'return False'),
    ("everything exempt", 'return bool(TEST_NAME.search(base))', 'return True'),
    ("test dirs not exempt", 'if path.startswith(TEST_DIRS):\n        return True', 'if False:\n        return True'),
    ("missing section passes", 'return ["no `## Rehearsal` section"]', 'return []'),
    ("empty block passes", 'elif not any(c > 0 for c in blocks):', 'elif False:'),
    ("missing target passes", 'if target is None and none_reason is None:', 'if False:'),
    ("placeholder target passes", 'if target is not None and (not target or PLACEHOLDER.match(target)):', 'if False:'),
    ("short none reason passes", 'len(none_reason) < 10 or PLACEHOLDER.match(none_reason)', 'False'),
    ("comments kept", 'COMMENT = re.compile(r"<!--.*?-->", re.DOTALL)', 'COMMENT = re.compile(r"<!--NEVER-->", re.DOTALL)'),
    ("section never ends", 'if fence is None and not m and ANY_H12.match(line):\n            break', 'if False:\n            break'),
    ("fence ignored in section", 'if fence is not None:\n            if line.strip():', 'if False:\n            if line.strip():'),
    ("target taken from inside a fence", 'if fence is not None:\n            if line.strip():\n                count += 1\n            continue',
     'if fence is not None:\n            if line.strip():\n                count += 1'),
    ("level 3 heading accepted", r'HEADING = re.compile(r"^\s{0,3}##\s+rehearsal', r'HEADING = re.compile(r"^\s{0,3}#{2,3}\s+rehearsal'),
    ("heading case-sensitive", 'HEADING = re.compile(r"^\\s{0,3}##\\s+rehearsal\\s*#*\\s*$", re.IGNORECASE)',
     'HEADING = re.compile(r"^\\s{0,3}##\\s+Rehearsal\\s*#*\\s*$")'),
    ("body echoed", 'print("::error::rehearsal-gate: " + p)', 'print("::error::rehearsal-gate: " + p + (pr.get("body") or ""))'),
    ("merge_group goes red", 'print("rehearsal-gate: merge_group event; the pull request was judged at its head")\n            return 0',
     'print("x")\n            return 1'),
    ("a missing pull_request fails open", 'if os.environ.get("GITHUB_EVENT_NAME") == "merge_group":', 'if True:'),
    ("red exits 0", '        print("::error::rehearsal-gate: " + p)\n', '        print("::error::rehearsal-gate: " + p)\n    return 0\n'),
    ("bad input exits 0", 'print("::error::rehearsal-gate could not measure: %s" % type(e).__name__)\n        return 2',
     'print("::error::rehearsal-gate could not measure: %s" % type(e).__name__)\n        return 0'),
    ("none needs no reason", 'if none_reason is not None and (', 'if False and ('),
]


def run_mutants():
    src = open(SRC, encoding="utf-8").read()
    bad = ran = 0
    with tempfile.TemporaryDirectory() as d:
        for i, (name, old, new) in enumerate(MUTANTS):
            # The edit must LOAD: the search string occurs exactly once, and the mutant differs from the source.
            if src.count(old) != 1 or old == new:
                print("FAIL mutant %r: search string occurs %d time(s), want exactly 1" % (name, src.count(old)))
                bad += 1
                continue
            path = os.path.join(d, "m%d.py" % i)
            with open(path, "w", encoding="utf-8") as f:
                f.write(src.replace(old, new))
            r = subprocess.run([sys.executable, "-I", os.path.abspath(__file__), "--cases", "--module", path],
                               capture_output=True, text=True)
            ran += 1
            if r.returncode == 0:
                print("FAIL mutant %r STAYED GREEN" % name)
                bad += 1
            else:
                print("PASS mutant %r killed" % name)
    print("mutants: ran %d of %d in the list" % (ran, len(MUTANTS)))
    return bad + (ran != len(MUTANTS))


def main(argv):
    module = SRC
    if "--module" in argv:
        module = argv[argv.index("--module") + 1]
    run_cases(load(module))
    if FAILS:
        print("%d case(s) failed" % len(FAILS))
        return 1
    if "--cases" in argv or "--module" in argv:
        return 0
    # A mutation suite runs in GitHub CI only (#5046): the step passes --mutants, and tests/ci/ci_split.py pins that.
    if "--mutants" not in argv:
        print("all cases pass; mutants: left out %d (CI passes --mutants)" % len(MUTANTS))
        return 0
    if run_mutants():
        return 1
    print("all cases pass and every mutant is killed")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
