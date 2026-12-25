"""Controls for the Python tools of the #4380 harness. No network outside 127.0.0.1, no real store."""
import contextlib
import io
import json
import os
import pathlib
import re
import subprocess
import sys
import tomllib
import tempfile
import time
import tarfile
import threading
import unittest
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import check_arm  # noqa: E402
import db_setup  # noqa: E402
import export  # noqa: E402
import forced  # noqa: E402
import join  # noqa: E402
import load  # noqa: E402
import reconcile  # noqa: E402
import seed  # noqa: E402
import wfp  # noqa: E402


def event(line, call=None, ts=0, outcome=None):
    return {'timestamp': ts, 'source': line, '$metadata': {'requestId': call}, '$workers': {'outcome': outcome}}


def obs(i, at, call, ts, phase='none', **kw):
    return event(dict(m='obs', at=at, id=i, phase=phase, unknownCalls=0, **kw), call, ts)


def disp(i):
    return event(dict(m='disp-req', at='start', id=i), 'd-' + i)


def request(i, status=None, number=None, ms=10000):
    return dict(id=i, op='commit' if number else 'read', status=status, error='' if status else 'TimeoutError', stage='headers', ms=ms, number=number)


def lock(call, ts, ev):
    return event(dict(m='php-lock', event=ev), call, ts)


def perf(call, **kw):
    return event(dict(m='perf', **kw), call, 99000)


