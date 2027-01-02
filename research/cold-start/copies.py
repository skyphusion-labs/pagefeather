#!/usr/bin/env python3
"""The copy check (README.md, "Copy check before the pilot"): do six identical copies of one site differ, and does it last?

    python3 -B copies.py --round run1.jsonl:logs1.jsonl ... --round run7.jsonl:logs7.jsonl ...     files only, one --round for each round
"""
import argparse, collections, itertools, json, os, random, statistics as st, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import split as S

COPIES, KINDS, SAMPLES, ALPHA, LASTS = 6, ('new', 'quiet', 'warm'), 6, 0.05, 0.829


def ranks(xs):
    """Ranks from 1, with the mean rank for equal values."""
    s = sorted(xs)
    return [s.index(x) + (s.count(x) + 1) / 2 for x in xs]


def rank_match(a, b):
    """Spearman's rank correlation, or None when one side has only equal values."""
    a, b = ranks(a), ranks(b)
    return None if len(set(a)) == 1 or len(set(b)) == 1 else round(st.correlation(a, b), 3)


def chance(groups, draws=10000, seed=1):
    """How often random labels spread the mean ranks of the copies at least as much as the real labels do."""
    n, r = [len(g) for g in groups], ranks([x for g in groups for x in g])

    def spread(r):
        out, i = 0, 0
        for k in n:
            out += sum(r[i:i + k]) ** 2 / k
            i += k
        return out
    real, rng, hits = spread(r), random.Random(seed), 0
    for _ in range(draws):
        rng.shuffle(r)
        hits += spread(r) >= real - 1e-9
    return round((hits + 1) / (draws + 1), 4)


def read_round(files):
    """{(kind, field): {copy: [values]}} of the accepted samples of the runs of one round, and the count of each fault."""
    got, faults = collections.defaultdict(lambda: collections.defaultdict(list)), collections.Counter()
    for run, logs in files:
        rows = S.lines(run)
        h = S.header(rows, ('trial',))
        if h['page'] != 'front' or h['approach'] != 'b' or not rows[-1].get('complete'):
            raise SystemExit('refused: %s is not a complete front page run on b-dosql' % run)
        one, perf_of, twice, _ = S.joiner(S.lines(logs))
        for r in rows:
            if r['t'] != 'req':
                continue
            faults['failed'] += bool(r.get('failed'))
            if not r['accepted']:
                continue
            p = S.parts_of(r, 'b', one, perf_of)
            if twice(r['id']) or not p:
                faults['ran twice' if twice(r['id']) else 'not joined'] += 1
                continue
            got[r['kind'], 'clientMs'][r['copy']].append(r['totalMs'])
            got[r['kind'], 'cpuMs'][r['copy']].append(p['cpuRaw'])
    return got, dict(faults)


def check(rounds):
    out = {'rounds': [], 'lasts': {}, 'faults': []}
    med = []
    for files in rounds:
        got, faults = read_round(files)
        out['faults'].append(faults)
        res, m = {}, {}
        for kind, field in itertools.product(KINDS, ('clientMs', 'cpuMs')):
            by = got[kind, field]
            if len(by) != COPIES or any(len(v) < SAMPLES - 1 for v in by.values()):
                raise SystemExit('refused: %s needs %d copies with at least %d samples' % (kind, COPIES, SAMPLES - 1))
            names = sorted(by)
            m[kind, field] = mm = [st.median(by[c]) for c in names]
            p = chance([by[c] for c in names])
            pairs = [S.differ(a, b) for a, b in itertools.combinations(mm, 2)]
            res['%s %s' % (kind, field)] = {'medians': dict(zip(names, [round(x, 1) for x in mm])), 'n': {c: len(by[c]) for c in names},
                                            'widest': round(S.differ(max(mm), min(mm)), 3), 'pairsOver': '%d of %d' % (sum(d > S.NOISE for d in pairs), len(pairs)),
                                            'chance': p, 'copiesDiffer': p < ALPHA}
        out['rounds'].append(res)
        med.append(m)
    for a, b in zip(med, med[1:]):
        for k in a:
            r = rank_match(a[k], b[k])
            out['lasts'].setdefault('%s %s' % k, []).append({'rankMatch': r, 'sameOrder': r is not None and r >= LASTS})
    return out


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--round', action='append', nargs='+', required=True, metavar='RUN:LOGS')
    print(json.dumps(check([[f.split(':') for f in r] for r in ap.parse_args(argv).round]), indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
