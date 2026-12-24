"""Offline tests of the trial scripts. No network. python3 -IB research/woo-trial-3828/test_trial.py"""
import copy
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
import bucket  # noqa: E402
import campaign  # noqa: E402
import stage  # noqa: E402
import stores  # noqa: E402
from reconcile_abandon import reconcile  # noqa: E402


class Done:
    def __init__(self, code=0):
        self.returncode = code

    def poll(self):
        return self.returncode

    def wait(self):
        return self.returncode


class StopRule(unittest.TestCase):
    def campaign(self, grades, codes=None, send=lambda body: None):
        with tempfile.TemporaryDirectory() as temp:
            creds, out = Path(temp) / 'creds', Path(temp) / 'out'
            creds.write_text('WOO_KEY=not-to-be-sent\n')
            started = []

            def start(case, mode, clients):
                started.append(case)
                result = grades.get(case, {'correctness': 'pass'})
                if result is not None:
                    (out / (case + '.json')).write_text(__import__('json').dumps(result))
                return Done((codes or {}).get(case, 0))

            return campaign.run(creds, out, start, poll=0, send=send), started

    def test_all_cases_in_order(self):
        stop, started = self.campaign({})
        self.assertIsNone(stop)
        self.assertEqual(started, [c[0] for c in campaign.CASES])
        self.assertEqual(started[0], 'plain1')

    def test_plain_one_failure_stops_everything(self):
        for grade in ({'correctness': 'fail'}, {'correctness': 'incomplete'}, None, {'correctness': 'pass', 'quota_stop': True}):
            stop, started = self.campaign({'plain1': grade}, {'plain1': 1})
            self.assertIsNotNone(stop)
            self.assertEqual(started, ['plain1'], grade)

    def test_speed_failure_alone_does_not_stop(self):
        stop, started = self.campaign({'plain1': {'correctness': 'pass', 'speed': 'fail'}}, {'plain1': 1})
        self.assertIsNone(stop)
        self.assertEqual(len(started), len(campaign.CASES))

    def test_later_failure_is_a_result_and_quota_stops(self):
        stop, started = self.campaign({'killb': {'correctness': 'fail'}}, {'killb': 1})
        self.assertIsNone(stop)
        self.assertEqual(len(started), len(campaign.CASES))
        stop, started = self.campaign({}, {'plain1': 75})
        self.assertEqual((stop, started), ('quota', ['plain1']))

    def test_each_finished_case_is_sent_and_a_failed_send_changes_nothing(self):
        sent = []

        def broken(body):
            sent.append(__import__('json').loads(__import__('json').dumps(body)))
            raise OSError('no network')

        stop, started = self.campaign({'killb': {'correctness': 'fail'}}, send=broken)
        self.assertIsNone(stop)
        self.assertEqual(len(started), len(campaign.CASES))
        last = sent[-1]
        self.assertEqual(last['state'], 'done')
        self.assertEqual(last['cases']['killb']['correctness'], 'fail')
        self.assertIn('finished_at', last['cases']['plain1'])
        self.assertIn('started_at', last['cases']['plain1'])
        self.assertNotIn('not-to-be-sent', str(sent))

    def test_progress_goes_through_the_curl_config_and_a_failure_is_quiet(self):
        with tempfile.TemporaryDirectory() as temp:
            source, sent, config = Path(temp) / 'progress.json', Path(temp) / 'sent', Path(temp) / 'progress.cfg'
            saved = {k: os.environ.pop(k, None) for k in ('PF_PROGRESS_FILE', 'PF_PROGRESS_CFG')}
            os.environ.update(PF_PROGRESS_FILE=str(source), PF_PROGRESS_CFG=str(config))
            try:
                config.write_text(f'url = "file://{sent}"\nupload-file = "{source}"\n')
                campaign.send_progress(dict(state='running'))
                self.assertEqual(sent.read_text(), '{"state": "running"}\n')
                config.write_text(f'url = "http://127.0.0.1:9/x"\nupload-file = "{source}"\n')
                self.assertIsNone(campaign.send_progress(dict(state='done')))
            finally:
                for key, value in saved.items():
                    os.environ.pop(key, None)
                    if value is not None:
                        os.environ[key] = value

    def test_schedule_change_is_seen(self):
        row = dict(id=7, status='pending', bytes=147)
        self.assertEqual(campaign.schedule_changes(dict(before=[row], after=[row])), [])
        self.assertEqual(campaign.schedule_changes(dict(before=[row], after=[dict(row, bytes=47)])),
                         [dict(id=7, before=147, after=47)])
        self.assertIsNone(campaign.schedule_changes(dict(before='unreadable', after=[row])))


