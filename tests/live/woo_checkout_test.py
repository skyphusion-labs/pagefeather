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
verifier_spec = importlib.util.spec_from_file_location(
    'reconcile', Path(__file__).parents[2] / 'research/checkout-reconcile/reconcile.py')
verifier = importlib.util.module_from_spec(verifier_spec)
verifier_spec.loader.exec_module(verifier)


def job(i, name, attempt=1, status='complete', claim=0):
    return dict(attempts=1, id=i, task=name, attempt=attempt, status=status, claim=claim)


def event(kind, i, oid):
    return dict(kind=kind, intent=i, order=oid)


def sample():
    row = dict(intent=1, sku=23, order=60, quantity=1, status='processing', cod=True, lines=1)
    return dict(woo.plan('plain', 1), sku=23, final=1, restarted=True, due_at_submit=1, budget_ms=990000, failed_actions=1, failed_emails=0, canceled_emails=0, pending=0,
                expired_present=False, fresh_present=True, drafts=0, other_orders=0,
                attempts=[dict(intent=1, outcome='accepted', status=200, order=60)],
                orders=[row], inventory=[row], payment_events=[60], notification_events=[60], drain_ms=100,
                observed_ms=5100, samples=[dict(ms=100), dict(ms=5100)],
                jobs=[job(2, 'cleanup'), job(3, 'retry', 1, 'failed'), job(4, 'retry', 2)],
                events=[event('payment', 1, 60), event('notification', 1, 60), event('job', 2, 2)])


