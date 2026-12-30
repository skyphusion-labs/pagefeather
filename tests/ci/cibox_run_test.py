#!/usr/bin/env python3
"""Plants each case on a scratch git repo and demands the verdict of tests/ci/cibox-run.sh (#2633, ernst TM-CT1216-1 to -8).

The real script and the real path list are copied into the scratch repo, next to a stub suite that prints SUITE-RAN. The suite
RAN means the script exec'd it; SKIPPED means it printed the skip line. Each planted case that must skip is a docs-only change;
each that must run is a change that the old, weaker rule would have missed. Then each weakening of the script (a mutant of its
text) is run through the same cases and at least one case must go red (a check that cannot fail is not a gate).

  python3 -I tests/ci/cibox_run_test.py
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import itertools
import concurrent.futures

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ci_split as cs  # noqa: E402  (box_key_errs: the exact allowlist of step and job keys, shared with the gate)
SCRIPT = open(os.path.join(ROOT, "tests", "ci", "cibox-run.sh"), encoding="utf-8").read()
LIST_RAW = open(os.path.join(ROOT, "tests", "ci", "cibox-paths.txt"), "rb").read()   # raw bytes: text mode would turn a CRLF into a newline and hide it
LIST = LIST_RAW.decode("utf-8")
CI_YML = open(os.path.join(ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8").read()
SCRATCH = tempfile.mkdtemp(prefix="cibox-test.")
GITENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": SCRATCH, "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
          "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.org", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.org"}
# Auto maintenance and auto gc stay off for every git here: the commits that build a template repo would otherwise start a detached `git maintenance run --auto`
# that writes and removes objects/maintenance.lock while another worker copies the template (merge-queue run 49950451200).
NOMAINT = {"GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "maintenance.auto", "GIT_CONFIG_VALUE_0": "false", "GIT_CONFIG_KEY_1": "gc.auto", "GIT_CONFIG_VALUE_1": "0"}
GITENV.update(NOMAINT)
fails = 0
n_case = 0
# The floor of tests/ci/cibox-paths.txt (ernst S1): every one of these entries must stay in the list. A dropped entry is a red check here, so removing a path
# is the reviewed act of editing this tuple in the same PR. Adding an entry needs no edit.
REQUIRED = (
    "tools/box/",
    "tests/conformance/",
    "tests/ci/latency_rows.py",
    "tests/ci/failure_rows.py",
    "tests/ci/name_baseline.py",
    "tests/fixtures/sample-store.env",
    "tests/load/attrib.py",
    "tests/plugins/pc1202-s2/",
    "tests/plugins/pc_lib.py",
    "tests/prod-guard.sh",
    "deploy/wfp/lib.sh",
    "deploy/wfp/tests/fake-s3.py",
    "runtime/http-allow.mjs",
    "runtime/engine.sh",
    "runtime/package.json",
    "runtime/package-lock.json",
    "tests/ci/cibox-run.sh",
    "tests/ci/cibox-paths.txt",
    "tests/ci/cibox_run_test.py",
    "tests/ci/ci_split.py",
    "tests/ci/ci-steps-baseline.txt",
    ".github/workflows/ci.yml",
)


ENTRY_OK = re.compile(r"^[A-Za-z0-9._/-]+$")


def list_errs(raw):
    """The rules of load_list in cibox-run.sh, applied to the raw bytes of the list (a CR, a non-ASCII byte, an odd or non-canonical entry)."""
    errs = []
    if b"\r" in raw:
        errs.append("the list holds a carriage return (CRLF)")
    for line in raw.decode("utf-8", "replace").split("\n"):
        if not line or line.startswith("#"):
            continue
        if not ENTRY_OK.match(line) or line.startswith("/") or ".." in line:
            errs.append("entry %r is not accepted" % line)
        elif line == "." or line.startswith("./") or "//" in line or "/./" in line or line.endswith("/."):
            errs.append("entry %r is not canonical" % line)
    return errs


# A source statement can start anywhere on a line: after `(`, `{`, `;`, `&&`, `||`, `!`, `then`, `do`, `else`, `if` and the like.
START = re.compile(r"(?:^|[;&|({!]|\b(?:then|do|else|if|while|until|elif)\b)\s*(?:\.|source)(?=\s)")
BASH_SRC = re.compile(r'^"\$\(.*?BASH_SOURCE\[0\]\}"\)"?(?: && pwd -P\))?/([^"\s]+)"')


def held_files(entries, root):
    """Every file the copy holds for these entries."""
    out = set()
    for e in entries:
        p = os.path.join(root, e.rstrip("/"))
        if os.path.isdir(p):
            for r, ds, fs in os.walk(p):
                ds[:] = [d for d in ds if d != "__pycache__"]
                out.update(os.path.relpath(os.path.join(r, f), root) for f in fs)
        elif os.path.isfile(p):
            out.add(e)
    return out


def targets_of_text(rel, text):
    """The sourced paths of one shell file's text that reading it can resolve: $WFP/x ($WFP is deploy/wfp), $APP/x (runtime), $PFD/x and $_pg_root/x
    (the checkout), the file's own directory by BASH_SOURCE, and a literal repo path. Yields (line number, normalized repo path)."""
    d = os.path.dirname(rel)
    for n, line in enumerate(text.split("\n"), 1):
        if line.lstrip().startswith("#"):
            continue
        for m in START.finditer(line):
            rest = line[m.end():].lstrip()
            t = None
            for pre, base in (('"$WFP/', "deploy/wfp"), ('"$APP/', "runtime"), ('"$PFD/', ""), ('"$_pg_root/', "")):
                if rest.startswith(pre):
                    g = re.match(r'[^"\s]+', rest[len(pre):])
                    if g:
                        t = os.path.join(base, g.group(0))
                    break
            else:
                b = BASH_SRC.match(rest)
                lit = re.match(r"^((?:deploy|tests|runtime)/[A-Za-z0-9_./-]+)", rest)
                if b:
                    t = os.path.join(d, b.group(1))
                elif lit:
                    t = lit.group(1)
            if t:
                yield n, os.path.normpath(t)


def source_targets(rel, root):
    return targets_of_text(rel, open(os.path.join(root, rel), encoding="utf-8", errors="replace").read())


def symlink_errs(ls_files_s, entries):
    """Tracked symlinks (mode 120000) under a listed path: the copy would hold a link."""
    errs = []
    for line in ls_files_s.split("\n"):
        if line.startswith("120000 "):
            path = line.split("\t", 1)[1]
            if any((path.startswith(e) if e.endswith("/") else path == e) for e in entries):
                errs.append("%s is a tracked symlink under a listed path" % path)
    return errs


def source_errs(entries, root):
    """`. missing.sh` is only a message on stderr to bash, and the checks go on green. So every source target of a held shell file that exists in the tree must be in the copy."""
    held = held_files(entries, root)
    errs = []
    for rel in sorted(f for f in held if f.endswith(".sh")):
        for n, t in source_targets(rel, root):
            if os.path.isfile(os.path.join(root, t)) and t not in held:
                errs.append("%s:%d sources %s, which the list does not hold" % (rel, n, t))
    return errs


def floor_errs(entries, required=REQUIRED):
    return ["the list dropped %r" % r for r in required if r not in entries]


def type_errs(entries, root):
    """A slash entry must be a directory of the tree, any other entry a file: a directory without its slash matches only a file of that name."""
    errs = []
    for e in entries:
        if e.endswith("/") and not os.path.isdir(os.path.join(root, e)):
            errs.append("%s is written as a directory but is not one" % e)
        if not e.endswith("/") and not os.path.isfile(os.path.join(root, e)):
            errs.append("%s is written as a file but is not one" % e)
    return errs


def env_keys(step):
    """The keys of the step's env block (indent 10)."""
    m = re.search(r"^        env:\n((?:          [A-Za-z_]+: .*\n)+)", step, re.M)
    return sorted(re.findall(r"^          ([A-Za-z_]+):", m.group(1), re.M)) if m else []


