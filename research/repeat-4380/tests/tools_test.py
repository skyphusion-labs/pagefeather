"""Controls for the Python tools of the #4380 harness. No network outside 127.0.0.1, no real store."""
import json
import os
import pathlib
import re
import subprocess
import sys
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
import seed  # noqa: E402
import wfp  # noqa: E402


def event(line, call=None, ts=0, outcome=None):
    return {'timestamp': ts, 'source': line, '$metadata': {'requestId': call}, '$workers': {'outcome': outcome}}


def obs(i, at, call, ts, phase='none', **kw):
    return event(dict(m='obs', at=at, id=i, phase=phase, unknownCalls=0, **kw), call, ts)


def disp(i):
    return event(dict(m='disp-req', at='start', id=i), 'd-' + i)


def request(i, status=None, number=None):
    return dict(id=i, op='commit' if number else 'read', status=status, error='' if status else 'TimeoutError', stage='headers', ms=1, number=number)


class Join(unittest.TestCase):
    def classes(self, events, ids, audit=None):
        summary, rows = join.join(dict(requests=ids), events, audit)
        return summary, {r['id']: r for r in rows}

    def test_every_class(self):
        lock = lambda call, ts, ev: event(dict(m='php-lock', event=ev), call, ts)
        events = [disp(i) for i in ('done', 'lost', 'q1', 'q2', 'conn', 'query', 'late', 'gone', 'silent')]
        events += [obs('done', 'start', 'c1', 1), obs('done', 'settle', 'c1', 5)]
        events += [obs('q1', 'start', 'c2', 1), lock('c2', 2, 'queued'), obs('q1', 'abort', 'c2', 9)]
        events += [obs('q2', 'start', 'c3', 1), lock('c3', 2, 'queued')]
        events += [obs('conn', 'start', 'c4', 1), obs('conn', 'abort', 'c4', 9, 'connect')]
        events += [obs('query', 'start', 'c5', 1), lock('c5', 2, 'queued'), lock('c5', 3, 'granted'), obs('query', 'abort', 'c5', 9, 'query')]
        events += [obs('late', 'start', 'c6', 1), obs('late', 'abort', 'c6', 9, 'query'), obs('late', 'settle', 'c6', 20)]
        events += [obs('gone', 'start', 'c7', 1), obs('gone', 'abort', 'c7', 9), lock('c7', 3, 'granted')]
        events += [obs('silent', 'start', 'c8', 1)]
        ids = [request('done', 200), request('lost'), request('q1'), request('q2'), request('conn'), request('query'),
               request('late', number=1005), request('gone'), request('silent'), request('nothing')]
        summary, rows = self.classes(events, ids, dict(receipts=[dict(intent='1005')]))
        self.assertEqual({i: r['cls'] for i, r in rows.items()},
                         {'done': 'completed', 'lost': 'never-started', 'q1': 'queue', 'q2': 'queue', 'conn': 'connect', 'query': 'query',
                          'late': 'finished-late', 'gone': 'cancelled', 'silent': 'unknown', 'nothing': 'unknown'})
        self.assertTrue(rows['late']['receipt'])
        self.assertEqual(rows['late']['phaseAtAbort'], 'query')
        # dispatcher, start and (settle or abort): done, q1, conn, query, late, gone
        self.assertEqual(summary['fullRecord'], 6)
        self.assertEqual(summary['fullRecordShare'], 0.6)
        self.assertEqual(summary['failedWithoutStart'], 2)

    def test_a_cancelled_outcome_without_an_abort_line(self):
        events = [obs('a', 'start', 'c1', 1), event({}, 'c1', 5, 'canceled')]
        events[1]['source'] = None
        _, rows = self.classes(events, [request('a')])
        self.assertEqual(rows['a']['cls'], 'cancelled')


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

    def test_a_full_page_is_split_and_never_cut(self):
        rows = [dict(timestamp=t, **{'$metadata': {'id': str(t)}}) for t in range(5000)]

        def query(body):
            f = body['timeframe']
            return [r for r in rows if f['from'] <= r['timestamp'] <= f['to']][:body['limit']]

        with tempfile.TemporaryDirectory() as d:
            report = export.export(query, 'site-a', 0, 4999, os.path.join(d, 'out'))
        self.assertEqual(report['events'], 5000)
        with self.assertRaises(RuntimeError):
            export.fetch(lambda body: [{}] * body['limit'], 'site-a', 5, 6)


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

    def test_both_scripts_log_every_request(self):
        for text in (wfp.site_toml(self.a), wfp.dispatcher_toml(self.a)):
            self.assertIn('head_sampling_rate = 1', text)
            self.assertIn('invocation_logs = true', text)
            self.assertNotIn('placement', text)
        self.assertIn('DISPATCH_PERF_LOG = "on"', wfp.dispatcher_toml(self.a))
        self.assertIn('"enable_request_signal"', wfp.site_toml(self.a))
        self.assertIn('PAGE_CACHE_TTL = "0"', wfp.site_toml(self.a))

    def test_the_readback_refuses_each_missing_setting(self):
        good = dict(enabled=True, head_sampling_rate=1, redact_query_string=True, logs=dict(enabled=True, invocation_logs=True))
        self.assertTrue(wfp.observability_ok(good))
        for bad in (None, dict(good, enabled=False), dict(good, head_sampling_rate=0.1), dict(good, redact_query_string=False),
                    dict(good, logs=dict(enabled=True, invocation_logs=False)), dict(good, logs=dict(enabled=False, invocation_logs=True))):
            self.assertFalse(wfp.observability_ok(bad), bad)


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
            self.assertEqual(sorted(check_arm.check(d, sha)['harness']), sorted(check_arm.HARNESS))
            for path, text in (('runtime/a.js', '2'), ('runtime/new.js', '1')):
                pathlib.Path(d, path).write_text(text)
                with self.assertRaisesRegex(SystemExit, path):
                    check_arm.check(d, sha)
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
