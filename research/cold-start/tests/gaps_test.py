"""The 2a judge on made-up runs with a known answer. Offline."""
import contextlib, copy, importlib.util, io, json, os, tempfile, unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('gaps', os.path.join(os.path.dirname(__file__), '..', 'gaps.py'))
G = importlib.util.module_from_spec(spec)
spec.loader.exec_module(G)
GAPS = (3, 8, 15, 30, 60, 120, 300)
DOUBLE = 'double the sample once, then decide'


def run_of(cold=None, n=10, purpose='result', run='r1', t0=0, every=60, wakes=False):
    """cold[arm, gap]: how many gaps end cold. The shipped alarm fires each `every` s of a gap; wakes: it starts PHP."""
    cold = cold or {}
    rows = [dict(t='start', run=run, purpose=purpose, samples=n, gaps=list(GAPS), settings={'shipped': {}, 'out': {}}, sites=[1], at=t0)]
    logs, t = [], t0
    for arm in G.ARMS:
        last = '%s-%s-p' % (run, arm)
        def page(i, boot):  # as in the export: the gateway's line too, a little earlier, in its own invocation
            logs.append(dict(rid='g' + i, t=t - 2, line=dict(m='cold', id=i, at='gateway')))
            logs.append(dict(rid='q' + i, t=t, line=dict(m='cold', id=i, at='object', obj=arm)))
            if boot:
                logs.append(dict(rid='q' + i, t=t, line=dict(m='boot')))
        rows.append(dict(t='prime', id=last, arm=arm, copy='1', boot=1, at=t, object={'obj': arm}))
        page(last, 1)
        for gap in GAPS:
            for k in range(n):
                i = '%s-%s-%d-%d' % (run, arm, gap, k)
                for s in range(every, gap, every) if arm == 'shipped' else ():
                    logs.append(dict(rid='a%s-%d' % (i, s), t=t + s * 1000, line=dict(m='cold-alarm', obj=arm)))
                    if wakes:
                        logs.append(dict(rid='a%s-%d' % (i, s), t=t + s * 1000, line=dict(m='boot')))
                t += gap * 1000
                lost = k < cold.get((arm, gap), 0)
                boot = int(lost and not (wakes and arm == 'shipped' and gap > every))
                rows.append(dict(t='gap', id=i, before=last, arm=arm, copy='1', gap=gap, boot=boot, at=t, object={'obj': arm}, memLive=40 + lost, result='lost' if lost else 'warm', **({'kind': 'php'} if lost else {})))
                page(i, boot)
                last = i
    rows.append(dict(t='end', complete=True, build='b', at=t))
    return rows, logs


def both(gap, n):
    return {(a, gap): n for a in G.ARMS}


