"""Run offline checks with Python -IB, including the sibling driver."""
from copy import deepcopy
import importlib.util
from pathlib import Path
import secrets
import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('woo_checkout', Path(__file__).with_name('woo_checkout.py'))
woo = importlib.util.module_from_spec(spec)
spec.loader.exec_module(woo)


def job(i, name, attempt=1, status='complete', claim=0):
    return dict(attempts=1, id=i, task=name, attempt=attempt, status=status, claim=claim)


def event(kind, i, oid):
    return dict(kind=kind, intent=i, order=oid)


def sample():
    row = dict(intent=1, sku=23, order=60, quantity=1, status='processing', cod=True, lines=1)
    return dict(woo.plan('plain', 1), sku=23, final=1, restarted=True, due_at_submit=1, budget_ms=990000, failed_emails=0, canceled_emails=0, pending=0,
                expired_present=False, fresh_present=True, drafts=0, other_orders=0,
                attempts=[dict(intent=1, outcome='accepted', status=200, order=60)],
                orders=[row], inventory=[row], payment_events=[60], notification_events=[60], drain_ms=100,
                jobs=[job(2, 'cleanup'), job(3, 'retry', 1, 'failed'), job(4, 'retry', 2)],
                events=[event('payment', 1, 60), event('notification', 1, 60), event('job', 2, 2)])


