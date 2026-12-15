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

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SCRIPT = open(os.path.join(ROOT, "tests", "ci", "cibox-run.sh"), encoding="utf-8").read()
LIST = open(os.path.join(ROOT, "tests", "ci", "cibox-paths.txt"), encoding="utf-8").read()
CI_YML = open(os.path.join(ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8").read()
SCRATCH = tempfile.mkdtemp(prefix="cibox-test.")
GITENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": SCRATCH, "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
          "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.org", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.org"}
fails = 0
n_case = 0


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


def make_repo(name, script=SCRIPT, lst=LIST):
    """A repo with one base commit on main: the script, the list, a stub suite, a docs file, a box file."""
    repo = os.path.join(SCRATCH, name)
    os.makedirs(repo)
    git(repo, "init", "-q", "-b", "main")
    put(repo, "tests/ci/cibox-run.sh", script)
    if lst is not None:
        put(repo, "tests/ci/cibox-paths.txt", lst)
    put(repo, "tools/box/tests/box-test.py", "print('SUITE-RAN')\n")
    put(repo, "tools/box/tests/old.py", "a rename needs content that is identical, so git sees the move\n" * 5)
    put(repo, "notes/a.txt", "docs\n")
    put(repo, "README.md", "readme\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "base")
    return repo


def sha(repo, ref):
    return git(repo, "rev-parse", ref).stdout.decode().strip()


def run(repo, event, base, head, mg=False, extra=None):
    env = {"PATH": GITENV["PATH"], "HOME": SCRATCH, "TMPDIR": SCRATCH}
    if event is not None:
        env["CIBOX_EVENT"] = event
    pre = "CIBOX_MG" if mg else "CIBOX_PR"
    if base is not None:
        env[pre + "_BASE"] = base
    if head is not None:
        env[pre + "_HEAD"] = head
    env.update(extra or {})
    p = subprocess.run(["bash", "tests/ci/cibox-run.sh"], cwd=repo, env=env, capture_output=True)
    out = p.stdout.decode("utf-8", "replace")
    return p.returncode, ("SUITE-RAN" in out), out


def pr_case(repo, mutate, event="pull_request", mg=False):
    """Branch from main, apply mutate(repo), commit; run the script for base=main, head=the branch tip."""
    base = sha(repo, "main")
    git(repo, "checkout", "-q", "-b", "b%d" % len(os.listdir(SCRATCH)), base)
    mutate(repo)
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "change")
    head = sha(repo, "HEAD")
    r = run(repo, event, base, head, mg=mg)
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
        out.append((label, got[0] == rc_want and got[1] == ran_want))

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
    want("merge_group with only the pull_request variables set runs the suite (the wrong variables are not read)",
         (lambda: run(r, "merge_group", sha(r, "main"), sha(r, "main"), mg=False))(), 0, True)
    # the list: missing, empty, an odd entry
    for what, lst2 in (("a missing", None), ("an empty", ""), ("a comment-only", "# nothing\n"), ("a glob-bearing", "docs/*\n"), ("an absolute-path", "/etc/\n"), ("a dot-dot", "../x/\n")):
        r2 = make_repo("%s-lst%d" % (tag, n[0] + 1), script, lst2)
        n[0] += 1
        want("%s path list runs the suite" % what, pr_case(r2, lambda r: put(r, "notes/a.txt", "changed\n")), 0, True)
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
    # the step summary carries the verdict line
    r = repo()
    summ = os.path.join(SCRATCH, "summary-%s" % tag)
    res = pr_case(r, lambda x: put(x, "notes/a.txt", "changed\n"))
    b = sha(r, "main"); h = sha(r, "HEAD")
    run(r, "pull_request", b, b, extra={"GITHUB_STEP_SUMMARY": summ})
    out.append(("the verdict line is written to the job summary", os.path.exists(summ) and "cibox: event=pull_request" in open(summ).read()))
    return out


def main():
    base_cases = cases(SCRIPT, LIST, "real")
    for label, ok in base_cases:
        say(ok, label)
    say(len(base_cases) > 40, "the case table is not trivially short (%d cases)" % len(base_cases))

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
    RC = 'if [ "$rc" -ne 0 ]; then'
    ZERO = 'if [ "$n" -eq 0 ]; then reason="the diff lists no file"; return; fi'
    SHA = 'if ! [[ $base =~ ^[0-9a-f]{40}$ && $head =~ ^[0-9a-f]{40}$ ]]; then'
    LST = 'if [ ! -s "$list" ]; then reason="path list $list is missing or empty"; return; fi'
    NOENT = 'if [ "${#entries[@]}" -eq 0 ]; then reason="path list has no entry"; return; fi'
    mutants = [
        ("no --no-renames", [(GD, GD.replace(" --no-renames", ""))]),
        ("no -z (line output)", [(GD, GD.replace(" -z", ""))]),
        ("the event gate treats every other event as a pull request", [("    *) reason=\"event '${event:-none}' always runs the full suite\"; return ;;", "    *) base=${CIBOX_PR_BASE:-}; head=${CIBOX_PR_HEAD:-} ;;")]),
        ("a failed git diff and an empty diff both skip (rc check and zero-file check removed)", [(RC, "if false; then"), (ZERO, "")]),
        ("zero files skips", [(ZERO, "")]),
        ("bad shas, a failed diff and an empty diff all skip", [(SHA, "if false; then"), (RC, "if false; then"), (ZERO, "")]),
        ("a missing or empty list skips (both list guards removed)", [(LST, ""), (NOENT, "")]),
        ("a directory entry matches nothing", [('if [[ $path == "$e"* ]]; then hit="$path"; break; fi', "if false; then hit=; fi")]),
        ("two dots, not three", [('"$base...$head"', '"$base..$head"')]),
        ("the merge_group variables are not read", [("merge_group) base=${CIBOX_MG_BASE:-}; head=${CIBOX_MG_HEAD:-} ;;", "merge_group) base=${CIBOX_PR_BASE:-}; head=${CIBOX_PR_HEAD:-} ;;")]),
        ("the verdict starts at skip", [('verdict=run\nreason="decision not reached"', 'verdict=skip\nreason="decision not reached"')]),
    ]
    for name, edits in mutants:
        bad = [a for a, _ in edits if SCRIPT.count(a) != 1]
        if bad:
            say(False, "mutant %r: an edit text occurs %d times in cibox-run.sh (it must LOAD exactly once)" % (name, SCRIPT.count(bad[0])))
            continue
        text = SCRIPT
        for a, b_ in edits:
            text = text.replace(a, b_)
        res = cases(text, LIST, "mut")
        red = [l for l, ok in res if not ok]
        say(bool(red), "mutant %r goes RED (%d case(s) fail, first: %s)" % (name, len(red), red[0] if red else "none"))
        for d in os.listdir(SCRATCH):
            if d.startswith("mut-"):
                shutil.rmtree(os.path.join(SCRATCH, d), ignore_errors=True)

    # the wiring in ci.yml: the box step calls the script, passes the five inputs, and the gate shapes stay (no job or step `if:`)
    m = re.search(r"      - name: tools/box throwaway box tool \(issue #1327\)\n(.*?)(?=\n  ci-rest-a:)", CI_YML, re.S)
    step = m.group(1) if m else ""
    say(bool(m), "the ci-box step is found in ci.yml")
    say("run: bash tests/ci/cibox-run.sh" in step, "the ci-box step runs bash tests/ci/cibox-run.sh")
    for var, expr in (("CIBOX_EVENT", "github.event_name"), ("CIBOX_PR_BASE", "github.event.pull_request.base.sha"), ("CIBOX_PR_HEAD", "github.event.pull_request.head.sha"),
                      ("CIBOX_MG_BASE", "github.event.merge_group.base_sha"), ("CIBOX_MG_HEAD", "github.event.merge_group.head_sha")):
        say(("          %s: ${{ %s }}" % (var, expr)) in step, "the ci-box step sets %s from %s" % (var, expr))
    say(not re.search(r"^\s+if:", step, re.M), "the ci-box step has no `if:`")
    box_job = re.search(r"\n  ci-box:\n(.*?)(?=\n  ci-rest-a:)", CI_YML, re.S).group(1)
    say("fetch-depth: 0" in box_job, "the ci-box checkout fetches the whole history (the decision needs the base commit)")
    say("${{" not in SCRIPT, "the decision script holds no ${{ }} expression")
    say(all(ord(c) < 128 and c not in "\t\r" for c in SCRIPT + LIST), "the script and the list are ASCII")

    shutil.rmtree(SCRATCH, ignore_errors=True)
    print("%d failure(s)" % fails)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