class Rules(unittest.TestCase):
    def next(self, cold, **k):
        out = G.judge([run_of(cold, **k)])
        self.assertEqual(out['problems'], [])
        return out['next']

    def test_control(self):
        cold = {('shipped', 60): 10}
        self.assertEqual(self.next({**cold, **both(3, 1)}), 'go on to 2b')
        self.assertIn('control failed', self.next({**cold, ('shipped', 3): 2}))
        self.assertIn('control failed', self.next({**cold, ('out', 3): 2}))

    def test_first_run(self):
        self.assertEqual(self.next({('shipped', 60): 5}), 'go on to 2b')
        self.assertEqual(self.next({('shipped', 60): 4}), DOUBLE)
        self.assertEqual(self.next({('shipped', 60): 2}), DOUBLE)
        self.assertIn('not the cause', self.next({('shipped', 60): 1, ('shipped', 300): 1}))
        self.assertEqual(self.next({('shipped', 60): 1, ('shipped', 300): 2}), DOUBLE)

    def test_only_the_shipped_arm_decides(self):
        self.assertIn('not the cause', self.next({('out', 60): 10, ('out', 300): 10}))
        self.assertEqual(self.next({('shipped', 60): 10}), 'go on to 2b')

    def two(self, a, b, **k):
        one = run_of({('shipped', 60): a})
        return G.judge([one, run_of({('shipped', 60): b}, run='r2', t0=one[0][-1]['at'] + 1, **k)])

    def test_doubling(self):
        out = self.two(4, 6)
        self.assertEqual((out['samples'], out['gaps']['shipped']['60']['lost'], out['next']), (20, 10, 'go on to 2b'))
        self.assertIn('after the doubling', self.two(4, 5)['next'])
        self.assertIn('not the cause', self.two(2, 0)['next'])

    def test_gaps_without_an_answer_do_not_decide(self):
        def of(lost, silent):
            rows, logs = run_of({('shipped', 60): lost})
            for r in [r for r in rows if r.get('gap') == 60 and r['arm'] == 'shipped' and r['result'] == 'lost'][:silent]:
                r['kind'] = 'no-answer'
            return G.judge([(rows, logs)])
        out = of(5, 1)
        self.assertEqual((out['next'], out['gaps']['shipped']['60']['lost']), (None, 5))
        self.assertIn('gave no answer', out['problems'][0])
        self.assertEqual(of(6, 1)['next'], 'go on to 2b')
        self.assertEqual(of(4, 1)['next'], DOUBLE)

    def test_the_second_run_is_the_same_test_later(self):
        def of(change, t0=1, **k):
            one = run_of({('shipped', 60): 4})
            two = run_of({('shipped', 60): 4}, t0=one[0][-1]['at'] + t0, **{'run': 'r2', **k})
            change(two[0])
            with self.assertRaises(SystemExit) as e:
                G.judge([one, two])
            return str(e.exception)
        same = lambda rows: None
        self.assertIn('after the first', of(same, t0=-1))
        self.assertIn('after the first', of(same, run='r1'))
        self.assertIn('same build, sites', of(lambda rows: rows[0].update(sites=[2])))
        self.assertIn('same build, sites', of(lambda rows: [r.update(object={'obj': 'new'}) for r in rows if r.get('object')]))
        def fewer(rows):
            rows[0].update(gaps=list(GAPS[:-1]))
            rows[:] = [r for r in rows if r.get('gap') != 300]
        self.assertIn('same build, sites', of(fewer))
        self.assertIn('which build', of(lambda rows: rows[-1].pop('build')))

    def test_doubling_is_refused(self):
        with self.assertRaisesRegex(SystemExit, 'does not ask for a doubling'):
            self.two(5, 0)
        with self.assertRaisesRegex(SystemExit, 'doubled once'):
            G.judge([run_of({('shipped', 60): 4})] * 3)
        with self.assertRaisesRegex(SystemExit, 'after the first'):
            G.judge([run_of({('shipped', 60): 4})] * 2)
        with self.assertRaisesRegex(SystemExit, 'two result runs'):
            self.two(4, 4, purpose='trial')
        for change in (lambda r: r[-1].update(build='c'), lambda r: r[0].update(settings={})):
            one = run_of({('shipped', 60): 4})
            two = run_of({('shipped', 60): 4}, run='r2', t0=one[0][-1]['at'] + 1)
            change(two[0])
            with self.assertRaisesRegex(SystemExit, 'same build'):
                G.judge([one, two])


