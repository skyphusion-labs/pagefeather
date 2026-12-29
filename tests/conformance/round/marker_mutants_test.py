#!/usr/bin/env python3
"""Mutants of the open-round marker (#4764). Each mutant is a copy of tests/conformance with ONE edit; marker_test.py or start_test.py must go red on the named test there.
Run: python3 -I tests/conformance/round/marker_mutants_test.py. It runs in GitHub CI."""
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from collect_io_mutants_test import apply, copy_tree  # noqa: E402

REPO = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))


def repo_at(root):
    """A copy of the repo's files (tracked and new, no .git) under root, for start_test.py: its offline preflight reads tools/ and deploy/ (#3861). Returns the conformance dir of the copy."""
    r = subprocess.run(["git", "-C", REPO, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], capture_output=True, check=True)
    for f in r.stdout.decode().split("\0"):
        src, dst = os.path.join(REPO, f), os.path.join(root, f)
        if f and os.path.isfile(src):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
    subprocess.run(["git", "-C", root, "init", "-q"], capture_output=True, check=True)   # an empty git folder: the floor-gate test needs a clone that does not hold the floor
    return os.path.join(root, "tests", "conformance")


def tree_for(test, root):
    return repo_at(root) if test == "start_test.py" else copy_tree(root)


# (name, (old, new, file of round/), test file, the text a red line of the test output must hold)
MUTANTS = [
    ("the marker goes before the lock is released", ("    R.release_lock(locks, run_id)\n    return _delete(markers, run_id)\n", "    word = _delete(markers, run_id)\n    R.release_lock(locks, run_id)\n    return word\n", "marker.py"),
     "marker_test.py", "test_a_lock_that_stays_keeps_the_marker"),
    ("the marker stays after a release", ("    R.release_lock(locks, run_id)\n    return _delete(markers, run_id)\n", "    R.release_lock(locks, run_id)\n    return None\n", "marker.py"),
     "marker_test.py", "test_the_lock_goes_first_then_the_marker"),
    ("a marker delete is not read back", ("        return DELETE_FAILED if markers.exists(key) else None\n", "        return None\n", "marker.py"), "marker_test.py", "test_a_marker_that_stays_has_its_own_code"),
    ("an existing marker is taken as ours", ("    if made is False:\n", "    if made is False and False:\n", "marker.py"), "marker_test.py", "test_a_marker_is_created_once_and_read_back"),
    ("the marker is not read back", ("    if code != 200 or got != data:\n", "    if False:\n", "marker.py"), "marker_test.py", "test_a_marker_that_does_not_read_back_refuses"),
    ("discard deletes the marker of a held lock", ('    if code == 404 or (code == 200 and holder != run_id.encode("ascii")):\n', "    if True:\n", "marker.py"), "marker_test.py", "test_discard_never_deletes_the_marker_of_a_held_lock"),
    ("a store with no marker store releases the lock", ('        if self.markers is None:\n            raise Refused("MARKER_STORE_ABSENT", "this store has no marker store")\n        return MARK.release(self, self.markers, run_id)\n',
                                                        "        return REC.release_lock(self, run_id)\n", "collect_io.py"), "marker_test.py", "test_a_store_without_a_marker_store_releases_nothing"),
    ("COLLECT drops the marker code", ('        out["codes"].append(code)\n        out["issues"].append({"title": "conformance COLLECT marker delete failed"', '        out["issues"].append({"title": "conformance COLLECT marker delete failed"', "collect.py"),
     "marker_test.py", "test_a_marker_that_stays_adds_a_code"),
    ("START writes no marker", ('    guard("marker", MARK.create, markers, inp["run_id"], deadline)', "    pass", "start.py"), "start_test.py", "a started round leaves one marker"),
    ("START writes the marker after the lock", ('    guard("marker", MARK.create, markers, inp["run_id"], deadline)                # #4764: BEFORE the lock, so a held lock always has a marker\n    guard("lock", R.acquire_lock, store, inp["run_id"])                           # MUST 26\n',
                                               '    guard("lock", R.acquire_lock, store, inp["run_id"])\n    guard("marker", MARK.create, markers, inp["run_id"], deadline)\n', "start.py"), "start_test.py", "the marker is written BEFORE the lock"),
    ("a START that holds no lock keeps its marker", ('        _marker_word(ctx, guard("teardown", MARK.discard, store, markers, run_id))', "        pass", "start.py"), "start_test.py", "a START that loses the lock deletes its own marker"),
    ("START says nothing of a marker that stays", ("    elif code:\n        ctx.out.say(", "    elif False:\n        ctx.out.say(", "start.py"), "start_test.py", "a marker that cannot be deleted has its own code"),
    ("discard says nothing when the lock cannot be read", ("    return None if code == 200 else LOCK_UNREAD\n", "    return None\n", "marker.py"),
     "marker_test.py", "test_discard_keeps_the_marker_and_says_so_when_the_lock_cannot_be_read"),
]


def red_lines(tree, test):
    p = subprocess.run([sys.executable, "-I", os.path.join(tree, "round", test)], capture_output=True, text=True, timeout=600, env={"PATH": os.environ.get("PATH", ""), "PYTHONDONTWRITEBYTECODE": "1"})
    return p.returncode, [line for line in (p.stdout + p.stderr).splitlines() if line.startswith(("FAIL", "ERROR:"))]


def main():
    bad = 0

    def check(ok, text):
        nonlocal bad
        print("%s %s" % ("ok " if ok else "BAD", text))
        bad += not ok

    with tempfile.TemporaryDirectory(prefix="marker-mutants-") as tmp:
        for test in ("marker_test.py", "start_test.py"):
            rc, red = red_lines(tree_for(test, os.path.join(tmp, "base-" + test)), test)
            check(rc == 0 and not red, "baseline copy, %s: rc=%d red=%d" % (test, rc, len(red)))
        for i, (name, edit, test, want) in enumerate(MUTANTS):
            tree = tree_for(test, os.path.join(tmp, "m%d" % i))
            if not apply(tree, [edit]):
                check(False, "%s: the edit did not apply" % name)
                continue
            rc, red = red_lines(tree, test)
            check(rc != 0 and any(want in line for line in red), "%s: rc=%d red=%d, wanted %r" % (name, rc, len(red), want))
            shutil.rmtree(os.path.join(tmp, "m%d" % i))
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
