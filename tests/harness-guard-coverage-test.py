#!/usr/bin/env python3
"""#2067 (TM-FI1211-33, -34, -36 e): every harness carries the ONE guard, and none sources deploy/wfp/reference.env.

  python3 -I tests/harness-guard-coverage-test.py

A "harness" is a shell script that WRITES to a Cloudflare account: a line (not a comment) that runs `deploy/wfp/site <anything but list>`,
`site.sh up|down`, `deploy/wfp/up.sh`, `deploy/wfp/down.sh`, an `npx ... site add|remove|setup|teardown`, a direct Terraform apply or destroy, or builds a KV `values` URL. It is
found by this grep, as code, so the next harness is found too. A unit test (`*-test.sh`, `*-mutations.sh`) runs against stand-ins and is not
one; the product itself (deploy/wfp/{lib,up,down,site,site.sh,kind-a,ps-db,r2-name-retry}) is not a harness and does not run through the guard
(TM-FI1211-31). Every other writer must (1) source tests/prod-guard.sh, (2) call a guard function, and (3) call it BEFORE its first write line.
LIMIT (said here, not hidden): this is a grep. A caller that builds the command from parts, or a writer that is not a shell script (the
node provisioner, a Python tool), is not seen. This test lists what it found, so a reader can see the denominator.
The mutation (TM-36 e): the guard call removed from a copy of a harness, the check goes red on it.
"""
import os
import re
import shutil
import sys
import tempfile

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
SKIP_DIRS = {".git", "node_modules", ".terraform", "results", "gen"}
WRITE = [
    re.compile(r'(?:^|[;&|(\s])terraform\s+(?:-chdir=\S+\s+)?(?:apply|destroy)\b'),
    re.compile(r'(deploy/wfp/site|\$\{?WFP\}?/site)"?\s+(?!list\b)[A-Za-z"$]'),
    re.compile(r'\bsite\.sh"?\s+(up|down)\b'),
    re.compile(r'(deploy/wfp/|\$\{?WFP\}?/)(up|down)\.sh\b'),
    re.compile(r'\bnpx\b.*\b(site\s+(add|remove|update)|setup|teardown)\b'),
    re.compile(r'storage/kv/namespaces/[^\s]*values'),
]
GUARD_SOURCE = re.compile(r'(^|[\s;&(|])(\.|source)\s+\S*prod-guard\.sh\b')
# A CALL, not a definition: `name() {` and `name () (` are definitions and do not match (the lookahead), and code_lines() drops the whole
# line of a function definition (`guard_account() { pg_check_account ...; }` runs nothing until `guard_account` is called) and every line
# inside the `pg-core` block (np1209 carries the core, whose function definitions are not calls). `guard_account` is np1209's own wrapper.
GUARD_CALL = re.compile(r'\b(pg_guard_wfp|pg_guard_account|pg_check_account|pg_check_sitemap|guard_account)\b(?!\s*\(\s*\))')
DEF_LINE = re.compile(r'[A-Za-z_]\w*\s*\(\s*\)\s*[{(]')
SOURCES_REFERENCE_ENV = re.compile(r'(^|[\s;&(|])(\.|source)\s+["\']?\S*reference\.env\b')
# The product, which is not a harness (TM-FI1211-31): the production deploy does not run through the guard.
PRODUCT = {
    "deploy/destroy.sh": "operator teardown",
    "deploy/variants/c1-partial-destroy.sh": "operator cleanup of a partial deploy",
    "deploy/wfp/lib.sh": "the product library",
    "deploy/wfp/up.sh": "the product deploy",
    "deploy/wfp/down.sh": "the product teardown",
    "deploy/wfp/site.sh": "the product, one site",
    "deploy/wfp/kind-a.sh": "the product, kind a",
    "deploy/wfp/ps-db.sh": "the product, PlanetScale",
    "deploy/wfp/r2-name-retry.sh": "the product, a retry helper",
}
# Other writers the grep finds that are not harnesses, each with the reason; the test checks the file still exists and still matches.
OTHER = {
    # #2170: legacy direct Terraform runs outside the shared stack.
    "tests/a2/probe.sh": "standalone probe apply (#2170)",
    "tests/a2/destroy-probe.sh": "standalone probe destroy (#2170)",
    "tests/wfp/run.sh": "legacy fixture apply (#2170)",
    "tests/wfp/dosql.sh": "legacy SQLite fixture apply (#2170)",
    "tests/wfp/destroy.sh": "legacy fixture destroy (#2170)",
    "tests/fixtures/sample-store-build.sh": "sourced only by tests/fixtures/load-sample-store.sh (guarded); not run on its own",
    "tests/fixtures/sample-store-source.sh": "sourced only by tests/fixtures/load-sample-store.sh (guarded); not run on its own",
}
# How many LINES of each harness call the guard (S2 of the #2184 review: a removed call in a later subshell must go red, not only the first one).
# A changed count is red either way: a removed call is a hole, an added one needs this pin changed on purpose.
EXPECTED_CALLS = {
    "tests/conformance/box-job.sh": 2,
    "tests/plugins/pc1202-s2/pc1202-s2-job.sh": 4,
    "tools/box/jobs/fr1208-proof/job.sh": 5,
    "tools/box/jobs/mr1214-latency/job.sh": 5,
    "tools/box/jobs/np1209-npx/job.sh": 3,
    "deploy/wfp/cross.sh": 1,
    "deploy/wfp/isolation.sh": 1,
    "deploy/wfp/measure-activation.sh": 1,
    "tests/fixtures/load-sample-store.sh": 3,
    "tests/fixtures/load-theme-unit.sh": 1,
    "deploy/provision/tests/live-update-roundtrip.sh": 1,
}
# What the grep must find, or the grep itself has rotted (a lister that finds nothing proves nothing).
EXPECTED = [
    "tests/conformance/box-job.sh",
    "tests/plugins/pc1202-s2/pc1202-s2-job.sh",
    "tools/box/jobs/fr1208-proof/job.sh",
    "tools/box/jobs/np1209-npx/job.sh",
    "deploy/wfp/cross.sh",
    "deploy/wfp/isolation.sh",
    "deploy/wfp/measure-activation.sh",
    "tests/fixtures/load-sample-store.sh",
    "tests/fixtures/load-theme-unit.sh",
    "deploy/provision/tests/live-update-roundtrip.sh",
]
fails = 0


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        print("FAIL %s%s" % (name, ("  (" + str(detail)[-600:] + ")") if detail else ""))
        fails += 1


