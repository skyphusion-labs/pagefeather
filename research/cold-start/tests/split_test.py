"""The split tool on made-up requests with a known answer. Offline."""
import importlib.util, os, unittest

spec = importlib.util.spec_from_file_location('split', os.path.join(os.path.dirname(__file__), '..', 'split.py'))
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)

COLD = dict(total=2000, outer=1900, inner=1800, cpu=1700, db=500)
WARM = dict(total=300, outer=250, inner=230, cpu=200, db=50)


def run_of(approach='b', kinds=('new',), cold=4, warm=5, purpose='result', slow=1.0, over=None, drop=0):
    rows = [dict(t='start', cell=1, approach=approach, woo=False, page='front', purpose=purpose, cold=cold, warm=warm, kinds=list(kinds), copies=['1', '2'])]
    logs = []
    for copy in '12':
        for kind, n in [(k, cold) for k in kinds] + [('warm', warm)]:
            v = dict(WARM if kind == 'warm' else dict(COLD, **(over or {})))
            f = slow if copy == '2' else 1.0
            for i in range(n):
                rid = '%s-%s-%d' % (copy, kind, i)
                rows.append(dict(t='req', id=rid, copy=copy, kind=kind, accepted=True, h={}, at=1000, totalMs=v['total'] * f, gateway={'nonce': 'n', 'seq': 1}))
                if i < drop:
                    continue
                logs += [dict(rid='g' + rid, model='stateless', line=dict(m='cold', id=rid, at='gateway')),
                         dict(rid='g' + rid, model='stateless', inv=1, cpu=9 if approach == 'b' else v['cpu'], wall=v['outer'])]
                if approach == 'b':
                    logs += [dict(rid='o' + rid, model='durableObject', line=dict(m='cold', id=rid, at='object')),
                             dict(rid='o' + rid, model='durableObject', inv=1, cpu=v['cpu'], wall=v['inner'])]
                logs.append(dict(rid=('o' if approach == 'b' else 'g') + rid, line=dict(m='perf', id=rid, dbMs=v['db'] if approach == 'a' else 0)))
    rows.append(dict(t='end', complete=True))
    return rows, logs


class Split(unittest.TestCase):
    def kind(self, *a, **k):
        out = S.split(*run_of(*a, **k))
        return out, out['copies']['1']['kinds']['new'], out['kinds']['new']

    def test_b(self):
        _, k, whole = self.kind()
        # gap 1700: network 100-50, hop 100-20, cpu 1700-200, rest 100-30
        self.assertEqual({p: k['split']['gapMs'][p] for p in S.PARTS}, dict(network=50, hop=80, db=0, pack=0, cpu=1500, rest=70))
        self.assertEqual((k['split']['explained'], k['split']['withoutNetwork'], k['split']['valid']), (0.959, 0.929, True))
        self.assertTrue(whole['pass'])

    def test_a_cpu_limit(self):
        _, k, whole = self.kind('a')
        # cold: 2000 - 100 - 500 leaves 1400 for 1700 of CPU, so the parts before the limit pass 110% of the gap
        self.assertEqual(k['split']['gapMs']['cpu'], 1200)
        self.assertEqual(k['split']['gapMs']['cpuRaw'], 1500)
        self.assertEqual((k['split']['beforeLimit'], k['split']['valid'], whole['pass']), (1.176, False, False))

    def test_same_request_id_on_both_invocations(self):
        rows, logs = run_of()
        for e in logs:
            e['rid'] = e['rid'][1:]
        self.assertTrue(S.split(rows, logs)['kinds']['new']['pass'])

    def test_cpu_in_two_invocations(self):
        rows, logs = run_of()
        for e in logs:
            if e.get('line', {}).get('m') == 'perf' and e['line']['id'] == '1-new-0':
                e['rid'] = 'other'
        out = S.split(rows, logs)
        self.assertEqual((out['copies']['1']['kinds']['new']['joined'], out['copies']['2']['kinds']['new']['joined']), (3, 4))

    def test_low_share_fails(self):
        out, k, whole = self.kind(over=dict(cpu=900))
        self.assertLess(k['split']['explained'], S.PASS)
        self.assertFalse(whole['pass'])

    def test_noise(self):
        out, _, whole = self.kind(slow=1.11)
        self.assertEqual((whole['noiseOk'], whole['pass']), (False, False))
        self.assertTrue(self.kind(slow=1.10)[2]['difference'] <= 0.1)

    def test_under_90_joined_is_no_split(self):
        out, k, whole = self.kind(drop=1)
        self.assertEqual((k['joined'], k['noSplit'], whole['pass']), (3, 'under 90% joined', False))

    def test_one_missing_invocation_does_not_join(self):
        rows, logs = run_of()
        logs = [e for e in logs if not (e['rid'] == 'o1-new-0' and e.get('inv'))]
        self.assertEqual(S.split(rows, logs)['copies']['1']['kinds']['new']['joined'], 3)

    def test_two_object_runs_do_not_join(self):
        rows, logs = run_of()
        logs.append(dict(rid='again', model='durableObject', line=dict(m='cold', id='1-new-0', at='object')))
        out = S.split(rows, logs)
        k = out['copies']['1']['kinds']['new']
        self.assertEqual((k['joined'], k['clientMs']['n'], out['kinds']['new']['pass']), (3, 3, False))
        self.assertIn('ran more than once', out['problems'][0])

    def test_a_second_run_under_the_same_request_id_fails_every_kind(self):
        rows, logs = run_of(cold=36, warm=200)
        again = next(e for e in logs if not e.get('inv') and e['line']['id'] == '1-new-0' and e['line'].get('at') == 'object')
        self.assertTrue(all(k['pass'] for k in S.split(rows, logs)['kinds'].values() if 'pass' in k))
        out = S.split(rows, logs + [dict(again, line=dict(again['line'], seq=2))])
        self.assertIn('ran more than once', out['problems'][0])
        self.assertFalse(any(k.get('pass') for k in out['kinds'].values()))

    def test_reset_behind_a_good_answer_is_counted(self):
        rows, logs = run_of()
        logs.append(dict(rid='g', line=dict(m='isolate-reset-retry', id='1-new-0', kind='memory')))
        self.assertEqual([S.split(rows, logs)['copies'][c]['reset'] for c in '12'], [1, 0])

    def test_a_trial_splits_but_never_passes(self):
        out, k, whole = self.kind(purpose='trial')
        self.assertEqual((k['joined'], whole['pass']), (4, False))
        self.assertIn('trial', out['problems'][-1])

    def test_below_wall_stays_negative_and_is_counted(self):
        _, k, _ = self.kind(over=dict(total=1850))
        self.assertEqual((k['belowWall'], k['split']['gapMs']['network']), (4, -100))

    def test_refuses(self):
        for edit in (lambda r: r.pop(), lambda r: r[-1].update(complete=False), lambda r: r[0].update(purpose='pilot'), lambda r: r[1].update(accepted=False)):
            rows, logs = run_of()
            edit(rows)
            with self.assertRaises(SystemExit):
                S.split(rows, logs)


