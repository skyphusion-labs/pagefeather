"""Run the prepared WordPress router locally without cloud credentials or MySQL."""

import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def request(url, token=None, *, json_body=True):
    headers = {'X-Pagefeather-Probe': token} if token else {}
    try:
        with urlopen(Request(url, headers=headers), timeout=5) as response:
            return response.status, json.load(response) if json_body else response.read()
    except HTTPError as response:
        with response:
            return response.status, None


def main():
    engine = Path(sys.argv[1]).resolve()
    cli = Path(__file__).resolve().parents[2] / 'research/wasmer-edge/deploy-example.py'
    with tempfile.TemporaryDirectory(prefix='pf-wasix-staged-') as scratch:
        root = Path(scratch)
        db = root / 'fixture-db.json'
        db.write_text(json.dumps({'host': 'fixture.mysql.database.azure.com', 'port': 3306,
                                  'database': 'fixture', 'user': 'fixture', 'password': 'local-placeholder'}))
        db.chmod(0o600)
        run = root / 'run'
        subprocess.run([sys.executable, str(cli), 'prepare', str(run), '--engine', str(engine),
                        '--owner', 'fixture', '--name', 'staged-smoke', '--azure-credentials', str(db),
                        '--admin-email', 'operator@example.com'], check=True)
        package = run / 'package'
        uploads = root / 'uploads' / 'nested'
        uploads.mkdir(parents=True, exist_ok=True)
        (uploads / 'index.php').write_text('<?php echo "fixture index ran";')
        (uploads / 'font sample.woff2').write_bytes(b'static-font-fixture')
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        host = f'127.0.0.1:{port}'
        origin = 'http://' + host
        credentials = json.loads((run / 'credentials.json').read_text())
        command = ['wasmer', 'run', '--net', '--env', f'PF_ORIGIN={origin}', '--env', 'PF_PUBLIC_SITE=0']
        token = credentials['PF_PROBE_TOKEN']
        # The command line contains only a synthetic credential for this local process.
        command += ['--env', f'PF_PROBE_TOKEN={token}']
        for source, target in [('wordpress', 'app'), ('control', 'pf'), ('certs', 'certs')]:
            command += ['--volume', f'{package / source}:/{target}']
        command += ['--volume', f'{uploads.parent}:/app/wp-content/uploads']
        command += [str(package / 'php.wasm'), '--', '-n', '-S', host, '-t', '/app', '/pf/router.php']
        with (root / 'php.log').open('w+') as log, subprocess.Popen(command, stdout=log, stderr=log) as server:
            try:
                deadline = time.monotonic() + 45
                while time.monotonic() < deadline:
                    try:
                        status, body = request(origin + '/_pf/ping', token)
                        if status == 200 and body.get('php') and body.get('public') is False and body.get('site_origin') == origin:
                            break
                    except (URLError, TimeoutError, ValueError):
                        pass
                    time.sleep(.25)
                else:
                    log.seek(0)
                    raise RuntimeError('The prepared WASIX site did not stage: ' + log.read()[-1500:])
                if any(request(origin + path, key)[0] != 404 for path, key in (
                    ('/_pf/ping', None), ('/wp-admin/install.php', token), ('/wp-cron.php', token),
                )):
                    raise RuntimeError('The private stage exposed a probe, web installer, or HTTP cron entry point')
                upload_url = origin + '/wp-content/uploads/nested'
                for suffix in ('', '/', '/missing/child', '/index.php%20'):
                    if request(upload_url + suffix, token)[0] != 404:
                        raise RuntimeError('An uploads index or script path did not return 404')
                status, body = request(upload_url + '/font%20sample.woff2', token, json_body=False)
                if status != 200 or body != b'static-font-fixture':
                    raise RuntimeError('The static upload fixture was not readable')
            finally:
                server.terminate()
                server.wait(timeout=10)
    print('Prepared WASIX WordPress stage passed: authenticated ping and blocked routes, with a readable static upload.')


if __name__ == '__main__':
    main()