def code_lines(path, calls=False):
    """(line number, text) of every line that is not a comment and not a `for ... in` list. With calls=True, also not a function definition
    line and not a line inside the pg-core block: what is left can RUN the guard (a definition cannot)."""
    out = []
    in_core = False
    for i, line in enumerate(open(path, encoding="utf-8", errors="replace"), 1):
        t = line.strip()
        if t == "# BEGIN pg-core":
            in_core = True
        if in_core:
            if t == "# END pg-core":
                in_core = False
            if calls:
                continue
        if not t or t.startswith("#"):
            continue
        if calls and DEF_LINE.match(t):
            continue
        if re.match(r"for\s+\w+\s+in\b", t):
            continue
        out.append((i, re.sub(r"\s#(\s|$).*", "", t)))   # a trailing comment is not a command
    return out


def shell_files(root):
    for d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in SKIP_DIRS]
        for f in files:
            if f.endswith(".sh"):
                yield os.path.relpath(os.path.join(d, f), root)


def is_unit_test(rel):
    b = os.path.basename(rel)
    return b.endswith(("-test.sh", "-tests.sh", "-mutations.sh"))


def writers(root):
    """{rel path: first write line number} for every non-test, non-product shell script that writes."""
    found = {}
    for rel in shell_files(root):
        if is_unit_test(rel):
            continue
        for n, t in code_lines(os.path.join(root, rel)):
            if any(r.search(t) for r in WRITE):
                found[rel] = n
                break
    return found


def core_block(text):
    m = re.search(r"^# BEGIN pg-core\n.*?^# END pg-core\n", text, re.S | re.M)
    return m.group(0) if m else None


def carries_core(root, rel):
    """A job that must stand alone (np1209: no clone on the box) carries the guard core byte for byte; this is its 'source'."""
    mine = core_block(open(os.path.join(root, rel), encoding="utf-8", errors="replace").read())
    theirs = core_block(open(os.path.join(root, "tests", "prod-guard.sh"), encoding="utf-8").read())
    return mine is not None and mine == theirs