class Tests(unittest.TestCase):
    def test_plan(self):
        for n in (1, 10, 50, 100):
            self.assertEqual(woo.plan('plain', n)['expected_orders'], n)
            if n > 1:
                self.assertEqual(woo.plan('contention', n)['expected_orders'], n // 2)
        for inputs in [('contention', 1), ('reserve-get', 10), ('claimed', 10), ('other', 1)]:
            self.assertRaises(ValueError, woo.plan, *inputs)

    def test_amended_budget(self):
        for due, ms in [(0, 900000), (27, 3330000), (270, 25200000), (310, 28800000), (800, 28800000)]:
            self.assertEqual(woo.limit(due), ms)
        for invalid in (-1, True, '4'):
            self.assertRaises(ValueError, woo.limit, invalid)
        for mode in woo.ABANDON:
            self.assertEqual(woo.plan(mode, 1)['intents'], [])
        run = sample()
        run['drain_ms'] = 600001
        self.assertTrue(woo.check(run, lambda _: True))
        run['drain_ms'] = 990001
        self.assertRaises(ValueError, woo.check, run, lambda _: True)

    def test_quota_stops_before_any_further_request(self):
        for code in (402, 429):
            with tempfile.TemporaryDirectory() as temp, patch.object(woo, 'STOP', woo.Event()), \
                    patch.object(woo.http.client, 'HTTPSConnection') as http:
                marker = Path(temp) / 'quota'
                with patch.dict(woo.os.environ, PF_QUOTA_STOP=str(marker)):
                    client = http.return_value
                    client.getresponse.return_value.status = code
                    req = (woo.request, 'https://store.test.workers.dev', '/', {})
                    self.assertRaises(woo.QuotaStop, *req)
                    self.assertEqual(marker.read_text().strip(), str(code))
                    self.assertRaises(woo.QuotaStop, *req)
                    woo.STOP.clear()
                    self.assertRaises(woo.QuotaStop, *req)
                    self.assertEqual(client.request.call_count, 1)
                    client.getresponse.return_value.read.assert_not_called()

    def test_existing_quota_exits_75(self):
        with tempfile.TemporaryDirectory() as temp:
            marker, cfg, result = [Path(temp) / name for name in ('quota', 'config', 'result')]
            marker.touch()
            cfg.touch(mode=0o600)
            values = {k: secrets.token_hex(32) for k in ('admin_key', 'load_key', 'woo_key')}
            cfg.write_text(json.dumps(dict(values, site='https://store.test.workers.dev',
                                           sink='https://sink.test.workers.dev')))
            code = ("import platform,runpy,http.client; platform.system=lambda:'Linux'; "
                    "http.client.HTTPSConnection.request=lambda *a,**k:exit(3); "
                    "runpy.run_path(" + repr(str(Path(woo.__file__).resolve())) + ",run_name='__main__')")
            process = subprocess.run([sys.executable, '-IB', '-c', code, '--mode', 'plain', '--clients', '1',
                                      '--run', '--config', str(cfg), '--out', str(result), '--verifier', woo.__file__],
                                     env=dict(woo.os.environ, PF_QUOTA_STOP=str(marker)), capture_output=True)
            self.assertEqual(process.returncode, 75)
            self.assertTrue(json.loads(result.read_text())['quota_stop'])

    def test_ledger_controls(self):
        run = sample()
        self.assertEqual(woo.check(run, lambda r: r['orders'][0]['order']), 60)
        for change in [dict(restarted=False), dict(budget_ms=0), dict(failed_emails=1), dict(canceled_emails=1), dict(other_orders=1),
                       dict(expired_present=True), dict(fresh_present=False), dict(pending=1),
                       dict(jobs=run['jobs'][:-1]), dict(events=run['events'][:2]),
                       dict(events=run['events'] + [run['events'][1]]), dict(attempts=[])]:
            with self.assertRaises(ValueError):
                woo.check({**run, **change}, lambda _: True)

    def test_reservation_and_retry(self):
        run = sample()
        for mode in ['reserve-get', 'reserve-post']:
            data = deepcopy(run)
            data['mode'] = mode
            remote = event(mode, 1, 59)
            data['before_retry'] = dict(events=[remote])
            data['events'].append(remote)
            data['attempts'].insert(0, woo.attempt(1, (500, {'x-write-loss': 'unknown'}, {
                'code': 'skyphusion_write_loss', 'message': sorted(woo.MESSAGES)[0]}, 9), 'end'))
            self.assertTrue(woo.check(data, lambda _: True))
            data['events'].append(event(mode, 1, 60))
            self.assertRaises(ValueError, woo.check, data, lambda _: True)

    def test_fault_grading(self):
        self.assertEqual(woo.attempt(1, (504, {'x-trial-discarded': '1'}, None, 1), 'discard')['outcome'], 'lost')
        for status, fault in [(504, 'discard'), (500, 'end'), (200, 'end')]:
            self.assertRaises(ValueError, woo.attempt, 1, (status, {}, None, 1), fault)
        for status in [403, 409, 500, 503]:
            self.assertEqual(woo.attempt(1, (status, {}, {}, 1), None)['outcome'], 'error')

    def test_abandoned(self):
        for mode in woo.ABANDON:
            run = dict(woo.plan(mode, 1), run='a' * 16)
            trial = object.__new__(woo.Trial)
            trial.run = run
            trial.read = lambda *args: {'id': 'after'}
            claimed = mode == 'claimed'
            initial = dict(job(1, 'held' if claimed else mode, status='pending', claim=4 if claimed else 0),
                           attempts=0)
            final = dict(initial, status='complete' if claimed else 'failed', attempts=1, claim=5)
            events = [] if claimed else [event('kill', 1, 1)]
            if mode != 'kill-before':
                events.append(event('job', 1, 1))
            snapshots = iter([final] if claimed else [dict(final, status='in-progress'), final])
            trial.snapshot = lambda: dict(events=events, jobs=[next(snapshots)], queue={})
            with patch.object(woo.time, 'monotonic', side_effect=[0, 1, 1801]), patch.object(woo.time, 'sleep'):
                if mode == 'kill-before':
                    self.assertRaisesRegex(ValueError, 'lost', trial.abandoned, {'jobs': [initial]}, 'before')
                    self.assertEqual(run['correctness'], 'fail')
                else:
                    trial.abandoned({'jobs': [initial]}, 'before')
                    self.assertEqual(run['correctness'], 'pass')
            self.assertEqual(run['final_job'], final)

    def test_email_output_refuses_free_text(self):
        trial = object.__new__(woo.Trial)
        trial.run = dict(email_diagnostics={})
        group = {k: values[0] for k, values in woo.EMAIL_FIELDS.items()}
        group['count'] = 1
        for change in [dict(count=True), dict(extra='forbidden'), dict(reason='free text'), dict(sqlBytes=47)]:
            trial.read = lambda *_: dict(groups=[dict(group, **change)])
            self.assertRaises(ValueError, trial.email_readback, 'after_submit')
            self.assertEqual(trial.run['email_diagnostics'], {})

    def test_flow_and_repeated_identity(self):
        for repeat in [True, False]:
            run = dict(woo.plan('plain', 1), run='a' * 16)
            cfg = {k: secrets.token_hex(32) for k in ['woo_key', 'load_key', 'admin_key']}
            trial = woo.Trial(dict(cfg, site='https://store.test.workers.dev', sink='https://sink.test.workers.dev'), run)
            fixture = sample()
            start = dict(mode='plain', run=run['run'], sku=23, stock=2, orders=[], jobs=[], queue=dict(due=0, running=0, future=3, oldest_s=0, email_wait_s=8, failed_emails=0, canceled_emails=0),
                         expired_present=True, fresh_present=True)
            state = dict(start, stock=1, orders=fixture['orders'], jobs=fixture['jobs'], expired_present=False)
            responses = iter([(404, None), (403, None), (200, []), (200, start),
                              (200, {'items': []}), (201, {'items': [{'id': 23, 'quantity': 1}]}),
                              (200, {'order_id': 60, 'payment_result': {'payment_status': 'success'}}),
                              (200, state), (200, fixture['events']), (200, {'id': 'first'}),
                              (200, {'disconnected': True}), (200, {'id': 'first' if repeat else 'next'}),
                              (200, state), (200, fixture['events']), (200, state), (200, fixture['events'])])

            if not repeat:
                run['email_diagnostics'] = {}

            def reply(*args):
                if args[1] == '/diagnostics/email':
                    group = {k: values[0] for k, values in woo.EMAIL_FIELDS.items()}
                    return 200, {}, dict(groups=[dict(group, count=1)]), 2
                status, body = next(responses)
                return status, {'Nonce': 'n', 'Cart-Token': 'c'}, body, 3

            with patch.object(woo, 'request', reply), patch.object(woo.time, 'sleep'):
                if repeat:
                    self.assertRaisesRegex(ValueError, 'restart not verified', trial.execute)
                else:
                    trial.execute()
                    self.assertTrue(woo.check(run, lambda _: True))
                    self.assertEqual(run['orders'], fixture['orders'])
                    self.assertEqual(list(run['email_diagnostics']),
                                     ['after_submit', 'before_restart', 'after_restart', 'final'])


if __name__ == '__main__':
    unittest.main()
