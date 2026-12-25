#!/usr/bin/env python3
"""Runs tests/ci/precheck_wired.py on the real tree (the control: green), then plants each drift on a copy and demands a
failure: a ci step renamed, a ci step that stops calling the script, a check precheck.sh lists that is no ci step, a check
whose script does not exist, a missing required command, and an emptied list.  python3 -I tests/ci/precheck_wired_test.py"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import precheck_wired as pw  # noqa: E402

fails = 0


def check(label, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + label)
    if not ok:
        fails += 1


pre = open(os.path.join(pw.ROOT, "deploy", "tests", "precheck.sh"), encoding="utf-8").read()
ci = open(os.path.join(pw.ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8").read()
entries = pw.precheck_entries(pre)
real = pw.check(pre, ci)
check("the real tree has no failure %s" % real[:3], real == [])
check("precheck.sh lists at least 8 checks (%d)" % len(entries), len(entries) >= 8)


def red(label, p, c, want):
    errs = pw.check(p, c)
    check("%s -> red (%s)" % (label, want), any(want in e for e in errs))


# Remove each required command from the real script, keeping siblings with the same CI step name.
missing = "precheck.sh missing required command: "
lines = pre.splitlines()
commands = {line: " ".join(words) for line in lines for _, words in pw.precheck_entries(line)}
anchor_line = next(line for line, cmd in commands.items() if cmd == "node tests/management/command-mutations.mjs --check")
for label, sibling in (("list", "survivors-test.mjs"), ("anchor", "route-mutations.mjs")):
    target = next(line for line in commands if sibling in line)
    moved = pre.replace(anchor_line, "# " + anchor_line).replace(target, target + "\n" + anchor_line)
    red("command check inside the " + label + " filter", moved, ci, "command input filter")
filter_line = next(line for line in lines if line.startswith("if ! command_inputs_unchanged "))
for path in ("management", "tests/management", "deploy/provision", "tests/integration/site-add-provider.mjs",
             "tests/integration/site-add-resources.mjs"):
    red("command filter omits " + path, pre.replace(filter_line, filter_line.replace(" " + path, "")), ci, "command input filter")

for command in pw.REQUIRED_COMMANDS:
    kept = [line for line in lines if commands.get(line) != command]
    errs = pw.check("\n".join(kept), ci)
    check("remove only " + command, errs == [missing + command])

results = "python3 -I tests/ci/results_runs_test.py"
commented = "\n".join("# " + line if commands.get(line) == results else line for line in lines)
red("comment out only the results test", commented, ci, missing + results)
red("duplicate the sibling instead of the test", pre.replace(results, "python3 -I tests/ci/results_runs.py ."), ci, missing + results)
red("drop the isolation flag", pre.replace(results, results.replace(" -I", "")), ci, missing + results)


for group in ("state", "route", "command", "passkey", "page"):
    anchor = "node tests/management/%s-mutations.mjs --check" % group
    red("drop the " + group + " anchor check", pre.replace(anchor, ""), ci, missing + anchor)

name, words = entries[0]
path = [w for w in words if "/" in w][0]
red("a ci step renamed", pre, ci.replace("- name: " + name, "- name: " + name + " renamed", 1), "is not a ci step name")
# the step stops calling the script: the path survives only in a comment line
dropped = ci.replace("          " + "bash " + path, "          # " + path, 1).replace("        run: bash " + path, "        # " + path, 1)
check("the drift fixture changed ci.yml", dropped != ci)
red("a ci step stops calling " + path, pre, dropped, "ci step does not run")
red("precheck lists a check that is no ci step", pre + 'check "A step nobody wrote" bash tests/ci/secret-scan.sh\n', ci, "is not a ci step name")
red("precheck lists a script that does not exist", pre.replace(path, path + ".gone", 1), ci, "does not exist")
red("precheck lists nothing", "", ci, "lists no check")
print("%d failing check(s)" % fails)
sys.exit(1 if fails else 0)
