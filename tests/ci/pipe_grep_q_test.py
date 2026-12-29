#!/usr/bin/env python3
"""Tests for tests/ci/pipe_grep_q.py (#3405): each shape it must flag, each it must leave alone, and the whole-repo run.

  python3 -I tests/ci/pipe_grep_q_test.py
"""
import importlib.util
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("pipe_grep_q", os.path.join(HERE, "pipe_grep_q.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

FAILS = []


def check(name, got, want):
    if got == want:
        print("PASS " + name)
    else:
        print("FAIL %s: got %r, want %r" % (name, got, want))
        FAILS.append(name)


def hits(body, name="x.sh", sourced=()):
    """The hit line numbers for a shell file with this body, written to a temp dir."""
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, name)
        with open(p, "w") as f:
            f.write(body)
        ok, found = mod.scan_file(p, frozenset(sourced))
        return ok, [n for n, _ in found]


PF = "#!/bin/bash\nset -uo pipefail\n"

# Positive: each of these must be flagged, on the line named.
POSITIVE = {
    "printf %s\\n | grep -q": PF + "if printf '%s\\n' \"$x\" | grep -q foo; then :; fi\n",
    "printf %s | grep -qx": PF + "printf '%s' \"$x\" | grep -qx foo || exit 1\n",
    "echo | grep -Eq (q last in the cluster)": PF + "echo \"$x\" | grep -Eq '^a|b$' && echo 1\n",
    "echo | grep -qE (q first)": PF + "echo \"$x\" | grep -qE 'a|b' && echo 1\n",
    "cat | grep -qi": PF + "cat \"$f\" | grep -qi foo && echo 1\n",
    "cat many files | grep -qw": PF + "cat \"$T\"/a-*.out | grep -qw tok\n",
    "grep --quiet": PF + "echo \"$x\" | grep --quiet foo\n",
    "grep --silent": PF + "echo \"$x\" | grep --silent foo\n",
    "egrep -q": PF + "echo \"$x\" | egrep -q 'a|b'\n",
    "flag before q": PF + "echo \"$x\" | grep -F -q foo\n",
    "inside $( ) in an argument": PF + "ok \"name\" \"$(printf '%s\\n' \"$o\" | grep -q foo && echo 1 || echo 0)\"\n",
    "negated": PF + "if ! printf '%s\\n' \"$x\" | grep -q foo; then :; fi\n",
    "backslash continuation": PF + "printf '%s\\n' \"$x\" \\\n  | grep -q foo\n",
    "pipe at the end of the line": PF + "printf '%s\\n' \"$x\" |\n  grep -q foo\n",
    "set -euo pipefail": "#!/usr/bin/env bash\nset -euo pipefail\nprintf '%s\\n' \"$x\" | grep -q foo\n",
    "set -o pipefail": "#!/bin/sh\nset -o pipefail\necho x | grep -q x\n",
    "set -e -o pipefail": "#!/bin/bash\nset -e -o pipefail\necho x | grep -q x\n",
    "pipefail after another command": "#!/bin/bash\ncd /tmp; set -o pipefail\necho x | grep -q x\n",
}
for name, body in POSITIVE.items():
    ok, found = hits(body)
    check("flags " + name, (ok, bool(found)), (True, True))

# The line number is the line the pipeline starts on (first of a joined pair).
check("reports the line", hits(PF + "echo ok\nif printf '%s\\n' \"$x\" | grep -q foo; then :; fi\n")[1], [4])
check("a joined pair reports its first line", hits(PF + "echo ok\nprintf '%s\\n' \"$x\" \\\n  | grep -q foo\n")[1], [4])
check("two hits on two lines", hits(PF + "echo a | grep -q a\necho b | grep -q b\n")[1], [3, 4])

# Negative: each of these is safe or out of scope and must stay quiet.
NEGATIVE = {
    "here-string": PF + "grep -q foo <<<\"$x\"\n",
    "here-string with printf": PF + "grep -qx foo <<<\"$(printf '%s\\n' \"${a[@]}\")\"\n",
    "grep a file": PF + "grep -q foo \"$f\"\n",
    "grep with no -q, || true": PF + "echo \"$x\" | grep foo || true\n",
    "grep -c": PF + "n=$(echo \"$x\" | grep -c foo)\n",
    "grep -v": PF + "echo \"$x\" | grep -v foo\n",
    "grep -o": PF + "echo \"$x\" | grep -o foo\n",
    "a comment": PF + "# echo \"$x\" | grep -q foo\n",
    "an indented comment": PF + "  # printf '%s\\n' \"$x\" | grep -q foo\n",
    "a long flag that holds q": PF + "echo \"$x\" | grep --regexp=quick foo\n",
    "a process substitution writer": PF + "curl -K <(printf 'header = %s\\n' \"$t\") \"$u\" | grep -q ok\n",
    "a word that ends in echo": PF + "myecho \"$x\" | grep -q foo\n",
}
for name, body in NEGATIVE.items():
    ok, found = hits(body)
    check("leaves alone " + name, (ok, found), (True, []))

# #4921: in a shipped script, any command and any middle stage that end in grep -q are flagged too.
def shipped(path, body):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, path)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as f:
            f.write(body)
        return [n for n, _ in mod.scan_file(p, frozenset(), mod.is_shipped(path))[1]]