class Tests(unittest.TestCase):
    def test_interim_samples_are_visible_before_the_next_poll(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'result.json'
            trial = object.__new__(woo.Trial)
            trial.run = {'samples': []}
            with woo.sample_log(path) as trial.progress:
                for ms in (0, 5000):
                    trial.record_sample(dict(ms=ms))
                    log = Path(str(path) + '.samples.jsonl')
                    self.assertEqual([json.loads(line) for line in log.read_text().splitlines()],
                                     trial.run['samples'])
                    self.assertEqual(log.stat().st_mode & 0o077, 0)
            with self.assertRaises(FileExistsError):
                woo.sample_log(path)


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
        run.update(drain_ms=600001, observed_ms=605001, samples=[dict(ms=600001), dict(ms=605001)])
        self.assertTrue(woo.check(run, lambda _: True))
        run.update(drain_ms=990001, observed_ms=995001, samples=[dict(ms=990001), dict(ms=995001)])
        self.assertRaises(ValueError, woo.check, run, lambda _: True)

    def test_check_requires_both_observations_within_budget(self):
        run = sample()
        for observed in (989999, 990000, 990001):
            with self.subTest(observed=observed):
                run.update(observed_ms=observed, samples=[dict(ms=100), dict(ms=observed)])
                if observed <= 990000:
                    self.assertTrue(woo.check(run, lambda _: True))
                else:
                    self.assertRaises(ValueError, woo.check, run, self.fail)
        for change in (dict(observed_ms=None), dict(observed_ms=True), dict(observed_ms=99),
                       dict(observed_ms=5099, samples=[dict(ms=100), dict(ms=5099)]),
                       dict(drain_ms=-1), dict(samples=[dict(ms=5100)]),
                       dict(samples=[dict(ms=100), dict(ms=990001)])):
            with self.subTest(change=change):
                self.assertRaises(ValueError, woo.check, {**sample(), **change}, self.fail)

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
            for key in values.values():
                self.assertNotIn(key, result.read_text())

    def test_ledger_controls(self):
        run = sample()
        self.assertEqual(woo.check(run, lambda r: r['orders'][0]['order']), 60)
        for change in [dict(restarted=False), dict(budget_ms=0), dict(failed_emails=1), dict(canceled_emails=1), dict(other_orders=1),
                       dict(expired_present=True), dict(fresh_present=False), dict(pending=1),
                       dict(jobs=run['jobs'][:-1]), dict(events=run['events'][:2]),
                       dict(events=run['events'] + [run['events'][1]]), dict(attempts=[])]:
            with self.assertRaises(ValueError):
                woo.check({**run, **change}, lambda _: True)

    def test_committed_verifier_reads_the_driver_record(self):
        self.assertEqual(woo.check(sample(), verifier.reconcile),
                         dict(orders=1, units=1, lost_with_order=0, lost_without_order=0))
        self.assertRaisesRegex(ValueError, 'stock mismatch', woo.check, {**sample(), 'final': 0}, verifier.reconcile)

    def test_every_job_ran_once_and_only_the_planned_failure(self):
        for index in range(3):
            run = sample()
            run['jobs'][index]['attempts'] = 2
            self.assertRaisesRegex(ValueError, 'exactly once', woo.check, run, self.fail)
        for failed in (0, 2):
            self.assertRaisesRegex(ValueError, 'failed action', woo.check,
                                   {**sample(), 'failed_actions': failed}, self.fail)

    def test_failed_reservation_run_keeps_events_before_and_after_retry(self):
        first, second = event('reserve-get', 1, 59), event('reserve-get', 1, 60)
        data = dict(sample(), mode='reserve-get', before_retry=dict(events=[first]))
        data['events'] = data['events'] + [first, second]
        with tempfile.TemporaryDirectory() as temp:
            cfg, result = Path(temp) / 'config', Path(temp) / 'result'
            cfg.touch(mode=0o600)
            cfg.write_text(json.dumps(dict({k: secrets.token_hex(32) for k in ('admin_key', 'load_key', 'woo_key')},
                                           site='https://store.test.workers.dev', sink='https://sink.test.workers.dev')))
            argv = ['woo', '--mode', 'reserve-get', '--clients', '1', '--run', '--config', str(cfg),
                    '--out', str(result), '--verifier', woo.__file__]
            with patch.object(woo.platform, 'system', return_value='Linux'), patch.object(woo.sys, 'argv', argv), \
                    patch.object(woo.Trial, 'execute', lambda trial: trial.run.update(data, correctness='fail')):
                self.assertRaisesRegex(ValueError, 'external effect', woo.main)
            record = json.loads(result.read_text())
        self.assertFalse(record['verdict'])
        self.assertEqual(record['before_retry']['events'], [first])
        self.assertEqual(record['events'], data['events'])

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
            def observe(**change):
                snapshots = iter([final] if claimed else [dict(final, status='in-progress'), final])
                trial.snapshot = lambda: dict(dict(events=events, orders=[], stock=run['initial'],
                                                   queue=dict(failed_actions=0 if claimed else 1, canceled_actions={})),
                                              jobs=[next(snapshots)], **change)
            observe()
            with patch.object(woo.time, 'monotonic', side_effect=[0, 1, 1801]), patch.object(woo.time, 'sleep'):
                if mode == 'kill-before':
                    self.assertRaisesRegex(ValueError, 'lost', trial.abandoned, {'jobs': [initial]}, 'before')
                    self.assertEqual(run['correctness'], 'fail')
                else:
                    trial.abandoned({'jobs': [initial]}, 'before')
                    self.assertEqual(run['correctness'], 'pass')
            self.assertEqual(run['final_job'], final)
            for change in (dict(orders=[dict(order=1)]), dict(stock=run['initial'] - 1),
                           dict(events=events + [event('payment', 1, 1)]), dict(events=events + [event('job', 2, 1)]),
                           dict(queue=dict(failed_actions=0 if not claimed else 1, canceled_actions={})),
                           dict(queue=dict(failed_actions=2, canceled_actions={}))):
                run.pop('correctness', None)
                observe(**change)
                with self.subTest(mode=mode, change=change), patch.object(woo.time, 'monotonic', side_effect=[0, 1, 1801]), \
                        patch.object(woo.time, 'sleep'):
                    self.assertRaisesRegex(ValueError, 'unexpected order', trial.abandoned, {'jobs': [initial]}, 'before')
                    self.assertEqual(run['correctness'], 'fail')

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
        # Clock starts at the last submission. The fixture has zero due
        # actions, so its correctness budget is exactly 900 seconds.
        base = dict(order=61, sku=23, status='processing', quantity=1, lines=1, intent=0, cod=True)
        none = dict(base, sku=0, quantity=0, lines=0)
        strays = [none, dict(none, status='checkout-draft'), dict(base, sku=24),
                  dict(base, sku=24, status='checkout-draft'), dict(base, status='trash'),
                  dict(base, status='checkout-draft', lines=2), dict(base, status='checkout-draft', quantity=2)]
        draft = dict(base, order=62, status='checkout-draft')
        for repeat, first, second, stray in [(True, 0, 5, None), (False, 600, 605, None), (False, 601, 606, None),
                                             (False, 894, 899.999, None), (False, 895, 900, None),
                                             (False, 600, 900.001, None)] + [(False, 0, 5, row) for row in strays]:
            run = dict(woo.plan('plain', 1), run='a' * 16)
            cfg = {k: secrets.token_hex(32) for k in ['woo_key', 'load_key', 'admin_key']}
            trial = woo.Trial(dict(cfg, site='https://store.test.workers.dev', sink='https://sink.test.workers.dev'), run)
            fixture = sample()
            start = dict(mode='plain', run=run['run'], sku=23, stock=2, orders=[], jobs=[], queue=dict(due=0, running=0, future=3, oldest_s=0, email_wait_s=8, failed_emails=0, canceled_emails=0, failed_actions=0, canceled_actions={}),
                         expired_present=True, fresh_present=True)
            state = dict(start, stock=1, orders=fixture['orders'] + [draft] + ([stray] if stray else []), jobs=fixture['jobs'],
                         expired_present=False, queue=dict(start['queue'], failed_actions=1, canceled_actions={'some_hook': 2}))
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

            with self.subTest(first=first, second=second), patch.object(woo, 'request', reply), patch.object(woo, 'time') as clock:
                clock.monotonic.side_effect = [0, 0, first, second]
                if repeat:
                    self.assertRaisesRegex(ValueError, 'restart not verified', trial.execute)
                else:
                    trial.execute()
                    for key in cfg.values():
                        self.assertNotIn(key, json.dumps(run))
                    clock.sleep.assert_called_once_with(5)
                    self.assertEqual(run['drain_ms'], round(1000 * first))
                    self.assertEqual(run['observed_ms'], round(1000 * second))
                    self.assertEqual(run['speed'], 'pass' if first <= 600 else 'fail')
                    if second > 900:
                        self.assertEqual(run['correctness'], 'incomplete')
                        self.assertRaises(ValueError, woo.check, run, self.fail)
                        continue
                    self.assertNotEqual(run['correctness'], 'incomplete')
                    self.assertEqual(run['drafts'], 1)
                    self.assertEqual(run['canceled_actions'], {'some_hook': 2})
                    if stray:
                        self.assertEqual(run['other_orders'], 1)
                        self.assertRaisesRegex(ValueError, 'unreconciled', woo.check, run, self.fail)
                        continue
                    self.assertTrue(woo.check(run, lambda _: True))
                    self.assertEqual(run['orders'], fixture['orders'])
                    self.assertEqual(list(run['email_diagnostics']),
                                     ['after_submit', 'before_restart', 'after_restart', 'final'])

    def test_start_refused_with_hook_names(self):
        def run_main(hooks):
            with tempfile.TemporaryDirectory() as temp:
                cfg, result = Path(temp) / 'config', Path(temp) / 'result'
                cfg.touch(mode=0o600)
                cfg.write_text(json.dumps(dict({k: secrets.token_hex(32) for k in ('admin_key', 'load_key', 'woo_key')},
                                               site='https://store.test.workers.dev', sink='https://sink.test.workers.dev')))
                argv = ['woo', '--mode', 'plain', '--clients', '1', '--run', '--config', str(cfg),
                        '--out', str(result), '--verifier', woo.__file__]
                refusal = dict(code='failed_actions', message='never copied', data=dict(status=409, hooks=hooks))
                replies = iter([(404, None), (403, None), (200, []), (409, refusal)])

                def reply(*args):
                    status, body = next(replies)
                    return status, {}, body, 1

                with patch.object(woo.platform, 'system', return_value='Linux'), patch.object(woo.sys, 'argv', argv), \
                        patch.object(woo, 'request', reply):
                    try:
                        woo.main()
                    except Exception as exc:
                        return exc, json.loads(result.read_text())

        exc, record = run_main(['other_hook', 'second_hook'])
        self.assertIs(type(exc), woo.Refused)
        self.assertEqual(str(exc), 'the store already has failed actions: other_hook, second_hook')
        self.assertEqual(record['refused_hooks'], ['other_hook', 'second_hook'])
        self.assertFalse(record['verdict'])
        for hooks in ([], ['free text'], 'other_hook'):
            exc, record = run_main(hooks)
            self.assertIs(type(exc), ValueError)
            self.assertNotIn('refused_hooks', record)


if __name__ == '__main__':
    unittest.main()
