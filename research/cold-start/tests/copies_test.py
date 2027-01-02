"""The copy check on made-up runs with a known answer. Offline."""
import json, os, random, sys, tempfile, unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import copies as C

HOUR = 3600 * 1000


def write(folder, name, speed, hour=0, back=False, noise=0, **head):
    """One round: 6 runs of 2 copies, 3 samples of each kind. speed gives each copy's factor."""
    files, rng = [], random.Random(name)
    for n, pair in enumerate(C.PAIRS[::-1] if back else C.PAIRS):
        rows, logs = [dict(dict(t='start', run='%s%d' % (name, n), cell=1, purpose='trial', approach='b', page='front', copies=list(pair), settings={'v': 1}, at=hour * HOUR + n), **head)], []
        for c in pair:
            for kind, base in (('new', 2000), ('quiet', 1800), ('warm', 300)):
                for i in range(3):
                    rid = '%s%d%s%s%d' % (name, n, c, kind, i)
                    ms = base * speed[c] * (1 + rng.gauss(0, noise)) + i
                    rows.append(dict(t='req', id=rid, copy=c, kind=kind, accepted=True, totalMs=ms))
                    logs += [dict(rid='g' + rid, model='stateless', line=dict(m='cold', id=rid, at='gateway')),
                             dict(rid='g' + rid, model='stateless', inv=1, cpu=1, wall=ms - 50),
                             dict(rid='o' + rid, model='durableObject', line=dict(m='cold', id=rid, at='object')),
                             dict(rid='o' + rid, model='durableObject', inv=1, cpu=ms * 0.7, wall=ms - 90),
                             dict(rid='o' + rid, model='durableObject', line=dict(m='perf', id=rid))]
        rows.append(dict(t='end', complete=True))
        paths = [os.path.join(folder, '%s-%d.%s' % (name, n, x)) for x in ('run', 'logs')]
        for path, xs in zip(paths, (rows, logs)):
            with open(path, 'w') as f:
                f.writelines(json.dumps(x) + '\n' for x in xs)
        files.append(paths)
    return files


def speeds(*xs):
    return dict(zip('123456', xs))


ONE, EQUAL = speeds(1, 1, 1, 1.45, 1, 1), speeds(1, 1, 1, 1, 1, 1)


class Copies(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.d = t.name

    def two(self, a, b, **k):
        return C.check([write(self.d, 'a', a, **k), write(self.d, 'b', b, hour=5, back=True, **k)])

    def test_one_slow_copy_that_stays_slow(self):
        out = self.two(ONE, ONE, noise=0.02)
        k, both = out['rounds'][0]['new cpuMs'], out['bothRounds']['new cpuMs']
        self.assertEqual((k['pairsOver'], k['n'], out['faults']), ('5 of 15', dict.fromkeys('123456', 6), [{'failed': 0}] * 2))
        self.assertAlmostEqual(k['widest'], 0.45, delta=0.06)
        self.assertEqual((both['pairsOver'], both['again'], both['turned'], both['lasts'], both['copiesDiffer']), (5, 5, 0, True, True))

    def test_the_slow_copies_change(self):
        both = self.two(speeds(1, 1.4, 1, 1.4, 1, 1.4), speeds(1.4, 1, 1.4, 1, 1.4, 1))['bothRounds']['quiet cpuMs']
        self.assertEqual((both['pairsOver'], both['again'], both['turned'], both['lasts'], both['copiesDiffer']), (9, 0, 9, False, False))

    def test_equal_copies_give_no_answer(self):
        both = self.two(EQUAL, EQUAL)['bothRounds']['new clientMs']
        self.assertEqual((both['pairsOver'], both['lasts'], both['copiesDiffer']), (0, None, False))

    def test_chance_is_near_its_level(self):
        rng = random.Random(3)
        hits = sum(C.chance([[rng.gauss(2000, 200) for _ in range(4)] for _ in range(6)], 300, i) < C.ALPHA for i in range(200))
        self.assertLess(hits, 22)  # about 10 of 200 by chance

    def test_wrong_runs_are_refused(self):
        a, b = write(self.d, 'a', ONE), write(self.d, 'b', ONE, hour=5, back=True)
        bad = {'page': [write(self.d, 'x', ONE, page='admin')], 'cell': [write(self.d, 'y', ONE, cell=4)], 'result': [write(self.d, 'z', ONE, purpose='result')],
               'same round': [a, a], 'same runs': [a, a[::-1]], 'run too many': [a + a[:1]], 'half': [a[:3]], 'order': [a[::-1]],
               'too soon': [a, write(self.d, 'c', ONE, hour=3, back=True)], 'settings': [a, write(self.d, 'd', ONE, hour=5, back=True, settings={'v': 2})],
               'three rounds': [a, b, a]}
        C.check([a, b])
        for name, rounds in bad.items():
            with self.subTest(name), self.assertRaises(SystemExit):
                C.check(rounds)

    def drop(self, files, *ids):
        with open(files[0][1]) as f:
            keep = [x for x in f if not any(i in x for i in ids)]
        with open(files[0][1], 'w') as f:
            f.writelines(keep)
        return files

    def test_a_sample_with_no_logs_is_counted(self):
        out = C.check([self.drop(write(self.d, 'a', ONE), 'a01new0')])
        self.assertEqual((out['faults'], out['rounds'][0]['new cpuMs']['n']['1']), ([{'failed': 0, 'not joined': 1}], 5))

    def test_two_samples_with_no_logs_give_no_result(self):
        with self.assertRaises(SystemExit):
            C.check([self.drop(write(self.d, 'a', ONE), 'a01new0', 'a01new1')])


if __name__ == '__main__':
    unittest.main()
