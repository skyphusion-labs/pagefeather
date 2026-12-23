"""Prove that an arm checkout runs the runtime of its commit, and print what to record for the window.

    python3 -B check_arm.py <checkout> <sha>

No tracked file under runtime/ or deploy/ differs from the commit, no untracked file that git does not ignore is
there, and the harness files are hashed so both arms can be shown to run the same ones."""
import hashlib
import json
import os
import subprocess
import sys

HARNESS = ('entry.mjs', 'observer.mjs', 'gate.mjs', 'ledger.php')


def git(root, *args):
    return subprocess.run(['git', '-C', root, *args], check=True, capture_output=True, text=True).stdout


def check(root, sha):
    if git(root, 'rev-parse', 'HEAD').strip() != sha:
        raise SystemExit('HEAD is not %s' % sha)
    changed = git(root, 'diff', '--name-only', sha, '--', 'runtime', 'deploy').split()
    changed += git(root, 'ls-files', '--others', '--exclude-standard', '--', 'runtime', 'deploy').split()
    if changed:
        raise SystemExit('runtime files differ from the arm commit: ' + ', '.join(changed))
    here = os.path.join(root, 'research', 'repeat-4380')
    hashes = {}
    for name in HARNESS:
        with open(os.path.join(here, name), 'rb') as f:
            hashes[name] = hashlib.sha256(f.read()).hexdigest()
    return dict(arm=sha, harness=hashes, runtimeTree=git(root, 'rev-parse', sha + ':runtime').strip())


if __name__ == '__main__':
    print(json.dumps(check(os.path.abspath(sys.argv[1]), sys.argv[2])))
