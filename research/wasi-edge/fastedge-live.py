"""Deploy the synthetic WASI WordPress fixture to FastEdge and verify cleanup."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import re
import secrets
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

sys.dont_write_bytecode = True
from smoke import checked_request, verify


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


HTTP = build_opener(ProxyHandler({}), NoRedirect())
API = 'https://api.gcore.com/fastedge/v1'


class FastEdge:
    def __init__(self, token_file):
        token = token_file.read_text().strip()
        if not token or any(char.isspace() for char in token):
            raise ValueError('Use a file containing one FastEdge API key')
        self.authorization = 'APIKey ' + token

    def call(self, path, method='GET', payload=None, *, absent=False):
        headers = {'Authorization': self.authorization, 'Accept': 'application/json'}
        if isinstance(payload, bytes):
            headers['Content-Type'] = 'application/octet-stream'
        elif payload is not None:
            headers['Content-Type'] = 'application/json'
            payload = json.dumps(payload).encode()
        try:
            with HTTP.open(Request(API + path, payload, headers, method=method), timeout=90) as reply:
                body = reply.read()
                return json.loads(body) if body else {}
        except HTTPError as error:
            with error:
                if absent and error.code == 404:
                    return None
                raise RuntimeError(f'FastEdge {method} {path} returned HTTP {error.code}') from None

    def delete_verified(self, path, *, force=False):
        self.call(path + ('?force=true' if force else ''), 'DELETE', absent=True)
        for _ in range(10):
            if self.call(path, absent=True) is None:
                return
            time.sleep(2)
        raise RuntimeError(f'FastEdge still lists {path} after deletion')


def resource_id(record):
    resource = record.get('id')
    if type(resource) is not int or resource <= 0:
        raise ValueError('FastEdge did not return a resource ID')
    return resource


def wait_compiled(client, binary):
    for _ in range(35):
        row = client.call(f'/binaries/{binary}', absent=True)
        if row and row.get('status') == 1:
            if row['api_type'] != 'wasi-http':
                raise RuntimeError('FastEdge did not identify the artifact as WASI HTTP')
            return
        if row and row.get('status') not in (None, 0):
            raise RuntimeError(f'FastEdge binary compilation status: {row["status"]}')
        time.sleep(2)
    raise RuntimeError('The FastEdge binary did not finish compiling')


def public_ready(origin):
    for _ in range(20):
        try:
            with HTTP.open(origin + '/', timeout=8) as reply:
                if reply.status == 200 and json.load(reply).get('sqlite_result') == 323:
                    return
        except HTTPError as error:
            with error:
                if error.code not in (404, 502, 503, 530):
                    raise RuntimeError(f'FastEdge origin returned HTTP {error.code}') from None
                last_status = error.code
        except URLError:
            last_status = 'connection failure'
        else:
            last_status = 'unexpected body'
        time.sleep(2)
    raise RuntimeError(f'FastEdge origin did not pass the PHP control: {last_status}')



def measure_home(origin):
    def sample(_):
        start = time.monotonic()
        with checked_request(origin + '/wordpress') as reply:
            body = reply.read()
            if reply.status != 200 or not body.rstrip().endswith(b'</html>') or b'<h1>Hello world!</h1>' not in body:
                raise RuntimeError('The concurrent request did not return a full WordPress page')
        return round(1000 * (time.monotonic() - start), 1)

    with ThreadPoolExecutor(max_workers=4) as pool:
        return list(pool.map(sample, range(12)))

def verify_durable(origin, key, results):
    checks = [
        ('anonymous_read', 'GET', None, 404),
        ('anonymous_write', 'POST', None, 404),
        ('wrong_key', 'GET', key[:-1] + ('0' if key[-1] != '0' else '1'), 404),
        ('initial_read', 'GET', key, 200),
        ('write', 'POST', key, 200),
        ('independent_read', 'GET', key, 200),
        ('repeat_write', 'POST', key, 409),
        ('read_after_conflict', 'GET', key, 200),
        ('anonymous_after_write', 'GET', None, 404),
    ]
    saved = None
    for name, method, secret, expected_status in checks:
        headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
        if secret:
            headers['X-Pagefeather-Probe'] = secret
        request = Request(origin + '/wordpress/durable', headers=headers, method=method)
        start = time.monotonic()
        try:
            response = HTTP.open(request, timeout=8)
        except HTTPError as error:
            response = error
        with response:
            results[name] = {'status': response.code, 'ms': round(1000 * (time.monotonic() - start), 1)}
            if response.code != expected_status:
                raise RuntimeError(f'Durable fixture {name} returned HTTP {response.code}')
            if expected_status == 200:
                data = json.load(response)
                if name == 'initial_read' and data != {'post': None}:
                    raise RuntimeError('Durable WordPress fixture was not empty')
                if name == 'write' and data != {'saved': True}:
                    raise RuntimeError('Durable WordPress write did not acknowledge the snapshot')
                if name in ('independent_read', 'read_after_conflict'):
                    post = data.get('post') or {}
                    if (post.get('title') != 'Pagefeather durable post'
                            or type(post.get('id')) is not int or post['id'] <= 0
                            or not re.fullmatch(r'[a-f0-9]{24}', post.get('marker', ''))
                            or data.get('rest_status') != 200):
                        raise RuntimeError('The restored WordPress post did not pass the REST check')
                    if saved is not None and post != saved:
                        raise RuntimeError('The repeated write changed the committed WordPress post')
                    saved = post
                    results[name]['post'] = post
                cache_control = response.headers.get_all('Cache-Control', [])
                results[name]['cache_control'] = cache_control
                directives = {value.strip().lower() for field in cache_control for value in field.split(',')}
                if 'no-store' not in directives:
                    raise RuntimeError(f'Durable fixture {name} allowed caching')


def run(client, artifact, runfile, woocommerce, durable=None):
    account = client.call('/me')
    if not (account.get('plan', '').startswith('PAYG') and account.get('status') == 1
            and account.get('monthly_consumption', 3000000) < 2999900):
        raise RuntimeError('This smoke requires an active PAYG account with at least 100 included calls left')
    if not 0 < artifact.stat().st_size <= 100_000_000:
        raise ValueError('The component must fit in a FastEdge binary upload')
    binary_data = artifact.read_bytes()
    checksum = hashlib.md5(binary_data).hexdigest()
    initial = {resource_id(binary) for binary in client.call('/binaries')['binaries']}
    name = 'pagefeather-wasi-' + secrets.token_hex(6)
    state = {'name': name, 'artifact_sha256': hashlib.sha256(binary_data).hexdigest()}

    def write_state():
        with runfile.open('w') as stream:
            json.dump(state, stream, indent=2)
            stream.write('\n')

    with runfile.open('x') as stream:
        json.dump(state, stream)
    binary_path = None
    app_path = None
    secret_path = None
    try:
        binary = resource_id(client.call('/binaries/raw', 'POST', binary_data))
        if binary in initial:
            raise RuntimeError('FastEdge returned an existing binary. The run stopped before taking ownership.')
        binary_path = f'/binaries/{binary}'
        state['binary'] = binary
        write_state()
        wait_compiled(client, binary)
        row = client.call(binary_path)
        if row.get('checksum', '').lower() != checksum:
            raise RuntimeError('The uploaded binary checksum could not be verified')
        print(f'Binary {binary} compiled and matched the uploaded artifact.', flush=True)

        app_params = {'binary': binary, 'name': name, 'status': 1}
        if durable:
            slot = {'slot': int(time.time()) - 60, 'value': durable['secret']}
            secret = client.call('/secrets', 'POST', {'name': name, 'secret_slots': [slot]})
            secret_id = resource_id(secret)
            secret_path = f'/secrets/{secret_id}'
            state['secret_id'] = secret_id
            write_state()
            app_params['env'] = {'PF_DURABLE_ORIGIN': durable['origin']}
            app_params['rsp_headers'] = {'cache-control': 'private, no-store'}
            app_params['secrets'] = {'PF_DURABLE_SECRET': {'id': secret_id}}
        app = client.call('/apps', 'POST', app_params)
        app_path = f'/apps/{resource_id(app)}'
        origin = app['url'].rstrip('/')
        state.update(app=app['id'], origin=origin)
        write_state()
        app = client.call(app_path)
        if (app.get('binary') != binary or app.get('status') != 1
                or not re.fullmatch(r'https://' + re.escape(name) + r'(?:-[0-9]+)?\.fastedge\.app', origin)):
            raise RuntimeError('The deployed app does not match the requested generated origin and binary')
        print(f'App {state["app"]} active at its generated hostname.', flush=True)
        public_ready(origin)
        if durable:
            state['durable'] = {}
            verify_durable(origin, durable['secret'], state['durable'])
        state['wordpress'] = verify(origin, True, woocommerce)
        write_state()
        state['homepage_request_ms'] = measure_home(origin)
        try:
            with checked_request(origin + '/wordpress/outbound') as response:
                state['outbound'] = json.load(response)
        except (OSError, ValueError, RuntimeError) as error:
            state['outbound'] = {'failure': str(error)}
        state['checks'] = 'passed'
        write_state()
    except (OSError, ValueError, RuntimeError) as error:
        state['failure'] = str(error)
        write_state()
        raise
    finally:
        cleanup_errors = []
        for resource, path in (('app', app_path), ('binary', binary_path), ('secret', secret_path)):
            if path is None:
                continue
            try:
                client.delete_verified(path, force=resource == 'secret')
                state[resource + '_removed'] = True
            except (OSError, ValueError, RuntimeError) as error:
                cleanup_errors.append(str(error))
            write_state()
        if cleanup_errors:
            raise RuntimeError('FastEdge cleanup failed: ' + ', '.join(cleanup_errors))
        if state.get('app_removed') and state.get('binary_removed'):
            print('Verified removal of the app and its temporary resources.', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('artifact', type=Path)
    parser.add_argument('runfile', type=Path)
    parser.add_argument('--token-file', type=Path, required=True)
    parser.add_argument('--woocommerce', action='store_true', help='Verify the seeded WooCommerce fixture')
    parser.add_argument('--durable-config', type=Path, help='Private file with the bridge origin and secret')
    args = parser.parse_args()
    try:
        durable = json.loads(args.durable_config.read_text()) if args.durable_config else None
        if durable and (not re.fullmatch(r'https://pf-wasi-db-[a-f0-9]{12}\.[a-z0-9-]+\.workers\.dev', durable.get('origin', ''))
                        or not re.fullmatch(r'[a-f0-9]{64}', durable.get('secret', ''))):
            raise ValueError('Invalid durable fixture config')
        run(FastEdge(args.token_file), args.artifact, args.runfile, args.woocommerce, durable)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