class Join(unittest.TestCase):
    def run_join(self, events, ids, audit=None):
        summary, rows = join.join(dict(requests=ids), events, audit)
        return summary, {r['id']: r for r in rows}

    def both(self, events, ids):
        return {i: (r['outcome'], r['waitedIn']) for i, r in self.run_join(events, ids)[1].items()}

    def test_every_outcome_and_abort_phase(self):
        events = [disp(i) for i in ('done', 'lost', 'q1', 'q2', 'conn', 'old', 'query', 'late', 'gone', 'silent')]
        events += [obs('done', 'start', 'c1', 1), obs('done', 'settle', 'c1', 5)]
        events += [obs('q1', 'start', 'c2', 1), lock('c2', 2, 'queued'), obs('q1', 'abort', 'c2', 9)]
        events += [obs('q2', 'start', 'c3', 1), lock('c3', 2, 'queued')]
        events += [obs('conn', 'start', 'c4', 1), obs('conn', 'abort', 'c4', 9, 'connect', phaseMs=2000)]
        events += [obs('old', 'start', 'c9', 1), obs('old', 'abort', 'c9', 9, 'connect', phaseMs=3001),
                   event({'m': 'connect-timeout', 'attempt': 1, 'ms': 3000}, 'c9', 4)]
        events += [obs('query', 'start', 'c5', 1), lock('c5', 2, 'queued'), lock('c5', 3, 'granted'), obs('query', 'abort', 'c5', 9, 'query', phaseMs=8000)]
        events += [obs('late', 'start', 'c6', 1), obs('late', 'abort', 'c6', 9, 'query', phaseMs=9000), obs('late', 'settle', 'c6', 20)]
        events += [obs('gone', 'start', 'c7', 1), lock('c7', 3, 'granted'), obs('gone', 'abort', 'c7', 9), perf('c7', lockWaitMs=0)]
        events += [obs('silent', 'start', 'c8', 1)]
        ids = [request('done', 200), request('lost'), request('q1'), request('q2'), request('conn', ms=2500), request('old'), request('query'),
               request('late', number=1005), request('gone'), request('silent'), request('nothing')]
        summary, rows = self.run_join(events, ids, dict(receipts=[dict(intent='1005')]))
        self.assertEqual({i: (r['outcome'], r['waitedIn']) for i, r in rows.items()}, {
            'done': ('completed', None), 'lost': ('never-started', 'unknown'), 'q1': ('cancelled', 'queue'), 'q2': ('unknown', 'queue'),
            'conn': ('cancelled', 'connect'), 'old': ('cancelled', 'unknown'), 'query': ('cancelled', 'query'),
            'late': ('finished-late', 'query'), 'gone': ('cancelled', 'other'), 'silent': ('unknown', 'unknown'),
            'nothing': ('unknown', 'unknown')})
        self.assertEqual(rows['old']['timeouts'], ['connect-timeout'])
        self.assertEqual(summary['timeoutLines'], {'connect-timeout': 1})
        self.assertTrue(rows['late']['receipt'])
        # dispatcher, start and (settle or abort): done, q1, conn, old, query, late, gone
        self.assertEqual(summary['fullRecord'], 7)
        self.assertEqual(summary['failedWithoutStart'], 2)

    def test_the_waits_without_an_abort_line(self):
        def late(i, call, age, connect_ms, query_ms, extra=()):
            return [obs(i, 'start', call, 1), obs(i, 'settle', call, age, ageMs=age, connectMs=connect_ms, queryMs=query_ms), *extra]

        events = late('query', 'a', 20000, 0, 19000, [perf('a', lockWaitMs=0)])
        events += late('connect', 'b', 20000, 16000, 100, [perf('b', lockWaitMs=0)])
        events += late('lock', 'c', 20000, 0, 10, [perf('c', lockWaitMs=19000)])
        events += late('grant', 'd', 20000, 0, 10, [lock('d', 15000, 'queued'), lock('d', 15001, 'granted')])
        events += late('other', 'e', 20000, 10, 100, [perf('e', lockWaitMs=0)])
        events += late('close', 'f', 20000, 0, 11000, [perf('f', lockWaitMs=7000)])
        events += late('nolock', 'g', 20000, 10, 100)  # no perf line: the queue is not ruled out
        events += late('short', 'h', 9000, 0, 9000)  # ended before the client's limit
        got = self.both(events, [request(i) for i in ('query', 'connect', 'lock', 'grant', 'other', 'close', 'nolock', 'short')])
        self.assertEqual({i: w for i, (_, w) in got.items()}, {
            'query': 'query', 'connect': 'connect', 'lock': 'queue', 'grant': 'queue', 'other': 'other',
            'close': 'unknown', 'nolock': 'unknown', 'short': 'unknown'})

    def test_a_phase_that_was_not_open_for_most_of_the_wait_is_not_named(self):
        events = [obs('queued', 'start', 'a', 1), lock('a', 2, 'queued'), lock('a', 9901, 'granted'),
                  obs('queued', 'abort', 'a', 10001, 'query', phaseMs=50), perf('a', lockWaitMs=9900)]
        events += [obs('idle', 'start', 'b', 1), obs('idle', 'abort', 'b', 10001, 'connect', phaseMs=5)]
        summary, rows = self.run_join(events, [request('queued'), request('idle')])
        self.assertEqual({i: r['waitedIn'] for i, r in rows.items()}, {'queued': 'queue', 'idle': 'unknown'})
        self.assertEqual(rows['queued']['phaseMs'], 50)

    def test_a_long_queue_wait_is_not_other_when_nothing_is_open(self):
        events = [obs('a', 'start', 'c1', 1), lock('c1', 1, 'queued'), lock('c1', 9900, 'granted'),
                  obs('a', 'abort', 'c1', 10000), perf('c1', lockWaitMs=9900)]
        row = self.run_join(events, [request('a')])[1]['a']
        self.assertEqual((row['waitedIn'], row['waitedFrom']), ('queue', 'lock'))

    def test_without_the_perf_line_the_lock_lines_give_the_wait(self):
        events = []
        for i, call, granted in (('long', 'c1', 9900), ('short', 'c2', 100), ('open', 'c3', None)):
            events += [obs(i, 'start', call, 1), obs(i, 'abort', call, 10000)]
            events += [lock(call, 2, 'queued')] * (granted is not None)
            events += [lock(call, granted or 3, 'granted')]
        rows = self.run_join(events, [request(i) for i in ('long', 'short', 'open')])[1]
        self.assertEqual({i: r['waitedIn'] for i, r in rows.items()},
                         {'long': 'queue', 'short': 'other', 'open': 'unknown'})

    def test_totals_name_nothing_without_the_lock_wait(self):
        events = [obs('lost', 'start', 'a', 1), obs('lost', 'settle', 'a', 62000, ageMs=62000, connectMs=0, queryMs=50000)]
        self.assertEqual(self.both(events, [request('lost')]), {'lost': ('finished-late', 'unknown')})

    def test_forged_lines_never_change_a_class(self):
        real = [disp('a'), obs('a', 'start', 'c1', 1), obs('a', 'abort', 'c1', 9, 'query', phaseMs=9000)]
        self.assertEqual(self.both(real, [request('a')]), {'a': ('cancelled', 'query')})
        forged = dict(start=obs('a', 'start', 'evil', 10), settle=obs('a', 'settle', 'evil', 11, status=404, ageMs=1),
                      abort=obs('a', 'abort', 'evil', 12), disp=disp('a'))
        for name, line in forged.items():
            summary, rows = self.run_join(real + [line], [request('a')])
            self.assertEqual((rows['a']['outcome'], rows['a']['waitedIn'], summary['ambiguousIds']), ('unknown', 'unknown', 1), name)

    def test_a_cancelled_outcome_without_an_abort_line(self):
        events = [obs('a', 'start', 'c1', 1), event({}, 'c1', 5, 'canceled')]
        events[1]['source'] = None
        self.assertEqual(self.both(events, [request('a')]), {'a': ('cancelled', 'unknown')})

    def test_query_counts_are_compared_for_one_invocation(self):
        events = [obs('a', 'start', 'c1', 1), obs('a', 'settle', 'c1', 5, queries=3), perf('c1', dbN=2),
                  obs('b', 'start', 'c2', 1), obs('b', 'settle', 'c2', 5, queries=2), perf('c2', dbN=2)]
        summary, _ = self.run_join(events, [request('a', 200), request('b', 200)])
        self.assertEqual(summary['queryCount'], dict(compared=2, observerAbove=1, observerBelow=0))

    def test_case_b_is_reported_per_burst_and_isolate(self):
        ids = ['c1-forced-b-5-%d-ab' % i for i in range(3)]
        events = []
        for n, (i, iso) in enumerate(zip(ids, ('x', 'x', 'y'))):
            events += [obs(i, 'start', 'c%d' % n, 1, iso=iso), obs(i, 'abort', 'c%d' % n, 9, 'query' if n == 0 else 'none', iso=iso)]
        events.append(lock('c1', 2, 'queued'))
        summary, _ = self.run_join(events, [request(i) for i in ids])
        self.assertEqual(summary['caseB'], {'5': dict(isolates={'x': 2, 'y': 1}, queue=1)})