ANY = {
    "a command | grep -q": "ls | grep -q foo\n",
    "a command | grep -qx": "tfr site state list 2>/dev/null | grep -qxF 'a.b[0]'\n",
    "a middle stage": "printf '%s\\n' \"$x\" | sed 's/^ *//' | grep -qx foo\n",
    "a subshell": "(cd d && terraform state list) | grep -qx foo\n",
    "a backslash continuation": "curl -s \"$u\" \\\n  | grep -qx 200\n",
    "|& grep -q": "ls |& grep -q foo\n",
    "an assignment before grep": "ls | LC_ALL=C grep -q foo\n",
}
for name, line in ANY.items():
    for path in ("deploy/lib/x.sh", "tools/box/x.sh", "packages/p/x.sh", "runtime/x.sh"):
        check("flags in %s: %s" % (path, name), bool(shipped(path, PF + line)), True)
    for path in ("tests/ci/x.sh", "deploy/tests/x.sh", "runtime/x-test.sh", "engine/x.sh"):
        check("leaves alone in %s: %s" % (path, name), shipped(path, PF + line), [])
for name, line in {"an or": "false || grep -q foo \"$f\"\n", "a here-string": "grep -q foo <<<\"$x\"\n",
                   "a pipe into grep -c": "ls | grep -c foo\n", "a command substitution in a here-string": "grep -q a <<<\"$(ls | sed s/a/b/)\"\n"}.items():
    check("leaves alone in deploy: " + name, shipped("deploy/x.sh", PF + line), [])

# The same hit line in a file that does not run under pipefail is not checked.
BAD = "echo \"$x\" | grep -q foo\n"
check("no pipefail: not checked", hits("#!/bin/bash\nset -u\n" + BAD), (False, []))
check("set +o pipefail does not count", hits("#!/bin/bash\n" + "set +o pipefail\n" + BAD), (False, []))
check("a commented set -o pipefail does not count", hits("#!/bin/bash\n# set -o pipefail\n" + BAD), (False, []))
check("a text file named x.md is not a shell file", hits("set -o pipefail\n" + BAD, name="x.md"), (False, []))
check("a shebang with no .sh is a shell file", hits("#!/bin/bash\nset -o pipefail\n" + BAD, name="site"), (True, [3]))
check("a python file with no .sh is not a shell file", hits("#!/usr/bin/env python3\nset -o pipefail\n" + BAD, name="tool"), (False, []))

# A library with no pipefail of its own is read when a pipefail file sources it.
check("a sourced library is read", hits("# lib\n" + BAD, name="lib.sh", sourced=("lib.sh",)), (True, [2]))
check("an unsourced library is not read", hits("# lib\n" + BAD, name="lib.sh"), (False, []))
for line in ('. "$(dirname "$0")/lib.sh"', 'source lib.sh', '. "$HERE/../lib.sh" >/dev/null', '(. "$WFP/lib.sh"; echo x)'):
    check("sourced_names reads: " + line, mod.sourced_names([line]), {"lib.sh"})
check("sourced_names skips a comment", mod.sourced_names(["# . lib.sh"]), set())

# The whole-repo run, in a throwaway git repo: exit 1 and file:line on a hit, exit 0 once it reads through a here-string.
with tempfile.TemporaryDirectory() as d:
    def git(*a):
        subprocess.run(["git", "-C", d] + list(a), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    git("init", "-q")
    os.makedirs(os.path.join(d, "t"))
    path = os.path.join(d, "t", "case-test.sh")
    with open(path, "w") as f:
        f.write(PF + "echo ok\nprintf '%s\\n' \"$x\" | grep -q foo\n")
    git("add", "-A")
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "pipe_grep_q.py"), "t/case-test.sh"], cwd=d,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
    check("a hit exits 1", r.returncode, 1)
    check("a hit prints file:line", "t/case-test.sh:4:" in r.stdout, True)
    with open(path, "w") as f:
        f.write(PF + "echo ok\ngrep -q foo <<<\"$x\"\n")
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "pipe_grep_q.py"), "t/case-test.sh"], cwd=d,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
    check("a here-string exits 0", r.returncode, 0)
    check("the clean run counts the file", "1 under pipefail, 0 hit(s)" in r.stdout, True)

if FAILS:
    print("%d failing case(s): %s" % (len(FAILS), ", ".join(FAILS)))
    sys.exit(1)
print("all cases hold")