def check_tree(root):
    """Violations of the guard rule in the tree at root: a list of strings."""
    bad = []
    w = writers(root)
    for rel, first_write in sorted(w.items()):
        if rel in PRODUCT or rel in OTHER:
            continue
        lines = code_lines(os.path.join(root, rel))
        src = [n for n, t in lines if GUARD_SOURCE.search(t)]
        call = [n for n, t in code_lines(os.path.join(root, rel), calls=True) if GUARD_CALL.search(t)]
        if not src and carries_core(root, rel):
            src = [0]
        if not src:
            bad.append("%s: writes (line %d) and does not source tests/prod-guard.sh" % (rel, first_write))
        elif not call:
            bad.append("%s: sources the guard and never calls it" % rel)
        elif min(call) > first_write:
            bad.append("%s: the first guard call (line %d) is after the first write (line %d)" % (rel, min(call), first_write))
        elif rel in EXPECTED_CALLS and len(call) != EXPECTED_CALLS[rel]:
            bad.append("%s: %d guard call line(s), the pinned count is %d (a call was removed, or one was added without changing the pin)" % (rel, len(call), EXPECTED_CALLS[rel]))
    # The removal subshell loads a second credential file. Check the values
    # used for the write, even if the earlier credential key check changes.
    remove = "tools/box/jobs/np1209-npx/job.sh"
    lines = code_lines(os.path.join(root, remove))
    loads = [n for n, t in lines if t == '. "$RT/creds2.env"']
    writes = [n for n, t in lines if " site remove " in t and " npx " in t]
    if len(loads) != 1 or len(writes) != 1 or not any(
            loads[0] < n < writes[0] and "pg_check_account" in t and "pg_check_sitemap" in t
            for n, t in code_lines(os.path.join(root, remove), calls=True)):
        bad.append(remove + ": check account and site map after loading removal credentials")
    return bad


def mutate_calls(text):
    """The text with every guard CALL replaced by `true`: comments, the pg-core block and definitions are left as they are (a mutant that
    rewrote the definitions would go red on the byte-equal check, which is not the check under test)."""
    out, in_core = [], False
    for l in text.split("\n"):
        t = l.strip()
        if t == "# BEGIN pg-core":
            in_core = True
        if in_core or t.startswith("#"):
            out.append(l)
            if t == "# END pg-core":
                in_core = False
            continue
        out.append(GUARD_CALL.sub("true", l))
    return "\n".join(out)


found = writers(ROOT)
print("harnesses found by the grep (%d): %s" % (len([r for r in found if r not in PRODUCT and r not in OTHER]), ", ".join(sorted(r for r in found if r not in PRODUCT and r not in OTHER))))
ok("the grep finds every harness it is expected to find (so it has not rotted)", all(e in found for e in EXPECTED), [e for e in EXPECTED if e not in found])
ok("every product or other exemption still exists and still matches the grep (no stale exemption)", all(os.path.isfile(os.path.join(ROOT, p)) for p in list(PRODUCT) + list(OTHER)) and all(p in found for p in OTHER), [p for p in OTHER if p not in found])
viol = check_tree(ROOT)
ok("every harness sources the ONE guard, calls it, and calls it before its first write (TM-FI1211-34)", not viol, "; ".join(viol))
ok("tests/prod-guard.sh is the one file that holds the production ids' refusal (no second copy outside box-job.sh's early check and np1209's byte-equal block)",
   all(("fabcb25d" not in open(os.path.join(ROOT, r), errors="replace").read()) for r in ["tests/fixtures/load-sample-store.sh", "tests/fixtures/load-theme-unit.sh", "deploy/wfp/cross.sh", "deploy/wfp/isolation.sh", "deploy/wfp/measure-activation.sh", "tools/box/jobs/fr1208-proof/job.sh", "tests/plugins/pc1202-s2/pc1202-s2-job.sh"]))
# TM-33: no shell file sources deploy/wfp/reference.env, comments included (a usage line that tells a person to source it is the same habit)
hits = []
for rel in shell_files(ROOT):
    for i, line in enumerate(open(os.path.join(ROOT, rel), encoding="utf-8", errors="replace"), 1):
        if SOURCES_REFERENCE_ENV.search(line.strip().lstrip("#").strip()) or SOURCES_REFERENCE_ENV.search(line):
            hits.append("%s:%d" % (rel, i))
