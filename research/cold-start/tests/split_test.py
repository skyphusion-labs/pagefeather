"""The split tool on made-up requests with a known answer. Offline."""
import importlib.util, os, unittest

spec = importlib.util.spec_from_file_location('split', os.path.join(os.path.dirname(__file__), '..', 'split.py'))
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)

COLD = dict(total=2000, outer=1900, inner=1800, cpu=1700, db=500)
WARM = dict(total=300, outer=250, inner=230, cpu=200, db=50)


def run_of(approach='b', kinds=('new',), cold=4, warm=5, purpose='result', slow=1.0, over=None, drop=0, sitting=0, page='front'):
    who = lambda c: dict(gateway={'nonce': 'n', 'seq': 1}, object={'obj': 'o' + c, 'build': 'b'}) if approach == 'b' else dict(gateway={'nonce': 'n', 'seq': 1, 'build': 'b'}, object=None)
    rows = [dict(t='start', cell=1, approach=approach, woo=False, page=page, same={'1': 'd1', '2': 'd2'}, purpose=purpose, cold=cold, warm=warm, kinds=list(kinds), copies=['2', '1'] if sitting else ['1', '2'],
                 settings={'x': 1}, run='r%d' % sitting, at=sitting * S.APART_MS)]
    logs = []
    for copy in '12':
        for kind, n in [(k, cold) for k in kinds] + [('warm', warm)]:
            v = dict(WARM if kind == 'warm' else dict(COLD, **(over or {})))
            f = slow if copy == '2' else 1.0
            for i in range(n):
                rid = '%s-%s-%d' % (copy, kind, i)
                rows.append(dict(t='req', id=rid, copy=copy, kind=kind, accepted=True, h={}, at=1000, totalMs=v['total'] * f, **who(copy)))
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


def both(**k):
    """Two sittings. `slow` is how much slower copy 2 is, and `later` how much slower both are in the second sitting."""
    later = k.pop('later', 1.0)
    runs = [run_of(sitting=i, **k) for i in (0, 1)]
    for r in runs[1][0]:
        if r['t'] == 'req':
            r['totalMs'] *= later
    return runs


