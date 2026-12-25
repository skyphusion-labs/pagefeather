"""Offline tests of the trial scripts. No network. python3 -IB research/woo-trial-3828/test_trial.py"""
import contextlib
import copy
import hashlib
import io
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
import bucket  # noqa: E402
import campaign  # noqa: E402
import fetch  # noqa: E402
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
    def campaign(self, grades, codes=None, send=lambda body: None, cases=None):
        cases = ','.join(c[0] for c in campaign.CASES) if cases is None else cases
        with tempfile.TemporaryDirectory() as temp:
            creds, out = Path(temp) / 'creds', Path(temp) / 'out'
            creds.write_text(f'CASES={cases}\nWOO_KEY=not-to-be-sent\n')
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

    def test_only_the_listed_cases_run(self):
        stop, started = self.campaign({}, cases='resg,plain1,cont10')
        self.assertIsNone(stop)
        self.assertEqual(started, ['plain1', 'cont10', 'resg'])

    def test_a_bad_case_list_starts_nothing(self):
        for cases in ('', 'cont10', 'plain1,nope', 'plain1,plain1'):
            with self.assertRaises(ValueError, msg=cases):
                self.campaign({}, cases=cases)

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


NAME = 'trialx-plain1'
ACCOUNT = '1234abcd' + '0' * 24
os.environ['CLOUDFLARE_ACCOUNT_ID'] = ACCOUNT
LEDGER = dict(account=ACCOUNT, prefix='trialx-', workers={NAME: dict(versions=['v1'])})


class RemovalGuard(unittest.TestCase):
    def test_own_worker(self):
        stores.may_delete(LEDGER, NAME, {'v1'})

    def test_refusals(self):
        other = dict(LEDGER, account='0' * 32)
        foreign = dict(LEDGER, workers={'vivijure-studio': dict(versions=['v1'])})
        empty = dict(LEDGER, workers={NAME: dict(versions=[])})
        unnamed = dict(LEDGER, prefix='')
        for ledger, name, now in ((other, NAME, {'v1'}), (foreign, 'vivijure-studio', {'v1'}),
                                  (LEDGER, 'trialx-plain10', {'v1'}), (empty, NAME, {'v1'}), (unnamed, NAME, {'v1'}),
                                  (LEDGER, NAME, {'v2'}), (LEDGER, NAME, {'v1', 'v2'}), (LEDGER, NAME, None)):
            with self.assertRaises(stores.Refused):
                stores.may_delete(ledger, name, now)

    def test_another_account_is_refused_before_any_call(self):
        self.assertEqual(stores.account('1234abcd'), ACCOUNT)
        for expected in ('', '1234', 'ffffffff', ACCOUNT[:-1] + '1'):
            with self.assertRaises(stores.Refused, msg=expected):
                stores.account(expected)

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


def listing(rows, total=None, success=True):
    body = dict(success=success, result=rows)
    if total is not False:
        body['result_info'] = dict(total_count=len(rows) if total is None else total)
    return 200, body