def say(ok, label):
    global fails
    print(("PASS " if ok else "FAIL ") + label)
    if not ok:
        fails += 1


def git(repo, *args, check=True):
    p = subprocess.run(["git", "-c", "commit.gpgsign=false", "-c", "core.quotePath=true", "-C", repo] + list(args), env=GITENV, capture_output=True)
    if check and p.returncode != 0:
        raise RuntimeError("git %s: %s" % (args, p.stderr.decode("utf-8", "replace")))
    return p


def edit(repo, rel):
    """Append a comment line: the file stays valid, so the case tests the path rule and not a broken file."""
    full = os.path.join(repo, rel)
    with open(full, "a") as f:
        f.write("# edited\n")


def put(repo, rel, body="x\n"):
    full = os.path.join(repo, rel)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "wb") as f:
        f.write(body if isinstance(body, bytes) else body.encode())


TPL = {}
TPL_LOCK = threading.Lock()
BRANCH = itertools.count(1)


def make_repo(name, script=SCRIPT, lst=LIST, suite_rc=0, read=None, readenv=None, stubs=True):
    """A repo with one base commit on main: the script, the list, a stub suite, a docs file, a box file. The first call for one set of arguments builds a
    template repo; every later call copies it (a git init, a commit and 50 stub files per case were most of the time of this test)."""
    tag = name.split("-")[0]
    key = (tag, script, lst, suite_rc, read, readenv, stubs)
    with TPL_LOCK:
        tpl = TPL.get(key)
        if tpl is None:
            tpl = os.path.join(SCRATCH, "tpl-%s-%d" % (tag, len(TPL)))
            TPL[key] = tpl
            _build_repo(tpl, script, lst, suite_rc, read, readenv, stubs)
    repo = os.path.join(SCRATCH, name)
    shutil.copytree(tpl, repo, symlinks=True)
    return repo


def _build_repo(repo, script, lst, suite_rc, read, readenv, stubs):
    os.makedirs(repo)
    git(repo, "init", "-q", "-b", "main")
    put(repo, "tests/ci/cibox-run.sh", script)
    if lst is not None:
        put(repo, "tests/ci/cibox-paths.txt", lst)
    put(repo, "tools/box/tests/box-test.py", "import os, sys\nprint('SUITE-RAN')\nprint('KNOBS=[%s][%s] LC=[%s]' % (os.environ.get('BOX_NO_MUTANTS', ''), os.environ.get('BOX_SUBSUITE', ''), os.environ.get('LC_ALL', 'unset')))\nprint('PART=[%s] NPSHARD=[%s]' % (os.environ.get('BOX_PART', ''), os.environ.get('NP_SHARD', '')))\nprint('SEES notes=%s lib=%s conf=%s' % (os.path.exists('notes/a.txt'), os.path.exists('deploy/wfp/lib.sh'), os.path.exists('tests/conformance/scan.py')))\nprint('GW=[%s]' % os.environ.get('GITHUB_WORKSPACE', ''))\nprint('ARGS=%s' % sys.argv[1:])\nif READ: open(READ).read()\nif READENV: open(os.environ[READENV] + '/notes/a.txt').read()\nsys.exit(SUITE_RC)\n".replace("SUITE_RC", str(suite_rc)).replace("READENV", repr(readenv) if readenv else "None").replace("READ", repr(read) if read else "None"))
    put(repo, "deploy/wfp/lib.sh", "lib\n")
    put(repo, "tests/conformance/scan.py", "scan\n")
    put(repo, "tools/box/tests/old.py", "a rename needs content that is identical, so git sees the move\n" * 5)
    put(repo, "notes/a.txt", "docs\n")
    put(repo, "README.md", "readme\n")
    if stubs and lst:
        # every entry of the list must exist in the tree (a listed path that is missing fails the step), so each one gets a stub
        for e in [l for l in lst.split("\n") if l and not l.startswith("#")]:
            if not ENTRY_OK.match(e) or e.startswith(("/", "./")) or ".." in e or "//" in e or "/./" in e or e.endswith("/."):
                continue
            full = os.path.join(repo, e.rstrip("/"))
            if not os.path.exists(full):
                put(repo, e + ".keep" if e.endswith("/") else e, "stub\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "base")
    return repo


REAL_GIT = shutil.which("git") or "/usr/bin/git"


def shim(tag, name, body):
    """A directory with one executable `name` that holds `body`; returns the PATH that puts it first."""
    d = os.path.join(SCRATCH, "shim-%s-%s" % (tag, name))
    os.makedirs(d, exist_ok=True)
    f = os.path.join(d, name)
    with open(f, "w") as fh:
        fh.write("#!/bin/sh\n" + body)
    os.chmod(f, 0o755)
    return d + ":" + GITENV["PATH"]


def sha(repo, ref):
    return git(repo, "rev-parse", ref).stdout.decode().strip()


def run(repo, event, base, head, mg=False, extra=None, args=(), merge=True):
    env = {"PATH": GITENV["PATH"], "HOME": SCRATCH, "TMPDIR": SCRATCH}
    env.update(NOMAINT)
    if event is not None:
        env["CIBOX_EVENT"] = event
    pre = "CIBOX_MG" if mg else "CIBOX_PR"
    if base is not None:
        env[pre + "_BASE"] = base
    if head is not None:
        env[pre + "_HEAD"] = head
    env.update(extra or {})
    cur = None
    if event == "pull_request" and not mg and merge and base and head and base != head:
        ok = all(git(repo, "cat-file", "-e", x + "^{commit}", check=False).returncode == 0 for x in (base, head))
        if ok:
            cur = (git(repo, "symbolic-ref", "-q", "--short", "HEAD", check=False).stdout.decode().strip() or sha(repo, "HEAD"))
            git(repo, "checkout", "-q", "--detach", base)
            if git(repo, "merge", "--no-ff", "-q", "-m", "merge", head, check=False).returncode != 0:
                git(repo, "merge", "--abort", check=False)
    p = subprocess.run(["bash", "tests/ci/cibox-run.sh"] + list(args), cwd=repo, env=env, capture_output=True)
    if cur:
        git(repo, "checkout", "-q", "-f", cur)
    out = p.stdout.decode("utf-8", "replace")
    return p.returncode, ("SUITE-RAN" in out), out


def pr_case(repo, mutate, event="pull_request", mg=False, args=(), extra=None):
    """Branch from main, apply mutate(repo), commit; run the script for base=main, head=the branch tip."""
    base = sha(repo, "main")
    git(repo, "checkout", "-q", "-b", "b%d" % next(BRANCH), base)
    mutate(repo)
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "change")
    head = sha(repo, "HEAD")
    r = run(repo, event, base, head, mg=mg, args=args, extra=extra)
    git(repo, "checkout", "-q", "main")
    return r


