"""Deploy the synthetic WASI WordPress fixture to FastEdge and verify cleanup."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.cookies import SimpleCookie
import hashlib
import json
import os
import stat
from pathlib import Path
import re
import secrets
import subprocess
import sys
from threading import Barrier
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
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
        with os.fdopen(os.open(token_file, os.O_RDONLY | os.O_NONBLOCK)) as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ValueError("Use a private Gcore API key file owned by your account")
            token = stream.read().strip()
        if not token or any(char.isspace() for char in token):
            raise ValueError('Use a file containing one FastEdge API key')
        self.token = token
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
    def request(name, method, expected, *, credential=key, revision=None):
        headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
        if credential is not None:
            headers['X-Pagefeather-Probe'] = credential
        if revision is not None:
            headers['If-Match'] = revision
        probe = Request(origin + '/wordpress/durable', headers=headers, method=method)
        start = time.monotonic()
        try:
            response = HTTP.open(probe, timeout=8)
        except HTTPError as error:
            response = error
        with response:
            cache_control = response.headers.get_all('Cache-Control', [])
            record = {'status': response.code, 'ms': round(1000 * (time.monotonic() - start), 1)}
            results[name] = record
            if response.code not in expected:
                raise RuntimeError(f'Durable fixture {name} returned HTTP {response.code}')
            if response.code == 200:
                record['data'] = json.load(response)
                record['etag'] = response.headers.get('ETag')
                record['cache_control'] = cache_control
                directives = {value.strip().lower() for field in cache_control for value in field.split(',')}
                if 'no-store' not in directives:
                    raise RuntimeError(f'Durable fixture {name} allowed caching')
        return record

    def read(name, revision, previous):
        record = request(name, 'GET', (200,))
        data = record['data']
        posts = data.get('posts') if isinstance(data, dict) else None
        if (record['etag'] != f'"{revision}"' or not isinstance(posts, list)
                or len(posts) != revision or posts[:len(previous)] != previous):
            raise RuntimeError(f'Durable fixture {name} returned an unexpected revision or changed a saved post')
        if revision and data.get('rest_status') != 200:
            raise RuntimeError(f'Durable fixture {name} did not verify the WordPress REST response')
        for post in posts:
            if (post.get('title') != 'Pagefeather durable post'
                    or type(post.get('id')) is not int or post['id'] <= 0
                    or not re.fullmatch(r'[a-f0-9]{24}', post.get('marker', ''))):
                raise RuntimeError(f'Durable fixture {name} returned an invalid WordPress post')
        if len({post['id'] for post in posts}) != revision or len({post['marker'] for post in posts}) != revision:
            raise RuntimeError(f'Durable fixture {name} returned a duplicate post')
        return posts

    request('anonymous_read', 'GET', (404,), credential=None)
    request('anonymous_write', 'POST', (404,), credential=None, revision='"0"')
    wrong_key = key[:-1] + ('0' if key[-1] != '0' else '1')
    request('wrong_key', 'GET', (404,), credential=wrong_key)
    request('missing_revision', 'POST', (428,))
    request('weak_revision', 'POST', (428,), revision='W/"0"')
    read('initial_read', 0, [])
    write = request('first_write', 'POST', (200,), revision='"0"')
    if write['data'] != {'saved': True}:
        raise RuntimeError('The first WordPress write was not acknowledged')
    first = read('first_read', 1, [])
    request('stale_retry', 'POST', (412,), revision='"0"')
    write = request('second_write', 'POST', (200,), revision='"1"')
    if write['data'] != {'saved': True}:
        raise RuntimeError('The second WordPress write was not acknowledged')
    second = read('second_read', 2, first)

    start = Barrier(2, timeout=5)

    def compete(index):
        start.wait()
        return request(f'concurrent_write_{index}', 'POST', (200, 412), revision='"2"')

    with ThreadPoolExecutor(max_workers=2) as pool:
        writes = list(pool.map(compete, range(1, 3)))
    if sorted(write['status'] for write in writes) != [200, 412]:
        raise RuntimeError('Concurrent WordPress writes did not produce one commit and one rejected precondition')
    winner = next(write for write in writes if write['status'] == 200)
    if winner['data'] != {'saved': True}:
        raise RuntimeError('The winning WordPress write was not acknowledged')
    read('final_read', 3, second)
    request('anonymous_final_read', 'GET', (404,), credential=None)


def verify_cron(origin, bridge, bridge_secret, key, cron_key, previous_revision, results):
    tick = origin + '/wordpress/cron'
    scheduler = bridge + '/fixture/cron'

    def request(name, url, method, status, *, authenticated=True, revision=None, data=None, decode=False):
        headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
        if authenticated:
            if url == tick:
                headers['X-Pagefeather-Cron'] = cron_key
            elif url.startswith(origin + '/'):
                headers['X-Pagefeather-Probe'] = key
            else:
                headers['Authorization'] = 'Bearer ' + bridge_secret
        if revision is not None:
            headers['If-Match'] = f'"{revision}"'
        start = time.monotonic()
        try:
            response = HTTP.open(Request(url, data=data, headers=headers, method=method), timeout=8)
        except HTTPError as error:
            response = error
        with response:
            record = {'status': response.code, 'ms': round(1000 * (time.monotonic() - start), 1)}
            results[name] = record
            if response.code != status:
                raise RuntimeError(f'Cron fixture {name} returned HTTP {response.code}')
            if decode:
                record['etag'] = response.headers.get('ETag')
                record['data'] = json.load(response)
            return record

    request('anonymous_tick', tick, 'POST', 404, authenticated=False)
    request('schedule', tick + '/schedule', 'POST', 200, revision=previous_revision)
    pending = request('pending', tick, 'GET', 200, decode=True)
    job = pending['data']
    if (pending['etag'] != f'"{previous_revision + 1}"'
            or job['post_status'] != 'pending' or job['runs'] != 0 or job['next_run'] <= int(time.time())):
        raise RuntimeError('WordPress did not store a pending cron event')
    request('early_tick', tick, 'POST', 204)
    request('enable_scheduled_delivery', scheduler, 'POST', 201, data=origin.encode())
    print('WordPress stored the pending post. Waiting for a Worker Cron Trigger delivery.', flush=True)

    deadline = time.monotonic() + 17 * 60
    previous_attempts = 0
    while time.monotonic() < deadline:
        outcome = request('worker_delivery', scheduler, 'GET', 200, decode=True)['data']
        if outcome['published_at']:
            break
        if outcome['attempts'] != previous_attempts:
            previous_attempts = outcome['attempts']
            print(f'Worker Cron Trigger attempt {previous_attempts} returned {outcome["last_status"]}.', flush=True)
        time.sleep(8)
    else:
        raise RuntimeError('The Worker Cron Trigger did not publish the scheduled post')

    published = request('published', tick, 'GET', 200, decode=True)
    expected = {'post_id': job['post_id'], 'post_status': 'publish', 'next_run': None, 'runs': 1, 'rest_status': 200}
    if (outcome['published_at'] < 1000 * job['next_run']
            or published['etag'] != f'"{previous_revision + 2}"' or published['data'] != expected):
        raise RuntimeError('The scheduled delivery did not complete the saved WordPress event once')
    request('replayed_tick', tick, 'POST', 204)
    reread = request('read_after_replay', tick, 'GET', 200, decode=True)
    if reread['etag'] != published['etag'] or reread['data'] != published['data']:
        raise RuntimeError('A repeated WordPress cron tick changed the published post')


def verify_mail(origin, bridge, bridge_secret, key, results, replay_only=False, sandbox=False):
    def request(name, url, method, expected, *, authorized=True, decode=True):
        headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
        if authorized:
            if url.startswith(origin + '/'):
                headers['X-Pagefeather-Probe'] = key
            else:
                headers['Authorization'] = 'Bearer ' + bridge_secret
        start = time.monotonic()
        try:
            response = HTTP.open(Request(url, headers=headers, method=method), timeout=10)
        except HTTPError as error:
            response = error
        with response:
            results[name] = {'status': response.code, 'ms': round(1000 * (time.monotonic() - start), 1)}
            if response.code not in expected:
                raise RuntimeError(f'Mail fixture {name} returned HTTP {response.code}')
            if decode and response.code != 532:
                results[name]['data'] = json.load(response)
            return results[name].get('data')

    mail = origin + '/wordpress/mail'
    receipt = bridge + '/fixture/mail'
    request('anonymous_send', mail, 'POST', (404,), authorized=False, decode=False)
    request('anonymous_smtp_probe', mail + '/probe', 'GET', (404,), authorized=False, decode=False)
    probes = request('smtp_tcp', mail + '/probe', 'GET', (200,))
    if (type(probes.get('tcp_transport')) is not bool or set(probes.get('ports', {})) != {'465', '587'}
            or any(type(port.get('connected')) is not bool for port in probes['ports'].values())):
        raise RuntimeError('FastEdge did not report both SMTP TCP probes')
    if replay_only:
        saved = request('receipt', receipt, 'GET', (200,))
    else:
        if request('empty_receipt', receipt, 'GET', (200,)) is not None:
            raise RuntimeError('The disposable mail fixture already has a reservation')
        sent = request('send', mail, 'POST', (202,))
        if sent != {'sent': True}:
            raise RuntimeError('WordPress did not acknowledge the mail reservation')
        deadline = time.monotonic() + 30
        while True:
            saved = request('receipt', receipt, 'GET', (200,))
            if not isinstance(saved, dict) or saved.get('state') != 'reserved' or time.monotonic() >= deadline:
                break
            time.sleep(1)
    accepted = isinstance(saved, dict) and saved.get('state') == 'submitted'
    rejected_in_sandbox = sandbox and isinstance(saved, dict) and saved.get('state') == 'rejected'
    if not rejected_in_sandbox and (not accepted or saved.get('provider_status') != 200 or not saved.get('email_id')):
        raise RuntimeError('The mail provider did not confirm submission')
    if request('repeat', mail, 'POST', (409,)) != {'sent': False}:
        raise RuntimeError('WordPress accepted a repeated fixture send')
    if request('receipt_after_repeat', receipt, 'GET', (200,)) != saved:
        raise RuntimeError('The repeat changed the provider receipt')


def verify_uploads(origin, key, revision, uploads, results, resume=False):
    def request(name, path, method, statuses, *, authenticated=True, expected_revision=None, upload=None):
        headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
        if authenticated:
            headers['X-Pagefeather-Probe'] = key
        if expected_revision is not None:
            headers['If-Match'] = f'"{expected_revision}"'
        if upload:
            headers['Content-Type'] = upload[0]
        start = time.monotonic()
        try:
            response = HTTP.open(Request(origin + path, data=upload[1] if upload else None,
                                         headers=headers, method=method), timeout=8)
        except HTTPError as error:
            response = error
        with response:
            record = {'status': response.code, 'ms': round(1000 * (time.monotonic() - start), 1)}
            results[name] = record
            if response.code not in statuses:
                if response.code == 422 and response.headers.get_content_type() == 'application/json':
                    record['error'] = json.load(response).get('error')
                raise RuntimeError(f'Upload fixture {name} returned HTTP {response.code}')
            etag = response.headers.get('ETag')
            if etag:
                record['etag'] = etag
            return record, response.headers.get_content_type(), response.read(64 * 1024)

    paths = {
        'media': ('image/png', '/wordpress/uploads/content/fixture.png'),
        'font': ('font/woff2', '/wordpress/uploads/content/fonts/fixture.woff2'),
    }
    for index, (kind, (mime, asset_path)) in enumerate(paths.items()):
        path = '/wordpress/uploads/' + kind
        payload = uploads[index].read_bytes()
        if not 0 < len(payload) < 64 * 1024:
            raise RuntimeError('Upload fixture files must be smaller than 64 KiB')
        if not (resume and kind == 'media'):
            request(f'{kind}_anonymous_write', path, 'POST', (404,), authenticated=False, upload=(mime, payload))
            request(f'{kind}_not_yet_public', asset_path, 'GET', (404,), authenticated=False)
            record, _, body = request(f'{kind}_before', path, 'GET', (200,))
            if record.get('etag') != f'"{revision}"' or json.loads(body) != {'asset': None}:
                raise RuntimeError(f'The {kind} fixture is not empty at the expected revision')
            request(f'{kind}_invalid_write', path, 'POST', (422,),
                    expected_revision=revision, upload=(mime, b'INVALID'))
            _, _, body = request(f'{kind}_upload', path, 'POST', (200, 532),
                                 expected_revision=revision, upload=(mime, payload))
            if results[f'{kind}_upload']['status'] == 200 and json.loads(body) != {'saved': True}:
                raise RuntimeError(f'The {kind} write did not acknowledge the snapshot')
            request(f'{kind}_stale_write', path, 'POST', (412,), expected_revision=revision, upload=(mime, payload))
            revision += 1
        record, _, body = request(f'{kind}_metadata', path, 'GET', (200,))
        data = json.loads(body)
        asset = data.get('asset') or {}
        if (record.get('etag') != f'"{revision}"' or data.get('rest_status') != 200
                or asset.get('url') != origin + asset_path or asset.get('mime') != mime
                or asset.get('size') != len(payload) or type(asset.get('id')) is not int):
            raise RuntimeError(f'WordPress REST did not return the saved {kind} record')
        record.update(id=asset['id'], size=asset['size'], media_type=mime)
        record, content_type, body = request(f'{kind}_download', asset_path, 'GET', (200,), authenticated=False)
        if content_type != mime or body != payload:
            raise RuntimeError(f'The saved {kind} download does not match the uploaded bytes')
        record.update(size=len(body), sha256=hashlib.sha256(body).hexdigest())

    record, content_type, body = request('media_after_font_write', paths['media'][1], 'GET', (200,), authenticated=False)
    if content_type != paths['media'][0] or body != uploads[0].read_bytes():
        raise RuntimeError('Saving the font changed the existing media download')
    record.update(size=len(body), sha256=hashlib.sha256(body).hexdigest())


def verify_guest_cache(origin, results, purge_key=None):
    def fetch(name, path='/wordpress/cache', headers=None):
        request = Request(origin + path, headers=headers or {})
        start = time.monotonic()
        with HTTP.open(request, timeout=8) as response:
            body = response.read()
            render = re.search(rb'<!-- pf-wasi-render:([a-f0-9]{24}) -->', body)
            if response.status != 200 or not render or b'<h1>Hello world!</h1>' not in body:
                raise RuntimeError(f'Guest cache {name} did not return the rendered WordPress page')
            if not re.search(r'(?:^|,)\s*no-store(?:\s*,|$)', response.headers.get('Cache-Control', '')):
                raise RuntimeError(f'Guest cache {name} did not disable downstream storage')
            result = {
                'state': response.headers.get('X-Pagefeather-Guest-Cache'),
                'render': render[1].decode(),
                'body_sha256': hashlib.sha256(body).hexdigest(),
                'set_cookie': response.headers.get('Set-Cookie') is not None,
                'ms': round(1000 * (time.monotonic() - start), 1),
            }
            results[name] = result
            return result

    first = fetch('guest_first')
    filled_at = time.monotonic()
    second = fetch('guest_second')
    if (first['state'], second['state']) != ('MISS', 'HIT') or first['body_sha256'] != second['body_sha256']:
        raise RuntimeError(f'Guest cache did not reuse a page ({first["state"]}, {second["state"]})')

    for name, headers, path in [
        ('login_cookie', {'Cookie': 'wordpress_logged_in_fixture=sample'}, '/wordpress/cache'),
        ('cart_cookie', {'Cookie': 'woocommerce_items_in_cart=1'}, '/wordpress/cache'),
        ('authorization', {'Authorization': 'Basic fixture'}, '/wordpress/cache'),
        ('explicit_no_cache', {'Cache-Control': 'no-cache'}, '/wordpress/cache'),
        ('range', {'Range': 'bytes=0-100'}, '/wordpress/cache'),
        ('query', {}, '/wordpress/cache?preview=fixture'),
    ]:
        bypass = fetch(name, path, headers)
        if bypass['state'] != 'BYPASS' or bypass['render'] == first['render']:
            raise RuntimeError(f'Guest cache served a cached page for {name}')

    guest_again = fetch('guest_after_bypasses')
    if guest_again['state'] != 'HIT' or guest_again['body_sha256'] != first['body_sha256']:
        raise RuntimeError('A bypass request replaced the guest page')

    for page in ('private', 'cookie', 'vary'):
        first_bypass = fetch(page + '_first', '/wordpress/cache/' + page)
        second_bypass = fetch(page + '_second', '/wordpress/cache/' + page)
        if (first_bypass['state'] != 'BYPASS' or second_bypass['state'] != 'BYPASS'
                or first_bypass['render'] == second_bypass['render']):
            raise RuntimeError(f'Guest cache stored the {page} response')
        if page == 'cookie' and not (first_bypass['set_cookie'] and second_bypass['set_cookie']):
            raise RuntimeError('The cookie response did not reach the client')

    time.sleep(max(0, 10.5 - (time.monotonic() - filled_at)))
    expired = fetch('after_expiry')
    if expired['state'] != 'MISS' or expired['render'] == first['render']:
        raise RuntimeError('The guest page did not expire')
    refilled_at = time.monotonic()
    warmed = fetch('after_refill')
    if warmed['state'] != 'HIT' or warmed['body_sha256'] != expired['body_sha256']:
        raise RuntimeError('The guest cache did not fill again')

    if purge_key:
        def purge(name, headers, expected):
            request = Request(origin + '/wordpress/cache/purge', headers=headers, method='POST')
            start = time.monotonic()
            try:
                response = HTTP.open(request, timeout=8)
            except HTTPError as error:
                response = error
            with response:
                results[name] = {'status': response.code, 'ms': round(1000 * (time.monotonic() - start), 1)}
                if response.code != expected:
                    raise RuntimeError(f'Guest cache {name} returned HTTP {response.code}')

        purge('anonymous_purge', {}, 404)
        intact = fetch('guest_after_anonymous_purge')
        if intact['state'] != 'HIT' or intact['body_sha256'] != warmed['body_sha256']:
            raise RuntimeError('An anonymous request affected the guest cache')
        purge('authorized_purge', {'X-Pagefeather-Probe': purge_key}, 204)
        refreshed = fetch('guest_after_purge')
        if (time.monotonic() - refilled_at >= 10 or refreshed['state'] != 'MISS'
                or refreshed['render'] == warmed['render']):
            raise RuntimeError('The authorized purge did not refresh the page before expiry')


def verify_cache_revisions(origin, key, results):
    guest = origin + '/wordpress/cache'
    durable = origin + '/wordpress/durable'

    def request(name, url, method='GET', headers=None):
        start = time.monotonic()
        try:
            response = HTTP.open(Request(url, method=method, headers=headers or {}), timeout=8)
        except HTTPError as error:
            response = error
        with response:
            record = {'status': response.code, 'ms': round(1000 * (time.monotonic() - start), 1)}
            results[name] = record
            return record, response.headers, response.read()

    def read(name, revision, expected, *, headers=None):
        record, response, body = request(name, guest, headers=headers)
        render = re.search(rb'<!-- pf-wasi-render:([a-f0-9]{24}) -->', body)
        record.update(state=response.get('X-Pagefeather-Guest-Cache'),
                      revision=response.get('X-Pagefeather-Snapshot-Revision'),
                      posts=body.count(b'<h1>Pagefeather durable post</h1>'),
                      body_sha256=hashlib.sha256(body).hexdigest())
        if (record['status'] != 200 or record['state'] != expected or record['revision'] != f'"{revision}"'
                or record['posts'] != revision or not render
                or not re.search(r'(?:^|,)\s*no-store(?:\s*,|$)', response.get('Cache-Control', ''))):
            raise RuntimeError(f'Versioned guest cache {name} returned unexpected state: {record}')
        return record['body_sha256']

    def write(name, version):
        record, _, _ = request(name, durable, 'POST', {'X-Pagefeather-Probe': key, 'If-Match': f'"{version}"'})
        return record['status']

    initial = read('empty_cache', 0, 'MISS')
    warmed_at = time.monotonic()
    if read('warm_before_publish', 0, 'HIT') != initial:
        raise RuntimeError('The initial guest page was not reused')
    if write('publish_post', 0) != 200:
        raise RuntimeError('The first WordPress publish did not commit')
    published = read('first_guest_after_publish', 1, 'MISS')
    if published == initial or time.monotonic() - warmed_at >= 10:
        raise RuntimeError('Could not verify content invalidation before the previous entry expired')
    warmed_at = time.monotonic()
    if read('warm_after_publish', 1, 'HIT') != published:
        raise RuntimeError('The updated WordPress page was not cached')
    if write('stale_publish', 0) != 412 or read('guest_after_stale_write', 1, 'HIT') != published:
        raise RuntimeError('A stale write affected the published guest page')

    barrier = Barrier(2, timeout=5)

    def compete(index):
        barrier.wait()
        return write(f'concurrent_publish_{index}', 1)

    with ThreadPoolExecutor(max_workers=2) as pool:
        writes = sorted(pool.map(compete, (1, 2)))
    if writes != [200, 412]:
        raise RuntimeError('Expected one concurrent WordPress publish to win')
    next_page = read('guest_after_concurrent_publish', 2, 'MISS')
    if next_page == published or time.monotonic() - warmed_at >= 10:
        raise RuntimeError('Could not verify concurrent invalidation before the previous entry expired')
    if read('logged_in_bypass_current_content', 2, 'BYPASS', headers={'Cookie':'wordpress_logged_in_fixture=sample'}) == next_page:
        raise RuntimeError('A login cookie reused the cached page')
    if read('warm_after_cookie_bypass', 2, 'HIT') != next_page:
        raise RuntimeError('A bypass changed the current cached revision')
    purge, _, _ = request('purge_current_revision', guest + '/purge', 'POST', {'X-Pagefeather-Probe':key})
    if purge['status'] != 204 or read('guest_after_purge', 2, 'MISS') == next_page:
        raise RuntimeError('The current cache revision did not purge')


def verify_object_cache(origin, peer, key, results, disconnected=None):
    route = '/wordpress/object-cache'

    def read(name, base, suffix='', method='GET', auth=True):
        headers = {'X-Pagefeather-Probe': key} if auth else {}
        request = Request(base + route + suffix, method=method, headers=headers)
        started = time.monotonic()
        try:
            response = HTTP.open(request, timeout=10)
        except HTTPError as error:
            response = error
        with response:
            record = {'status': response.status, 'ms': round((time.monotonic() - started) * 1000, 1)}
            results[name] = record
            expected = 200 if auth else 404
            if response.status != expected:
                raise RuntimeError(f'Object cache {name} returned HTTP {response.status}, expected {expected}')
            if auth:
                record.update(json.load(response))
            return record

    read('anonymous', origin, auth=False)
    cold = read('first_app_cold', origin)
    warm = read('second_app_warm', peer)
    if (not cold['theme_cache'].startswith('salt:') or cold['stylesheet_bytes'] <= 0
            or cold['cache']['hits'] != 0 or cold['cache']['writes'] < 1 or cold['cache']['errors'] != 0):
        raise RuntimeError('The first FastEdge app did not fill an empty theme cache')
    if (warm['stylesheet_sha256'] != cold['stylesheet_sha256'] or warm['theme_cache'] != cold['theme_cache']
            or warm['cache']['hits'] < 1 or warm['cache']['errors'] != 0):
        raise RuntimeError('The second FastEdge app did not reuse the first app stylesheet')
    if disconnected:
        offline = read('unbound', disconnected)
        recovered = read('bound_again', origin)
        if (offline['stylesheet_sha256'] != cold['stylesheet_sha256']
                or offline['cache'] != {'reads': 1, 'hits': 0, 'writes': 0, 'errors': 1}
                or recovered['stylesheet_sha256'] != cold['stylesheet_sha256']
                or recovered['cache']['hits'] != 1 or recovered['cache']['errors']):
            raise RuntimeError('Redis disconnection did not fall back to the same stylesheet and preserve the hit')
    dynamic = read('dynamic_filter', peer, '/dynamic')
    if (not dynamic['theme_cache'].startswith('bypass:filter:')
            or any(dynamic['cache'].values()) or dynamic['stylesheet_sha256'] != cold['stylesheet_sha256']):
        raise RuntimeError('A request with a dynamic theme filter used the shared cache')
    if not read('flush', peer, '/flush', 'POST')['flushed']:
        raise RuntimeError('WordPress did not flush the theme cache group')
    refreshed = read('first_app_after_flush', origin)
    if (refreshed['stylesheet_sha256'] != cold['stylesheet_sha256']
            or refreshed['cache']['hits'] != 0 or refreshed['cache']['writes'] < 1 or refreshed['cache']['errors'] != 0):
        raise RuntimeError('The first app did not rebuild the flushed stylesheet')


def woo_stage_request(origin, key, results, name, payload=None, *, authenticated=True):
    path = {'anonymous': 'catalog', 'tampered': 'cart', 'mail_queue': 'order'}.get(name, name)
    headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0', 'Content-Type': 'application/json'}
    if authenticated:
        headers['X-Pagefeather-Probe'] = key
    data = None if payload is None else json.dumps(payload).encode('utf-8')
    probe = Request(origin + '/wordpress/woo/' + path, headers=headers, data=data)
    started = time.monotonic()
    try:
        reply = HTTP.open(probe, timeout=12)
    except HTTPError as error:
        reply = error
    with reply:
        record = {
            'http_status': reply.status,
            'ms': round((time.monotonic() - started) * 1000, 1),
            'internal_status': reply.headers.get('X-CDN-Internal-Status'),
        }
        results[name] = record
        expected = 200 if authenticated else 404
        if reply.status != expected:
            raise RuntimeError(f'WooCommerce {name} returned HTTP {reply.status}, expected {expected}')
        if not authenticated:
            return None
        pages = reply.headers.get('X-Pagefeather-Wasm-Pages', '')
        if pages.isdecimal():
            record['wasm_pages'] = int(pages)
        compiles = reply.headers.get('X-Pagefeather-Source-Compiles', '')
        if compiles.isdecimal():
            record['source_compiles'] = int(compiles)
        proof = json.load(reply)
        if 'snapshot' in proof:
            record['snapshot_bytes'] = len(proof['snapshot'])
        record.update({field: proof[field] for field in ('status', 'error', 'product', 'product_id',
                       'item_count', 'product_ids', 'order', 'seed_mode', 'seed_ms', 'boot_ms', 'state_mode', 'state_export_ms', 'database_ms', 'state_decode_ms',
                       'setup_migrations', 'dispatch_ms', 'queued_mail_jobs', 'completed_mail_jobs', 'captured_mail_calls') if field in proof})
        return proof

def verify_woo_stages(origin, key, results, binary_state=False, *, deferred_mail=False):
    def request(name, payload=None, *, authenticated=True):
        return woo_stage_request(origin, key, results, name, payload, authenticated=authenticated)

    request('anonymous', authenticated=False)
    catalog = request('catalog')
    product = catalog.get('product_id')
    if catalog.get('status') != 200 or catalog.get('product') != 'WASI fixture product' or not product:
        raise RuntimeError('The WooCommerce catalog did not contain the seeded product')

    added = request('add', {'product_id': product})
    if (added.get('status') != 201 or added.get('item_count') != 1 or added.get('product_ids') != [product]
            or not added.get('cart_token') or not added.get('snapshot')):
        raise RuntimeError('The WooCommerce add request did not save the cart')
    state = {field: added[field] for field in ('cart_token', 'snapshot')}
    if binary_state:
        signature = added.get('snapshot_signature')
        if not signature:
            raise RuntimeError('The WooCommerce page snapshot was unsigned')
        state['snapshot_signature'] = signature
        wrong = ('1' if signature[0] == '0' else '0') + signature[1:]
        rejected = request('tampered', {**state, 'snapshot_signature': wrong})
        if rejected.get('status') != 422 or rejected.get('error') != 'invalid_snapshot_signature':
            raise RuntimeError('The WooCommerce fixture accepted a changed snapshot signature')
    cart = request('cart', state)
    if cart.get('status') != 200 or cart.get('item_count') != 1 or cart.get('product_ids') != [product]:
        raise RuntimeError('The next WooCommerce request did not restore the cart')

    checkout = request('checkout', state)
    order = checkout.get('order') or {}
    expected = {'order_status': 'on-hold', 'order_total': '12.00', 'payment_method': 'bacs',
                'item_count': 1, 'product_ids': [product]}
    if (checkout.get('status') != 200 or not checkout.get('snapshot') or not order.get('order_id')
            or any(order.get(field) != value for field, value in expected.items())):
        raise RuntimeError('The WooCommerce checkout did not save the expected order')
    order_state = {'order_id': order['order_id'], 'snapshot': checkout['snapshot']}
    if binary_state:
        order_state['snapshot_signature'] = checkout.get('snapshot_signature')
    restored = request('order', order_state)
    if restored.get('status') != 200 or restored.get('order') != order:
        raise RuntimeError('The saved WooCommerce order was not restored by a separate request')
    if deferred_mail:
        pending = restored.get('queued_mail_jobs', 0)
        if pending < 1:
            raise RuntimeError('The saved WooCommerce order lost its deferred mail job')
        replay = request('mail_queue', {**order_state, 'drain_queued_email': True})
        if (replay.get('status') != 200 or replay.get('order') != order
                or replay.get('completed_mail_jobs') != pending or replay.get('captured_mail_calls', 0) < 1):
            raise RuntimeError('The restored WooCommerce mail job did not complete with captured mail')


def site_login_hash(wordpress, password):
    program = ('''require $argv[1] . '/wp-includes/plugin.php';
        require $argv[1] . '/wp-includes/pluggable.php';
        echo wp_hash_password(stream_get_contents(STDIN));''')
    try:
        result = subprocess.run(['php', '-r', program, str(wordpress.resolve())], input=password,
                                text=True, capture_output=True, timeout=10)
    except subprocess.TimeoutExpired:
        raise RuntimeError('The staged WordPress login hash took too long') from None
    if result.returncode or not re.fullmatch(r'\$wp\$2y\$1[2-4]\$[./A-Za-z0-9]{53}', result.stdout):
        raise RuntimeError('The staged WordPress files did not produce an accepted login hash')
    return result.stdout


def verify_site(origin, key, results, browser=False, media=None, wordpress=None, font=None, public=False):
    route = '/site/wp-json/wp/v2/posts'
    title = 'Pagefeather durable REST entry'
    revised = title + ' updated'

    def request(name, path, status, *, data=None, auth=None, probe=None, html=False, wait_for_site=False):
        headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
        probe = not public if probe is None else probe
        if probe:
            headers['X-Pagefeather-Probe'] = key
        if auth:
            headers['Authorization'] = auth
        if data is not None:
            headers['Content-Type'] = 'application/json'
        req = Request(origin + path, headers=headers, data=json.dumps(data).encode() if data is not None else None)
        started = time.monotonic()
        pending = []
        for attempt in range(15 if wait_for_site else 1):
            try:
                response = HTTP.open(req, timeout=10)
            except HTTPError as error:
                response = error
            if response.status != 404 or not wait_for_site or attempt == 14:
                break
            pending.append(response.status)
            response.close()
            time.sleep(2)
        with response:
            record = {'status': response.status, 'ms': round((time.monotonic() - started) * 1000, 1)}
            if pending:
                record['readiness_responses'] = pending
            results[name] = record
            if response.status != status:
                if response.status == 404:
                    record['site_gate'] = response.read(64) == b'Not found\n'
                if response.status == 502:
                    record['site_unavailable'] = response.read(64) == b'WordPress site unavailable\n'
                raise RuntimeError(f'WordPress site {name} returned HTTP {response.status}, expected {status}')
            if status == 404:
                return None
            if html:
                return response.read()
            if response.headers.get_content_type() != 'application/json':
                raise RuntimeError(f'WordPress site {name} returned an unexpected response type')
            return json.load(response)

    if public:
        request('setup_gate', '/site/setup', 404, probe=False, data={})
    else:
        request('private_gate', '/site/', 404, probe=False)
    initial = request('initial_homepage', '/site/', 200, html=True, wait_for_site=True)
    if b'Hello world!' not in initial or not initial.rstrip().endswith(b'</html>'):
        raise RuntimeError('WordPress did not serve the seeded front page')

    denied = request('wordpress_denies_unauthenticated_write', route, 401, data={'title': title, 'status': 'publish'})
    results['wordpress_denies_unauthenticated_write']['code'] = denied.get('code')
    login_password = None
    setup = {}
    if wordpress:
        login_password = secrets.token_urlsafe(24)
        invalid = request('setup_denies_invalid_hash', '/site/setup', 400, data={'login_hash': 'invalid'}, probe=True)
        if invalid.get('code') != 'invalid_login_hash':
            raise RuntimeError('WordPress did not reject the invalid login hash')
        setup['login_hash'] = site_login_hash(wordpress, login_password)
    credentials = request('setup', '/site/setup', 201, data=setup, probe=True)
    if wordpress and 'login_password' in credentials:
        raise RuntimeError('WordPress returned an unexpected browser password')
    auth = 'Basic ' + base64.b64encode(f"{credentials['username']}:{credentials['password']}".encode()).decode()
    request('setup_replay', '/site/setup', 409, data={}, probe=True)

    created = request('create_post', route, 201, auth=auth, data={'title': title, 'status': 'publish'})
    post_id = created['id']
    if created.get('status') != 'publish' or created['title']['rendered'] != title or post_id < 1:
        raise RuntimeError('WordPress did not publish the REST post')
    results['create_post']['post_id'] = post_id
    item_route = f'{route}/{post_id}'
    read = request('read_post', item_route, 200)
    if read['id'] != post_id or read['title']['rendered'] != title:
        raise RuntimeError('A separate request did not restore the published post')
    edited = request('update_post', item_route, 200, auth=auth, data={'title': revised})
    if edited['id'] != post_id or edited['title']['rendered'] != revised:
        raise RuntimeError('WordPress did not update the post')
    reread = request('read_updated_post', item_route, 200)
    if reread['title']['rendered'] != revised:
        raise RuntimeError('A separate request did not restore the update')
    page = request('updated_homepage', '/site/', 200, html=True)
    if revised.encode() not in page:
        raise RuntimeError('The normal WordPress front page did not render the updated post')
    results['updated_homepage']['bytes'] = len(page)
    if browser:
        cookie = verify_browser_site(origin, key, credentials['username'], login_password or credentials['login_password'], results, public)
        if media:
            verify_site_media(origin, key, auth, cookie, media, results, font, public)
    return f'/site/wp-json/wp/v2/posts/{post_id}', revised, auth


def verify_browser_site(origin, key, username, password, results, public=False):
    headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
    if not public:
        headers['X-Pagefeather-Probe'] = key

    def request(name, url, expected, *, body=None, cookie=None):
        args = dict(headers)
        if body is not None:
            args['Content-Type'] = 'application/x-www-form-urlencoded'
        if cookie:
            args['Cookie'] = cookie
        started = time.monotonic()
        try:
            reply = HTTP.open(Request(origin + url, headers=args, data=body), timeout=10)
        except HTTPError as error:
            reply = error
        with reply:
            content = reply.read()
            results[name] = {'status': reply.status, 'ms': round((time.monotonic() - started) * 1000, 1),
                             'bytes': len(content)}
            if reply.status != expected:
                raise RuntimeError(f'WordPress browser {name} returned HTTP {reply.status}, expected {expected}')
            if name in ('admin', 'login_submit', 'login_form'):
                directives = {item.strip().lower() for header in reply.headers.get_all('Cache-Control', [])
                              for item in header.split(',')}
                results[name]['cache_control'] = sorted(directives)
                if 'no-store' not in directives or 'public' in directives or 'must-understand' in directives:
                    raise RuntimeError(f'WordPress browser {name} did not keep the response private')
            return content, reply.headers

    page, _ = request('login_form', '/site/wp-login.php', 200)
    if b'name="log"' not in page or b'name="pwd"' not in page:
        raise RuntimeError('WordPress did not render the login form')
    _, redirect = request('admin_redirect', '/site/wp-admin/', 302)
    if not redirect.get('Location', '').startswith(origin + '/site/wp-login.php'):
        raise RuntimeError('The admin page did not send an anonymous user to login')
    if public:
        rejected = urlencode({'log': username, 'pwd': secrets.token_urlsafe(24)}).encode()
        _, bad_login = request('login_denies_wrong_password', '/site/wp-login.php', 401, body=rejected)
        if bad_login.get_all('Set-Cookie'):
            raise RuntimeError('WordPress sent cookies for an invalid password')
    payload = urlencode({'log': username, 'pwd': password}).encode()
    _, login = request('login_submit', '/site/wp-login.php', 302, body=payload)
    if login.get('Location') != origin + '/site/wp-admin/':
        raise RuntimeError('WordPress did not take the authenticated user to administration')
    cookies = SimpleCookie()
    for header in login.get_all('Set-Cookie', []):
        cookies.load(header)
    names = list(cookies)
    if not any(name.startswith('wordpress_logged_in_') for name in names) or not any(
            name.startswith('wordpress_sec_') for name in names):
        raise RuntimeError('WordPress did not send both login and administration cookies')
    results['login_submit']['cookies'] = len(names)
    cookie = '; '.join(f'{name}={cookies[name].coded_value}' for name in names)
    admin, _ = request('admin', '/site/wp-admin/', 200, cookie=cookie)
    if b'id="wpbody-content"' not in admin or b'Dashboard' not in admin:
        raise RuntimeError('The saved browser session did not open the WordPress dashboard')
    if public:
        guest, redirect = request('admin_still_requires_login', '/site/wp-admin/', 302)
        if b'id="wpbody-content"' in guest or not redirect.get('Location', '').startswith(origin + '/site/wp-login.php'):
            raise RuntimeError('The authenticated dashboard was visible to a guest')
    for name, url, mime in (
        ('core_css', '/site/wp-admin/css/common.min.css?ver=7.2', 'text/css'),
        ('core_javascript', '/site/wp-includes/js/jquery/jquery.min.js?ver=7.2', 'text/javascript'),
    ):
        content, response_headers = request(name, url, 200, cookie=None if public else cookie)
        if len(content) < 1024 or response_headers.get_content_type() != mime:
            raise RuntimeError(f'WordPress served an invalid browser asset for {name}')
    return cookie


def verify_site_media(origin, key, auth, cookie, fixture, results, font=None, public=False):
    source = fixture.read_bytes()
    route = '/site/wp-json/wp/v2/media'

    def request(name, path, status, *, data=None, extra=None):
        headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
        if not public:
            headers['X-Pagefeather-Probe'] = key
        headers.update(extra or {})
        started = time.monotonic()
        try:
            response = HTTP.open(Request(origin + path, headers=headers, data=data), timeout=10)
        except HTTPError as error:
            response = error
        with response:
            body = response.read()
            record = {'status': response.status, 'ms': round((time.monotonic() - started) * 1000, 1)}
            results[name] = record
            if response.headers.get_content_type() == 'application/json':
                parsed = json.loads(body)
                if isinstance(parsed, dict) and isinstance(parsed.get('code'), str):
                    record['code'] = parsed['code']
            if response.status != status:
                raise RuntimeError(f'WordPress media {name} returned HTTP {response.status}, expected {status}')
            return body, response.headers

    upload = {'Content-Type': 'image/png', 'Content-Disposition': 'attachment; filename="fixture.png"'}
    request('media_denies_unauthenticated_write', route, 401, data=source, extra=upload)
    upload['Authorization'] = auth
    request('media_denies_invalid_image', route, 400, data=b'not an image', extra=upload)
    body, _ = request('media_create', route, 201, data=source, extra=upload)
    asset = json.loads(body)
    item_route = f"{route}/{asset['id']}"
    body, _ = request('media_read', item_route, 200, extra={'Authorization': auth})
    saved = json.loads(body)
    url = saved['source_url']
    digest = hashlib.sha256(source).hexdigest()
    if saved['id'] != asset['id'] or url != asset['source_url'] or not re.fullmatch(
            re.escape(origin) + r'/site/wp-content/uploads/(?:[0-9]{4}/[0-9]{2}/)?' + digest + r'\.png', url):
        raise RuntimeError('WordPress did not restore the uploaded asset or its URL')
    path = url.removeprefix(origin)
    request('media_denies_anonymous_download', path, 404)
    downloaded, headers = request('media_download', path, 200, extra={'Cookie': cookie})
    if headers.get_content_type() != 'image/png' or downloaded != source:
        raise RuntimeError('WordPress did not return the original PNG')
    results['media_download']['sha256'] = digest
    results['media_download']['bytes'] = len(downloaded)
    if not font:
        return

    family_route = '/site/wp-json/wp/v2/font-families'
    family_settings = {'name': 'Pagefeather Fixture', 'slug': 'pagefeather-fixture', 'fontFamily': 'Pagefeather Fixture'}
    body, _ = request('font_family_create', family_route, 201,
                      data=json.dumps({'font_family_settings': json.dumps(family_settings)}).encode(),
                      extra={'Authorization': auth, 'Content-Type': 'application/json'})
    family = json.loads(body)
    face_settings = {'fontFamily': 'Pagefeather Fixture', 'fontStyle': 'normal',
                     'fontWeight': '400', 'src': ['file-0']}
    face_route = f"{family_route}/{family['id']}/font-faces"
    upload_route = face_route + '?' + urlencode({'font_face_settings': json.dumps(face_settings)})
    font_bytes = font.read_bytes()
    headers = {'Content-Type': 'font/woff2'}
    request('font_denies_unauthenticated_write', upload_route, 401, data=font_bytes, extra=headers)
    headers['Authorization'] = auth
    request('font_denies_invalid_woff2', upload_route, 400, data=b'not a font', extra=headers)
    body, _ = request('font_face_create', upload_route, 201, data=font_bytes, extra=headers)
    face = json.loads(body)
    body, _ = request('font_face_read', f"{face_route}/{face['id']}", 200, extra={'Authorization': auth})
    restored = json.loads(body)
    digest = hashlib.sha256(font_bytes).hexdigest()
    path = f'/site/wp-content/uploads/fonts/{digest}.woff2'
    sources = restored['font_face_settings']['src']
    if restored['id'] != face['id'] or sources not in (origin + path, [origin + path]):
        raise RuntimeError('WordPress did not restore the font face or its source URL')
    request('font_denies_anonymous_download', path, 404)
    downloaded, headers = request('font_download', path, 200, extra={'Cookie': cookie})
    if headers.get_content_type() != 'font/woff2' or downloaded != font_bytes:
        raise RuntimeError('WordPress did not return the original WOFF2')
    results['font_download'].update(sha256=digest, bytes=len(downloaded))




def verify_site_cache(origin, site_data, results):
    post_path, title, auth = site_data
    headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}

    def read(name, expected, text, *, path='/site/', extra=None, status=200):
        started = time.monotonic()
        try:
            response = HTTP.open(Request(origin + path, headers={**headers, **(extra or {})}), timeout=10)
        except HTTPError as error:
            response = error
        with response:
            body = response.read()
            mode = response.headers.get('X-Pagefeather-Guest-Cache')
            directives = {part.strip().lower() for line in response.headers.get_all('Cache-Control', [])
                          for part in line.split(',')}
            results[name] = {'status': response.status, 'cache': mode, 'body_sha256': hashlib.sha256(body).hexdigest(),
                             'ms': round((time.monotonic() - started) * 1000, 1)}
            if response.status != status or mode != expected or text.encode() not in body or 'no-store' not in directives:
                raise RuntimeError(f'The public WordPress cache check {name} failed')
            return results[name]['body_sha256']

    read('before_update', 'HIT', title)
    revised = title + ' after cache invalidation'
    publication = Request(origin + post_path, data=json.dumps({'title': revised}).encode(),
                          headers={**headers, 'Authorization': auth, 'Content-Type': 'application/json'})
    with HTTP.open(publication, timeout=10) as response:
        if response.status != 200 or json.load(response)['title']['rendered'] != revised:
            raise RuntimeError('WordPress did not save the cache invalidation control')
    fresh = read('first_after_update', 'MISS', revised)
    if read('second_after_update', 'HIT', revised) != fresh:
        raise RuntimeError('The public WordPress cache did not retain the rendered response')
    for label, extra, path in (
        ('login_cookie', {'Cookie': 'wordpress_logged_in_fixture=sample'}, '/site/'),
        ('cart_cookie', {'Cookie': 'woocommerce_items_in_cart=1'}, '/site/'),
        ('authorization', {'Authorization': auth}, '/site/'),
        ('no_cache', {'Cache-Control': 'no-cache'}, '/site/'),
        ('query', {}, '/site/?pf_cache_probe=1'),
    ):
        read(label, 'BYPASS', revised, path=path, extra=extra)
    read('admin_redirect', 'BYPASS', 'Sign in to WordPress.', path='/site/wp-admin/', status=302)
    if read('guest_after_bypasses', 'HIT', revised) != fresh:
        raise RuntimeError('A private request replaced the cached WordPress guest response')


def verify_site_cron(origin, bridge, auth, results):
    title = 'Pagefeather scheduled publication'
    request_headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
    probe = {**request_headers, 'X-Pagefeather-Cron': bridge['cron_secret']}
    relay = {**request_headers, 'Authorization': 'Bearer ' + bridge['secret']}

    def request(url, expected, headers, data=None, method=None):
        if data is not None:
            headers = {**headers, 'Content-Type': 'application/json'}
        try:
            response = HTTP.open(Request(url, json.dumps(data).encode() if data is not None else None,
                                         headers, method=method), timeout=10)
        except HTTPError as error:
            response = error
        with response:
            if response.status != expected:
                raise RuntimeError(f'WordPress cron expected HTTP {expected} and received {response.status}')
            return response.read(), response.headers

    tick = origin + '/site/wp-cron.php'
    request(tick, 404, request_headers, {})
    results['anonymous_tick'] = 404
    date = datetime.fromtimestamp(time.time() + 75, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
    posts = origin + '/site/wp-json/wp/v2/posts'
    reply, _ = request(posts, 201, {**request_headers, 'Authorization': auth},
                       {'title': title, 'status': 'future', 'date_gmt': date})
    post = json.loads(reply)
    if post.get('status') != 'future':
        raise RuntimeError('WordPress did not schedule a future post')
    post_id = post['id']
    results['scheduled_post'] = {'id': post_id, 'status': 'future'}
    request(tick, 204, probe, {})
    results['early_tick'] = 204
    url = bridge['origin'] + '/fixture/site-cron'
    request(url, 201, relay, {'origin': origin, 'post_id': post_id})

    deadline = time.monotonic() + 1080
    while time.monotonic() < deadline:
        reply, _ = request(url, 200, relay)
        job = json.loads(reply)
        results['scheduler'] = job
        if job and job.get('published_at'):
            break
        time.sleep(8)
    else:
        raise RuntimeError('The live Cron Trigger did not publish the scheduled WordPress post')

    reply, _ = request(f'{posts}/{post_id}', 200, request_headers)
    published = json.loads(reply)
    if published.get('status') != 'publish' or published.get('title', {}).get('rendered') != title:
        raise RuntimeError('A guest could not read the published WordPress post')
    snapshot = bridge['origin'] + '/fixture'
    _, before = request(snapshot, 204, relay, method='HEAD')
    request(tick, 204, probe, {})
    _, after = request(snapshot, 204, relay, method='HEAD')
    if not before.get('ETag') or before.get('ETag') != after.get('ETag'):
        raise RuntimeError('The repeat cron tick changed the saved WordPress revision')
    results['published'] = {'status': 'publish', 'revision': after['ETag'], 'repeat_tick': 204}


def wait_for_served_build(origin, expected):
    attempts = []
    for _ in range(20):
        try:
            with HTTP.open(origin + '/', timeout=8) as response:
                actual = response.headers.get('X-Pagefeather-Build')
                attempts.append({'status': response.status, 'build': actual})
                if response.status == 200 and actual == expected and json.load(response).get('sqlite_result') == 323:
                    return attempts
        except HTTPError as error:
            with error:
                if error.code not in (404, 502, 503, 530, 532):
                    raise RuntimeError(f'FastEdge build check returned HTTP {error.code}') from None
                attempts.append({'status': error.code})
        time.sleep(2)
    raise RuntimeError(f'FastEdge did not serve build {expected}')


def verify_site_lifecycle(client, app_path, original, replacement, origin, key, site_data, public, evidence):
    post_path, title, auth = site_data
    headers = {'User-Agent': 'Pagefeather-WASI-fixture/1.0'}
    if not public:
        headers['X-Pagefeather-Probe'] = key

    def verify_post(expected, build, *, new_title=None):
        request_headers = headers
        data = None
        if new_title:
            request_headers = {**headers, 'Authorization': auth, 'Content-Type': 'application/json'}
            data = json.dumps({'title': new_title}).encode()
        try:
            with HTTP.open(Request(origin + post_path, headers=request_headers, data=data), timeout=10) as response:
                post = json.load(response)
                if (response.status == 200 and post.get('title', {}).get('rendered') == expected
                        and response.headers.get('X-Pagefeather-Build') == build):
                    return {'status': response.status, 'served_build': build}
        except HTTPError as error:
            with error:
                raise RuntimeError(f'FastEdge lifecycle post request returned HTTP {error.code}') from None
        raise RuntimeError('The expected build and durable WordPress title were not served together')

    identity = client.call(app_path)
    stable_fields = ('id', 'name', 'url', 'env', 'secrets', 'status')
    stable = {field: identity.get(field) for field in stable_fields}
    if identity.get('binary') != original['binary']:
        raise RuntimeError('The original FastEdge binary is no longer active')

    def activate(label, target):
        client.call(app_path, 'PATCH', {'binary': target['binary']})
        selected = client.call(app_path)
        if selected.get('binary') != target['binary'] or any(selected.get(field) != stable[field] for field in stable_fields):
            raise RuntimeError('FastEdge returned a different app configuration after changing the binary')
        evidence[label] = {'binary': target['binary'], 'expected_build': target['build'],
                           'served_build_checks': wait_for_served_build(origin, target['build'])}

    evidence['initial'] = {'binary': original['binary'], 'expected_build': original['build'],
                           'served_build_checks': wait_for_served_build(origin, original['build'])}
    evidence['initial']['post_read'] = verify_post(title, original['build'])
    activate('update', replacement)
    evidence['update']['previous_post_read'] = verify_post(title, replacement['build'])
    changed_title = title + ' during update'
    evidence['update']['post_write'] = verify_post(changed_title, replacement['build'], new_title=changed_title)
    activate('rollback', original)
    evidence['rollback']['updated_post_read'] = verify_post(changed_title, original['build'])


def run(client, artifact, runfile, woocommerce, durable=None, cron=False, mail=None, mail_replay=False, uploads=None, resume_uploads=False, guest_cache=False, cache_revisions=False, object_cache=None, system_allocator=False, woo_stages=False, binary_seed=False, binary_state=False, site=False, browser_site=False, assets_artifact=None, site_media=None, site_wordpress=None, site_font=None, public_site=False, replacement_artifact=None, build_ids=None, site_cron=False, site_cache=False, *, woo_step_logging=True, woo_deferred_mail=False, redis=None):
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
    bridge = durable or mail or object_cache
    app_key = secrets.token_hex(32)
    cron_key = durable.get('cron_secret') if durable and (cron or site_cron) else None
    if (cron or site_cron) and (not isinstance(cron_key, str) or not re.fullmatch(r'[0-9a-f]{64}', cron_key)
                                or secrets.compare_digest(cron_key, durable['secret'])):
        raise ValueError('Scheduled tests need a distinct bridge cron_secret')
    binary_path = None
    app_path = None
    peer_path = None
    offline_path = None
    key_paths = {}
    signing_path = None
    assets_app_path = None
    assets_binary_path = None
    replacement_path = None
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
        key_values = {'PF_PROBE_SECRET': app_key}
        if bridge:
            key_values['PF_DURABLE_SECRET'] = bridge['secret']
        if redis:
            key_values['UPSTASH_REDIS_REST_TOKEN'] = redis['UPSTASH_REDIS_REST_TOKEN']
            app_params['env'] = {'PF_WASI_THEME_CACHE': 'upstash', 'PF_REDIS_NAMESPACE': name,
                                 'UPSTASH_REDIS_REST_URL': redis['UPSTASH_REDIS_REST_URL']}
            app_params['rsp_headers'] = {'cache-control': 'private, no-store'}
        if cron_key:
            key_values['PF_CRON_SECRET'] = cron_key
        app_params['secrets'] = {}
        for key_name, key_value in key_values.items():
            slot = {'slot': int(time.time()) - 60, 'value': key_value}
            secret = client.call('/secrets', 'POST', {'name': f'{name}-{key_name.lower()}', 'secret_slots': [slot]})
            secret_id = resource_id(secret)
            key_paths[key_name] = f'/secrets/{secret_id}'
            state[key_name.lower() + '_id'] = secret_id
            write_state()
            app_params['secrets'][key_name] = {'id': secret_id}
        if bridge:
            app_params['env'] = {'PF_DURABLE_ORIGIN': bridge['origin']}
            if not site:
                app_params['rsp_headers'] = {'cache-control': 'private, no-store'}
            if object_cache:
                app_params['env']['PF_WASI_THEME_CACHE'] = '1'
            if cache_revisions:
                app_params['env']['PF_WASI_GUEST_REVISIONS'] = '1'
        if system_allocator:
            app_params.setdefault('env', {})['USE_ZEND_ALLOC'] = '0'
            state['allocator'] = 'system'
        if binary_seed:
            app_params.setdefault('env', {})['PF_WASI_BINARY_SEED'] = '1'
        if binary_state:
            slot = {'slot': int(time.time()) - 60, 'value': secrets.token_hex(32)}
            signing_secret = client.call('/secrets', 'POST', {'name': name + '-state', 'secret_slots': [slot]})
            signing_id = resource_id(signing_secret)
            signing_path = f'/secrets/{signing_id}'
            state['signing_secret_id'] = signing_id
            write_state()
            app_params['secrets']['PF_WASI_WOO_SNAPSHOT_SECRET'] = {'id': signing_id}
            app_params.setdefault('env', {})['PF_WASI_WOO_BINARY_STATE'] = '1'
        if site:
            app_params.setdefault('env', {})['PF_WASI_SITE'] = '1'
            if public_site:
                app_params['env']['PF_WASI_PUBLIC_SITE'] = '1'
                state['public_site'] = True
            if site_cache:
                app_params['env']['PF_WASI_SITE_CACHE'] = '1'
        if woo_stages:
            state['woo_step_logging'] = woo_step_logging
            state['woo_deferred_mail'] = woo_deferred_mail
            env = app_params.setdefault('env', {})
            env['PF_WASI_WOO_STAGES'] = '1'
            if not woo_step_logging:
                env['PF_WASI_WOO_STEP_LOG'] = 'off'
            if woo_deferred_mail:
                env['PF_WASI_WOO_DEFER_EMAILS'] = '1'
            app_params['rsp_headers'] = {'cache-control': 'private, no-store'}
        if assets_artifact:
            assets_data = assets_artifact.read_bytes()
            if not assets_data or len(assets_data) > 100_000_000:
                raise ValueError('The asset component must fit in a FastEdge binary upload')
            asset_binary = resource_id(client.call('/binaries/raw', 'POST', assets_data))
            if asset_binary in initial or asset_binary == binary:
                raise RuntimeError('FastEdge returned an existing asset binary')
            assets_binary_path = f'/binaries/{asset_binary}'
            state['assets_binary'] = asset_binary
            state['assets_sha256'] = hashlib.sha256(assets_data).hexdigest()
            write_state()
            wait_compiled(client, asset_binary)
            asset_row = client.call(assets_binary_path)
            if asset_row.get('checksum', '').lower() != hashlib.md5(assets_data).hexdigest():
                raise RuntimeError('The hosted asset binary checksum could not be verified')
            asset_name = 'pagefeather-wasi-' + secrets.token_hex(6)
            sidecar = client.call('/apps', 'POST', {
                'binary': asset_binary, 'name': asset_name, 'status': 1,
                'env': {'PF_WASI_SITE': '1', 'PF_WASI_ASSETS_ONLY': '1'}, 'secrets': {'PF_DURABLE_SECRET': app_params['secrets']['PF_DURABLE_SECRET']},
            })
            assets_app_path = f'/apps/{resource_id(sidecar)}'
            asset_origin = sidecar['url'].rstrip('/')
            state['assets_app'] = resource_id(sidecar)
            write_state()
            sidecar = client.call(assets_app_path)
            if (sidecar.get('binary') != asset_binary or sidecar.get('status') != 1
                    or not re.fullmatch(r'https://' + re.escape(asset_name) + r'(?:-[0-9]+)?\.fastedge\.app', asset_origin)):
                raise RuntimeError('The asset app does not match its generated origin and verified binary')
            app_params['env']['PF_WASI_ASSET_ORIGIN'] = asset_origin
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
        if durable and not (resume_uploads or cache_revisions or site):
            state['durable'] = {}
            verify_durable(origin, app_key, state['durable'])
        if cron:
            state['cron'] = {}
            revision = int(state['durable']['final_read']['etag'].strip('"'))
            verify_cron(origin, durable['origin'], durable['secret'], app_key, cron_key, revision, state['cron'])
        if uploads:
            state['uploads'] = {}
            revision = 4 if resume_uploads else int(state['durable']['final_read']['etag'].strip('"'))
            verify_uploads(origin, app_key, revision, uploads, state['uploads'], resume_uploads)
        if mail:
            state['mail'] = {}
            verify_mail(origin, mail['origin'], mail['secret'], app_key, state['mail'],
                        replay_only=mail_replay, sandbox=mail.get('sandbox') is True)
        if guest_cache:
            state['guest_cache'] = {}
            verify_guest_cache(origin, state['guest_cache'], app_key)
        if cache_revisions:
            state['cache_revisions'] = {}
            verify_cache_revisions(origin, app_key, state['cache_revisions'])
        if object_cache or redis:
            peer_name = 'pagefeather-wasi-' + secrets.token_hex(6)
            peer = client.call('/apps', 'POST', {**app_params, 'name': peer_name})
            peer_path = f'/apps/{resource_id(peer)}'
            peer_origin = peer['url'].rstrip('/')
            state['peer'] = resource_id(peer)
            write_state()
            peer = client.call(peer_path)
            if (peer.get('binary') != binary or peer.get('status') != 1
                    or not re.fullmatch(r'https://' + re.escape(peer_name) + r'(?:-[0-9]+)?\.fastedge\.app', peer_origin)):
                raise RuntimeError('The peer app does not match the requested generated origin and binary')
            public_ready(peer_origin)
            state['object_cache'] = {}
            disconnected = None
            if redis:
                offline_name = 'pagefeather-wasi-' + secrets.token_hex(6)
                offline = client.call('/apps', 'POST', {**app_params, 'name': offline_name,
                                      'secrets': {'PF_PROBE_SECRET': app_params['secrets']['PF_PROBE_SECRET']}})
                offline_path = f'/apps/{resource_id(offline)}'
                state['offline'] = resource_id(offline)
                write_state()
                disconnected = offline['url'].rstrip('/')
                if (client.call(offline_path).get('binary') != binary or not re.fullmatch(
                        r'https://' + re.escape(offline_name) + r'(?:-[0-9]+)?\.fastedge\.app', disconnected)):
                    raise RuntimeError('Wrong disconnected app identity')
                public_ready(disconnected)
            verify_object_cache(origin, peer_origin, app_key, state['object_cache'], disconnected)
        if site:
            state['site'] = {}
            site_data = verify_site(origin, app_key, state['site'], browser=browser_site, media=site_media,
                                    wordpress=site_wordpress, font=site_font, public=public_site)
            if public_site and assets_artifact:
                try:
                    assets_response = HTTP.open(asset_origin + '/site/wp-admin/css/common.min.css', timeout=10)
                except HTTPError as error:
                    assets_response = error
                with assets_response:
                    state['site']['asset_origin_private'] = {'status': assets_response.status}
                    if assets_response.status != 404:
                        raise RuntimeError('The FastEdge assets origin allowed a direct unauthenticated request')
            if site_cache:
                state['site_cache'] = {}
                verify_site_cache(origin, site_data, state['site_cache'])
            if site_cron:
                state['site_cron'] = {}
                verify_site_cron(origin, durable, site_data[2], state['site_cron'])
            if replacement_artifact:
                replacement_data = replacement_artifact.read_bytes()
                if not 0 < len(replacement_data) <= 100_000_000 or replacement_data == binary_data:
                    raise ValueError('The replacement must be a distinct component that fits a FastEdge binary upload')
                existing = {resource_id(item) for item in client.call('/binaries')['binaries']}
                replacement_binary = resource_id(client.call('/binaries/raw', 'POST', replacement_data))
                if replacement_binary in existing:
                    raise RuntimeError('FastEdge returned an existing binary for the update')
                replacement_path = f'/binaries/{replacement_binary}'
                state['replacement_binary'] = replacement_binary
                state['replacement_sha256'] = hashlib.sha256(replacement_data).hexdigest()
                write_state()
                wait_compiled(client, replacement_binary)
                row = client.call(replacement_path)
                if row.get('checksum', '').lower() != hashlib.md5(replacement_data).hexdigest():
                    raise RuntimeError('The replacement binary checksum could not be verified')
                state['lifecycle'] = {}
                original = {'binary': binary, 'build': build_ids[0]}
                replacement = {'binary': replacement_binary, 'build': build_ids[1]}
                verify_site_lifecycle(client, app_path, original, replacement, origin, app_key, site_data,
                                      public_site, state['lifecycle'])
        elif woo_stages:
            state['woo_stages'] = {}
            verify_woo_stages(origin, app_key, state['woo_stages'], binary_state, deferred_mail=woo_deferred_mail)
            seed_mode = 'binary' if binary_seed else 'sql'
            state_mode = 'pages' if binary_state else 'rows'
            for name, row in state['woo_stages'].items():
                if name in ('anonymous', 'tampered'):
                    continue
                if row.get('seed_mode', 'sql') != seed_mode or row.get('state_mode', 'rows') != state_mode:
                    raise RuntimeError(f'The WooCommerce fixture did not use the {seed_mode} seed and {state_mode} state')
        else:
            state['wordpress'] = verify(origin, True, woocommerce, probe=app_key)
        write_state()
        state['homepage_request_ms'] = measure_home(origin)
        try:
            with checked_request(origin + '/wordpress/outbound', probe=app_key) as response:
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
        for resource, path in (('offline', offline_path), ('peer', peer_path), ('app', app_path), ('assets_app', assets_app_path),
                               ('binary', binary_path), ('assets_binary', assets_binary_path),
                               ('replacement_binary', replacement_path), ('signing_secret', signing_path), *key_paths.items()):
            if path is None:
                continue
            try:
                client.delete_verified(path, force=resource in key_paths or resource == 'signing_secret')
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
    bridge = parser.add_mutually_exclusive_group()
    bridge.add_argument('--durable-config', type=Path, help='Private file with the snapshot bridge origin and secret')
    bridge.add_argument('--redis-config', type=Path, help='Private Upstash REST config for the direct theme probe')
    bridge.add_argument('--object-cache-config', type=Path, help='Private file with the object cache bridge origin and secret')
    bridge.add_argument('--mail-config', type=Path, help='Private file with the mail bridge origin and secret')
    parser.add_argument('--cron', action='store_true', help='Verify a configured Worker Cron Trigger')
    parser.add_argument('--mail-replay', action='store_true', help='Verify an existing receipt without a new send')
    parser.add_argument('--uploads', type=Path, nargs=2, metavar=('PNG', 'WOFF2'),
                        help='Verify saved WordPress image and font bytes')
    parser.add_argument('--resume-uploads', action='store_true', help='Resume after the media write at fixture revision 4')
    parser.add_argument('--guest-cache', action='store_true', help='Verify guest cache safety and expiry')
    parser.add_argument('--cache-revisions', action='store_true', help='Verify cache invalidation after WordPress writes')
    parser.add_argument('--woo-stages', action='store_true', help='Exercise the Store API over separate requests')
    parser.add_argument('--woo-step-logging', choices=('on', 'off'), default='on',
                        help='Set WooCommerce order-step debug logging for the checkout fixture')
    parser.add_argument('--woo-deferred-mail', action='store_true',
                        help='Verify the WooCommerce mail job saved with the signed checkout state')
    parser.add_argument('--system-allocator', action='store_true', help='Use the system allocator for the WooCommerce fixture')
    parser.add_argument('--binary-seed', action='store_true', help='Load the staged SQLite image instead of replaying SQL')
    parser.add_argument('--assets-artifact', type=Path, help='Serve browser assets from a separate FastEdge component')
    parser.add_argument('--browser-site', action='store_true', help='Verify the normal login, administration page and browser assets')
    parser.add_argument('--site-wordpress', type=Path, metavar='WORDPRESS', help='Use the staged WordPress source to hash the login password locally')
    parser.add_argument('--site-font', type=Path, metavar='WOFF2', help='Upload a WOFF2 font to the browser site')
    parser.add_argument('--site-media', type=Path, metavar='PNG', help='Upload a PNG to the browser site and verify its download')
    parser.add_argument('--public-site', action='store_true', help='Test ordinary WordPress access without the fixture probe header')
    parser.add_argument('--replacement-artifact', type=Path, help='Update the same disposable site to a second binary and roll it back')
    parser.add_argument('--build-ids', nargs=2, metavar=('INITIAL', 'REPLACEMENT'), help='Build IDs embedded in the two lifecycle test components')
    parser.add_argument('--site-cache', action='store_true', help='Verify the public WordPress homepage cache')
    parser.add_argument('--site-cron', action='store_true', help='Verify scheduled WordPress publication on the public site')
    parser.add_argument('--site', action='store_true', help='Exercise WordPress site requests and durable REST writes')
    parser.add_argument('--binary-state', action='store_true', help='Carry signed SQLite page snapshots between requests')
    args = parser.parse_args()
    if args.binary_state and not args.binary_seed:
        parser.error('--binary-state requires --binary-seed')
    if args.woo_step_logging == 'off' and not args.woo_stages:
        parser.error('--woo-step-logging off requires --woo-stages')
    if args.woo_deferred_mail and not (args.woo_stages and args.binary_state):
        parser.error('--woo-deferred-mail requires --woo-stages and --binary-state')
    if args.assets_artifact and not args.browser_site:
        parser.error('--assets-artifact requires --browser-site')
    if args.site_cache and not args.public_site:
        parser.error('--site-cache requires --public-site')
    if args.site_cron and not args.public_site:
        parser.error('--site-cron requires --public-site')
    if args.public_site and not args.site:
        parser.error('--public-site requires --site')
    if args.site_wordpress and not args.site:
        parser.error('--site-wordpress requires --site')
    if args.replacement_artifact and (not args.site or not args.build_ids):
        parser.error('--replacement-artifact requires --site and --build-ids')
    if args.build_ids and (not args.replacement_artifact or len(set(args.build_ids)) != 2
                           or any(not re.fullmatch(r'[0-9a-f]{12}', item) for item in args.build_ids)):
        parser.error('--build-ids requires a replacement and two distinct 12-digit lowercase hexadecimal build IDs')
    if args.site_font and not args.site_media:
        parser.error('--site-font requires --site-media')
    if args.site_media and not args.browser_site:
        parser.error('--site-media requires --browser-site')
    if args.browser_site and not args.site:
        parser.error('--browser-site requires --site')
    if args.site and (not args.durable_config or args.woocommerce or args.woo_stages or args.guest_cache
                      or args.cron or args.uploads or args.cache_revisions):
        parser.error('--site requires its own --durable-config run')
    if args.binary_seed and not (args.woo_stages or args.site or args.redis_config):
        parser.error('--binary-seed requires --woo-stages, --site or --redis-config')
    if args.woo_stages and (not args.woocommerce or args.durable_config or args.object_cache_config or args.mail_config or args.guest_cache):
        parser.error('--woo-stages requires --woocommerce and its own run')
    if args.system_allocator and not args.woocommerce:
        parser.error('--system-allocator requires --woocommerce')
    if args.redis_config and (args.guest_cache or args.woocommerce or args.site or args.woo_stages):
        parser.error('--redis-config requires its own theme probe')
    if args.object_cache_config and args.guest_cache:
        parser.error('--object-cache-config and --guest-cache use separate fixtures')
    if args.cache_revisions and (not args.durable_config or args.cron or args.uploads or args.guest_cache):
        parser.error('--cache-revisions requires its own --durable-config run')
    if args.resume_uploads and not args.uploads:
        parser.error('--resume-uploads requires --uploads')
    if args.uploads and not args.durable_config:
        parser.error('--uploads requires --durable-config')
    if args.cron and args.uploads:
        parser.error('--uploads and --cron use separate fixtures')
    if args.mail_replay and not args.mail_config:
        parser.error('--mail-replay requires --mail-config')
    if args.cron and not args.durable_config:
        parser.error('--cron requires --durable-config')
    try:
        redis = None
        if args.redis_config:
            sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
            from theme_redis import read_redis
            redis = read_redis(args.redis_config)
        fixture = args.durable_config or args.mail_config or args.object_cache_config
        config = json.loads(fixture.read_text()) if fixture else None
        if fixture and (not isinstance(config, dict)
                        or not re.fullmatch(r'https://pf-wasi-db-[a-f0-9]{12}\.[a-z0-9-]+\.workers\.dev', config.get('origin', ''))
                        or not re.fullmatch(r'[a-f0-9]{64}', config.get('secret', ''))):
            raise ValueError('Invalid bridge fixture config')
        run(FastEdge(args.token_file), args.artifact, args.runfile, args.woocommerce,
            config if args.durable_config else None, args.cron, config if args.mail_config else None, args.mail_replay, args.uploads, args.resume_uploads, args.guest_cache, args.cache_revisions,
            config if args.object_cache_config else None, args.system_allocator, args.woo_stages, args.binary_seed, args.binary_state,
            site=args.site, browser_site=args.browser_site, assets_artifact=args.assets_artifact,
            site_media=args.site_media, site_wordpress=args.site_wordpress, site_font=args.site_font, public_site=args.public_site,
            replacement_artifact=args.replacement_artifact, build_ids=args.build_ids, site_cron=args.site_cron, site_cache=args.site_cache,
            woo_step_logging=args.woo_step_logging == 'on', woo_deferred_mail=args.woo_deferred_mail, redis=redis)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