class Scope(unittest.TestCase):
    OWN, OTHER, ZONE = ACCOUNT, 'a' * 32, 'b' * 32
    NO = (403, {})

    def answers(self, **change):
        own, zone = self.OWN, f'/zones/{self.ZONE}/'
        keys = dict(scripts=f'/accounts/{own}/workers/scripts', other=f'/accounts/{self.OTHER}/workers/scripts',
                    r2=f'/accounts/{own}/r2/buckets', accounts='/accounts?per_page=50', zones='/zones?per_page=50',
                    dns=zone + 'dns_records', routes=zone + 'workers/routes', settings=zone + 'settings',
                    rulesets=zone + 'rulesets')
        answers = {path: self.NO for path in keys.values()}
        answers[keys['scripts']] = listing([1, 2, 3], total=False)
        answers[keys['accounts']] = listing([dict(id=own)])
        answers[keys['zones']] = listing([dict(id=self.ZONE, account=dict(id=own))])
        answers.update({keys[k]: v for k, v in change.items()})
        return answers

    def scope(self, answers, other=OTHER):
        saved = stores.read
        stores.read = answers.__getitem__
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                stores.scope(other, self.OWN[:8])
        finally:
            stores.read = saved

    def test_own_zones_with_nothing_readable_pass(self):
        self.scope(self.answers())
        self.scope(self.answers(zones=listing([]), accounts=self.NO, other=(401, {})))
        self.scope(self.answers(zones=self.NO))

    def test_a_wide_or_dead_token_is_refused(self):
        for change in (dict(scripts=(401, {})), dict(scripts=listing([], success=False)), dict(other=listing([])),
                       dict(r2=listing([])), dict(r2=(500, {})),
                       dict(accounts=listing([dict(id=self.OWN), dict(id=self.OTHER)])),
                       dict(accounts=listing([dict(id=self.OTHER)])),
                       dict(zones=listing([dict(id=self.ZONE, account=dict(id=self.OTHER))])), dict(zones=(500, {})),
                       dict(dns=listing([])), dict(routes=listing([])), dict(settings=listing([])),
                       dict(rulesets=listing([])), dict(dns=(500, {}))):
            with self.assertRaises(stores.Refused, msg=change):
                self.scope(self.answers(**change))
        with self.assertRaises(stores.Refused):
            self.scope(self.answers(), other=self.OWN)

    def test_a_list_that_is_not_whole_is_refused(self):
        row = dict(id=self.ZONE, account=dict(id=self.OWN))
        for name, rows in (('zones', [row]), ('accounts', [dict(id=self.OWN)])):
            for answer in (listing(rows, total=2), listing(rows, total=False), listing(rows, success=False),
                           (200, dict(success=False, result=None))):
                with self.assertRaises(stores.Refused, msg=(name, answer)):
                    self.scope(self.answers(**{name: answer}))

    def test_a_part_of_the_workers_list_is_refused(self):
        saved = stores.api
        try:
            for body in (listing([dict(id='a')], total=2)[1], listing([], success=False)[1], dict(success=True, result=None)):
                stores.api = lambda *a, **k: (200, body)
                for call in (stores.script_names, stores.workers):
                    with self.assertRaises(stores.Refused, msg=body):
                        call()
            stores.api = lambda *a, **k: (200, dict(success=True, result=[dict(id='a')]))
            self.assertEqual(stores.script_names(), {'a'})
        finally:
            stores.api = saved


class Deploy(unittest.TestCase):
    def test_countless_page_is_visible(self):
        warning = io.StringIO()
        with contextlib.redirect_stderr(warning):
            self.assertEqual(stores.whole('/scripts', dict(success=True, result=[])), [])
        self.assertIn('/scripts: no total_count', warning.getvalue())

    def test_save_printed_version_before_serving_lookup(self):
        version = '11111111-2222-3333-4444-555555555555'
        reply = subprocess.CompletedProcess([], 0, 'Current Version ID: ' + version, '')
        with (tempfile.TemporaryDirectory() as temp, patch.object(stores, 'script_names', return_value=set()),
              patch.object(stores.subprocess, 'run', return_value=reply),
              patch.object(stores, 'serving', side_effect=stores.Refused('lost read'))):
            state = stores.State(Path(temp) / 's', new=True)
            with self.assertRaisesRegex(stores.Refused, 'lost read'):
                stores.deploy(state, Path(temp), NAME, Path(temp) / 'w.toml', {})
            self.assertEqual(stores.State(state.dir).ledger['workers'][NAME]['versions'], [version])


    def test_a_failed_deploy_records_only_its_own_version(self):
        saved = stores.script_names, stores.serving, stores.subprocess.run
        printed = dict(out='')
        stores.script_names = lambda: set()
        stores.serving = lambda name: {'someone-else'}
        stores.subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, 1, printed['out'], '')
        try:
            for number, out in enumerate(('', 'Current Version ID: ' + '1' * 8 + '-2222-3333-4444-' + '5' * 12)):
                printed['out'] = out
                with tempfile.TemporaryDirectory() as temp:
                    state = stores.State(Path(temp) / 's', new=True)
                    with self.assertRaises(stores.Refused):
                        stores.deploy(state, Path(temp), NAME, Path(temp) / 'w.toml', {})
                    self.assertEqual(len(state.ledger['workers'][NAME]['versions']), number)
        finally:
            stores.script_names, stores.serving, stores.subprocess.run = saved

    def test_a_worker_with_no_deployment_does_not_stop_the_removal(self):
        calls, saved = [], stores.api

        def api(method, path, ok=(200,)):
            calls.append(path.split('/')[3])
            return 200, dict(result=dict(deployments=[]))

        stores.api = api
        try:
            with tempfile.TemporaryDirectory() as temp:
                state = stores.State(Path(temp) / 's', new=True)
                state.ledger.update(prefix='trialx-', workers={NAME: dict(versions=['v1']), 'trialx-z': dict(versions=['v1'])})
                state.save()
                with self.assertRaises(stores.Refused):
                    stores.remove(state.dir)
        finally:
            stores.api = saved
        self.assertEqual(calls, [NAME, 'trialx-z'])