class Split(unittest.TestCase):
    def setUp(self):  # small made-up runs; test_a_result_has_the_planned_size uses the real limit
        real, S.MIN = S.MIN, {'cold': 4, 'warm': 5}
        self.addCleanup(setattr, S, 'MIN', real)
        self.real = real

    def kind(self, approach='b', **k):
        out = S.split(both(approach=approach, **k) if k.get('purpose') != 'trial' else [run_of(approach, **k)])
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
        (rows, logs), other = both()
        for e in logs:
            e['rid'] = e['rid'][1:]
        self.assertTrue(S.split([(rows, logs), other])['kinds']['new']['pass'])

    def test_cpu_in_two_invocations(self):
        (rows, logs), other = both()
        for e in logs:
            if e.get('line', {}).get('m') == 'perf' and e['line']['id'] == '1-new-0':
                e['rid'] = 'other'
        out = S.split([(rows, logs), other])
        self.assertEqual((out['copies']['1']['kinds']['new']['joined'], out['copies']['2']['kinds']['new']['joined']), (7, 8))

    def test_low_share_fails(self):
        out, k, whole = self.kind(over=dict(cpu=900))
        self.assertLess(k['split']['explained'], S.PASS)
        self.assertFalse(whole['pass'])

    def test_a_copy_is_compared_with_itself(self):
        out, k, whole = self.kind(slow=1.6)
        self.assertEqual((whole['copiesApart'], k['difference'], k['noiseOk'], whole['pass']), (0.6, 0, True, True))
        out, k, whole = self.kind(later=1.11)
        self.assertEqual((k['noiseOk'], whole['pass']), (False, False))
        self.assertIn('two sittings differ by 11.0%', out['problems'][0])
        self.assertTrue(self.kind(later=1.09)[1]['noiseOk'])

    def test_warm_noise_fails_the_cold_kind(self):
        runs = both()
        for r in runs[1][0]:
            if r['t'] == 'req' and r['kind'] == 'warm' and r['copy'] == '2':
                r['totalMs'] *= 1.2
        out = S.split(runs)
        self.assertEqual((out['copies']['1']['kinds']['warm']['noiseOk'], out['copies']['2']['kinds']['warm']['noiseOk'], out['kinds']['new']['pass']), (True, False, False))
        self.assertFalse(out['pageNoiseOk'])
        self.assertIn('do the whole page again one time', out['problems'][-1])

    def test_refuses_what_is_not_two_sittings_of_the_same_copies(self):
        def start(**k):
            return lambda runs: runs[1][0][0].update(k)

        def other(**k):
            return lambda runs: runs[1][0][1]['object'].update(k)
        for why, edit in ((r'is 2 sitting\(s\), not 1', lambda runs: runs.pop()), ('reverse order', start(copies=['1', '2'])), ('4 hours', start(at=S.APART_MS - 1)), ('same run is given two times', start(run='r0')), ('wrong order', start(at=-S.APART_MS)),
                          ('settings', start(settings={'x': 2})), ('differ in same', start(same={'1': 'd1', '2': 'new'})), ('differ in page', start(page='edit')), ('differ in cell', start(cell=2)), ('warm', start(warm=6)), ('same objects', other(obj='new')), ('same objects', other(build='new'))):
            runs = both()
            edit(runs)
            with self.assertRaisesRegex(SystemExit, why):
                S.split(runs)
        with self.assertRaisesRegex(SystemExit, 'not 2'):
            S.split(both(purpose='trial'))
        one = both()[0]
        with self.assertRaisesRegex(SystemExit, 'same run is given two times'):
            S.split([one, one])
        with self.assertRaisesRegex(SystemExit, 'wrong order'):
            S.split(both()[::-1])

    def test_noise_in_one_kind_voids_the_whole_page(self):
        for noisy in ('1', '2'):
            runs = both(kinds=('new', 'quiet'))
            for r in runs[1][0]:
                if r['t'] == 'req' and r['kind'] == 'new' and r['copy'] == noisy:
                    r['totalMs'] *= 1.2
            out = S.split(runs)
            k = out['copies'][noisy]['kinds']
            self.assertEqual((k['new']['noiseOk'], k['quiet']['noiseOk'], k['warm']['noiseOk']), (False, True, True))
            self.assertEqual((out['kinds']['new']['pass'], out['kinds']['quiet']['pass'], out['pageNoiseOk'], out['pass']), (False, False, False, False))
            self.assertIn('do the whole page again one time', out['problems'][-1])
        out = S.split(both(kinds=('new', 'quiet')))
        self.assertEqual((out['kinds']['new']['pass'], out['kinds']['quiet']['pass'], out['pageNoiseOk'], out['pass'], out['problems']), (True, True, True, True, []))

    def test_a_low_share_in_one_kind_leaves_the_other(self):
        runs = both(kinds=('new', 'quiet'))
        for _, logs in runs:
            for e in logs:
                if e.get('inv') and e['model'] == 'durableObject' and '-new-' in e['rid']:
                    e['cpu'] = 900
        out = S.split(runs)
        self.assertEqual((out['kinds']['new']['pass'], out['kinds']['quiet']['pass'], out['pageNoiseOk'], out['pass']), (False, True, True, False))

    def test_the_start_only_page_can_be_over_the_noise_limit(self):
        out = S.split(both(page='start', warm=0, later=1.11))
        self.assertFalse(out['pageNoiseOk'])
        self.assertNotIn('pass', out['kinds']['new'])
        self.assertNotIn('pass', out)

    def test_approach_a_names_its_site_and_build(self):
        self.assertEqual(S.split(both(approach='a', over=dict(cpu=1200)))['problems'], [])
        for why, edit in (('no digest', lambda rows: rows[0].pop('same')), ('name its build', lambda rows: [r['gateway'].pop('build') for r in rows if r['t'] == 'req'])):
            runs = both(approach='a')
            for rows, _ in runs:
                edit(rows)
            with self.assertRaisesRegex(SystemExit, why):
                S.split(runs)
        runs = both(approach='a')
        runs[1][0][1]['gateway']['build'] = 'new'
        with self.assertRaisesRegex(SystemExit, 'same objects and build'):
            S.split(runs)

    def test_both_copies_have_one_clean_build(self):
        for copies, build in (('2', 'other'), ('12', 'b-dirty')):
            runs = both()
            for rows, _ in runs:
                for r in rows:
                    if r['t'] == 'req' and r['copy'] in copies:
                        r['object']['build'] = build
            with self.assertRaisesRegex(SystemExit, 'one clean build'):
                S.split(runs)

    def test_a_result_has_the_planned_size(self):
        S.MIN = self.real
        for cold, warm in ((17, 100), (18, 99)):
            with self.assertRaisesRegex(SystemExit, 'at least 18 cold samples of each kind and 100 warm'):
                S.split(both(cold=cold, warm=warm))
        self.assertTrue(S.split(both(cold=18, warm=100))['kinds']['new']['pass'])

    def test_the_start_only_page_has_times_and_no_pass(self):
        out = S.split(both(page='start', warm=0))
        k = out['copies']['1']['kinds']
        self.assertEqual((list(k), k['new']['sittingMs'], k['new']['noiseOk']), (['new'], [2000, 2000], True))
        self.assertNotIn('pass', out['kinds']['new'])

    def test_under_90_joined_is_no_split(self):
        out, k, whole = self.kind(drop=1)
        self.assertEqual((k['joined'], k['noSplit'], whole['pass']), (6, 'under 90% joined', False))

    def test_each_sitting_must_join_90(self):
        for lost, ok in ((2, True), (3, False)):  # 18 and 17 of 20 in one sitting, all of them in the other
            (rows, logs), other = both(cold=20)
            gone = ['1-new-%d' % i for i in range(lost)]
            out = S.split([(rows, [e for e in logs if e['rid'][1:] not in gone]), other])
            k = out['copies']['1']['kinds']['new']
            self.assertEqual((k['joinedPerSitting'], 'split' in k, out['pass']), ([20 - lost, 20], ok, ok))
        self.assertIn('under 90% joined in a sitting (17 of 20)', out['problems'][0])
        self.assertIn('too few samples joined, so no kind of it passes: do the whole page again one time', out['problems'][-1])

    def test_too_few_joined_in_one_kind_voids_the_whole_page(self):
        runs = both(kinds=('new', 'quiet'))
        runs[1] = (runs[1][0], [e for e in runs[1][1] if e['rid'][1:] != '2-new-0'])
        out = S.split(runs)
        self.assertIn('split', out['copies']['2']['kinds']['quiet'])
        self.assertEqual((out['kinds']['new']['pass'], out['kinds']['quiet']['pass'], out['pageNoiseOk']), (False, False, True))

    def test_a_sample_that_ran_twice_or_a_split_that_is_not_valid_voids_the_page(self):
        twice = both(kinds=('new', 'quiet'))
        twice[0][1].append(dict(rid='again', model='durableObject', line=dict(m='cold', id='1-new-0', at='object')))
        broken = both(approach='a', kinds=('new', 'quiet'), over=dict(cpu=1200))
        for _, logs in broken:
            for e in logs:
                if e.get('inv') and '1-new-' in e['rid']:
                    e['cpu'] = 1700
        for runs, why in ((twice, 'ran twice'), (broken, 'not valid')):
            out = S.split(runs)
            self.assertEqual((out['kinds']['new']['pass'], out['kinds']['quiet']['pass'], out['pageNoiseOk']), (False, False, True))
            self.assertIn(why + ', so no kind of it passes: do the whole page again one time', out['problems'][-1])

    def test_one_missing_invocation_does_not_join(self):
        (rows, logs), other = both()
        logs = [e for e in logs if not (e['rid'] == 'o1-new-0' and e.get('inv'))]
        self.assertEqual(S.split([(rows, logs), other])['copies']['1']['kinds']['new']['joined'], 7)

    def test_two_object_runs_do_not_join(self):
        (rows, logs), other = both()
        logs.append(dict(rid='again', model='durableObject', line=dict(m='cold', id='1-new-0', at='object')))
        out = S.split([(rows, logs), other])
        k = out['copies']['1']['kinds']['new']
        self.assertEqual((k['joined'], k['clientMs']['n'], out['kinds']['new']['pass']), (7, 7, False))
        self.assertIn('ran more than once', out['problems'][0])

    def test_a_second_run_under_the_same_request_id_fails_every_kind(self):
        (rows, logs), other = both(cold=36, warm=200)
        again = next(e for e in logs if not e.get('inv') and e['line']['id'] == '1-new-0' and e['line'].get('at') == 'object')
        self.assertTrue(all(k['pass'] for k in S.split([(rows, logs), other])['kinds'].values() if 'pass' in k))
        out = S.split([(rows, logs + [dict(again, line=dict(again['line'], seq=2))]), other])
        self.assertIn('ran more than once', out['problems'][0])
        self.assertFalse(any(k.get('pass') for k in out['kinds'].values()))

    def test_reset_behind_a_good_answer_is_counted(self):
        (rows, logs), other = both()
        logs.append(dict(rid='g', line=dict(m='isolate-reset-retry', id='1-new-0', kind='memory')))
        self.assertEqual([S.split([(rows, logs), other])['copies'][c]['reset'] for c in '12'], [1, 0])

    def test_a_trial_splits_but_never_passes(self):
        out, k, whole = self.kind(purpose='trial')
        self.assertEqual((k['joined'], whole['pass'], out['pass'], 'pageNoiseOk' in out), (4, False, False, False))
        self.assertIn('trial', out['problems'][-1])

    def test_below_wall_stays_negative_and_is_counted(self):
        _, k, _ = self.kind(over=dict(total=1850))
        self.assertEqual((k['belowWall'], k['split']['gapMs']['network']), (8, -100))

    def test_refuses(self):
        for edit in (lambda r: r.pop(), lambda r: r[-1].update(complete=False), lambda r: r[0].update(purpose='pilot'), lambda r: r[1].update(accepted=False)):
            (rows, logs), other = both()
            edit(rows)
            with self.assertRaises(SystemExit):
                S.split([(rows, logs), other])


