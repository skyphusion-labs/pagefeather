"""Controls for the Python tools of the #4380 harness. No network outside 127.0.0.1, no real store."""
import json
import os
import pathlib
import re
import subprocess
import sys
import tomllib
import tempfile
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
import pages  # noqa: E402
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


class PagesCheck(unittest.TestCase):
    def test_the_routes_and_the_report(self):
        self.assertRegex(pages.path_of('pages', 0), r'^/\?pf4408=[0-9a-f]{32}$')
        self.assertNotEqual(pages.path_of('pages', 0), pages.path_of('pages', 0))
        self.assertIn('/wp-json/', pages.path_of('default', 1))

        def ev(call, outcome, **source):
            return {'timestamp': 1, '$metadata': {'requestId': call}, '$workers': {'outcome': outcome}, 'source': source}

        row = dict(route='pages', kind='left', status=None, ms=1000, limit=1, entrypoint=None, cache=None)
        client = dict(requests=[dict(row, id=i) for i in ('not-cancelled', 'not-told', 'shed')])
        events = [ev('a', 'ok', m='pages', at='start', id='not-cancelled'), ev('a', 'ok', m='pages', at='settle', id='not-cancelled'),
                  ev('b', 'canceled', m='pages', at='start', id='not-told'), ev('b', 'canceled', m='php-lock', event='queued'),
                  ev('c', 'canceled', m='pages', at='start', id='shed'), ev('c', 'canceled', m='php-lock', event='queued'),
                  ev('c', 'canceled', m='php-lock', event='shed', why='disconnect', waitMs=900)]
        summary, _ = pages.report(client, [export.project(e) for e in events])
        got = summary['pages']
        self.assertEqual(got['pages'], dict(start=3, signalFired=0, ranToEnd=1, outcome={'ok': 1, 'canceled': 2}))
        self.assertEqual(got['cancelledLockNotTold'], 1)
        self.assertEqual(got['maxShedWaitMs'], 900)


class Render(unittest.TestCase):
    a = SimpleNamespace(namespace='ns1', dispatcher='d1', kv='kv1', hyperdrive='hd1', subdomain='sub', window='c1')

    def test_the_client_signal_is_one_added_site_var_and_off_by_default(self):
        on = SimpleNamespace(**vars(self.a), client_signal=True)
        with_it, without = tomllib.loads(wfp.site_toml(on)), tomllib.loads(wfp.site_toml(self.a))
        self.assertEqual(with_it['vars'].pop('GATE_CLIENT_SIGNAL'), 'on')
        self.assertEqual(with_it, without)
        self.assertEqual(wfp.dispatcher_toml(on), wfp.dispatcher_toml(self.a))

    def test_the_pages_form_is_the_page_cache_of_a_real_site(self):
        real = json.loads(subprocess.check_output(['node', '--input-type=module', '-e',
                          "import { pageCacheMetadata } from './deploy/provision/ops.mjs'; console.log(JSON.stringify(pageCacheMetadata()))"], cwd=wfp.ROOT))
        a = SimpleNamespace(**vars(self.a), client_signal=True, pages='unredacted')
        site = tomllib.loads(wfp.site_toml(a))
        self.assertEqual(site['cache'], real['cache_options'])
        self.assertEqual(site['exports'], real['exports'])
        with open(os.path.join(wfp.ROOT, 'deploy', 'provision', 'wrangler-toml.mjs')) as f:
            text = f.read()
        self.assertIn(''.join("  out += `%s\\n`;\n" % l for l in wfp.PAGE_CACHE_TOML.splitlines()), text)
        self.assertEqual(site['vars']['GATE_PAGES'], 'on')
        self.assertNotIn('PAGE_CACHE_TTL', site['vars'])
        default = tomllib.loads(wfp.site_toml(SimpleNamespace(**vars(self.a), client_signal=True)))
        for key in ('cache', 'exports'):
            self.assertNotIn(key, default)
        self.assertTrue(wfp.page_cache_ok(real['exports'], real['cache_options']))
        self.assertFalse(wfp.page_cache_ok(real['exports'], None))
        self.assertFalse(wfp.page_cache_ok(None, real['cache_options']))
        logs = dict(enabled=True, head_sampling_rate=1, logs=dict(enabled=True, invocation_logs=True))
        self.assertTrue(wfp.unredacted_ok(logs))
        self.assertFalse(wfp.unredacted_ok(dict(logs, redact_query_string=True)))
        with self.assertRaisesRegex(SystemExit, 'needs --client-signal'):
            wfp.main(['render', '--run', 'x', '--pages', 'redacted'] + [w for k, v in vars(self.a).items() for w in ('--' + k, v)])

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


if __name__ == '__main__':
    unittest.main()
