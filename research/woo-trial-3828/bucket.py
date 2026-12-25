"""The results bucket, used with its own scoped S3 key only (tools/box names: BOX_R2_ENDPOINT, BOX_R2_BUCKET, BOX_R2_KEY_ID, BOX_R2_SECRET).

<run> is the run name given to tools/box/box.py.

  bucket.py probe <run>              put, read and delete one test object: proves the key works
  bucket.py progress <run> <file>    copy the rows sent so far (box/<run>/progress.json) to <file>
  bucket.py empty <run>              delete the run objects by name, then each must read 404
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/box'))
import box  # noqa: E402

# creds.env holds the store keys. release deletes it; it stays behind only if release stopped half way.
NAMES = tuple(box.MARKERS) + ('box.log', 'progress.json', 'creds.env', 'out/results.tgz')


def empty(st, run):
    left = []
    for name in NAMES:
        deleted = st.delete(f'{run}/{name}')
        gone = st.head(f'{run}/{name}')
        print(f'{name}: delete {deleted}, then {gone}')
        if gone != 404:
            left.append(name)
    return left


def main(argv, st=None):
    wants = {'probe': 2, 'progress': 3, 'empty': 2}
    if not argv or len(argv) != wants.get(argv[0]) or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,40}', argv[1]):
        print(__doc__, file=sys.stderr)
        return 2
    run = 'box/' + argv[1]
    try:
        st = st or box._env_s3()
    except KeyError as exc:
        print('not set: ' + str(exc), file=sys.stderr)
        return 2
    if argv[0] == 'probe':
        why = box.results_probe_error(st, run)
        print(why or 'the key works')
        return 1 if why else 0
    if argv[0] == 'progress':
        code, body = st.get(f'{run}/progress.json')
        print(f'progress.json: {code}')
        if code != 200:
            return 1
        Path(argv[2]).write_bytes(body)
        return 0
    return 1 if empty(st, run) else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
