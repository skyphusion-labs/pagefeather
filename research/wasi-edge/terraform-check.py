"""Check a Terraform-managed FastEdge WordPress fixture against its live deployment."""

import argparse
import hashlib
from importlib import import_module
import json
from pathlib import Path
import re
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request

live = import_module("fastedge-live")


def read_live_deployment(state_dir, artifact, api):
    raw = subprocess.check_output(['terraform', 'output', '-json'], cwd=state_dir)
    outputs = {key: entry['value'] for key, entry in json.loads(raw).items()}
    with artifact.open('rb') as stream:
        sha256 = hashlib.file_digest(stream, 'sha256').hexdigest()
        stream.seek(0)
        md5 = hashlib.file_digest(stream, lambda: hashlib.md5(usedforsecurity=False)).hexdigest()
    if outputs['artifact_sha256'] != sha256:
        raise ValueError('The supplied artifact differs from the applied Terraform artifact')

    app_id = int(outputs['app_id'])
    binary_id = int(outputs['binary_id'])
    app = api.call(f'/apps/{app_id}')
    if app['binary'] != binary_id:
        raise ValueError('The live app binary differs from Terraform state')
    live.wait_compiled(api, binary_id)
    binary = api.call(f'/binaries/{binary_id}')
    if binary['checksum'].lower() != md5:
        raise ValueError('The live binary checksum differs from the artifact')

    origin = 'https://' + app['url'].removeprefix('https://')
    hostname = urlsplit(origin)
    if not re.fullmatch(r'[a-z0-9-]+\.fastedge\.app', hostname.netloc) or (
        hostname.path or hostname.query or hostname.fragment
    ):
        raise ValueError('FastEdge did not return a generated app hostname')
    return origin, {'app_id': app_id, 'binary_id': binary_id, 'sha256': sha256}


def request(origin, path, probe=None):
    headers = {'User-Agent': 'Pagefeather-WASI-terraform-check/1.0'}
    if probe is not None:
        headers['X-Pagefeather-Probe'] = probe
    start = time.monotonic()
    try:
        reply = live.HTTP.open(Request(origin + path, headers=headers), timeout=12)
    except HTTPError as error:
        reply = error
    except URLError:
        return {'status': 0, 'ms': round(1000 * (time.monotonic() - start), 1)}, b''
    with reply:
        body = reply.read()
        directives = {part.strip().lower() for line in reply.headers.get_all('Cache-Control', [])
                      for part in line.split(',')}
        return {
            'status': reply.status,
            'ms': round(1000 * (time.monotonic() - start), 1),
            'build': reply.headers.get('X-Pagefeather-Build'),
            'cache': reply.headers.get('X-Pagefeather-Guest-Cache'),
            'no_store': 'no-store' in directives,
        }, body


def body_object(data):
    try:
        decoded = json.loads(data)
    except (UnicodeError, ValueError):
        return {}
    return decoded if isinstance(decoded, dict) else {}


def check_site(origin, args):
    probe_key = args.probe_file.read_text().strip()
    if not probe_key or any(char.isspace() for char in probe_key):
        raise ValueError('Use a file containing one site probe key')
    root, data = request(origin, '/')
    root['passed'] = (
        root['status'] == 200 and root['build'] == args.build
        and body_object(data).get('sqlite_result') == 323
    )
    private, data = request(origin, '/wordpress/mysql')
    private['passed'] = (
        private['status'] == 404 and private['build'] == args.build and data == b'Not found\n'
    )
    probe, data = request(origin, '/wordpress/mysql', probe=probe_key)
    control = body_object(data)
    probe['passed'] = (
        probe['status'] == 200 and probe['build'] == args.build and probe['no_store']
        and control.get('database') == args.mysql_database
        and control.get('value') == 'WordPress: ' + args.mysql_marker
        and bool(control.get('version'))
        and (not args.mysql_binary or control.get('binary_hex') == '00ff80c32800')
    )
    mysql, data = request(origin, '/wordpress/mysql/site', probe=probe_key)
    mysql['passed'] = (
        mysql['status'] == 200 and mysql['build'] == args.build and mysql['no_store']
        and args.mysql_title.encode() in data and data.rstrip().endswith(b'</html>')
    )
    results = {'php_control': root, 'mysql_private': private, 'mysql_bridge': probe,
               'mysql_wordpress': mysql}
    if args.sqlite_title is not None:
        sqlite, data = request(origin, '/site/')
        sqlite['passed'] = (
            sqlite['status'] == 200 and sqlite['build'] == args.build
            and args.sqlite_title.encode() in data and data.rstrip().endswith(b'</html>')
        )
        results['sqlite_wordpress'] = sqlite
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tf-dir', type=Path, required=True)
    parser.add_argument('--artifact', type=Path, required=True)
    parser.add_argument('--token-file', type=Path, required=True)
    parser.add_argument('--probe-file', type=Path, required=True)
    parser.add_argument('--build', required=True)
    parser.add_argument('--mysql-database', required=True)
    parser.add_argument('--mysql-marker', required=True)
    parser.add_argument('--mysql-title', required=True)
    parser.add_argument('--mysql-binary', action='store_true', help='Verify the binary-column control')
    parser.add_argument('--sqlite-title', help='Also verify the separately staged SQLite fixture')
    args = parser.parse_args()
    origin, deployment = read_live_deployment(args.tf_dir, args.artifact, live.FastEdge(args.token_file))
    results = check_site(origin, args)
    print(json.dumps({'deployment': deployment, 'checks': results}, indent=2))
    if not all(item['passed'] for item in results.values()):
        raise SystemExit(1)


if __name__ == '__main__':
    main()
