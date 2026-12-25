"""Download the built store of one woo-trial run, and refuse an artifact whose origin is not proved (#4605).

  fetch.py --repo <owner/name> --run <run id> --harness <commit> --commit <commit> --out <new empty dir>

Everything compared is read from GitHub, not from the artifact. The run must be a manual run of woo-trial on main at
the harness commit, for the built commit, and the archive must have the digest GitHub recorded at the upload.
<out>/woo-runtime.tgz is written only when every check passed. Needs `gh`, signed in. No Cloudflare access."""
import argparse
import hashlib
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

WORKFLOW = '.github/workflows/woo-trial.yml'
ARCHIVE = 'woo-runtime.tgz'
SHA = re.compile(r'[0-9a-f]{40}')


class Refused(Exception):
    pass


def gh(path, out=None):
    """GET a GitHub API path. With `out`, the body goes to that open file."""
    result = subprocess.run(['gh', 'api', path], stdout=out or subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        raise Refused(f'gh api {path}: exit {result.returncode}')
    return None if out else json.loads(result.stdout)


def require_no_main_tag(repo):
    reply = subprocess.run(['gh', 'api', '--include', f'repos/{repo}/git/ref/tags/main'], capture_output=True)
    if reply.returncode != 1 or not re.match(rb'HTTP/[0-9.]+ 404\b', reply.stdout):
        raise Refused('could not confirm that the main tag is absent')


def on_main(repo, commit, label):
    # compare/<base>...<head>: "ahead" or "identical" means that main holds the base commit.
    if gh(f'repos/{repo}/compare/{commit}...main').get('status') not in ('ahead', 'identical'):
        raise Refused(f'the {label} commit is not on main')


def checked_artifact(repo, run_id, harness, commit):
    run = gh(f'repos/{repo}/actions/runs/{run_id}')
    want = dict(event='workflow_dispatch', head_branch='main', head_sha=harness, path=WORKFLOW,
                status='completed', conclusion='success', display_title=f'woo-trial {commit}')
    for key, value in want.items():
        if run.get(key) != value:
            raise Refused(f'run {run_id}: {key} is {run.get(key)!r}, not {value!r}')
    if (run.get('head_repository') or {}).get('full_name') != repo:
        raise Refused(f'run {run_id}: it ran the code of another repository')
    # A tag can have the name main, so the branch name alone does not prove the code.
    require_no_main_tag(repo)
    on_main(repo, harness, 'harness')
    on_main(repo, commit, 'built')
    name = f'woo-runtime-{commit}'
    listed = gh(f'repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100')
    found = [a for a in listed.get('artifacts', []) if a.get('name') == name and not a.get('expired')]
    if len(found) != 1:
        raise Refused(f'run {run_id}: {len(found)} artifacts named {name}, want 1')
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', found[0].get('digest') or ''):
        raise Refused('GitHub recorded no sha256 digest for the artifact')
    return found[0]


def fetch(repo, run_id, harness, commit, out):
    if not (SHA.fullmatch(harness or '') and SHA.fullmatch(commit or '')):
        raise Refused('--harness and --commit must be 40 hex characters')
    if not re.fullmatch(r'[0-9]+', run_id or '') or not re.fullmatch(r'[\w.-]+/[\w.-]+', repo or ''):
        raise Refused('--run must be a number and --repo owner/name')
    out = Path(out)
    if out.exists() and any(out.iterdir()):
        raise Refused(f'{out} is not empty')
    artifact = checked_artifact(repo, run_id, harness, commit)
    out.mkdir(parents=True, exist_ok=True)
    download = out / 'artifact.zip'
    try:
        with open(download, 'wb') as handle:
            gh(f'repos/{repo}/actions/artifacts/{int(artifact["id"])}/zip', handle)
        digest = hashlib.sha256()
        with open(download, 'rb') as handle:
            for block in iter(lambda: handle.read(1 << 20), b''):
                digest.update(block)
        if 'sha256:' + digest.hexdigest() != artifact['digest']:
            raise Refused('the download does not have the digest that GitHub recorded')
        with zipfile.ZipFile(download) as archive:
            if archive.namelist().count(ARCHIVE) != 1:
                raise Refused(f'the artifact does not hold one {ARCHIVE}')
            (out / ARCHIVE).write_bytes(archive.read(ARCHIVE))
    finally:
        download.unlink(missing_ok=True)
    print(f'verified: run {run_id}, harness {harness}, built {commit}, {artifact["digest"]}')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ('repo', 'run', 'harness', 'commit', 'out'):
        parser.add_argument('--' + name, required=True)
    args = parser.parse_args()
    try:
        fetch(args.repo, args.run, args.harness, args.commit, args.out)
    except Refused as exc:
        sys.exit('refused: ' + str(exc))


if __name__ == '__main__':
    main()