NAME = 'pfwoo1224-plain1'
ACCOUNT = stores.ACCOUNT_PREFIX + '0' * 24
os.environ['CLOUDFLARE_ACCOUNT_ID'] = ACCOUNT
LEDGER = dict(account=ACCOUNT, workers={NAME: dict(versions=['v1'])})


class RemovalGuard(unittest.TestCase):
    def test_own_worker(self):
        stores.may_delete(LEDGER, NAME, {'v1'})

    def test_refusals(self):
        other = dict(LEDGER, account='0' * 32)
        foreign = dict(account=ACCOUNT, workers={'vivijure-studio': dict(versions=['v1'])})
        empty = dict(account=ACCOUNT, workers={NAME: dict(versions=[])})
        for ledger, name, now in ((other, NAME, {'v1'}), (foreign, 'vivijure-studio', {'v1'}),
                                  (LEDGER, 'pfwoo1224-plain10', {'v1'}), (empty, NAME, {'v1'}),
                                  (LEDGER, NAME, {'v2'}), (LEDGER, NAME, {'v1', 'v2'}), (LEDGER, NAME, None)):
            with self.assertRaises(stores.Refused):
                stores.may_delete(ledger, name, now)

    def test_another_account_is_refused_before_any_call(self):
        saved = os.environ['CLOUDFLARE_ACCOUNT_ID']
        os.environ['CLOUDFLARE_ACCOUNT_ID'] = '0' * 32
        try:
            with self.assertRaises(stores.Refused):
                stores.account()
        finally:
            os.environ['CLOUDFLARE_ACCOUNT_ID'] = saved

    def test_remove_does_not_delete_a_replaced_worker(self):
        calls = []
        saved = stores.api, stores.serving
        stores.api = lambda method, path, ok=(200,): calls.append((method, path))
        stores.serving = lambda name: {'someone-else'}
        try:
            with tempfile.TemporaryDirectory() as temp:
                state = stores.State(Path(temp) / 's', new=True)
                state.ledger['workers'] = copy.deepcopy(LEDGER['workers'])
                state.save()
                with self.assertRaises(stores.Refused):
                    stores.remove(state.dir)
        finally:
            stores.api, stores.serving = saved
        self.assertEqual(calls, [])


class Abandon(unittest.TestCase):
    def record(self, mode):
        kill = mode != 'claimed'
        events = ([dict(kind='kill')] if kill else []) + ([] if mode == 'kill-before' else [dict(kind='job')])
        return dict(mode=mode, orders=[], final=2, initial=2, initial_job=dict(id=3), restarted=True,
                    final_job=dict(id=3, attempts=1, status='failed' if kill else 'complete'),
                    effects=sum(e['kind'] == 'job' for e in events), events=events, failed_actions=int(kill))

    def test_good_and_bad(self):
        for mode in ('claimed', 'kill-before', 'kill-after'):
            good = self.record(mode)
            self.assertEqual(reconcile(good), [], mode)
            for change in (dict(orders=[{}]), dict(final=1), dict(failed_actions=9),
                           dict(final_job=dict(good['final_job'], attempts=2)),
                           dict(events=good['events'] + [dict(kind='job')])):
                self.assertNotEqual(reconcile(dict(good, **change)), [], (mode, change))
        self.assertNotEqual(reconcile({'mode': 'claimed'}), [])