class Fetch(unittest.TestCase):
    REPO, HARNESS, BUILT = 'o/r', 'c' * 40, 'd' * 40

    def fetch(self, temp, run=(), artifacts=None, compare=(), payload=None, member='woo-runtime.tgz'):
        def zipped(content):
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, 'w') as archive:
                archive.writestr(member, content)
            return buffer.getvalue()

        packed = zipped(b'the store')
        payload = payload and zipped(payload)
        good = dict(id=5, name='woo-runtime-' + self.BUILT, expired=False,
                    digest='sha256:' + hashlib.sha256(packed).hexdigest())
        answer = dict(event='workflow_dispatch', head_branch='main', head_sha=self.HARNESS, path=fetch.WORKFLOW,
                      status='completed', conclusion='success', display_title='woo-trial ' + self.BUILT,
                      head_repository=dict(full_name=self.REPO))
        answer.update(run)

        def gh(path, out=None):
            if out:
                out.write(payload or packed)
            elif '/compare/' in path:
                return dict(status=dict(compare).get(path.split('/compare/')[1][:40], 'ahead'))
            elif '/artifacts?' in path:
                return dict(artifacts=[good] if artifacts is None else [dict(good, **a) for a in artifacts])
            else:
                return answer

        saved, fetch.gh = fetch.gh, gh
        try:
            with (contextlib.redirect_stdout(io.StringIO()),
                  patch.object(fetch.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, b'HTTP/2.0 404 Not Found', b''))):
                fetch.fetch(self.REPO, '7', self.HARNESS, self.BUILT, Path(temp) / 'out')
        finally:
            fetch.gh = saved

    def test_main_tag_requires_explicit_absence(self):
        for code, header in [(0, b'HTTP/2.0 200 OK'), (1, b'HTTP/2.0 403 Forbidden'), (1, b'')]:
            with patch.object(fetch.subprocess, 'run', return_value=subprocess.CompletedProcess([], code, header, b'')):
                with self.assertRaises(fetch.Refused):
                    fetch.require_no_main_tag(self.REPO)

    def test_a_proved_artifact_is_written(self):
        with tempfile.TemporaryDirectory() as temp:
            self.fetch(temp)
            self.assertEqual([p.name for p in (Path(temp) / 'out').iterdir()], ['woo-runtime.tgz'])
            self.assertEqual((Path(temp) / 'out/woo-runtime.tgz').read_bytes(), b'the store')

    def test_an_unproved_artifact_is_refused_and_nothing_is_left(self):
        cases = [dict(run={k: v}) for k, v in (
            ('event', 'pull_request'), ('head_branch', 'other'), ('head_sha', 'e' * 40), ('path', 'x.yml'),
            ('status', 'in_progress'), ('conclusion', 'failure'), ('display_title', 'woo-trial ' + 'e' * 40),
            ('head_repository', dict(full_name='x/y')))]
        cases += [dict(compare={self.HARNESS: 'diverged'}), dict(compare={self.BUILT: 'behind'}),
                  dict(artifacts=[]), dict(artifacts=[{}, {}]), dict(artifacts=[dict(name='woo-runtime-pr-1')]),
                  dict(artifacts=[dict(expired=True)]), dict(artifacts=[dict(digest=None)]),
                  dict(payload=b'other bytes'), dict(member='other.tgz')]
        for case in cases:
            with tempfile.TemporaryDirectory() as temp:
                with self.assertRaises(fetch.Refused, msg=case):
                    self.fetch(temp, **case)
                self.assertEqual(list((Path(temp) / 'out').glob('*')), [], case)