class Pilot(unittest.TestCase):
    def runs(self, cold, warm=(300, 301), later=1.0):
        out = [run_of(purpose='pilot', cold=10, warm=200, sitting=i) for i in (0, 1)]
        for (rows, _), f in zip(out, (1.0, later)):
            for r in rows[1:-1]:
                v = warm if r['kind'] == 'warm' else cold[r['copy']] if isinstance(cold, dict) else cold
                r['totalMs'] = v[int(r['id'].split('-')[2]) % len(v)] * f
        return out

    def test_sizes(self):
        ok = S.pilot(self.runs([1000 + i for i in range(10)]))
        self.assertEqual([list(ok['kinds'][k]['over']) for k in ('1 new', '1 warm')], [[18, 36, 54], [100, 200, 400]])
        self.assertEqual((ok['coldPerSitting'], ok['warmPerSitting'], ok['why']), (18, 100, []))
        wide = S.pilot(self.runs([500, 5000]))
        self.assertEqual((wide['coldPerSitting'], wide['next']), (None, 'stop and ask the maintainer'))
        self.assertEqual(S.pilot(self.runs([500, 5000])), wide)

    def test_a_copy_that_changed_stops_it(self):
        out = S.pilot(self.runs([1000 + i for i in range(10)], later=1.2))
        self.assertEqual((out['coldPerSitting'], len(out['why'])), (None, 4))

    def test_the_copy_that_needs_the_most_decides(self):
        spread = [1000 * (1 + 0.15 * (i - 4.5) / 4.5) for i in range(10)]
        out = S.pilot(self.runs({'1': [1000 + i for i in range(10)], '2': spread}))
        one, two = out['kinds']['1 new'], out['kinds']['2 new']
        self.assertEqual((one['size'], two['size'], out['coldPerSitting']), (18, 36, 36))
        self.assertTrue(two['over'][18] > 0.05 >= two['over'][36], two['over'])

    def test_refuses_what_is_not_two_sittings(self):
        for why, edit in (('reverse order', dict(copies=['1', '2'])), ('4 hours', dict(at=1)), ('same', dict(same={'1': 'd1', '2': 'x'}))):
            runs = self.runs([1000])
            runs[1][0][0].update(edit)
            with self.assertRaisesRegex(SystemExit, why):
                S.pilot(runs)

    def test_a_sample_that_ran_twice_is_left_out_and_stops_it(self):
        runs = self.runs([1000] * 5 + [1020] * 5)  # the median of all ten is 1010, and of the nine that ran once 1000
        runs[1][1].append(dict(rid='again', model='durableObject', line=dict(m='cold', id='2-new-9', at='object')))
        out = S.pilot(runs)
        self.assertEqual((out['why'], out['coldPerSitting'], out['next']), (['copy 2, new: 1 samples ran more than once, so they are left out'], None, 'do the pilot again one time, and stop if this was that time'))
        self.assertEqual((out['kinds']['2 new']['sittingMs'], out['kinds']['1 new']['sittingMs']), ([1010, 1000], [1010, 1010]))

    def test_a_copy_that_changed_is_an_answer_also_with_a_broken_log(self):
        runs = self.runs([1000 + i for i in range(10)], later=1.2)
        runs[1] = (runs[1][0], [])
        out = S.pilot(runs)
        self.assertEqual((out['coldPerSitting'], out['next']), (None, 'stop and ask the maintainer'))

    def test_a_log_with_too_few_samples_stops_it(self):
        for lost, why in ((1, []), (2, ['copy 1, new: under 90% joined in a sitting (8 of 10)'])):
            runs = self.runs([1000 + i for i in range(10)])
            gone = ['1-new-%d' % i for i in range(lost)]
            runs[1] = (runs[1][0], [e for e in runs[1][1] if e['rid'][1:] not in gone])
            self.assertEqual(S.pilot(runs)['why'], why)

    def test_refuses_other_sizes(self):
        runs = self.runs([1000])
        runs[1][0].pop(1)
        with self.assertRaises(SystemExit):
            S.pilot(runs)
        runs = self.runs([1000])
        for edit in (dict(cold=9), dict(warm=100), dict(page='edit'), dict(cell=3)):
            runs = self.runs([1000])
            for rows, _ in runs:
                rows[0].update(edit)
            with self.assertRaisesRegex(SystemExit, 'a pilot is 10 cold'):
                S.pilot(runs)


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
