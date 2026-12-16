"""Exercise the same WASI HTTP component in FastEdge or Spin."""

import argparse
import json
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def verify(origin):
    for _ in range(80):
        try:
            reply = urlopen(origin + '/', timeout=30)
            break
        except URLError as error:
            if isinstance(error, HTTPError):
                raise
            time.sleep(0.1)
    else:
        raise RuntimeError('The local WASI host did not start')

    build = (Path(__file__).resolve().parents[2] / 'runtime/build.sh').read_text()
    wp = re.search(r'^WP_VERSION=([0-9.]+)$', build, re.MULTILINE)[1]
    expected = {'php': '8.5.9', 'wordpress': wp, 'sqlite_result': 323, 'wordpress_filter_result': 324}

    def check(response):
        with response:
            raw = response.read()
            try:
                data = json.loads(raw)
            except ValueError as error:
                raise RuntimeError(f'Invalid PHP JSON: {raw[:1024]!r}') from error
            if response.status != 200 or response.headers.get_content_type() != 'application/json' or data != expected:
                raise RuntimeError(f'Unexpected PHP or WordPress response: {data}')

    check(reply)
    check(urlopen(origin + '/', timeout=5))
    for path, method in (('/missing', 'GET'), ('/', 'POST')):
        try:
            with urlopen(Request(origin + path, method=method), timeout=5) as response:
                raise RuntimeError(f'{method} {path} unexpectedly returned HTTP {response.status}')
        except HTTPError as error:
            with error:
                if error.code != 404 or error.read() != b'Not found\n':
                    raise
    print(json.dumps(expected))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('host', choices=('fastedge', 'spin'))
    parser.add_argument('artifact', type=Path)
    parser.add_argument('--runner', type=Path, required=True)
    args = parser.parse_args()
    artifact = args.artifact.resolve(strict=True)
    runner = args.runner.resolve(strict=True)
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    address = f'127.0.0.1:{port}'

    with tempfile.TemporaryDirectory(prefix='pf-wasi-smoke-') as directory:
        work = Path(directory)
        if args.host == 'fastedge':
            command = [str(runner), 'http', '--port', str(port), '--wasm', str(artifact),
                       '--wasi-http', 'true', '--max-duration', '1000', '-m', str(128 * 1024 * 1024)]
        else:
            shutil.copyfile(artifact, work / 'site.wasm')
            (work / 'spin.toml').write_text('''spin_manifest_version = 2
[application]
name = "pagefeather-wasi"
version = "0.1.0"
[[trigger.http]]
route = "/..."
component = "site"
[component.site]
source = "site.wasm"
''')
            command = [str(runner), 'up', '--listen', address]

        with (work / 'host.log').open('w+') as log, subprocess.Popen(
                command, cwd=work, stdout=log, stderr=log) as server:
            try:
                verify('http://' + address)
            except (OSError, RuntimeError, ValueError):
                log.seek(0)
                print(log.read()[-4000:])
                raise
            finally:
                if server.poll() is None:
                    server.terminate()
                    server.wait(timeout=10)


if __name__ == '__main__':
    main()