class Workflow(unittest.TestCase):
    """The first step of the workflow, run as written."""

    def step(self, **change):
        lines = (ROOT / '.github/workflows/woo-trial.yml').read_text().splitlines()
        start = lines.index('      - name: The ref, the commit and the prefix are allowed') + 2
        end = next(i for i in range(start, len(lines)) if lines[i].startswith('      - '))
        env = dict(os.environ, EVENT='workflow_dispatch', GITHUB_REF='refs/heads/main', TREE_COMMIT='a' * 40,
                   TRIAL_PREFIX='trialx')
        env.update(change)
        return subprocess.run(['bash', '-c', '\n'.join(lines[start:end])], env=env, capture_output=True).returncode

    def test_only_main_a_full_commit_and_a_good_prefix_pass(self):
        self.assertEqual(self.step(), 0)
        self.assertEqual(self.step(EVENT='pull_request', GITHUB_REF='refs/pull/1/merge'), 0)
        for change in (dict(GITHUB_REF='refs/heads/other'), dict(GITHUB_REF='refs/tags/main'), dict(TREE_COMMIT='abc'),
                       dict(TRIAL_PREFIX='pf'), dict(TRIAL_PREFIX='Trial-1'), dict(TRIAL_PREFIX='trialx;id')):
            self.assertNotEqual(self.step(**change), 0, change)


class Leaks(unittest.TestCase):
    KEY, ADMIN = 'k' * 64, 'p' * 48

    def leaks(self, log):
        with tempfile.TemporaryDirectory() as temp:
            state, results, tree = Path(temp) / 's', Path(temp) / 'r', Path(temp) / 'results'
            for directory in (state, results, tree):
                directory.mkdir()
            (state / 'box-creds.env').write_text(f'CASES=plain1\nWOO_KEY={self.KEY}\nSINK=https://s.b.workers.dev\n')
            (state / 'plain1.ADMIN_PASSWORD').write_text(self.ADMIN)
            (tree / 'plain1.log').write_text(log)
            with tarfile.open(results / 'out_results.tgz', 'w:gz') as archive:
                archive.add(tree, 'results')
            stores.leaks(state, results)

    def test_clean_results_pass_and_an_address_is_not_a_key(self):
        self.leaks('case plain1: order placed at https://s.b.workers.dev\n')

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
        self.assertEqual(bucket.main(['empty', 'trialx'], store), 0)
        self.assertEqual({k.split('/')[1] for k in store.deleted}, {'trialx'})
        for name in ('progress.json', 'creds.env', 'out/results.tgz'):
            self.assertIn('box/trialx/' + name, store.deleted)
        self.assertEqual(bucket.main(['empty', 'trialx'], self.Store(['box/trialx/box.log'])), 1)
        for argv in (['empty'], ['empty', '../x'], ['progress', 'trialx']):
            self.assertEqual(bucket.main(argv, store), 2, argv)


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
        self.assertIn(f'name = "{NAME}"', text)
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
                         'tests/live/woo-gate.mjs', 'tests/live/woo-fixture.php'):
                target = Path(temp) / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / name, target)
            (Path(temp) / 'runtime/php').mkdir()
            stage.stage(temp)
            self.assertTrue((Path(temp) / 'runtime/woo-entry.js').is_file())
            self.assertIn('PF_WOO_KEY', (Path(temp) / 'runtime/index/boot.mjs').read_text())
            self.assertIn('afterSinkResponse(url, res', (Path(temp) / 'runtime/index/http-op.mjs').read_text())
        with self.assertRaises(SystemExit):
            stage.patch('nothing here', 'anchor', 'new', 'x')