class Export(unittest.TestCase):
    def test_projection_drops_urls_headers_and_text(self):
        raw = {'timestamp': 1, '$metadata': {'id': 'e1', 'requestId': 'r', 'message': 'https://x?key=hunter2'},
               '$workers': {'requestId': 'r', 'outcome': 'ok', 'event': {'request': {'url': 'https://x/?k=hunter2', 'headers': {'authorization': 'REDACTED', 'x-real-ip': '10.0.0.9'}}}},
               'source': {'m': 'req', 'path': '/hunter2'}}
        self.assertNotRegex(json.dumps(export.project(raw)), 'hunter2|10.0.0.9')
        raw['source'] = {'m': 'php-lock', 'event': 'queued', 'query': 'hunter2'}
        self.assertEqual(export.project(raw)['source'], {'m': 'php-lock', 'event': 'queued'})
        self.assertFalse(export.unredacted(raw))
        raw['$workers']['event']['request']['headers']['cookie'] = 'session=hunter2'
        self.assertTrue(export.unredacted(raw))

    def test_a_token_or_an_unknown_shape_saves_nothing(self):
        token = 'f' * 64
        good = {'timestamp': 1, '$metadata': {'id': 'e'}, '$workers': {}, 'source': {'m': 'perf'}}
        bad = dict(value=dict(good, extra={'anywhere': 'x ' + token}), shape={'timestamp': 1, '$metadata': {}},
                   header=dict(good, **{'$workers': {'event': {'request': {'headers': {'authorization': 'Bearer abc'}}}}}))
        for name, raw in bad.items():
            with tempfile.TemporaryDirectory() as d:
                with self.assertRaisesRegex(SystemExit, 'nothing saved') as caught:
                    export.export(lambda body: [good, raw], 'site-a', 0, 9, d + '/out', [token, 'e' * 64])
                self.assertNotIn(token, str(caught.exception), name)
                self.assertFalse(os.path.exists(d + '/out'), name)

    def test_a_mask_of_asterisks_is_a_redaction_and_nothing_else_is(self):
        def event(value):
            return {'$workers': {'event': {'request': {'headers': {'Authorization': value}}}}}
        for value in ('********', 'REDACTED', '[redacted]'):
            self.assertFalse(export.unredacted(event(value)), value)
        for value in ('', None, 'Bearer ****', '****abcd', 'Bearer abc', ['********']):
            self.assertTrue(export.unredacted(event(value)), value)

    def test_records_that_share_an_id_are_all_kept(self):
        def event(request):
            return {'timestamp': 1, '$metadata': {'id': 'same', 'requestId': request}, '$workers': {}}
        with tempfile.TemporaryDirectory() as d:
            report = export.export(lambda body: [event('a'), event('b'), event('a')], 'site-a', 0, 9, d + '/out', ['f' * 64, 'e' * 64])
            with open(d + '/out') as f:
                kept = [json.loads(line)['$metadata']['requestId'] for line in f]
        self.assertEqual((report, sorted(kept)), ({'events': 2}, ['a', 'b']))

    def test_a_full_page_is_split_and_never_cut(self):
        rows = [dict(timestamp=t, **{'$metadata': {'id': str(t)}, '$workers': {}}) for t in range(5000)]

        def query(body):
            f = body['timeframe']
            self.assertLess(f['from'], f['to'])  # the live service answers 400 to an empty timeframe
            return [r for r in rows if f['from'] < r['timestamp'] < f['to']][:body['limit']]  # both ends left out, as live

        with tempfile.TemporaryDirectory() as d:
            report = export.export(query, 'site-a', 0, 4999, os.path.join(d, 'out'), ['a' * 64, 'b' * 64])
        self.assertEqual(report['events'], 5000)
        with self.assertRaisesRegex(RuntimeError, 'would cut rows'):
            export.fetch(lambda body: [{}] * body['limit'], 'site-a', 5, 7)


class Server(BaseHTTPRequestHandler):
    seen = []

    def answer(self):
        self.seen.append(dict(self.headers))
        if self.path.endswith('/2710'):
            body = b'{}'
        elif self.command == 'GET':
            slot = load.PRODUCT_IDS.index(int(self.path.rsplit('/', 1)[1]))
            body = json.dumps(dict(id=load.PRODUCT_IDS[slot], sku='WC-TRIAL-%d' % (slot + 1), prices=dict(price=str((11 + slot) * 100)),
                                   name='Version6', description='Pair6')).encode()
        else:
            _, op, n, slot = self.path.split('/')
            self.rfile.read(int(self.headers['content-length']))
            body = json.dumps(dict(intent=int(n), error='', before='Version6', during='Version' + n,
                                   after='Version6' if op == 'abort' else 'Version' + n)).encode()
        self.send_response(200)
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = answer

    def log_message(self, *a):
        pass


class Load(unittest.TestCase):
    def test_every_request_has_a_unique_id_and_a_record(self):
        Server.seen = []
        s = ThreadingHTTPServer(('127.0.0.1', 0), Server)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        try:
            data = load.run('http://127.0.0.1:%d' % s.server_port, 'k', 'c1', clients=8, seconds=1)
        finally:
            s.shutdown()
        ids = [r['id'] for r in data['requests']]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertTrue(all(re.fullmatch(r'c1-\d+-\d+-[0-9a-f]{16}', i) for i in ids))
        self.assertEqual(len({i.rsplit('-', 1)[1] for i in ids}), len(ids))
        self.assertEqual(sorted(ids), sorted(h['x-perf-id'] for h in Server.seen))
        self.assertTrue(all(re.fullmatch(r'[A-Za-z0-9._:-]{1,80}', i) for i in ids))
        run = data['runs'][0]
        self.assertEqual(run['admitted'], len(ids))
        self.assertGreater(run['valid'], 0)
        self.assertEqual({f['stage'] for f in run['failures']}, {'validate'})
        self.assertFalse(any('x-load-cache' in k.lower() for h in Server.seen for k in h))

    def test_the_client_limit_is_35_seconds(self):
        self.assertEqual(load.run.__defaults__, (100, 4, 120, 35))


