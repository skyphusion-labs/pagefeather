"""The results bucket, used with its own scoped S3 key only (tools/box names: BOX_R2_ENDPOINT, BOX_R2_BUCKET, BOX_R2_KEY_ID, BOX_R2_SECRET).

  bucket.py probe              put, read and delete one test object: proves the key works
  bucket.py progress <file>    copy the rows sent so far (box/woo1224/progress.json) to <file>
  bucket.py empty              delete the run objects by name, then each must read 404
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/box'))
import box  # noqa: E402

RUN = 'box/woo1224'
NAMES = tuple(box.MARKERS) + ('box.log', 'progress.json', 'out/results.tgz')


def empty(st):
    left = []
    for name in NAMES:
        deleted = st.delete(f'{RUN}/{name}')
        gone = st.head(f'{RUN}/{name}')
        print(f'{name}: delete {deleted}, then {gone}')
        if gone != 404:
            left.append(name)
    return left


def main(argv, st=None):
    try:
        st = st or box._env_s3()
    except KeyError as exc:
        print('not set: ' + str(exc), file=sys.stderr)
        return 2
    if argv == ['probe']:
        why = box.results_probe_error(st, RUN)
        print(why or 'the key works')
        return 1 if why else 0
    if len(argv) == 2 and argv[0] == 'progress':
        code, body = st.get(f'{RUN}/progress.json')
        print(f'progress.json: {code}')
        if code != 200:
            return 1
        Path(argv[1]).write_bytes(body)
        return 0
    if argv == ['empty']:
        return 1 if empty(st) else 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