class Pilot(unittest.TestCase):
    def rows(self, values):
        return [dict(t='start', purpose='pilot', page='front', cold=20, kinds=['new'])] + \
            [dict(t='req', kind='new', accepted=True, totalMs=v) for v in values] + [dict(t='end', complete=True)]

    def test_sizes(self):
        self.assertEqual(S.pilot(self.rows([1000 + i for i in range(20)]))['cold'], 36)
        wide = S.pilot(self.rows([500, 5000] * 10))
        self.assertEqual((wide['cold'], wide['next']), (None, 'stop and ask the maintainer'))
        self.assertEqual(S.pilot(self.rows([500, 5000] * 10)), wide)
        with self.assertRaises(SystemExit):
            S.pilot(self.rows([1] * 19))


class Logs(unittest.TestCase):
    def test_only_whitelisted_fields(self):
        inv = {'timestamp': 5, '$metadata': {'type': 'cf-worker-event', 'requestId': 'r', 'url': 'SECRET'},
               '$workers': {'executionModel': 'stateless', 'cpuTimeMs': 3, 'wallTimeMs': 4, 'outcome': 'ok', 'event': {'request': {'headers': {'cookie': 'SECRET'}}}}}
        line = {'timestamp': 5, '$metadata': {'type': 'cf-worker', 'requestId': 'r'}, '$workers': {'executionModel': 'stateless'},
                'source': '{"m":"perf","id":"i","dbMs":7,"path":"SECRET","mem":{"a":"SECRET"}}'}
        other = dict(line, source='{"m":"req","path":"SECRET"}')
        got, asked = [], []
        fetch = lambda q, name, lo, hi: asked.append((name, lo, hi)) or [inv, line, line, other, dict(line, source='SECRET')]
        self.assertEqual(S.export(fetch, None, ['cold-1'], [dict(t='start', at=100000), dict(t='end', at=200000)], got.append), 2)
        self.assertEqual(asked, [('cold-1', 40000, 260000)])
        self.assertNotIn('SECRET', repr(got))
        self.assertEqual((got[0]['cpu'], got[0]['wall'], got[1]['line']), (3, 4, dict(m='perf', id='i', dbMs=7)))


if __name__ == '__main__':
    unittest.main()