def cases(script, lst, tag):
    """Every case against one copy of the script. Returns a list of (label, ok)."""
    out = []
    n = [0]

    def repo():
        n[0] += 1
        return make_repo("%s-%d" % (tag, n[0]), script, lst)

    def want(label, got, rc_want, ran_want):
        ok = got[0] == rc_want and got[1] == ran_want
        # a red case says what it saw (exit status, whether the suite ran, the end of the output), so a failure on another machine can be read from the log
        out.append((label if ok else "%s [got rc=%s ran=%s, want rc=%s ran=%s; output tail: %s]" % (label, got[0], got[1], rc_want, ran_want, got[2][-400:].replace("\n", " | ")), ok))

    # a docs-only change skips, on both events, and reports success
    want("a docs-only pull_request skips", pr_case(repo(), lambda r: put(r, "notes/a.txt", "changed\n")), 0, False)
    want("a docs-only merge_group skips", pr_case(repo(), lambda r: put(r, "notes/a.txt", "changed\n"), "merge_group", True), 0, False)
    want("a README and a new docs file together skip", pr_case(repo(), lambda r: (put(r, "README.md", "c\n"), put(r, "notes/new/b.txt"))), 0, False)
    # a change under tools/box runs, on both events
    want("a change under tools/box runs the suite (pull_request)", pr_case(repo(), lambda r: put(r, "tools/box/box.py")), 0, True)
    want("a change under tools/box runs the suite (merge_group)", pr_case(repo(), lambda r: put(r, "tools/box/box.py"), "merge_group", True), 0, True)
    want("a box change among many docs files runs the suite", pr_case(repo(), lambda r: ([put(r, "notes/f%d.txt" % i) for i in range(30)], put(r, "tools/box/z.py"))), 0, True)
    # each extra listed path runs the suite
    for e in [l.strip() for l in lst.splitlines() if l.strip() and not l.startswith("#")]:
        if e.startswith("tools/box/"):
            continue
        rel = e + "planted-file" if e.endswith("/") else e
        if e in ("tests/ci/cibox-run.sh", "tests/ci/cibox-paths.txt"):
            want("the listed path %s runs the suite (an appended comment line)" % e, pr_case(repo(), lambda r, rel=rel: edit(r, rel)), 0, True)
            continue
        want("the listed path %s runs the suite" % e, pr_case(repo(), lambda r, rel=rel: put(r, rel, "planted\n")), 0, True)
    # a rename OUT of tools/box shows the old path only with --no-renames (TM-CT1216-2)
    def mv(r):
        os.makedirs(os.path.join(r, "attic"), exist_ok=True)
        git(r, "mv", "tools/box/tests/old.py", "attic/old.py")
    want("a rename out of tools/box runs the suite", pr_case(repo(), mv), 0, True)
    want("a rename out of tools/box runs the suite (merge_group, where only the range diff sees it)", pr_case(repo(), mv, "merge_group", True), 0, True)
    # a non-ASCII path (-z keeps the bytes; the default output would quote it)
    want("a non-ASCII path under tools/box runs the suite", pr_case(repo(), lambda r: put(r, "tools/box/café-中.py")), 0, True)
    want("a non-ASCII docs path alone skips", pr_case(repo(), lambda r: put(r, "notes/café-中.txt")), 0, False)
    want("a path with a newline in its name under tools/box runs the suite", pr_case(repo(), lambda r: put(r, "tools/box/a\nb.py")), 0, True)
    want("a docs path that holds a newline and the text tools/box/ skips (one path, not two lines)", pr_case(repo(), lambda r: put(r, "docs/x\ntools/box/y")), 0, False)
    # the decision script and the list are listed: an edit runs the suite
    want("an edit of the decision script runs the suite", pr_case(repo(), lambda r: edit(r, "tests/ci/cibox-run.sh")), 0, True)
    want("an edit of the path list runs the suite", pr_case(repo(), lambda r: edit(r, "tests/ci/cibox-paths.txt")), 0, True)
    want("an edit of ci.yml runs the suite", pr_case(repo(), lambda r: put(r, ".github/workflows/ci.yml", "name: ci\n")), 0, True)
    # every other event runs in full, on a docs-only change (TM-CT1216-1)
    for ev in ("schedule", "workflow_dispatch", "push", "pull_request_target", "workflow_run", "", "PULL_REQUEST"):
        want("event %r with a docs-only change runs the suite in full" % ev, pr_case(repo(), lambda r: put(r, "notes/a.txt", "changed\n"), ev), 0, True)
    want("no event at all runs the suite in full", (lambda r: (lambda b, h: run(r, None, b, h))(sha(r, "main"), sha(r, "main")))(repo()), 0, True)
    # a failed or empty decision runs the suite
    r = repo()
    want("a base sha that is not in the repo (git diff fails) runs the suite", run(r, "pull_request", "0" * 40, sha(r, "main")), 0, True)
    want("a head sha that is not in the repo runs the suite", run(r, "pull_request", sha(r, "main"), "f" * 40), 0, True)
    want("an empty base sha runs the suite", run(r, "pull_request", "", sha(r, "main")), 0, True)
    want("an empty head sha runs the suite", run(r, "pull_request", sha(r, "main"), ""), 0, True)
    want("no shas at all runs the suite", run(r, "pull_request", None, None), 0, True)
    want("a sha that is a ref name, not 40 hex digits, runs the suite", run(r, "pull_request", "main", "HEAD"), 0, True)
    want("a sha that looks like an option runs the suite", run(r, "pull_request", "--output=x", sha(r, "main")), 0, True)
    want("the same sha twice (the diff lists no file) runs the suite", run(r, "pull_request", sha(r, "main"), sha(r, "main")), 0, True)
    want("the same sha twice on merge_group (the diff lists no file) runs the suite", run(r, "merge_group", sha(r, "main"), sha(r, "main"), mg=True), 0, True)
    want("merge_group with only the pull_request variables set runs the suite (the wrong variables are not read)",
         (lambda: run(r, "merge_group", sha(r, "main"), sha(r, "main"), mg=False))(), 0, True)
    # the list: missing, empty, an odd entry
    for what, lst2 in (("a missing", None), ("an empty", ""), ("a comment-only", "# nothing\n"), ("a glob-bearing", "docs/*\n"), ("an absolute-path", "/etc/\n"), ("a dot-dot", "../x/\n")):
        r2 = make_repo("%s-lst%d" % (tag, n[0] + 1), script, lst2)
        n[0] += 1
        want("%s path list FAILS the step (no suite, no silent whole-tree run)" % what, pr_case(r2, lambda r: put(r, "notes/a.txt", "changed\n")), 1, False)
    # the range is the whole change, and the three dots ignore what the base gained after the branch point
    r = repo()
    b0 = sha(r, "main")
    git(r, "checkout", "-q", "-b", "twocommits", b0)
    put(r, "tools/box/early.py"); git(r, "add", "-A"); git(r, "commit", "-q", "-m", "c1")
    put(r, "notes/late.txt"); git(r, "add", "-A"); git(r, "commit", "-q", "-m", "c2")
    h = sha(r, "HEAD")
    want("an early box commit is not hidden by a later docs-only push (the range is the whole change)", run(r, "pull_request", b0, h), 0, True)
    r = repo()
    b0 = sha(r, "main")
    git(r, "checkout", "-q", "-b", "docsonly", b0)
    put(r, "notes/mine.txt"); git(r, "add", "-A"); git(r, "commit", "-q", "-m", "mine")
    h = sha(r, "HEAD")
    git(r, "checkout", "-q", "main")
    put(r, "tools/box/other-pr.py"); git(r, "add", "-A"); git(r, "commit", "-q", "-m", "someone else, merged first")
    b1 = sha(r, "main")
    want("a box change that landed on the base after the branch point does not run the suite for a docs-only PR (three dots)", run(r, "pull_request", b1, h), 0, False)
    # M1: the step exits with the suite's own exit code. A stub suite that exits 7 must make the script exit 7 (a hidden red suite is the worst failure here)
    r7 = make_repo("%s-rc7" % tag, script, lst, suite_rc=7)
    want("a failing suite (exit 7) makes the step exit 7 on a box change", pr_case(r7, lambda r: put(r, "tools/box/box.py")), 7, True)
    r7 = make_repo("%s-rc7b" % tag, script, lst, suite_rc=7)
    want("a failing suite (exit 7) makes the step exit 7 on schedule", pr_case(r7, lambda r: put(r, "notes/a.txt"), "schedule"), 7, True)
    r7 = make_repo("%s-rc7c" % tag, script, lst, suite_rc=7)
    want("a skipped suite exits 0 even though the stub would exit 7", pr_case(r7, lambda r: put(r, "notes/a.txt")), 0, False)
    # S2: no BOX_* knob that narrows the run reaches the suite, whoever set it; LC_ALL goes back as it was (N1)
    r = repo()
    res = pr_case(r, lambda x: put(x, "tools/box/box.py"))
    out.append(("the suite sees no BOX_NO_MUTANTS, no BOX_SUBSUITE and no LC_ALL of the script", "KNOBS=[][] LC=[unset]" in res[2]))
    out.append(("the suite gets --mutants, so CI runs the mutation phase (#5050)", "ARGS=['--mutants']" in res[2]))
    r = repo()
    base_, = [sha(r, "main")]
    git(r, "checkout", "-q", "-b", "knobs", base_)
    put(r, "tools/box/box.py"); git(r, "add", "-A"); git(r, "commit", "-q", "-m", "k")
    res = run(r, "schedule", base_, sha(r, "HEAD"), extra={"BOX_NO_MUTANTS": "1", "BOX_SUBSUITE": "core", "LC_ALL": "de_DE.UTF-8"})
    out.append(("BOX_NO_MUTANTS and BOX_SUBSUITE set by the caller are dropped before the suite; a LC_ALL of the caller is kept", "KNOBS=[][] LC=[de_DE.UTF-8]" in res[2]))
    # S1: a directory entry without its trailing slash makes the list invalid, so the suite runs
    r2 = make_repo("%s-noslash" % tag, script, "deploy\ntools/box/\n")
    want("a list that names the directory deploy without a slash is refused (the step fails)", pr_case(r2, lambda r: put(r, "deploy/wfp/lib.sh", "changed\n")), 1, False)
    r2 = make_repo("%s-noslash2" % tag, script, "tools/box/\ntests/conformance\n")
    want("a list that names tests/conformance without a slash is refused (the step fails)", pr_case(r2, lambda r: put(r, "notes/a.txt")), 1, False)
    # #2691: the part argument. It never changes the decision: every part skips together and runs together, and the suite sees the part it was given.
    for k in ("1", "2", "3"):
        want("part %s: a docs-only pull_request skips (same as every other part)" % k, pr_case(repo(), lambda r: put(r, "notes/a.txt", "changed\n"), args=(k,)), 0, False)
        want("part %s: a change under tools/box runs the suite" % k, pr_case(repo(), lambda r: put(r, "tools/box/box.py"), args=(k,)), 0, True)
        res = pr_case(repo(), lambda r: put(r, "tools/box/box.py"), args=(k,))
        out.append(("part %s: the suite sees BOX_PART=%s" % (k, k), "PART=[%s] " % k in res[2]))
    want("part 2: a docs-only merge_group skips", pr_case(repo(), lambda r: put(r, "notes/a.txt", "changed\n"), "merge_group", True, args=("2",)), 0, False)
    want("part 3: a docs-only change on schedule runs the suite", pr_case(repo(), lambda r: put(r, "notes/a.txt", "changed\n"), "schedule", args=("3",)), 0, True)
    res = pr_case(repo(), lambda r: put(r, "tools/box/box.py"))
    out.append(("no argument: the suite sees no BOX_PART (the whole suite)", "PART=[] " in res[2]))
    for bad in ("0", "x", "12", "1 2", "$(true)"):
        want("a part argument %r is refused (exit 2, no suite), on a docs-only pull_request" % bad, pr_case(repo(), lambda r: put(r, "notes/a.txt", "changed\n"), args=(bad,)), 2, False)
    want("a part argument 'x' is refused (exit 2, no suite) on schedule", pr_case(repo(), lambda r: put(r, "tools/box/box.py"), "schedule", args=("x",)), 2, False)
    want("two arguments are refused (exit 2, no suite)", pr_case(repo(), lambda r: put(r, "tools/box/box.py"), args=("1", "2")), 2, False)
    r = repo()
    git(r, "checkout", "-q", "-b", "partknob", sha(r, "main"))
    put(r, "tools/box/box.py"); git(r, "add", "-A"); git(r, "commit", "-q", "-m", "k")
    res = run(r, "schedule", sha(r, "main"), sha(r, "HEAD"), extra={"BOX_PART": "3", "NP_SHARD": "A"})
    out.append(("a BOX_PART and an NP_SHARD of the caller with no argument are dropped before the suite", "PART=[] NPSHARD=[]" in res[2]))
    res = run(r, "schedule", sha(r, "main"), sha(r, "HEAD"), extra={"BOX_PART": "3", "NP_SHARD": "A"}, args=("2",))
    out.append(("a BOX_PART of the caller is replaced by the argument, and its NP_SHARD is dropped", "PART=[2] NPSHARD=[]" in res[2]))
    # #2692: the suite runs from a copy that holds only the paths of the list, on every event; a read outside the list fails
    for ev in ("pull_request", "schedule"):
        res = pr_case(repo(), lambda r: put(r, "tools/box/box.py"), ev)
        out.append(("%s: the suite runs from a copy that holds the listed paths and not an unlisted file" % ev, "SEES notes=False lib=True conf=True" in res[2]))
    res = pr_case(repo(), lambda r: put(r, "tools/box/box.py"), "merge_group", True)
    out.append(("merge_group: the suite runs from the copy", "SEES notes=False lib=True conf=True" in res[2]))
    r2 = make_repo("%s-readout" % tag, script, lst, read="notes/a.txt")
    want("PLANTED a suite that reads a file outside the list fails the step (not exit 0)", pr_case(r2, lambda r: put(r, "tools/box/box.py")), 1, True)
    r2 = make_repo("%s-readin" % tag, script, lst, read="deploy/wfp/lib.sh")
    want("a suite that reads a listed file passes", pr_case(r2, lambda r: put(r, "tools/box/box.py")), 0, True)
    # a copy that fails on one known entry (cp is shimmed to fail on deploy/wfp/lib.sh): the step fails, nothing runs, nothing is left behind
    r2 = make_repo("%s-nocopy" % tag, script, lst)
    tmpd = os.path.join(SCRATCH, "tmp-%s-nocopy" % tag); os.makedirs(tmpd, exist_ok=True)
    cpp = shim(tag, "cp", 'for a in "$@"; do case "$a" in *deploy/wfp/lib.sh) exit 1;; esac; done\nexec /bin/cp "$@"\n')
    got = pr_case(r2, lambda r: put(r, "tools/box/box.py"), extra={"PATH": cpp, "RUNNER_TEMP": tmpd})
    out.append(("a cp that fails on one entry fails the step, runs no suite and leaves no copy behind", got[0] == 1 and not got[1] and not [d for d in os.listdir(tmpd) if d.startswith("cibox-copy")]))
    # a copy that cannot be removed fails a passing run, and keeps a failing run's status
    r2 = make_repo("%s-norm" % tag, script, lst)
    rmp = shim(tag, "rm", 'for a in "$@"; do case "$a" in *cibox-copy*) exit 1;; esac; done\nexec /bin/rm "$@"\n')
    tmpd = os.path.join(SCRATCH, "tmp-%s-norm" % tag); os.makedirs(tmpd, exist_ok=True)
    got = pr_case(r2, lambda r: put(r, "tools/box/box.py"), extra={"PATH": rmp, "RUNNER_TEMP": tmpd})
    out.append(("a copy that cannot be removed fails a passing suite run (and says so)", got[0] == 1 and got[1] and "could not remove the copy" in got[2]))
    r2 = make_repo("%s-norm7" % tag, script, lst, suite_rc=7)
    tmpd = os.path.join(SCRATCH, "tmp-%s-norm7" % tag); os.makedirs(tmpd, exist_ok=True)
    got = pr_case(r2, lambda r: put(r, "tools/box/box.py"), extra={"PATH": rmp, "RUNNER_TEMP": tmpd})
    out.append(("a copy that cannot be removed keeps the failing suite's status (7)", got[0] == 7 and got[1]))
    # a failing scan for symlinks must not pass
    r2 = make_repo("%s-nofind" % tag, script, lst)
    fp = shim(tag, "find", "exit 1\n")
    want("PLANTED a symlink scan that fails fails the step and does not run the suite", pr_case(r2, lambda r: put(r, "tools/box/box.py"), extra={"PATH": fp}), 1, False)
    # a cut-off or unreadable list of changed files must run the suite, on either diff
    for what, pat in (("the PR range", '*...*'), ("the merge checkout", '*HEAD^1*')):
        r2 = make_repo("%s-cut%s" % (tag, what[4:7]), script, lst)
        gp = shim(tag + "-" + what[:3], "git", 'case "$*" in %s) case "$*" in *diff*) printf "notes/a.txt"; exit 0;; esac;; esac\nexec %s "$@"\n' % (pat, REAL_GIT))
        want("PLANTED a cut-off read of the changed files of %s runs the suite (never skips)" % what, pr_case(r2, lambda r: put(r, "notes/a.txt", "changed\n"), extra={"PATH": gp}), 0, True)
    # symlinks: any symlink in the copy fails, a symlink component of an entry fails, a listed path that is missing fails, a leading hyphen is no option
    r2 = make_repo("%s-rellink" % tag, script, lst)
    os.symlink("../../notes/a.txt", os.path.join(r2, "tests", "conformance", "rel-link"))
    want("PLANTED a relative symlink that climbs out of the copy fails the step", pr_case(r2, lambda r: put(r, "tools/box/box.py")), 1, False)
    r2 = make_repo("%s-complink" % tag, script, "tools/box/\nlnk/lib.sh\n", stubs=False)
    os.symlink("deploy/wfp", os.path.join(r2, "lnk"))
    want("PLANTED a list entry with a symlink component (lnk -> deploy/wfp, entry lnk/lib.sh) fails the step", pr_case(r2, lambda r: put(r, "tools/box/box.py")), 1, False)
    r2 = make_repo("%s-missing" % tag, script, "tools/box/\nnotes/zz-missing.txt\n", stubs=False)
    want("PLANTED a listed path that is not in the tree fails the step", pr_case(r2, lambda r: put(r, "tools/box/box.py")), 1, False)
    r2 = make_repo("%s-hyphen" % tag, script, "tools/box/\n-hy.sh\n")
    # GNU dirname takes a leading hyphen as an option (BSD dirname does not), so the case shims that behaviour to fail on any machine
    dn = shim(tag, "dirname", 'case "$1" in -*) [ "$1" = -- ] || { echo "dirname: invalid option" >&2; exit 1; };; esac\nexec /usr/bin/dirname "$@"\n')
    want("a listed file whose name starts with a hyphen is copied (no option, a GNU-style dirname)", pr_case(r2, lambda r: put(r, "tools/box/box.py"), extra={"PATH": dn}), 0, True)
    # non-canonical spellings of a listed entry: the filesystem resolves each, the string match never hits, so a PR that changes only that file must RUN
    for spell, target in (("./deploy/wfp/lib.sh", "deploy/wfp/lib.sh"), ("deploy//wfp/lib.sh", "deploy/wfp/lib.sh"), ("deploy/./wfp/lib.sh", "deploy/wfp/lib.sh"),
                          ("./deploy/wfp/", "deploy/wfp/lib.sh"), ("deploy/./wfp/", "deploy/wfp/lib.sh"), ("deploy/wfp//", "deploy/wfp/lib.sh"), ("deploy/wfp/.", "deploy/wfp/lib.sh")):
        r2 = make_repo("%s-spell%d" % (tag, n[0] + 1), script, "tools/box/\n" + spell + "\n")
        n[0] += 1
        want("a list entry spelled %r is refused (the step fails; it never skips a PR that changes only %s)" % (spell, target), pr_case(r2, lambda r, t=target: put(r, t, "changed\n")), 1, False)
    r2 = make_repo("%s-slashfile" % tag, script, "tools/box/\ndeploy/wfp/lib.sh/\n")
    want("a file entry written with a trailing slash is refused (the step fails)", pr_case(r2, lambda r: put(r, "deploy/wfp/lib.sh", "changed\n")), 1, False)
    # an absolute symlink in the copy fails the step
    r2 = make_repo("%s-abslink" % tag, script, lst)
    os.symlink("/etc/passwd", os.path.join(r2, "tests", "conformance", "abs-link"))
    got = pr_case(r2, lambda r: put(r, "tools/box/box.py"))
    want("PLANTED a symlink with an absolute target inside a listed directory fails the step and does not run the suite", got, 1, False)
    # the copy is removed after the suite, and the suite's exit code is kept
    r2 = make_repo("%s-cleanup" % tag, script, lst, suite_rc=7)
    scratch = os.path.join(SCRATCH, "tmp-%s" % tag); shutil.rmtree(scratch, ignore_errors=True); os.makedirs(scratch, exist_ok=True)
    base_ = sha(r2, "main"); git(r2, "checkout", "-q", "-b", "cl", base_); put(r2, "tools/box/box.py"); git(r2, "add", "-A"); git(r2, "commit", "-q", "-m", "c")
    got = run(r2, "pull_request", base_, sha(r2, "HEAD"), extra={"RUNNER_TEMP": scratch})
    out.append(("the copy dir is removed after the suite and the exit code (7) is kept", got[0] == 7 and not [d for d in os.listdir(scratch) if d.startswith("cibox-copy")]))
    # an unusable list fails the step loudly, on any event, in the output and in the step summary
    r2 = make_repo("%s-nocheck" % tag, script, "docs/*\n")
    summ2 = os.path.join(SCRATCH, "nocheck-%s" % tag)
    got = run(r2, "schedule", sha(r2, "main"), sha(r2, "main"), extra={"GITHUB_STEP_SUMMARY": summ2})
    out.append(("an unusable list on schedule FAILS the step, says so, and writes it to the step summary", got[0] == 1 and not got[1] and "not usable" in got[2] and os.path.exists(summ2) and "not usable" in open(summ2).read()))
    r2 = make_repo("%s-crlf" % tag, script, LIST.replace("\n", "\r\n"))
    want("a CRLF list fails the step on a docs-only pull_request (no skip, no whole-tree run)", pr_case(r2, lambda r: put(r, "notes/a.txt", "changed\n")), 1, False)
    r2 = make_repo("%s-crlf2" % tag, script, LIST.replace("\n", "\r\n"))
    want("a CRLF list fails the step on schedule", pr_case(r2, lambda r: put(r, "notes/a.txt", "changed\n"), "schedule"), 1, False)
    # .gitattributes at any level changes the bytes of a checked-out file without naming it: it forces a run
    want("a .gitattributes at the root forces a run", pr_case(repo(), lambda r: put(r, ".gitattributes", "* text=auto eol=crlf\n")), 0, True)
    want("a .gitattributes in a docs directory forces a run", pr_case(repo(), lambda r: put(r, "notes/deep/.gitattributes", "*.sh eol=crlf\n")), 0, True)
    want("a .gitattributes-like name that is not the file does not force a run", pr_case(repo(), lambda r: put(r, "notes/x.gitattributes", "x\n")), 0, False)
    # C: the suite runs on the merge checkout. The base moved a file into a listed path; the PR edits the old path; the merge changes the listed file
    r2 = make_repo("%s-moved" % tag, script, lst)
    put(r2, "notes/mv.txt", "line\n" * 12); git(r2, "add", "-A"); git(r2, "commit", "-q", "-m", "mv base")
    b0 = sha(r2, "HEAD")
    git(r2, "checkout", "-q", "-b", "prbranch", b0)
    put(r2, "notes/mv.txt", "line\n" * 12 + "edited by the PR\n"); git(r2, "add", "-A"); git(r2, "commit", "-q", "-m", "pr edit")
    h2 = sha(r2, "HEAD")
    git(r2, "checkout", "-q", "main")
    git(r2, "mv", "notes/mv.txt", "tools/box/mv.txt"); git(r2, "commit", "-q", "-m", "base moved the file into a listed path")
    b2 = sha(r2, "HEAD")
    want("the base moved a file into a listed path and the PR edits the old path: the merge checkout changes a listed file, so the suite runs", run(r2, "pull_request", b2, h2), 0, True)
    r2 = make_repo("%s-nomerge" % tag, script, lst)
    want("a pull_request whose HEAD is not a two-parent merge runs the suite even on a docs-only change", (lambda: (lambda b0_: (put(r2, "notes/a.txt", "c\n"), git(r2, "add", "-A"), git(r2, "commit", "-q", "-m", "x"), run(r2, "pull_request", b0_, sha(r2, "HEAD"), merge=False))[-1])(sha(r2, "main")))(), 0, True)
    # E: an exported variable that points into the real checkout is moved onto the copy
    r2 = make_repo("%s-gw" % tag, script, lst)
    res = pr_case(r2, lambda r: put(r, "tools/box/box.py"), extra={"GITHUB_WORKSPACE": r2})
    out.append(("GITHUB_WORKSPACE is rebound onto the copy for the suite", "cibox-copy" in res[2].split("GW=[")[-1].split("]")[0] and r2 not in res[2].split("GW=[")[-1].split("]")[0]))
    r2 = make_repo("%s-gwread" % tag, script, lst, readenv="GITHUB_WORKSPACE")
    want("PLANTED a read of an unlisted file through GITHUB_WORKSPACE fails the step", pr_case(r2, lambda r: put(r, "tools/box/box.py"), extra={"GITHUB_WORKSPACE": r2}), 1, True)
    # the step summary carries the verdict line
    r = repo()
    summ = os.path.join(SCRATCH, "summary-%s" % tag)
    res = pr_case(r, lambda x: put(x, "notes/a.txt", "changed\n"))
    b = sha(r, "main"); h = sha(r, "HEAD")
    run(r, "pull_request", b, b, extra={"GITHUB_STEP_SUMMARY": summ})
    out.append(("the verdict line is written to the job summary", os.path.exists(summ) and "cibox: part=all event=pull_request" in open(summ).read()))
    return out