class Inventory(unittest.TestCase):
    BEFORE = dict(workers={'other': '2026-12-01T00:00:00Z'}, namespaces={'n1': 'other/Thing'}, domains={})

    def check(self, after):
        saved = stores.inventory
        stores.inventory = lambda: after
        try:
            with tempfile.TemporaryDirectory() as temp:
                state = stores.State(Path(temp) / 's', new=True)
                state.ledger['before'] = self.BEFORE
                state.ledger['workers'] = copy.deepcopy(LEDGER['workers'])
                state.save()
                stores.check(state.dir)
        finally:
            stores.inventory = saved

    def test_unchanged_account_passes(self):
        self.check(copy.deepcopy(self.BEFORE))

    def test_any_change_is_refused(self):
        for change in (dict(workers={'other': '2026-12-24T00:00:00Z'}), dict(workers={}),
                       dict(workers=dict(self.BEFORE['workers'], **{NAME: 'x'})), dict(namespaces={}),
                       dict(domains={'a.example': 'present'})):
            with self.assertRaises(stores.Refused, msg=change):
                self.check(dict(self.BEFORE, **change))

    def test_difference_names_the_other_worker(self):
        lines = stores.differences(self.BEFORE, dict(self.BEFORE, workers={'other': 'later'}))
        self.assertEqual(lines, ['workers: changed other: 2026-12-01T00:00:00Z -> later'])


TEMPLATE = '''name = "pfwoo"
main = "index.js"
workers_dev = true
compatibility_flags = ["nodejs_compat", "enable_request_signal"]
run_worker_first = ["/_pf/*"]
[vars]
SITE_ORIGIN = "https://pfwoo.example.workers.dev"
SITE_NAME = "pfwoo"
HTTP_ALLOW_HOSTS = "api.wordpress.org"
[[durable_objects.bindings]]
name = "PHP_RUNTIME"
'''


class Scope(unittest.TestCase):
    OWN, OTHER = stores.ACCOUNT_PREFIX + '0' * 24, 'a' * 32

    def scope(self, answers, other=OTHER):
        saved, env = stores.read, os.environ.get('CLOUDFLARE_ACCOUNT_ID')
        os.environ['CLOUDFLARE_ACCOUNT_ID'] = self.OWN
        stores.read = lambda path: answers[0 if self.OWN in path else 1 if other in path else 2]
        try:
            stores.scope(other)
        finally:
            stores.read = saved
            if env is None:
                del os.environ['CLOUDFLARE_ACCOUNT_ID']
            else:
                os.environ['CLOUDFLARE_ACCOUNT_ID'] = env

    def test_both_refused_passes(self):
        self.scope([(200, 3), (403, 0), (200, 0)])
        self.scope([(200, 3), (401, 0), (403, 0)])

    def test_a_wide_or_dead_token_is_refused(self):
        for answers in ([(401, 0), (403, 0), (403, 0)], [(200, 3), (200, 0), (403, 0)], [(200, 3), (403, 0), (200, 1)]):
            with self.assertRaises(stores.Refused, msg=answers):
                self.scope(answers)
        with self.assertRaises(stores.Refused):
            self.scope([(200, 3), (403, 0), (403, 0)], other=self.OWN)


class Leaks(unittest.TestCase):
    KEY, ADMIN = 'k' * 64, 'p' * 48

    def leaks(self, log):
        with tempfile.TemporaryDirectory() as temp:
            state, results, tree = Path(temp) / 's', Path(temp) / 'r', Path(temp) / 'results'
            for directory in (state, results, tree):
                directory.mkdir()
            (state / 'box-creds.env').write_text(f'WOO_KEY={self.KEY}\nSINK=https://s.b.workers.dev\n')
            (state / 'plain1.ADMIN_PASSWORD').write_text(self.ADMIN)
            (tree / 'plain1.log').write_text(log)
            with tarfile.open(results / 'out_results.tgz', 'w:gz') as archive:
                archive.add(tree, 'results')
            stores.leaks(state, results)

    def test_clean_results_pass_and_an_address_is_not_a_key(self):
        self.leaks('order placed at https://s.b.workers.dev\n')

    def test_a_key_inside_the_archive_is_refused(self):
        for key in (self.KEY, self.ADMIN):
            with self.assertRaises(stores.Refused):
                self.leaks(f'x {key} y\n')

    def test_nothing_to_search_is_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaises(stores.Refused):
                stores.leaks(temp, temp)


