"""Pack the payload of one window for client.py: job.sh, warm.py, the harness load.py and the window's client config.

    python3 -IB payload.py --config DIR/client.config.json --out DIR/payload.tar.gz

The archive holds the load key of the window. It is made mode 600 and never printed."""
import argparse
import io
import json
import os
import sys
import tarfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIELDS = {'origin', 'load_key', 'window'}


def build(config, out, harness=HERE.parent, leave=False):
    st = config.stat()
    if st.st_mode & 0o077:
        raise RuntimeError('the client config is not a private file')
    data = json.loads(config.read_text())
    if set(data) != FIELDS or not data['origin'].startswith('https://'):
        raise RuntimeError('not a client config: it holds origin, load_key and window, and no operator token')
    files = {'job.sh': HERE / 'job.sh', 'warm.py': HERE / 'warm.py', 'load.py': harness / 'load.py', 'config.json': config}
    blobs = {name: path.read_bytes() for name, path in files.items()}
    if leave:  # the same four files; only the load command gets the option
        call = b'python3 -B load.py config.json "$PF_OUT/client.json"'
        if blobs['job.sh'].count(call) != 1:
            raise RuntimeError('job.sh does not hold the load command once')
        blobs['job.sh'] = blobs['job.sh'].replace(call, call + b' --leave')
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as f, tarfile.open(fileobj=f, mode='w:gz') as tar:
        for name, blob in blobs.items():
            item = tarfile.TarInfo(name)
            item.size = len(blob)
            item.mode = 0o600
            tar.addfile(item, io.BytesIO(blob))


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--config', required=True, type=Path)
    p.add_argument('--out', required=True, type=Path)
    p.add_argument('--leave', action='store_true', help='some clients leave before the answer (load.py)')
    a = p.parse_args(argv)
    try:
        build(a.config, a.out, leave=a.leave)
    except Exception as e:  # no path or value of the config in the message
        print('Stopped:', str(e) if type(e) is RuntimeError else type(e).__name__, file=sys.stderr)
        return 1
    print('payload written')
    return 0


if __name__ == '__main__':
    sys.exit(main())
