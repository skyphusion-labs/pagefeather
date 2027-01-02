"""The copy check on made-up runs with a known answer. Offline."""
import json, os, sys, tempfile, unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import copies as C

PAIRS = ('12', '34', '56', '14', '36', '52')


def write(folder, name, speed, **head):
    """One round: 6 runs of 2 copies, 3 samples of each kind. speed gives each copy's factor."""
    files = []
    for n, pair in enumerate(PAIRS):
        rows, logs = [dict(dict(t='start', purpose='trial', approach='b', page='front'), **head)], []
        for c in pair:
            for kind, base in (('new', 2000), ('quiet', 1800), ('warm', 300)):
                for i in range(3):
                    rid = '%s%d%s%s%d' % (name, n, c, kind, i)
                    ms = base * speed[c] + i + n
                    rows.append(dict(t='req', id=rid, copy=c, kind=kind, accepted=True, totalMs=ms))
                    logs += [dict(rid='g' + rid, model='stateless', line=dict(m='cold', id=rid, at='gateway')),
                             dict(rid='g' + rid, model='stateless', inv=1, cpu=1, wall=ms - 50),
                             dict(rid='o' + rid, model='durableObject', line=dict(m='cold', id=rid, at='object')),
                             dict(rid='o' + rid, model='durableObject', inv=1, cpu=ms * 0.7, wall=ms - 90),
                             dict(rid='p', line=dict(m='perf', id=rid))]
        rows.append(dict(t='end', complete=True))
        paths = [os.path.join(folder, '%s-%d.%s' % (name, n, x)) for x in ('run', 'logs')]
        for path, xs in zip(paths, (rows, logs)):
            with open(path, 'w') as f:
                f.writelines(json.dumps(x) + '\n' for x in xs)
        files.append(paths)
    return files


SLOW = dict(zip('123456', (1, 1.45, 1.02, 1.5, 1.2, 1.1)))


class Copies(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.d = t.name

    def test_slow_copies_that_stay_slow(self):
        out = C.check([write(self.d, 'a', SLOW), write(self.d, 'b', SLOW)])
        k = out['rounds'][0]['new cpuMs']
        self.assertTrue(k['copiesDiffer'])
        self.assertAlmostEqual(k['widest'], 0.5, delta=0.02)
        self.assertEqual((k['n'], out['faults']), (dict.fromkeys('123456', 6), [{'failed': 0}] * 2))
        self.assertEqual(out['lasts']['new cpuMs'], [{'rankMatch': 1.0, 'sameOrder': True}])

    def test_order_turns_round(self):
        back = {c: 2.5 - v for c, v in SLOW.items()}
        out = C.check([write(self.d, 'a', SLOW), write(self.d, 'b', back)])
        self.assertFalse(out['lasts']['new cpuMs'][0]['sameOrder'])

    def test_pairs_over_the_limit(self):
        out = C.check([write(self.d, 'a', dict(dict.fromkeys('123456', 1), **{'6': 1.3}))])
        self.assertEqual(out['rounds'][0]['new clientMs']['pairsOver'], '5 of 15')

    def test_equal_copies(self):
        rng = C.random.Random(3)
        hits = sum(C.chance([[rng.gauss(2000, 200) for _ in range(6)] for _ in range(6)], 400, i) < C.ALPHA for i in range(200))
        self.assertLess(hits, 22)  # about 10 of 200 by chance

    def test_refusals(self):
        for head in (dict(purpose='result'), dict(page='admin'), dict(approach='a')):
            with self.assertRaises(SystemExit):
                C.check([write(self.d, 'x', SLOW, **head)])
        with self.assertRaises(SystemExit):
            C.check([write(self.d, 'y', SLOW)[:3]])  # 3 samples of each copy, not 6

    def test_a_sample_with_no_logs_is_counted(self):
        files = write(self.d, 'z', SLOW)
        with open(files[0][1]) as f:
            keep = [x for x in f if 'z01new0' not in x]
        with open(files[0][1], 'w') as f:
            f.writelines(keep)
        out = C.check([files])
        self.assertEqual((out['faults'], out['rounds'][0]['new cpuMs']['n']['1']), ([{'failed': 0, 'not joined': 1}], 5))


if __name__ == '__main__':
    unittest.main()