class Up(unittest.TestCase):
    """The case list and the prefix, from the command line to the names deployed and the box file. No network."""

    def run_main(self, *argv, **replaced):
        saved = {k: getattr(stores, k) for k in replaced}, sys.argv
        for key, value in replaced.items():
            setattr(stores, key, value)
        sys.argv = ['stores.py', *argv]
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                stores.main()
        finally:
            sys.argv = saved[1]
            for key, value in saved[0].items():
                setattr(stores, key, value)

    def up(self, temp, *extra, existing=()):
        tree = Path(temp) / 'tree'
        (tree / 'runtime').mkdir(parents=True)
        (tree / 'tests/live').mkdir(parents=True)
        (tree / 'tests/live/woo-sink.mjs').write_text('')
        (tree / 'runtime/wrangler.deploy.x.toml').write_text('compatibility_date = "2026-01-01"\n' + TEMPLATE)
        deployed, installed = [], []
        self.run_main('up', '--tree', str(tree), '--state', str(Path(temp) / 'state'), *extra,
                      deploy=lambda state, tree, name, config, values: deployed.append(name),
                      install=lambda state, tree, case, name, origin: installed.append(name),
                      api=lambda *a, **k: (200, {'result': {'subdomain': 'example'}}),
                      inventory=lambda: dict(workers=dict.fromkeys(existing, 'x'), namespaces={}, domains={}))
        return deployed, installed

    def test_names_and_cases_come_from_the_arguments(self):
        with tempfile.TemporaryDirectory() as temp:
            deployed, installed = self.up(temp, '--account', '1234abcd', '--prefix', 'trialy', '--cases', 'resg,plain1')
            self.assertEqual(deployed, ['trialy-sink', 'trialy-plain1', 'trialy-resg'])
            self.assertEqual(installed, ['trialy-plain1', 'trialy-resg'])
            box = (Path(temp) / 'state/box-creds.env').read_text().splitlines()
            self.assertEqual(box[0], 'CASES=plain1,resg')
            self.assertIn('SINK=https://trialy-sink.example.workers.dev', box)
            self.assertIn('SITE_resg=https://trialy-resg.example.workers.dev', box)

    def test_a_wrong_argument_makes_nothing(self):
        good = dict(account='1234abcd', prefix='trialy', cases='plain1')
        for change, existing in ((dict(account='ffffffff'), ()), (dict(prefix='pf'), ()), (dict(prefix='Trial-1'), ()),
                                 (dict(cases='cont10'), ()), ({}, ('trialy-old',))):
            args = [x for k, v in dict(good, **change).items() for x in ('--' + k, v)]
            with tempfile.TemporaryDirectory() as temp:
                with self.assertRaises(SystemExit, msg=change):
                    self.up(temp, *args, existing=existing)
                self.assertFalse((Path(temp) / 'state').exists(), change)

    def test_scope_and_leaks_run_their_own_function(self):
        calls = []
        stubs = dict(scope=lambda *a: calls.append('scope'), leaks=lambda *a: calls.append('leaks'),
                     check=lambda *a: calls.append('check'))
        self.run_main('scope', '--account', '1234abcd', '--other-account', 'a' * 32, **stubs)
        self.run_main('leaks', '--state', 's', '--results', 'r', **stubs)
        self.assertEqual(calls, ['scope', 'leaks'])


if __name__ == '__main__':
    unittest.main()