class Bucket(unittest.TestCase):
    class Store:
        def __init__(self, stuck=()):
            self.stuck, self.deleted = stuck, []

        def delete(self, key):
            self.deleted.append(key)
            return 204

        def head(self, key):
            return 200 if key in self.stuck else 404

    def test_empty_deletes_by_name_and_reads_back(self):
        store = self.Store()
        self.assertEqual(bucket.main(['empty'], store), 0)
        self.assertIn('box/woo1224/progress.json', store.deleted)
        self.assertIn('box/woo1224/out/results.tgz', store.deleted)
        self.assertEqual(bucket.main(['empty'], self.Store(['box/woo1224/box.log'])), 1)


class Pin(unittest.TestCase):
    def test_only_the_full_commit_id_passes(self):
        lines = (HERE / 'box-job.sh').read_text().splitlines()
        a = lines.index('PIN=__TRIAL_SHA__')
        b = next(i for i in range(a, len(lines)) if 'not the pinned commit' in lines[i])
        with tempfile.TemporaryDirectory() as temp:
            def git(*args):
                return subprocess.run(['git', '-C', temp, *args], check=True, capture_output=True, text=True,
                                      env={**os.environ, 'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1'}).stdout.strip()
            git('init', '-q', '-b', 'trial')
            git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x')
            head = git('rev-parse', 'HEAD')
            script = 'set -euo pipefail\n' + '\n'.join(lines[a:b + 1]).replace('/root/pf', temp)
            for pin, passes in ((head, True), (head[:12], False), ('trial', False)):
                run = subprocess.run(['bash', '-c', script.replace('__TRIAL_SHA__', pin)], capture_output=True)
                self.assertEqual(run.returncode == 0, passes, pin)


class Staging(unittest.TestCase):
    def test_store_config(self):
        text = stores.store_config(TEMPLATE, NAME, 'https://a.b.workers.dev', 'https://s.b.workers.dev', True)
        self.assertIn('\npreview_urls = false\n', text)
        self.assertIn('\npreview_urls = false\n', stores.SINK_CONFIG)
        for line in ('run_worker_first = true', 'PAGE_CACHE_TTL = "0"', 'global_fetch_strictly_public', 'FAULT_INJECT = "sql-fail"',
                     'HTTP_ALLOW_HOSTS = "api.wordpress.org,s.b.workers.dev"', 'main = "woo-entry.js"'):
            self.assertIn(line, text)
        self.assertIn('name = "PHP_RUNTIME"', text)
        self.assertNotIn('FAULT_INJECT', stores.store_config(TEMPLATE, NAME, 'https://a.b.workers.dev',
                                                             'https://s.b.workers.dev', False))
        with self.assertRaises(stores.Refused):
            stores.store_config(TEMPLATE.replace('run_worker_first', 'x'), NAME, 'a', 'b', False)

    def test_stage_the_real_tree_once(self):
        with tempfile.TemporaryDirectory() as temp:
            for name in ('runtime/index/boot.mjs', 'runtime/index/http-op.mjs', 'runtime/build.sh',
                         'tests/live/woo-gate.mjs', 'tests/live/woo-fixture.php', 'research/woo-trial-3828/woo-entry.js'):
                target = Path(temp) / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / name, target)
            (Path(temp) / 'runtime/php').mkdir()
            stage.stage(temp)
            self.assertIn('PF_WOO_KEY', (Path(temp) / 'runtime/index/boot.mjs').read_text())
            self.assertIn('afterSinkResponse(url, res', (Path(temp) / 'runtime/index/http-op.mjs').read_text())
        with self.assertRaises(SystemExit):
            stage.patch('nothing here', 'anchor', 'new', 'x')


if __name__ == '__main__':
    unittest.main()
