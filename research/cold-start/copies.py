#!/usr/bin/env python3
"""The copy check (README.md, "Copy check before the pilot"): do six identical copies of one site differ, and does it last?

    python3 -B copies.py --round run1.jsonl:logs1.jsonl ... --round run7.jsonl:logs7.jsonl ...     files only, one --round for each round, the runs in order
"""
import argparse, collections, itertools, json, os, random, statistics as st, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import split as S

KINDS, FIELDS = ('new', 'quiet', 'warm'), ('clientMs', 'cpuMs')
PAIRS = (('1', '2'), ('3', '4'), ('5', '6'), ('4', '1'), ('6', '3'), ('2', '5'))  # each copy is listed first one time; round 2 is the reverse
SAMPLES, ALPHA, APART_MS = 3, 0.05, 4 * 3600 * 1000
ENOUGH, AGAIN = 5, 2 / 3  # one odd copy among six makes 5 pairs


def ranks(xs):
    """Ranks from 1, with the mean rank for equal values."""
    s = sorted(xs)
    return [s.index(x) + (s.count(x) + 1) / 2 for x in xs]


def rank_match(a, b):
    """Spearman's rank correlation, or None when one side has only equal values."""
    a, b = ranks(a), ranks(b)
    return None if len(set(a)) == 1 or len(set(b)) == 1 else round(st.correlation(a, b), 3)


def chance(groups, draws=10000, seed=1):
    """How often random labels spread the mean ranks of the copies at least as much as the real labels do. Give it run medians: samples of one run are not independent."""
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


def read_round(files, pairs, seen):
    """The runs of one round as [{(kind, field): {copy: [values]}}], its start time, and the count of each fault."""
    runs, faults, starts = [], collections.Counter(), []
    if len(files) != len(pairs):
        raise SystemExit('refused: a round is %d runs, not %d' % (len(pairs), len(files)))
    for (run, logs), pair in zip(files, pairs):
        rows = S.lines(run)
        h = S.header(rows, ('trial',))
        if h['cell'] != 1 or h['page'] != 'front' or not rows[-1].get('complete'):
            raise SystemExit('refused: %s is not a complete front page run of cell 1' % run)
        if tuple(h['copies']) != pair or h['run'] in seen or (starts and h['at'] <= starts[-1]):
            raise SystemExit('refused: %s is not the next run of the round, which is copies %s' % (run, '-'.join(pair)))
        if seen and h['settings'] != next(iter(seen.values())):
            raise SystemExit('refused: the settings of %s are not those of the first run' % run)
        seen[h['run']] = h['settings']
        starts.append(h['at'])
        got = collections.defaultdict(lambda: collections.defaultdict(list))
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
        for k in itertools.product(KINDS, FIELDS):
            if any(not SAMPLES - 1 <= len(got[k][c]) <= SAMPLES for c in pair):
                raise SystemExit('refused: %s needs %d samples of %s on each copy, and one may be missing' % (run, SAMPLES, k[0]))
        runs.append(got)
    return runs, starts[0], dict(faults)


def apart(med):
    """The pairs of copies over the noise limit, as (slow, fast)."""
    return {(a, b) if med[a] > med[b] else (b, a) for a, b in itertools.combinations(sorted(med), 2) if S.differ(med[a], med[b]) > S.NOISE}


def lasts(a, b):
    """Is a pair that is over the limit in round 1 over it in the same direction in round 2?"""
    one, two = apart(a), apart(b)
    again, turned = len(one & two), len(one & {(y, x) for x, y in two})
    out = {'pairsOver': len(one), 'again': again, 'turned': turned, 'rankMatch': rank_match([a[c] for c in sorted(a)], [b[c] for c in sorted(b)])}
    return dict(out, lasts=again >= AGAIN * len(one) if len(one) >= ENOUGH else None)  # None: too few pairs to say


def check(rounds):
    if len(rounds) not in (1, 2):
        raise SystemExit('refused: the check has two rounds')
    out, med, blocks, seen, first = {'rounds': [], 'bothRounds': {}, 'faults': []}, [], [], {}, None
    for i, files in enumerate(rounds):
        runs, at, faults = read_round(files, PAIRS if i == 0 else PAIRS[::-1], seen)
        if first is not None and at - first < APART_MS:
            raise SystemExit('refused: the rounds are less than 4 hours apart')
        first = at if first is None else first
        out['faults'].append(faults)
        res, m, bl = {}, {}, {}
        for k in itertools.product(KINDS, FIELDS):
            by = {c: [r[k][c] for r in runs if r[k].get(c)] for c in '123456'}
            bl[k] = {c: [st.median(v) for v in by[c]] for c in by}
            m[k] = mm = {c: st.median([x for v in by[c] for x in v]) for c in by}
            res['%s %s' % k] = {'medians': {c: round(x, 1) for c, x in mm.items()}, 'runMedians': {c: [round(x, 1) for x in v] for c, v in bl[k].items()},
                                'n': {c: sum(map(len, by[c])) for c in by}, 'widest': round(S.differ(max(mm.values()), min(mm.values())), 3),
                                'pairsOver': '%d of 15' % len(apart(mm)), 'chance': chance(list(bl[k].values()))}
        out['rounds'].append(res)
        med.append(m)
        blocks.append(bl)
    if len(rounds) == 2:
        for k in med[0]:
            p = chance([blocks[0][k][c] + blocks[1][k][c] for c in '123456'])
            out['bothRounds']['%s %s' % k] = dict(lasts(med[0][k], med[1][k]), chance=p, copiesDiffer=p < ALPHA)
    return out


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--round', action='append', nargs='+', required=True, metavar='RUN:LOGS')
    print(json.dumps(check([[f.split(':') for f in r] for r in ap.parse_args(argv).round]), indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