class Forced(unittest.TestCase):
    def test_the_lock_is_released_after_the_clients_left(self):
        order = []

        class Lock:
            def release(self):
                order.append('release')

        s = ThreadingHTTPServer(('127.0.0.1', 0), BaseHTTPRequestHandler)  # accepts and answers nothing useful
        s.socket.listen(64)
        try:
            rows = forced.force('b', dict(origin='http://127.0.0.1:%d' % s.server_port, load_key='k', window='c1'),
                                lambda: order.append('lock') or Lock(), hold=0.6, limit=0.2, count=4)
        finally:
            s.server_close()
        self.assertEqual(order, ['lock', 'release'])
        self.assertEqual([(r['status'], r['error'], r['stage']) for r in rows], [(None, 'TimeoutError', 'headers')] * 4)
        self.assertEqual(len({r['id'] for r in rows}), 4)
        self.assertEqual(forced.CASES['a'], (20, 10, 1))


class Render(unittest.TestCase):
    a = SimpleNamespace(namespace='ns1', dispatcher='d1', kv='kv1', hyperdrive='hd1', subdomain='sub', window='c1')

    def test_the_client_signal_is_one_added_site_var_and_off_by_default(self):
        on = SimpleNamespace(**vars(self.a), client_signal=True)
        with_it, without = tomllib.loads(wfp.site_toml(on)), tomllib.loads(wfp.site_toml(self.a))
        self.assertEqual(with_it['vars'].pop('GATE_CLIENT_SIGNAL'), 'on')
        self.assertEqual(with_it, without)
        self.assertEqual(wfp.dispatcher_toml(on), wfp.dispatcher_toml(self.a))

    def test_both_scripts_log_every_request(self):
        for text in (wfp.site_toml(self.a), wfp.dispatcher_toml(self.a)):
            self.assertIn('head_sampling_rate = 1', text)
            self.assertIn('invocation_logs = true', text)
            self.assertNotIn('placement', text)
        self.assertIn('DISPATCH_PERF_LOG = "on"', wfp.dispatcher_toml(self.a))
        self.assertIn('"enable_request_signal"', wfp.site_toml(self.a))
        self.assertIn('PAGE_CACHE_TTL = "0"', wfp.site_toml(self.a))

    def test_the_settings_are_those_of_the_failed_run(self):
        # The whole of both configs, so an added, removed or changed setting fails here (#4377).
        site = tomllib.loads(wfp.site_toml(self.a))
        dispatcher = tomllib.loads(wfp.dispatcher_toml(self.a))
        self.assertEqual(site.pop('vars'), {
            'PHP_ENV': '{"USE_ZEND_ALLOC":"0"}', 'OBJECT_CACHE': 'on', 'OBJECT_CACHE_L2': 'off', 'OBJECT_CACHE_VERSIONS': 'on',
            'OPCACHE_REMOTE': 'on', 'PAGE_CACHE_TTL': '0', 'SITE_REMOTE': 'on',
            'HYPERDRIVE_SQL_MODE': 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', 'SITE_ORIGIN': wfp.origin(self.a)})
        self.assertEqual(set(site), {'name', 'main', 'compatibility_date', 'compatibility_flags', 'rules', 'assets', 'limits',
                                     'hyperdrive', 'observability'})
        self.assertEqual(site['compatibility_date'], '2026-07-01')
        self.assertEqual(site['compatibility_flags'], ['nodejs_compat', 'enable_request_signal'])
        self.assertEqual(site['rules'], [{'type': 'Data', 'globs': ['**/*.zip'], 'fallthrough': False}])
        self.assertEqual(site['assets'], {'directory': '../../../runtime/build/trial-assets', 'binding': 'ASSETS',
                                          'run_worker_first': ['/_pf/*'], 'not_found_handling': 'none'})
        self.assertEqual(site['limits'], {'cpu_ms': 30000})
        self.assertEqual(dispatcher['vars'], {'DISPATCH_PERF_LOG': 'on'})
        self.assertEqual(set(dispatcher), {'name', 'main', 'compatibility_date', 'compatibility_flags', 'workers_dev',
                                           'preview_urls', 'kv_namespaces', 'dispatch_namespaces', 'vars', 'observability'})

    def test_a_file_outside_pf_stops_the_deploy(self):
        real = wfp.api, wfp.ASSETS
        calls = []
        try:
            with tempfile.TemporaryDirectory() as d:
                wfp.api = lambda *a, **k: calls.append(a) or (500, b'')
                wfp.ASSETS = d + '/assets'
                a = SimpleNamespace(run=d + '/run', **vars(self.a))
                with self.assertRaisesRegex(SystemExit, 'it is empty'):
                    wfp.deploy(a)
                os.makedirs(d + '/assets/_pf/b1')
                pathlib.Path(d, 'assets/_pf/b1/oc-0.zip').write_text('1')
                wfp.check_assets(wfp.ASSETS)
                pathlib.Path(d, 'assets/readme.html').write_text('1')
                with self.assertRaisesRegex(SystemExit, 'readme.html'):
                    wfp.deploy(a)
                self.assertEqual(calls, [])
        finally:
            wfp.api, wfp.ASSETS = real

    def test_the_readback_refuses_each_missing_setting(self):
        good = dict(enabled=True, head_sampling_rate=1, redact_query_string=True, logs=dict(enabled=True, invocation_logs=True))
        self.assertTrue(wfp.observability_ok(good))
        for bad in (None, dict(good, enabled=False), dict(good, head_sampling_rate=0.1), dict(good, redact_query_string=False),
                    dict(good, logs=dict(enabled=True, invocation_logs=False)), dict(good, logs=dict(enabled=False, invocation_logs=True))):
            self.assertFalse(wfp.observability_ok(bad), bad)


class RunDirectory(unittest.TestCase):
    def test_it_is_outside_the_checkout_and_closed(self):
        with self.assertRaisesRegex(SystemExit, 'inside the checkout'):
            wfp.private_dir(os.path.join(wfp.ROOT, 'research', 'run'))
        with tempfile.TemporaryDirectory() as d:
            wfp.private_dir(d + '/new')
            self.assertEqual(os.stat(d + '/new').st_mode & 0o777, 0o700)
            os.makedirs(d + '/open')
            os.chmod(d + '/open', 0o755)
            with self.assertRaisesRegex(SystemExit, 'mode 700'):
                wfp.private_dir(d + '/open')

    def test_remove_deletes_the_secrets_after_the_readback(self):
        names = ('keys.json', 'client.config.json', 'operator.config.json', 'client.json')
        real = wfp.api
        try:
            for left, status in ((list(names), 200), (['client.json'], 404)):
                with tempfile.TemporaryDirectory() as d:
                    for n in names:
                        pathlib.Path(d, n).write_text('{}')
                    pathlib.Path(d, 'target.json').write_text(json.dumps(wfp.target(Render.a)))
                    wfp.api = lambda method, path, body=None: (status if method == 'GET' else 200, b'')
                    a = SimpleNamespace(run=d, **vars(Render.a))
                    if status == 200:
                        with self.assertRaisesRegex(SystemExit, 'still there'):
                            wfp.remove(a)
                    else:
                        wfp.remove(a)
                    self.assertEqual(sorted(os.listdir(d)), sorted(left + ['target.json']))
        finally:
            wfp.api = real

    def test_deploy_writes_over_nothing(self):
        real = wfp.api, wfp.wr, wfp.ASSETS
        calls = []
        try:
            for taken in wfp.readback_paths(Render.a):
                with tempfile.TemporaryDirectory() as d:
                    def api(method, path, body=None):
                        calls.append(method)
                        if path.startswith('/hyperdrive/'):
                            return 200, b'{"result": {"caching": {"disabled": true}}}'
                        return (200 if path == taken else 404), b''

                    os.makedirs(d + '/assets/_pf')
                    pathlib.Path(d, 'assets/_pf/oc-0.zip').write_text('1')
                    wfp.api, wfp.wr, wfp.ASSETS = api, lambda *a: calls.append('wr'), d + '/assets'
                    with self.assertRaisesRegex(SystemExit, 'nothing is written over'):
                        wfp.deploy(SimpleNamespace(run=d + '/run', **vars(Render.a)))
                    self.assertEqual(os.listdir(d + '/run'), [])
            self.assertEqual(set(calls), {'GET'})
        finally:
            wfp.api, wfp.wr, wfp.ASSETS = real

    def test_a_script_that_the_namespace_does_not_have_is_absent(self):
        real = wfp.api
        path = wfp.readback_paths(Render.a)[2]
        ghost = b'{"result": {"dispatch_namespace": "ns", "created_on": "t", "modified_on": "t", "script": null}, "success": true}'
        try:
            for answer, want in (((200, ghost), None), ((404, b''), None), ((200, ghost.replace(b'null', b'{"id": "site-a"}')), 200),
                                 ((200, b''), 200), ((200, b'null'), 200), ((200, b'{"result": null}'), 200), ((200, b'{"result": {"script": null}}'), 200),
                                 ((403, b''), 403), ((500, ghost), 500)):
                wfp.api = lambda method, p, body=None: answer
                self.assertEqual(wfp.there(path), want, answer)
        finally:
            wfp.api = real

    def test_remove_deletes_only_what_the_deploy_recorded(self):
        real = wfp.api
        calls = []
        try:
            wfp.api = lambda *a, **k: calls.append(a) or (404, b'')
            with tempfile.TemporaryDirectory() as d:
                pathlib.Path(d, 'keys.json').write_text('{}')
                a = SimpleNamespace(run=d, **vars(Render.a))
                with self.assertRaisesRegex(SystemExit, 'no target.json'):
                    wfp.remove(a)
                pathlib.Path(d, 'target.json').write_text(json.dumps(wfp.target(a)))
                a.dispatcher = 'd2'
                with self.assertRaisesRegex(SystemExit, 'not those of the deploy'):
                    wfp.remove(a)
                self.assertEqual(sorted(os.listdir(d)), ['keys.json', 'target.json'])
                self.assertEqual(calls, [])
        finally:
            wfp.api = real


class Arm(unittest.TestCase):
    def test_a_changed_or_added_runtime_file_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            git = lambda *a: subprocess.run(['git', '-C', d, '-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgsign=false', *a], check=True, capture_output=True, text=True).stdout
            os.makedirs(d + '/runtime')
            os.makedirs(d + '/research/repeat-4380')
            for f in ['runtime/a.js'] + ['research/repeat-4380/' + n for n in check_arm.HARNESS]:
                pathlib.Path(d, f).write_text('1')
            git('init', '-q')
            git('add', '.')
            git('commit', '-qm', 'x')
            sha = git('rev-parse', 'HEAD').strip()
            os.makedirs(d + '/runtime/tests')
            for path in ('runtime/a.js', 'runtime/b.js', 'runtime/tests/t.js', 'runtime/README.md'):
                pathlib.Path(d, path).write_text('other')
            git('add', '.')
            git('commit', '-qm', 'y')
            other = git('rev-parse', 'HEAD').strip()
            git('checkout', '-q', sha)
            report = check_arm.check(d, sha, other)
            self.assertEqual(sorted(report['harness']), sorted(check_arm.HARNESS))
            self.assertEqual(report['runtimeFilesThatDiffer'], ['runtime/a.js', 'runtime/b.js'])
            with self.assertRaisesRegex(SystemExit, 'git fetch'):
                check_arm.check(d, sha, '0' * 40)
            for path, text in (('runtime/a.js', '2'), ('runtime/new.js', '1')):
                pathlib.Path(d, path).write_text(text)
                with self.assertRaisesRegex(SystemExit, path):
                    check_arm.check(d, sha, sha)
                git('checkout', '-q', '--', 'runtime/a.js')

    def test_the_ledger_goes_into_the_site_zip_once(self):
        with tempfile.TemporaryDirectory() as d:
            path = d + '/site.zip'
            zipfile.ZipFile(path, 'w').close()
            seed.seed(path, b'<?php')
            self.assertEqual(zipfile.ZipFile(path).read(seed.NAME), b'<?php')
            with self.assertRaises(SystemExit):
                seed.seed(path, b'<?php')


class Database(unittest.TestCase):
    def test_setup_has_the_fixture_and_the_version_triggers(self):
        sql = list(db_setup.statements('https://d1.sub.workers.dev', 7))
        self.assertTrue(any(s.startswith('CREATE TABLE pf_trial_receipts') for s in sql))
        self.assertEqual(sum(s.startswith('CREATE TRIGGER wp_skyph_v_options_') for s in sql), 3)
        self.assertEqual(sql[-1], 'DELIMITER ;')


class LeaveServer(Server):
    wait, broken = 0.0, False

    def answer(self):
        if self.broken and self.command == 'GET':
            self.close_connection = True
            return
        time.sleep(self.wait)
        if self.command == 'GET':
            slot = load.PRODUCT_IDS.index(int(self.path.rsplit('/', 1)[1]))
            body = json.dumps(dict(id=load.PRODUCT_IDS[slot], sku='WC-TRIAL-%d' % (slot + 1), prices=dict(price=str((11 + slot) * 100)),
                                   name='Version6', description='Pair6')).encode()
        else:
            _, op, n, slot = self.path.split('/')
            self.rfile.read(int(self.headers['content-length']))
            body = json.dumps(dict(intent=int(n), error='', before='Version6', during='Version' + n,
                                   after='Version6' if op == 'abort' else 'Version' + n)).encode()
        try:
            self.send_response(200)
            self.send_header('content-length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except OSError:  # the client left
            pass

    do_GET = do_POST = answer


class Leave(unittest.TestCase):
    small = dict(reads=(5, 0.0, 0.5), writes=(2, 0.0, 0.5), holds=(1, 0.0, 0.0), delay=(0.1, 0.2), holdDelay=0.2, timeout=10)

    def serve(self, **kw):
        server = type('S', (LeaveServer,), kw)
        s = ThreadingHTTPServer(('127.0.0.1', 0), server)
        s.daemon_threads = True
        s.handle_error = lambda *a: None
        threading.Thread(target=s.serve_forever, daemon=True).start()
        self.addCleanup(s.server_close)
        self.addCleanup(s.shutdown)
        return 'http://127.0.0.1:%d' % s.server_port

    def test_the_stated_number_of_clients_leave_and_each_is_marked(self):
        data = load.run(self.serve(wait=0.5), 'k', 'c1', clients=12, writers=2, seconds=3, leave=self.small)
        left = [r for r in data['requests'] if r.get('left')]
        run = data['runs'][0]
        self.assertEqual(len(left), 8)
        self.assertEqual(run['left']['hold'], 1)
        self.assertEqual(sum(v for k, v in run['left'].items() if k not in ('read', 'hold')), 2)
        for r in left:
            self.assertEqual((r['status'], r['error'], r['stage']), (None, 'Left', 'headers'))
            self.assertGreaterEqual(r['leftAfterMs'], 90)
            self.assertLess(r['leftAfterMs'], 450)
        self.assertEqual([r['number'] for r in left if r['op'] == 'hold'], [70001])
        self.assertEqual({f['id'] for f in run['failures'] if f.get('left')}, {r['id'] for r in left})
        self.assertEqual((run['stayedFailed'], run['stayedOver35s'], run['timeout']), (0, 0, 10))
        self.assertEqual(run['valid'] + len(run['failures']), run['admitted'])

    def test_a_request_answered_first_has_not_left(self):
        leave = dict(self.small, delay=(2.0, 2.0), holds=(0, 0.0, 0.0))
        data = load.run(self.serve(), 'k', 'c1', clients=8, writers=2, seconds=1, leave=leave)
        self.assertEqual(data['runs'][0]['left'], {})
        self.assertEqual(data['runs'][0]['failures'], [])

    def test_a_network_failure_is_not_counted_as_left(self):
        leave = dict(self.small, writes=(0, 0.0, 0.0), holds=(0, 0.0, 0.0), delay=(2.0, 2.0))
        data = load.run(self.serve(broken=True), 'k', 'c1', clients=4, writers=0, seconds=1, leave=leave)
        run = data['runs'][0]
        self.assertEqual(run['left'], {})
        self.assertGreater(run['stayedFailed'], 0)
        self.assertFalse(any(r.get('left') for r in data['requests']))

    def test_off_by_default_and_the_rows_are_as_before(self):
        self.assertIsNone(load.run.__kwdefaults__['leave'])
        data = load.run(self.serve(), 'k', 'c1', clients=4, writers=1, seconds=1)
        self.assertNotIn('left', data['runs'][0])
        self.assertEqual(set(data['requests'][0]), {'id', 'op', 'slot', 'number', 'utc', 'ms', 'status', 'error', 'stage', 'ray'})

    def test_the_stated_load_leaves_enough(self):
        self.assertEqual(load.LEAVE['reads'][0] + load.LEAVE['writes'][0] + load.LEAVE['holds'][0], 90)
        self.assertGreaterEqual(min(load.LEAVE[k][1] for k in ('reads', 'writes', 'holds')), 40)
        due = load.Due(3, 40.0, 60.0)
        self.assertEqual([due.claim(t) for t in (39.9, 40, 40, 50, 60, 100)], [False, True, False, True, True, False])
        due.back()
        self.assertTrue(due.claim(100))


def audit_of(products, receipts):
    rows = [[pid, 'Version%d' % v, 'Pair%d' % v, 'WC-TRIAL-%d' % (i + 1)] for i, (pid, v) in enumerate(zip(load.PRODUCT_IDS, products))]
    return dict(error='', count=2609, published=2609, orders=900, products=rows,
                heads=[dict(ID=str(r[0]), post_title=r[1], post_content=r[2]) for r in rows],
                receipts=[dict(intent=str(n), lane=str(s), kind=k, prior_version=str(p)) for n, s, k, p in receipts])


class LeftWrites(unittest.TestCase):
    start = audit_of([6] * 8, [])

    def window(self, left, extra=()):
        events = [[i * 0.1, i * 0.1 + 0.05, 'commit', 1000 + i, dict(slot=i, before=6, after=1000 + i)] for i in range(8)]
        events += [[5 + i, 5.5 + i, 'read', (2001 if i == 0 else 1000 + i), dict(slot=i, reader=None)] for i in range(1, 8)]
        events += [[9, 9.5, 'read', 1000, dict(slot=0, reader=None)]]
        failures = [dict(id='l%d' % i, start=s, end=s + 1, op=op, slot=slot, version=n, error='Left', left=True)
                    for i, (s, op, slot, n) in enumerate(left)] + list(extra)
        return dict(mode='wide', admitted=len(events) + len(failures), valid=len(events), timeline=events, failures=failures, errors={})

    def final(self, heads=None, extra=()):
        values = [1000 + i for i in range(8)]
        for slot, v in (heads or {}).items():
            values[slot] = v
        return audit_of(values, [(1000 + i, i, 'commit', 6) for i in range(8)] + list(extra))

    def test_a_left_write_that_is_absent_passes(self):
        run = self.window([(10, 'commit', 0, 2002)])
        run['timeline'][8][3] = 1001
        out = reconcile.reconcile(run, self.start, self.final(), False, joined=[dict(id='l0', shedLeft=True)])
        self.assertEqual((out['result'], out['leftAbsent'], out['leftPresent'], out['stayedFailed']), ('pass', 1, 0, 0))
        unread = reconcile.reconcile(run, self.start, self.final(), False)
        self.assertEqual((unread['result'], unread['strict']), ('left writes not checked', False))

    def test_a_left_write_that_is_present_in_full_passes_the_order_check(self):
        run = self.window([(10, 'commit', 0, 2002), (10, 'abort', 0, 90001)])
        run['timeline'][8][3] = 1001
        final = self.final({0: 2002}, [(2002, 0, 'commit', 1000), (90001, 0, 'abort', 2002)])
        joined = [dict(id='l0', shedLeft=False), dict(id='l1', shedLeft=False)]
        out = reconcile.reconcile(run, self.start, final, False, joined=joined)
        self.assertEqual((out['result'], out['audited'], out['leftPresent'], out['leftAbsent']), ('pass', True, 2, 0))
        with self.assertRaisesRegex(ValueError, 'left while it waited, receipt present'):
            reconcile.reconcile(run, self.start, final, False, joined=[dict(id='l0', shedLeft=True), joined[1]])

    def test_a_half_write_fails(self):
        run = self.window([(10, 'commit', 0, 2002)])
        run['timeline'][8][3] = 1001
        final = self.final()
        final['heads'][0]['post_title'] = 'Version2002'
        with self.assertRaisesRegex(ValueError, 'durable product mismatch'):
            reconcile.reconcile(run, self.start, final, False)
        with self.assertRaisesRegex(ValueError, 'durable product mismatch'):
            reconcile.reconcile(run, self.start, self.final(extra=[(2002, 0, 'commit', 1000)]), False)

    def test_a_request_that_stayed_and_failed_is_not_a_pass(self):
        lost = dict(id='x', start=1, end=2, op='read', slot=0, version=None, error='TimeoutError')
        run = self.window([(10, 'commit', 0, 2002)], [lost])
        run['timeline'][8][3] = 1001
        out = reconcile.reconcile(run, self.start, self.final(), False)
        self.assertEqual((out['result'], out['strict'], out['stayedFailed']), ('not audited', False, 1))

    def hold(self, case, present):
        run = self.window([(10, 'hold', 0, 70001)])
        run['timeline'][8][3] = 1001
        final = self.final(extra=[(70001, 0, 'hold', 0)] if present else [])
        joined = None if case is None else [dict(id='l0', holdCase=case)]
        return reconcile.reconcile(run, self.start, final, False, joined=joined)

    def test_the_receipt_of_a_hold_follows_its_case(self):
        for case in ('waited', 'ended'):
            out = self.hold(case, False)
            self.assertEqual((out['result'], out['holdCases']), ('pass', {case: 1}))
            with self.assertRaisesRegex(ValueError, 'hold %s, receipt present' % case):
                self.hold(case, True)
        for present in (True, False):
            with self.assertRaisesRegex(ValueError, 'ran to its own end'):
                self.hold('ran', present)
        with self.assertRaisesRegex(ValueError, 'not classified'):
            self.hold('unknown', False)
        out = self.hold(None, False)
        self.assertEqual((out['result'], out['strict']), ('left writes not checked', False))

class Holds(unittest.TestCase):
    def case(self, *lines):
        return join.hold_case([(i, dict(m='php-lock', **l)) for i, l in enumerate(lines)])

    def test_each_case_of_a_hold(self):
        cancelled, ended = dict(event='holder-cancelled'), dict(event='run-ended', why='cancelled')
        self.assertEqual(self.case(dict(event='queued'), dict(event='shed', why='disconnect')), 'waited')
        self.assertEqual(self.case(cancelled, ended, dict(event='released', outcome='threw')), 'ended')
        self.assertEqual(self.case(cancelled, dict(event='stuck-released', why='cancelled')), 'ended')
        self.assertEqual(self.case(cancelled, dict(event='released', outcome='ok')), 'ran')
        self.assertEqual(self.case(dict(event='released')), 'ran')
        for lines in ((), (cancelled,), (ended,), (dict(event='released', outcome='threw'),), (cancelled, ended, dict(event='released'))):
            self.assertEqual(self.case(*lines), 'unknown', lines)

    # One isolate has two ids: the observer's on its lines, and another on the lock and perf lines.
    def joined(self, requests, lines):
        client = dict(requests=[dict(dict(op='read', status=200, error='', stage='', ms=1000, utc=100.0), **q) for q in requests])
        events = []
        for q in client['requests']:
            events.append(event(dict(m='obs', at='start', id=q['id'], iso='observer-id'), q['id'], 100000))
        events += [event(dict(dict(m='php-lock', iso='lock-id'), **line), call, ts) for call, ts, line in lines]
        return join.join(client, events)

    def test_a_long_stayed_wait_is_tied_to_an_end_on_its_isolate(self):
        summary, rows = self.joined(
            [dict(id='tied', ms=40000), dict(id='other', ms=36000), dict(id='before', ms=90000), dict(id='quick'),
             dict(id='gone', ms=50000, left=True)],
            [('tied', 138000, dict(event='granted', waitMs=38000)), ('other', 135000, dict(event='granted', waitMs=35500, iso='b')),
             ('before', 190000, dict(event='granted', waitMs=40000)), ('quick', 101000, dict(event='released')),
             ('holder', 126000, dict(event='run-ended', why='cancelled'))])
        self.assertEqual([(r['id'], r['lockWaitMs'], r['iso'], r['endsOnIsolate']) for r in summary['stayedOver35s']],
                         [('tied', 38000, 'lock-id', [26000]), ('other', 35500, 'b', None), ('before', 40000, 'lock-id', None)])
        self.assertIn('2 long wait(s) with no end', summary['stop'])

    def test_the_stop_field_names_each_reason(self):
        rows = lambda *cases: [dict(op='hold', holdCase=c) for c in cases]
        self.assertEqual(join.stops(rows('ended', 'ended', 'ended', 'waited')), [])
        self.assertEqual(join.stops(rows('ended', 'ended', 'ran', 'unknown')),
                         ['1 hold(s) ran', '1 hold(s) unknown', '2 hold(s) ended, need 3'])

    def test_a_stop_makes_the_command_exit_nonzero(self):
        with tempfile.TemporaryDirectory() as d:
            client, logs = pathlib.Path(d, 'c.json'), pathlib.Path(d, 'l.jsonl')
            client.write_text(json.dumps(dict(requests=[dict(id='h', op='hold', status=None, error='Left', stage='headers',
                                                             ms=16000, utc=100.0, left=True)])))
            logs.write_text('')
            with contextlib.redirect_stdout(io.StringIO()) as printed:
                self.assertEqual(join.main(['--client', str(client), '--logs', str(logs)]), 1)
            self.assertEqual(json.loads(printed.getvalue())['stop'], ['1 hold(s) unknown', '0 hold(s) ended, need 3'])


class Payload(unittest.TestCase):
    def test_the_leave_option_reaches_the_load_command_and_only_then(self):
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'client'))
        import payload
        with tempfile.TemporaryDirectory() as d:
            config = pathlib.Path(d, 'config.json')
            config.write_text(json.dumps(dict(origin='https://x.invalid', load_key='k', window='c1')))
            config.chmod(0o600)
            jobs = []
            for name, leave in (('a', False), ('b', True)):
                payload.build(config, pathlib.Path(d, name), leave=leave)
                with tarfile.open(pathlib.Path(d, name)) as tar:
                    self.assertEqual(sorted(tar.getnames()), ['config.json', 'job.sh', 'load.py', 'warm.py'])
                    jobs.append(tar.extractfile('job.sh').read())
        self.assertNotIn(b'--leave', jobs[0])
        self.assertIn(b'"$PF_OUT/client.json" --leave\n', jobs[1])

    def test_the_hold_write_is_a_site_var_and_off_by_default(self):
        a = Render.a
        on = tomllib.loads(wfp.site_toml(SimpleNamespace(**vars(a), hold=True)))
        self.assertEqual(on['vars'].pop('GATE_HOLD'), 'on')
        self.assertEqual(on, tomllib.loads(wfp.site_toml(a)))


if __name__ == '__main__':
    unittest.main()
