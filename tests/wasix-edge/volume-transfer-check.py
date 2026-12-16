"""Verify the staged site's uploads volume with synthetic fixtures."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import secrets
import subprocess
import sys
from urllib.error import HTTPError
from urllib.request import Request

sys.dont_write_bytecode = True
EXAMPLE = Path(__file__).resolve().parents[2] / 'research/wasmer-edge'
sys.path.insert(0, str(EXAMPLE))
from bundle import private_json
from volume import UploadVolume
from wasmer import HTTP, Wasmer

if not __debug__:
    raise SystemExit('Run the volume check with Python assertions enabled')

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('run', type=Path)
parser.add_argument('--token-file', required=True, type=Path)
parser.add_argument('--output', required=True, type=Path, help='New private directory for the fixtures and results')
args = parser.parse_args()
run = args.run.resolve()
token_path = args.token_file.resolve()
scratch = args.output.resolve()
configuration = private_json(run / 'deployment.json')
if not configuration['name'].startswith('pf-wasmer-s3-') or not configuration['persistent_uploads']:
    parser.error('Use a disposable Wasmer app named pf-wasmer-s3-* with persistent uploads')
scratch.mkdir(mode=0o700)
credentials = private_json(run / 'credentials.json')
deployment = private_json(run / 'progress.json')
app, origin = deployment['app'], deployment['origin']
if deployment.get('public') is not False or deployment.get('current') or deployment.get('pending'):
    parser.error('Stage the disposable app privately before installing WordPress')
provider = Wasmer(token_path.read_text().strip())
package = run / 'package'
volume = UploadVolume(provider, app, configuration, package)
if origin != volume.origin:
    parser.error('The recorded origin differs from the Wasmer app')
fixtures = {
    '2026/12/volume-proof.png': base64.b64decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKv0AAAAASUVORK5CYII='),
    'fonts/volume-proof.woff2': b'wOF2' + b'Wasmer recovery drill' + bytes.fromhex('00ff')
}
source = scratch / 'fixtures'
for name, data in fixtures.items():
    path = source / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)

def request(name, auth):
    request = Request(origin + '/wp-content/uploads/' + name + '?receipt=' + secrets.token_hex(6))
    if auth:
        request.add_header('X-Pagefeather-Probe', credentials['PF_PROBE_TOKEN'])
    try:
        with HTTP.open(request, timeout=15) as reply:
            return reply.status, reply.read()
    except HTTPError as reply:
        with reply:
            return reply.status, b''

name = next(iter(fixtures))
assert request(name, True)[0] == 404, 'Fresh volume already exposes the test fixture'
assert request(name, False)[0] == 404, 'Fresh site is not private'
print('Wasmer issued HTTPS credentials for the expected mount.', flush=True)
restore = [sys.executable, str(EXAMPLE / 'deploy-example.py'), '--token-file', str(token_path),
           'restore-uploads', str(run), str(source)]
subprocess.run(restore, check=True)
subprocess.run(restore, check=True)
copy = scratch / 'downloaded'
volume.download(copy)
for name, data in fixtures.items():
    assert request(name, True) == (200, data), f'Authenticated Wasmer PHP file read differs for {name}'
    assert request(name, False)[0] == 404, f'Unauthenticated live request reached {name}'
    assert (copy / name).read_bytes() == data, f'S3 download differs for {name}'
conflict = source / 'fonts/volume-proof.woff2'
original = conflict.read_bytes()
conflict.write_bytes(b'different bytes')
(source / 'refused.txt').write_bytes(b'conflict must block unrelated writes')
failed = subprocess.run(restore, capture_output=True, text=True)
assert failed.returncode and 'uploads check failed' in failed.stderr
assert request('fonts/volume-proof.woff2', True) == (200, original)
assert request('refused.txt', True)[0] == 404
proof = {
    'files': {name: {'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()} for name, data in fixtures.items()},
    'authenticated_file_read': '200 with matching bytes',
    'unauthenticated_file_read': 404,
    's3_download': 'exact match',
    'repeat_upload': 'verified',
    'conflicting_retry': 'failed before writing any file',
}
(scratch / 'proof.json').write_text(json.dumps(proof, indent=2)+'\n')
print(json.dumps(proof, indent=2))
