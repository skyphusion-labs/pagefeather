#!/usr/bin/env python3
"""#1905: shared_apply (lib.sh) is loud on each of its three failure arms. Offline: a terraform shim, no account, no secrets.

  python3 -I deploy/wfp/tests/shared-apply-arms-test.py

The shim fails ONE step (plan, show or apply) with a marker line and logs every subcommand. For each arm this asserts: the
marker is on STDERR (not only stdout), the exit is not 0, and nothing ran after it: zero show and apply calls after a failed
plan, zero apply calls after a failed show, and the caller's next line (the one in up.sh, `shared_apply ... || exit $?`,
taken from the real file) never runs. A control with no failure applies once and the next line runs, so the zeros can go red.
Mutants (each arm's output sent to /dev/null, one at a time) go red here; see the PR for the run.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
WFP = os.path.normpath(os.path.join(HERE, ".."))
LIB = os.path.join(WFP, "lib.sh")
UP = os.path.join(WFP, "up.sh")
BASE_PATH = os.environ.get("PATH", "/usr/bin:/bin")
fails = 0


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-700:] + ")") if detail else ""))
        fails += 1


T = tempfile.mkdtemp(prefix="shared-apply-arms-test.")
bindir = os.path.join(T, "bin"); os.makedirs(bindir)
calls = os.path.join(T, "tf.log")
with open(os.path.join(bindir, "terraform"), "w") as f:
    f.write('''#!/bin/bash
echo "$1" >> "@CALLS@"
case "$1" in
  plan)
    for a in "$@"; do case "$a" in -out=*) : > "${a#-out=}" ;; esac; done
    if [ "$FAIL_ARM" = plan ]; then echo "MARKER-PLAN: Error: provider refused the plan" >&2; exit 1; fi ;;
  show)
    if [ "$FAIL_ARM" = show ]; then echo "MARKER-SHOW: Error: the plan file could not be read" >&2; exit 1; fi
    echo '{"resource_changes":[]}' ;;
  apply)
    if [ "$FAIL_ARM" = apply ]; then echo "MARKER-APPLY: Error: 403 on the ruleset" ; echo "MARKER-APPLY-ERR" >&2; exit 1; fi ;;
esac
exit 0
'''.replace("@CALLS@", calls))
os.chmod(os.path.join(bindir, "terraform"), 0o755)

# the caller's line, from the real up.sh: what happens after shared_apply fails
m = re.search(r'^(shared_apply "\$NAMESPACE" \|\| exit \$\?)$', open(UP).read(), re.M)
ok("up.sh calls shared_apply as `shared_apply \"$NAMESPACE\" || exit $?` (the next line is a write)", m is not None)
CALLER = m.group(1) if m else 'shared_apply "$NAMESPACE"'
SCRIPT = '. "%s"; tfr() { local r=$1; shift; terraform "$@"; }; NAMESPACE=wp-test; %s; echo LATER-WRITE' % (LIB, CALLER)


def run(arm):
    open(calls, "w").close()
    env = {"PATH": bindir + ":" + BASE_PATH, "HOME": os.environ.get("HOME", "/tmp"), "TMPDIR": T, "FAIL_ARM": arm}
    p = subprocess.run(["bash", "-c", SCRIPT], env=env, capture_output=True, text=True, timeout=60)
    return p.returncode, p.stdout, p.stderr, open(calls).read().split()


rc, out, err, c = run("")
ok("control: no failure: exit 0, one apply, the next line runs", rc == 0 and c == ["plan", "show", "apply"] and "LATER-WRITE" in out, (rc, c, out, err))
rc, out, err, c = run("plan")
ok("plan arm: the marker is on stderr, exit not 0, no show and no apply, the next line never runs",
   rc != 0 and "MARKER-PLAN" in err and "MARKER-PLAN" not in out and c == ["plan"] and "LATER-WRITE" not in out, (rc, c, out, err))
rc, out, err, c = run("show")
ok("show arm: the marker is on stderr, exit not 0, no apply, the next line never runs",
   rc != 0 and "MARKER-SHOW" in err and "MARKER-SHOW" not in out and c == ["plan", "show"] and "LATER-WRITE" not in out, (rc, c, out, err))
rc, out, err, c = run("apply")
ok("apply arm: the marker (stdout and stderr of terraform) is on stderr, exit not 0, the next line never runs",
   rc != 0 and "MARKER-APPLY:" in err and "MARKER-APPLY-ERR" in err and "MARKER-APPLY" not in out and c == ["plan", "show", "apply"] and "LATER-WRITE" not in out, (rc, c, out, err))
ok("no temp dir of shared_apply is left behind on any arm", not [x for x in os.listdir(T) if x.startswith("wfp-shared.")], os.listdir(T))
shutil.rmtree(T, ignore_errors=True)
print("all passed" if fails == 0 else "%d failed" % fails)
sys.exit(1 if fails else 0)