ok("no shell file sources deploy/wfp/reference.env (TM-FI1211-33)", not hits, ", ".join(hits))
# the grep for it can find one: a planted line
ok("the reference.env grep can go red: it sees a planted source line", bool(SOURCES_REFERENCE_ENV.search('. deploy/wfp/reference.env; export ACCOUNT_ID')) and bool(SOURCES_REFERENCE_ENV.search('( . "$ROOT/deploy/wfp/reference.env"; x )')))

# TM-36 (e): the mutation. A copy of the tree's shell files; the guard call is removed from one harness at a time; the check must go red on it.
tmp = tempfile.mkdtemp(prefix="harness-guard-")
try:
    for rel in shell_files(ROOT):
        dst = os.path.join(tmp, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy(os.path.join(ROOT, rel), dst)
    ok("the copy of the tree is clean before any mutation", not check_tree(tmp), "; ".join(check_tree(tmp)))
    for rel in EXPECTED:
        p = os.path.join(tmp, rel)
        orig = open(p, encoding="utf-8").read()
        mutated = mutate_calls(orig)
        loaded = mutated != orig
        open(p, "w", encoding="utf-8").write(mutated)
        viol = check_tree(tmp)
        ok("MUTANT the guard call removed from %s (the edit loaded: %s): the coverage check goes red on it" % (rel, loaded), loaded and any(v.startswith(rel + ":") for v in viol), viol)
        open(p, "w", encoding="utf-8").write(orig)
    # S2: ONE call line removed at a time (a later subshell, a second guard): the pinned count goes red on each
    for rel in EXPECTED:
        p = os.path.join(tmp, rel)
        orig = open(p, encoding="utf-8").read()
        lines = orig.split("\n")
        cl = [n for n, t in code_lines(p, calls=True) if GUARD_CALL.search(t)]
        res = []
        for n in cl:
            m = list(lines)
            m[n - 1] = GUARD_CALL.sub("true", m[n - 1])
            open(p, "w", encoding="utf-8").write("\n".join(m))
            res.append(any(v.startswith(rel + ":") for v in check_tree(tmp)))
        open(p, "w", encoding="utf-8").write(orig)
        ok("MUTANT each of the %d guard call line(s) of %s removed ONE at a time: red every time" % (len(cl), rel), len(cl) == EXPECTED_CALLS[rel] and all(res), res)
    # a function DEFINITION is not a call: the np1209 shape (the core block kept, every call line removed) is red
    p = os.path.join(tmp, "tools/box/jobs/np1209-npx/job.sh")
    orig = open(p, encoding="utf-8").read()
    open(p, "w", encoding="utf-8").write(mutate_calls(orig))
    ok("MUTANT np1209: every call line removed, the pg-core block kept: red (a definition is not a call)", any(v.startswith("tools/box/jobs/np1209-npx/job.sh:") for v in check_tree(tmp)))
    open(p, "w", encoding="utf-8").write(orig)
    ok("a definition line and the core block do not count as calls", not GUARD_CALL.search("pg_check_account() {  # def") and not GUARD_CALL.search("pg_guard_wfp () ("), GUARD_CALL.pattern)
    # a harness that sources the guard and calls it AFTER the first write is red too
    rel = "deploy/wfp/cross.sh"
    p = os.path.join(tmp, rel)
    orig = open(p, encoding="utf-8").read()
    gl = [l for l in orig.split("\n") if "pg_guard_wfp" in l and not l.strip().startswith("#")]
    moved = "\n".join(l for l in orig.split("\n") if l not in gl) + "\n" + "\n".join(gl) + "\n"
    open(p, "w", encoding="utf-8").write(moved)
    viol = check_tree(tmp)
    ok("MUTANT the guard call moved after the writes in %s: red" % rel, any(v.startswith(rel + ":") for v in viol), viol)
    open(p, "w", encoding="utf-8").write(orig)
    # a NEW harness without the guard is found by the grep and is red
    newp = os.path.join(tmp, "tests", "a-new-harness.sh")
    open(newp, "w").write('#!/bin/bash\n./deploy/wfp/site add newsite\n')
    viol = check_tree(tmp)
    ok("a new harness written without the guard is found and is red", any(v.startswith("tests/a-new-harness.sh:") for v in viol), viol)
    for action in ("apply", "destroy"):
        open(newp, "w").write("terraform " + action + " -auto-approve\n")
        ok("a new direct Terraform " + action + " needs a guard",
           any(v.startswith("tests/a-new-harness.sh:") for v in check_tree(tmp)))
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print("%d failing check(s)" % fails)
sys.exit(1 if fails else 0)