class Logs(unittest.TestCase):
    def test_alarms_in_a_gap(self):
        out = G.judge([run_of(both(300, 10), wakes=True)])
        s, o = out['gaps']['shipped'], out['gaps']['out']
        self.assertEqual((s['60']['withAlarm'], s['120']['alarms'], s['300']['alarms'], s['300']['alarmStartedPhp']), (0, 10, 40, 10))
        self.assertEqual((s['300']['startedByAnother'], o['300']['startedByAnother'], o['300']['withAlarm']), (10, 0, 0))
        self.assertEqual((s['300']['noAlarm'], o['60']['noAlarm']), ({'n': 0, 'warm': 0}, {'n': 10, 'warm': 10}))
        self.assertEqual((s['300']['how'], s['300']['memLive']['lost']['median'], list(s['300']['memLive'])), ({'php': 10}, 41, ['lost']))

    def test_memory_is_not_pooled_and_resets_are_counted(self):
        rows, logs = run_of({('shipped', 60): 4})
        [r for r in rows if r.get('gap') == 60 and r['result'] == 'lost'][0].update(failed='memory-reset', memLive=None)
        o = G.judge([(rows, logs)])['gaps']['shipped']['60']
        self.assertEqual([(k, v['n'], v['median']) for k, v in o['memLive'].items()], [('warm', 6, 40), ('lost', 3, 41)])
        self.assertEqual(o['memoryResets'], 1)

    def test_an_alarm_that_starts_no_php(self):
        s = G.judge([run_of()])['gaps']['shipped']['300']
        self.assertEqual((s['withAlarm'], s['alarmStartedPhp']), (10, 0))

    def test_the_ends_of_a_gap(self):
        # The page before the first counted gap made two lines, as a retry does. The gap is 3 s, from t to t + 3000.
        def of(*alarms):
            rows, logs = run_of()
            first, after = rows[1], rows[2]
            for page, late in ((first, 50), (after, 50)):
                logs.append(dict(rid='again', t=page['at'] + late, line=dict(m='cold', id=page['id'], at='object', obj='shipped')))
            logs.extend(dict(rid='z%d' % t, t=t, line=dict(m='cold-alarm', obj='shipped')) for t in alarms)
            g, _ = G.read(rows, logs)
            return g[0]['alarms']
        self.assertEqual([of(t) for t in (-1, 0, 20, 2999, 3000, 3001)], [0, 1, 1, 1, 1, 0])

    def test_another_object_s_alarm_is_not_counted(self):
        rows, logs = run_of()
        logs.append(dict(rid='z', t=rows[3]['at'] - 1, line=dict(m='cold-alarm', obj='purge')))
        self.assertEqual(G.judge([(rows, logs)])['gaps']['shipped']['3']['alarms'], 0)

    def test_an_alarm_in_the_out_arm_is_named(self):
        rows, logs = run_of()
        last = [r for r in rows if r.get('arm') == 'out' and r.get('gap') == 300][-1]
        logs.append(dict(rid='z', t=last['at'] - 5, line=dict(m='cold-alarm', obj='out')))
        out = G.judge([(rows, logs)])
        self.assertIn('out, 300 s: 1 gap(s)', out['notes'][0])
        self.assertEqual(out['gaps']['out']['300']['noAlarm']['n'], 9)

    def no(self, rows, logs, why):
        out = G.judge([(rows, logs)])
        self.assertIsNone(out['next'])
        self.assertRegex(' '.join(out['problems']), why)

    def test_a_log_that_cannot_be_read_decides_nothing(self):
        rows, logs = run_of()
        self.no(rows, [e for e in logs if e['line']['m'] != 'cold-alarm'], 'an alarm in only 0 of 10')
        self.no(rows, [e for e in logs if e['line']['m'] != 'boot'], 'shows 0 of the 2 starts')
        self.no(rows, [e for e in logs if not e['line'].get('id', '').startswith('r1-out-60')], 'out, 60 s: under 90%')
        self.no(*run_of(n=3, purpose='trial'), 'thrown away')

    def test_the_limits_for_reading_the_log(self):
        rows, logs = run_of()
        # Without page k of the last gaps, one gap is lost at the end, and two in the middle.
        without = lambda *ids: [e for e in logs if e['line'].get('id') not in ids]
        self.assertEqual(G.judge([(rows, without('r1-out-300-9'))])['problems'], [])
        self.no(rows, without('r1-out-300-8'), r'out, 300 s: under 90% of the gaps joined to the log \(8 of 10\)')
        alarm = lambda gap, ks: [e for e in logs if e['rid'] not in ['ar1-shipped-%d-%d-60' % (gap, k) for k in ks]]
        self.assertEqual(G.judge([(rows, alarm(120, [0]))])['problems'], [])
        self.no(rows, alarm(120, [0, 1]), 'shipped, 120 s: the log shows an alarm in only 8 of 10')
        quiet = copy.deepcopy(rows)
        for r in quiet:
            if 'boot' in r:
                r['boot'] = 0
        # Sites that were warm from the start and stayed so: no start to test, and nothing that needs one.
        self.assertIn('not the cause', G.judge([(quiet, logs)])['next'])
        rows, logs = run_of({('shipped', 60): 10})
        for r in rows:
            if 'boot' in r:
                r['boot'] = 0
        self.no(rows, logs, 'shows 0 of the 0 starts')

    def test_an_alarm_that_did_not_end_well_is_named(self):
        rows, logs = run_of()
        logs += [dict(rid='ar1-shipped-120-0-60', t=1, inv=1, outcome='exceededMemory'), dict(rid='ar1-shipped-120-1-60', t=1, inv=1, outcome='ok'), dict(rid='qr1-shipped-120-2', t=1, inv=1, outcome='canceled')]
        rows[1]['failed'] = 'memory-reset'
        rows.insert(5, dict(rows[4], id='v', result=None, why='other-request', failed='memory-reset'))
        out = G.judge([(rows, logs)])
        self.assertEqual((out['gaps']['shipped']['120']['alarmsNotOk'], out['gaps']['shipped']['300']['alarmsNotOk'], out['resetsOnOtherPages']), ({'exceededMemory': 1}, {}, 2))

    def test_the_command_line(self):
        with tempfile.TemporaryDirectory() as d:
            def put(name, rows):
                with open(os.path.join(d, name), 'w') as f:
                    f.writelines(json.dumps(r) + '\n' for r in rows)
                return f.name
            def go(*argv):
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    return G.main(list(argv))
            rows, logs = run_of()
            run, log = put('run', rows), put('logs', logs)
            self.assertEqual(go('judge', '--run', run, '--logs', log), 0)
            self.assertEqual(go('judge', '--run', run, '--logs', put('none', logs[:3])), 1)
            for bad in (['judge', '--run', run], ['logs', '--run', run], ['logs', '--run', run, '--run', run, '--setup', 's', '--out', 'o']):
                with self.assertRaises(SystemExit):
                    go(*bad)
            with mock.patch.object(G.S, 'save_logs', return_value=0) as save:
                self.assertEqual(go('logs', '--run', run, '--setup', 's', '--out', 'o'), 0)
            self.assertEqual(save.call_args.args, ('s', rows, 'o', G.project))

    def test_a_run_that_is_not_whole_is_refused(self):
        rows, logs = run_of()
        with self.assertRaisesRegex(SystemExit, 'does not have 10 samples'):
            G.judge([(rows[:-2] + rows[-1:], logs)])
        with self.assertRaisesRegex(SystemExit, 'not complete'):
            G.judge([(rows[:-1] + [dict(rows[-1], complete=False, stop='x')], logs)])
        with self.assertRaisesRegex(SystemExit, 'a result has 10'):
            G.judge([run_of(n=3)])

    def test_void_gaps_are_shown_and_not_counted(self):
        rows, logs = run_of()
        rows.insert(5, dict(rows[4], id='v', result=None, why='other-request'))
        logs.append(dict(rid='qv', t=rows[4]['at'], line=dict(m='cold', id='v', at='object', obj='shipped')))
        gaps = G.judge([(rows, logs)])['gaps']
        o = gaps['shipped']['3']
        self.assertEqual((o['n'], o['warm'], o['joined'], o['notSamples']), (10, 10, 10, {'other-request': 1}))
        self.assertEqual((gaps['shipped']['8']['notSamples'], gaps['out']['3']['notSamples']), ({}, {}))

    def test_a_void_gap_does_not_fill_in_for_one_that_is_not_in_the_log(self):
        rows, logs = run_of()
        last = [i for i, r in enumerate(rows) if r.get('id') == 'r1-out-300-9'][0]
        rows.insert(last, dict(rows[last], id='v', before='r1-out-300-7', result=None, why='other-request'))
        logs.append(dict(rid='qv', t=rows[last]['at'], line=dict(m='cold', id='v', at='object', obj='out')))
        self.no(rows, [e for e in logs if e['line'].get('id') != 'r1-out-300-8'], r'\(8 of 10\)')

    def test_counts_of_a_cell_that_is_part_cold(self):
        o = G.judge([run_of({('out', 60): 4})])['gaps']['out']['60']
        self.assertEqual((o['noAlarm'], o['startedByAnother']), ({'n': 10, 'warm': 6}, 0))

    def test_the_share_of_starts_in_the_log(self):
        rows, logs = run_of({('out', 60): 8})  # with the two first pages, 10 pages started PHP
        without = lambda k: [e for e in logs if not (e['line']['m'] == 'boot' and e['rid'] in ['qr1-out-60-%d' % i for i in range(k)])]
        self.assertEqual(G.judge([(rows, without(1))])['problems'], [])
        self.no(rows, without(2), 'shows 8 of the 10 starts')

    def test_project_keeps_no_text(self):
        event = lambda src: {'$metadata': {'requestId': 'q', 'type': 'cf-worker'}, '$workers': {}, 'timestamp': 5, 'source': src}
        self.assertEqual(G.project(event({'m': 'boot', 'origin': 'https://x'})), {'rid': 'q', 't': 5, 'line': {'m': 'boot'}})
        self.assertEqual(G.project(event(json.dumps({'m': 'cold-alarm', 'obj': 'o', 'build': 'b', 'url': 'u'})))['line'], {'m': 'cold-alarm', 'obj': 'o'})
        ended = {'$metadata': {'requestId': 'q', 'type': 'cf-worker-event'}, '$workers': {'outcome': 'exceededMemory', 'event': {'url': 'u'}}, 'timestamp': 5}
        self.assertEqual(G.project(ended), {'rid': 'q', 't': 5, 'inv': 1, 'outcome': 'exceededMemory'})
        page = {'m': 'cold', 'id': 'i', 'at': 'object', 'obj': 'o', 'seq': 2}
        self.assertEqual(G.project(event({**page, 'nonce': 'n', 'build': 'b', 'url': 'u'}))['line'], page)
        for src in ({'m': 'cron'}, {'m': ['boot']}, 'text', None, 5):
            self.assertIsNone(G.project(event(src)))


if __name__ == '__main__':
    unittest.main()