def main():
    base_cases = cases(SCRIPT, LIST, "real")
    for label, ok in base_cases:
        say(ok, label)
    say(len(base_cases) > 40, "the case table is not trivially short (%d cases)" % len(base_cases))

    # instrument: the no-maintenance setting reaches git through GITENV, and a planted env without it does not
    cfg = lambda e: subprocess.run(["git", "config", "--get", "maintenance.auto"], cwd=r_inst, env=e, capture_output=True).stdout.decode().strip()
    r_inst = make_repo("nomaint")
    bare = {k: v for k, v in GITENV.items() if not k.startswith("GIT_CONFIG_") or k == "GIT_CONFIG_NOSYSTEM"}
    say(cfg(GITENV) == "false" and cfg(bare) != "false", "instrument: GITENV turns git maintenance.auto off and an env without it does not")

    # the instruments: the plain git output would have hidden the rename and quoted the non-ASCII name
    r = make_repo("instrument")
    b = sha(r, "main")
    git(r, "checkout", "-q", "-b", "inst", b)
    os.makedirs(os.path.join(r, "attic"))
    git(r, "mv", "tools/box/tests/old.py", "attic/old.py")
    put(r, "notes/café.txt")
    git(r, "add", "-A"); git(r, "commit", "-q", "-m", "i")
    plain = git(r, "diff", "--name-only", "%s...HEAD" % b).stdout.decode()
    say("attic/old.py" in plain and "tools/box/tests/old.py" not in plain, "instrument: plain `git diff --name-only` lists the new path of the rename only")
    say('"notes/caf\\303\\251.txt"' in plain, "instrument: plain `git diff --name-only` quotes a non-ASCII path")
    z = git(r, "diff", "--name-only", "--no-renames", "-z", "%s...HEAD" % b).stdout
    say(b"tools/box/tests/old.py\0" in z and "notes/caf\u00e9.txt".encode() + b"\0" in z, "instrument: --no-renames -z lists the old path and the raw bytes")

    # each weakening of the script must turn at least one case red
    GD = 'git diff --name-only --no-renames -z "$base...$head" >'
    RC = 'if [ "$rc" -ne 0 ]; then\n    reason="git diff exited $rc'
    ZERO = 'if [ "$count" -eq 0 ]; then reason="the diff lists no file"; return; fi'
    SHA = 'if ! [[ $base =~ ^[0-9a-f]{40}$ && $head =~ ^[0-9a-f]{40}$ ]]; then'
    LST = 'if [ ! -s "$list" ]; then reason="path list $list is missing or empty"; return 1; fi'
    LST_NEW = 'if [ ! -s "$list" ]; then entries=("zz-none/"); return 0; fi'
    NOENT = 'if [ "${#entries[@]}" -eq 0 ]; then reason="path list has no entry"; return 1; fi'
    mutants = [
        ("no --no-renames", [(GD, GD.replace(" --no-renames", ""))]),
        ("no -z (line output)", [(GD, GD.replace(" -z", ""))]),
        ("the event gate treats every other event as a pull request", [("    *) reason=\"event '${event:-none}' always runs the full suite\"; return ;;", "    *) base=${CIBOX_PR_BASE:-}; head=${CIBOX_PR_HEAD:-} ;;")]),
        ("a failed git diff and an empty diff both skip (rc check and zero-file check removed)", [(RC, RC.replace('if [ "$rc" -ne 0 ]', "if false")), (ZERO, "")]),
        ("zero files skips", [(ZERO, "")]),
        ("bad shas, a failed diff and an empty diff all skip", [(SHA, "if false; then"), (RC, RC.replace('if [ "$rc" -ne 0 ]', "if false")), (ZERO, "")]),
        ("a missing or empty list skips (both list guards removed)", [(LST, LST_NEW), (NOENT, "")]),
        ("a directory entry matches nothing", [('if [[ $path == "$e"* ]]; then mhit="$path"; break; fi', "if false; then mhit=; fi")]),
        ("two dots, not three", [('"$base...$head"', '"$base..$head"')]),
        ("the merge_group variables are not read", [("merge_group) base=${CIBOX_MG_BASE:-}; head=${CIBOX_MG_HEAD:-} ;;", "merge_group) base=${CIBOX_PR_BASE:-}; head=${CIBOX_PR_HEAD:-} ;;")]),
        ("the step hides a red suite (exit 0 after the suite)", [("python3 -I tools/box/tests/box-test.py --mutants\nexit $?", "python3 -I tools/box/tests/box-test.py --mutants; exit 0")]),
        ("the suite runs without --mutants, so CI would leave every mutant out", [("box-test.py --mutants\nexit", "box-test.py\nexit")]),
        ("the BOX_* knobs are not dropped", [("unset BOX_NO_MUTANTS BOX_SUBSUITE BOX_PART NP_SHARD\n", "")]),
        ("a BOX_PART of the caller is not dropped", [("unset BOX_NO_MUTANTS BOX_SUBSUITE BOX_PART NP_SHARD\n", "unset BOX_NO_MUTANTS BOX_SUBSUITE NP_SHARD\n")]),
        ("an NP_SHARD of the caller is not dropped", [("unset BOX_NO_MUTANTS BOX_SUBSUITE BOX_PART NP_SHARD\n", "unset BOX_NO_MUTANTS BOX_SUBSUITE BOX_PART\n")]),
        ("the part argument is not passed to the suite", [('if [ -n "$part" ]; then export BOX_PART="$part"; fi\n', "")]),
        ("the part argument is not checked", [('if [ "$#" -gt 1 ] || { [ -n "$part" ] && ! [[ $part =~ ^[1-9]$ ]]; }; then', "if false; then")]),
        ("a second argument is not refused", [('[ "$#" -gt 1 ] || ', "")]),
        ("part 3 skips whatever the decision says", [('\ndecide\n[ -z "$tmp" ]', '\ndecide; [ "$part" != 3 ] || verdict=skip\n[ -z "$tmp" ]')]),
        ("part 2 runs whatever the decision says", [('\ndecide\n[ -z "$tmp" ]', '\ndecide; [ "$part" != 2 ] || verdict=run\n[ -z "$tmp" ]')]),
        ("LC_ALL is not put back", [('if [ -n "$lc_was_set" ]; then export LC_ALL="$lc_was"; else unset LC_ALL; fi\n', "")]),
        ("a directory without its slash is accepted", [('if [[ $line != */ && -d $line ]]; then', "if false; then")]),
        ("non-canonical entries are accepted", [("reason=\"path list refuses non-canonical entries\"; entries=(); return 1", "true")]),
        ("a trailing-slash entry that is a file is accepted", [("if [[ $line == */ && -e ${line%/} && ! -d ${line%/} ]]; then", "if false; then")]),
        ("a symlink in the copy is not refused", [('if [ -n "$links" ]; then', "if false; then")]),
        ("a failed symlink scan passes", [('if ! links=$(find "$copy" -type l -print); then', "if false; then")]),
        ("a symlink component of an entry is not refused", [('if [ -L "./$walk" ]; then', "if false; then")]),
        ("a listed path that is missing is dropped silently", [('if [ ! -e "./$src" ] && [ ! -L "./$src" ]; then echo "cibox: FAILED: the list names $e, which is not in the tree"; exit 1; fi', '[ -e "./$src" ] || continue')]),
        ("an entry is copied without the ./ prefix and the option guard", [('cp -RP -- "./$src"', 'cp -RP "$src"')]),
        ("a cut-off read of the changed files is not checked", [('if [ "$r" -ne 1 ] || [ -n "$path" ]; then return 1; fi', "")]),
        ("a copy that cannot be removed is not reported", [('if ! rm -rf "$copy" || [ -e "$copy" ]; then', "if false; then")]),
        ("a removal failure replaces a suite failure", [('[ "$crc" -ne 0 ] || crc=1', "crc=1")]),
        ("the copy follows symlinks", [("cp -RP ", "cp -RL ")]),
        ("an unusable list does not fail the step", [('    exit 1\n  fi\nfi\nif [ "${#entries[@]}" -gt 0 ]; then', '  fi\nfi\nif [ "${#entries[@]}" -gt 0 ]; then')]),
        (".gitattributes does not force a run", [('if [[ $path == .gitattributes || $path == */.gitattributes ]]; then mhit="$path"; continue; fi', "")]),
        ("the merge checkout is not compared", [('if [ "$event" = pull_request ]; then\n    local parents', 'if false; then\n    local parents')]),
        ("a HEAD that is not a merge skips", [('if [ "$#" -ne 3 ]; then reason="HEAD is not a two-parent merge checkout"; return; fi', "")]),
        ("GITHUB_WORKSPACE is not rebound", [('    case "$v" in "$root"|"$root"/*) export', '    case "$v" in "$root"|"$root"/*) true')]),
        ("no copy: the suite runs on the whole tree", [('  cd "$copy" || exit 1\n', "")]),
        ("the copy holds nothing of a directory entry", [('cp -RP -- "./$src" "$copy/$(dirname -- "$src")/" ||', 'true ||')]),
        ("a failed copy is not a failure", [('{ echo "cibox: FAILED: could not copy $e"; exit 1; }', "true")]),
        ("the copy is skipped when the event is not a pull request", [("  if ! load_list; then\n", "  if true; then\n")]),
        ("the verdict starts at skip", [('verdict=run\nreason="decision not reached"', 'verdict=skip\nreason="decision not reached"')]),
    ]
    # each mutant runs its own cases in its own scratch names (tag mut<i>), on a pool sized to the cores; the results are read back in table order
    jobs = []
    for i, (name, edits) in enumerate(mutants):
        bad = [a for a, _ in edits if SCRIPT.count(a) != 1]
        if bad:
            say(False, "mutant %r: an edit text occurs %d times in cibox-run.sh (it must LOAD exactly once)" % (name, SCRIPT.count(bad[0])))
            continue
        text = SCRIPT
        for a, b_ in edits:
            text = text.replace(a, b_)
        jobs.append((i, name, text))

    def run_mutant(job):
        i, name, text = job
        res = cases(text, LIST, "mut%d" % i)
        for d in os.listdir(SCRATCH):
            if ("mut%d-" % i) in d:
                shutil.rmtree(os.path.join(SCRATCH, d), ignore_errors=True)
        return name, res
    # A mutation suite runs in GitHub CI only (#5046): the step passes --mutants, and tests/ci/ci_split.py pins that.
    if "--mutants" in sys.argv[1:]:
        workers = max(1, min(os.cpu_count() or 1, 8))
        ran = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            for name, res in pool.map(run_mutant, jobs):
                ran += 1
                red = [l for l, ok in res if not ok]
                say(bool(red), "mutant %r goes RED (%d case(s) fail, first: %s)" % (name, len(red), red[0] if red else "none"))
        say(ran == len(mutants), "mutants: ran %d of %d in the list, on %d worker(s)" % (ran, len(mutants), workers))
    else:
        print("mutants: left out %d (CI passes --mutants)" % len(mutants))

    # S1: the floor of the list, and the type of each entry on the real tree
    real = [l.strip() for l in LIST.splitlines() if l.strip() and not l.startswith("#")]
    say(floor_errs(real) == [], "the real list keeps every entry of the floor %s" % floor_errs(real)[:3])
    for required in REQUIRED:
        missing = [e for e in real if e != required]
        say(floor_errs(missing) == ["the list dropped %r" % required],
            "PLANTED dropping %s names that entry" % required)
        if required.endswith("/"):
            say(type_errs([required.rstrip("/")], ROOT) != [],
                "PLANTED removing the slash from %s is red" % required)
    say(floor_errs([e for e in real if e != "deploy/wfp/lib.sh"]) != [], "PLANTED the list without deploy/wfp/lib.sh is red")
    say(floor_errs([e for e in real if e != "runtime/package-lock.json"]) != [], "PLANTED the list without runtime/package-lock.json is red")
    say(type_errs(real, ROOT) == [], "every entry of the real list is the right type in the tree %s" % type_errs(real, ROOT)[:3])
    # the raw bytes of the list follow the rules of the script (a CRLF would otherwise be read as a newline by a text-mode open)
    say(list_errs(LIST_RAW) == [], "the real list, read as raw bytes, holds no CR and no odd or non-canonical entry %s" % list_errs(LIST_RAW)[:2])
    say(list_errs(LIST_RAW.replace(b"\n", b"\r\n")) != [], "PLANTED a CRLF list is red")
    for spell in (b"./deploy/wfp/lib.sh", b"deploy//wfp/lib.sh", b"deploy/./wfp/lib.sh", b"deploy/wfp/."):
        say(list_errs(LIST_RAW + spell + b"\n") != [], "PLANTED the list entry %s is red" % spell.decode())
    # a missing sourced file is only a message to bash: every source target of a held shell file that exists in the tree must be held
    inst = subprocess.run(["bash", "-c", ". /nonexistent-zq7.sh 2>/dev/null; echo still-running"], capture_output=True)
    say(inst.stdout.strip() == b"still-running", "instrument: bash goes on after `. missing.sh` (so the copy run alone cannot see a missing sourced file)")
    lsf = subprocess.run(["git", "-C", ROOT, "ls-files", "-s"], capture_output=True)
    say(lsf.returncode == 0 and len(lsf.stdout) > 0, "instrument: git ls-files -s read the tree (a failed or empty read would pass the symlink check below)")
    say(symlink_errs(lsf.stdout.decode("utf-8", "replace"), real) == [], "no tracked symlink (mode 120000) lies under a listed path %s" % symlink_errs(lsf.stdout.decode("utf-8", "replace"), real)[:2])
    say(symlink_errs("120000 abc 0\ttests/conformance/lnk\n", real) != [], "PLANTED a tracked symlink under tests/conformance/ is red")
    say(symlink_errs("120000 abc 0\ttests/conformance/lnk\n", ["tools/box/"]) == [], "a tracked symlink outside the list is not an error (the plant above is red for the right reason)")
    mid = 'f() {\n  ( . "$WFP/../zz-new.sh" && g ) || return 2\n  set -a; . "$WFP/../zz-b.sh"\n  cond || . "$APP/zz-c.sh"\n  if ! ( . "$PFD/zz-d.sh"; f ); then :; fi\n}\n'
    say(sorted(t for _, t in targets_of_text("deploy/wfp/x.sh", mid)) == ["deploy/zz-b.sh", "deploy/zz-new.sh", "runtime/zz-c.sh", "zz-d.sh"], "PLANTED source statements in the middle of a line (after ( ; || and ! () are all seen %s" % sorted(t for _, t in targets_of_text("deploy/wfp/x.sh", mid)))
    say(list(targets_of_text("deploy/x.sh", "# . deploy/zz.sh\n")) == [], "a comment is not a source statement")
    say(source_errs(real, ROOT) == [], "every sourced file of a held shell file is held %s" % source_errs(real, ROOT)[:2])
    say(source_errs([e for e in real if e != "deploy/lib/wp-cli-endpoint.sh"], ROOT) != [], "PLANTED the list without deploy/lib/wp-cli-endpoint.sh (sourced by deploy/wfp/lib.sh) is red")
    say(source_errs([e for e in real if e != "deploy/lib/live-site.sh"], ROOT) != [], "PLANTED the list without deploy/lib/live-site.sh (sourced by a file that is itself sourced) is red")
    say(type_errs(["deploy"], ROOT) != [], "PLANTED a directory written without its slash is red")
    say(type_errs(["tests/ci/ci_split.py/"], ROOT) != [], "PLANTED a file written with a slash is red")
    say(type_errs(["tools/box/nonexistent-zq7/"], ROOT) != [], "PLANTED an entry that is not in the tree is red")

    # the wiring in ci.yml: every box part (ci-box, ci-box2, ...) calls the script with its number, passes the five inputs, and has no job or step `if:`.
    # That the parts are the same text as each other, one per part of PART_PLAN, is tests/ci/ci_split.py (rule 11); this checks each part's own wiring.
    jobs = {}
    for m in re.finditer(r"^  (ci-box[0-9]*):\n(.*?)(?=^  [A-Za-z0-9_-]+:\n)", CI_YML, re.M | re.S):
        jobs[m.group(1)] = m.group(2)
    say(sorted(jobs) == ["ci-box", "ci-box2", "ci-box3"], "ci.yml has the box jobs ci-box, ci-box2 and ci-box3 %s" % sorted(jobs))
    five = sorted(["CIBOX_EVENT", "CIBOX_PR_BASE", "CIBOX_PR_HEAD", "CIBOX_MG_BASE", "CIBOX_MG_HEAD"])
    for jid, body in sorted(jobs.items()):
        k = "1" if jid == "ci-box" else jid[len("ci-box"):]
        m = re.search(r"      - name: tools/box throwaway box tool, part %s of 3 \(issue #1327\)\n(.*?)(?=\Z)" % k, body, re.S)
        step = m.group(1) if m else ""
        say(bool(m), "%s: the box step is found" % jid)
        say(("        run: bash tests/ci/cibox-run.sh %s\n" % k) in step, "%s: the box step runs bash tests/ci/cibox-run.sh %s" % (jid, k))
        for var, expr in (("CIBOX_EVENT", "github.event_name"), ("CIBOX_PR_BASE", "github.event.pull_request.base.sha"), ("CIBOX_PR_HEAD", "github.event.pull_request.head.sha"),
                          ("CIBOX_MG_BASE", "github.event.merge_group.base_sha"), ("CIBOX_MG_HEAD", "github.event.merge_group.head_sha")):
            say(("          %s: ${{ %s }}" % (var, expr)) in step, "%s: the box step sets %s from %s" % (jid, var, expr))
        # every key of the job is an exact bare allowlisted key (a bare `if:` regex alone misses "if": and `if :`); the same helper as ci_split rule 11
        jl = body.split("\n")[1:]
        say(cs.box_key_errs(jid, jl) == [], "%s: every job and step key is an exact allowlisted bare key %s" % (jid, cs.box_key_errs(jid, jl)[:1]))
        for sp in ('"if": false', "if : false", "'continue-on-error': true", "? if"):
            say(cs.box_key_errs(jid, [("        " + sp) if x.startswith("        run: bash tests/ci/cibox-run.sh") else x for x in jl]) != [], "%s: PLANTED a step key spelled %r is red" % (jid, sp))
            say(cs.box_key_errs(jid, ["    " + sp if x.startswith("    runs-on:") else x for x in jl]) != [], "%s: PLANTED a job key spelled %r is red" % (jid, sp))
        # S2: the step env holds the five CIBOX_ keys and nothing else
        say(env_keys(step) == five, "%s: the box step env holds exactly the five CIBOX_ keys %s" % (jid, env_keys(step)))
        say(env_keys(step.replace("        env:\n", "        env:\n          BOX_NO_MUTANTS: '1'\n", 1)) != five, "%s: PLANTED BOX_NO_MUTANTS in the step env is red" % jid)
        say(env_keys(step.replace("        env:\n", "        env:\n          BOX_PART: '1'\n", 1)) != five, "%s: PLANTED BOX_PART in the step env is red" % jid)
        say("fetch-depth: 0" in body, "%s: the checkout fetches the whole history (the decision needs the base commit)" % jid)
    # no BOX_ knob is named anywhere in ci.yml (a job or workflow env could set one too)
    knob = re.compile(r"^\s+(?:BOX|NP)_[A-Z_]+:", re.M)
    say(not knob.search(CI_YML), "ci.yml sets no BOX_ variable in any env block")
    say(bool(knob.search(CI_YML.replace("  ci-box2:\n", "  ci-box2:\n    env:\n      BOX_NO_MUTANTS: '1'\n", 1))), "PLANTED a job-level BOX_NO_MUTANTS in ci-box2 is seen by the same check")
    say(bool(knob.search(CI_YML.replace("  ci-box3:\n", "  ci-box3:\n    env:\n      BOX_PART: '1'\n", 1))), "PLANTED a job-level BOX_PART in ci-box3 is seen by the same check")
    say(bool(knob.search(CI_YML.replace("env:\n  # Same pin", "env:\n  BOX_SUBSUITE: core\n  # Same pin", 1))), "PLANTED a workflow-level BOX_SUBSUITE is seen by the same check")
    # the part numbers of ci.yml are the parts of PART_PLAN in the suite (ci_split rule 11 reads the same line)
    suite = open(os.path.join(ROOT, "tools", "box", "tests", "box-test.py"), encoding="utf-8").read()
    pm = re.search(r"^PART_PLAN = (\{.*\})$", suite, re.M)
    say(bool(pm) and sorted(__import__("ast").literal_eval(pm.group(1))) == ["1", "2", "3"], "PART_PLAN of the suite names the parts 1, 2, 3, as the three jobs do")
    say("${{" not in SCRIPT, "the decision script holds no ${{ }} expression")
    say(all(ord(c) < 128 and c not in "\t\r" for c in SCRIPT + LIST), "the script and the list are ASCII")

    shutil.rmtree(SCRATCH, ignore_errors=True)
    print("%d failure(s)" % fails)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
