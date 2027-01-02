#!/usr/bin/env python3
"""Experiment 1: the log export, the split and the pilot. README.md holds the rules and the meaning of each part.

    python3 -B split.py logs  --setup setup.json --run run.jsonl --out logs.jsonl   (CF_OBS_READ_TOKEN, CLOUDFLARE_ACCOUNT_ID)
    python3 -B split.py split --run one.jsonl --logs one-logs.jsonl --run two.jsonl --logs two-logs.jsonl    files only
    python3 -B split.py pilot --run one.jsonl --logs one-logs.jsonl --run two.jsonl --logs two-logs.jsonl    files only

A result and a pilot are two sittings of the same two copies, so they take two runs. A trial takes one.

`logs` keeps numbers, ids and a few log lines of each request. It never saves a URL, a header or any other text.
"""
import argparse, collections, importlib.util, json, os, random, statistics as st, sys

HERE = os.path.dirname(os.path.abspath(__file__))
PARTS = ('network', 'hop', 'db', 'pack', 'cpu', 'rest')
NOISE, PASS, OVER, JOINED = 0.10, 0.80, 1.10, 0.90
APART_MS = 4 * 3600 * 1000  # from the start of one sitting to the start of the next
MIN = {'cold': 18, 'warm': 100}  # the smallest result, per copy and sitting
MODEL = {'gateway': 'stateless', 'object': 'durableObject'}  # Cloudflare's $workers.executionModel of each place
LINE = {'m', 'id', 'at', 'nonce', 'seq', 'tier', 'boot', 'iso', 'dbMs', 'dbN', 'phpMs', 'wallMs', 'bootWaitMs', 'rfN', 'rfMs', 'rfFail',
        'rsN', 'rsMs', 'rsFail', 'kind', 'attempt'}
KEPT = ('cold', 'perf', 'isolate-reset-retry', 'isolate-reset')  # the last two name an attempt that died behind a later answer
MARGIN_MS = 60000  # the client clock and the log clock can differ


def lines(path):
    with open(path) as f:
        return [json.loads(x) for x in f if x.strip()]


# ---------- logs ----------
def project(event):
    """The whitelisted fields of one log event, or None when it is neither an invocation record nor one of the KEPT lines."""
    w, meta = event.get('$workers') or {}, event.get('$metadata') or {}
    out = {'rid': meta.get('requestId') or w.get('requestId'), 'model': w.get('executionModel'), 't': event.get('timestamp')}
    if meta.get('type') == 'cf-worker-event':
        return dict(out, inv=1, cpu=w.get('cpuTimeMs'), wall=w.get('wallTimeMs'), outcome=w.get('outcome'))
    src = event.get('source')
    if isinstance(src, str):
        try:
            src = json.loads(src)
        except ValueError:
            return None
    if not isinstance(src, dict) or src.get('m') not in KEPT or not src.get('id'):
        return None
    return dict(out, line={k: v for k, v in src.items() if k in LINE and isinstance(v, (int, float, str))})


def export(fetch, query, names, rows, write, pick=project):
    times = [r['at'] for r in rows if 'at' in r]
    lo, hi, n = min(times) - MARGIN_MS, max(times) + MARGIN_MS, 0
    for name in names:
        seen = set()
        for e in fetch(query, name, lo, hi):
            p = pick(e)
            key = p and json.dumps(p, sort_keys=True)
            if not p or key in seen:  # the two halves of a cut timeframe overlap
                continue
            seen.add(key)
            write(p)
            n += 1
    return n


def save_logs(setup, rows, to, pick=project):
    """Export the logs of the sites in the setup file to a new file."""
    with open(setup) as f:
        setup = json.load(f)
    if os.environ.get('CLOUDFLARE_ACCOUNT_ID') != setup['account']:
        raise SystemExit('refused: CLOUDFLARE_ACCOUNT_ID is not the account of the setup file')
    spec = importlib.util.spec_from_file_location('export4380', os.path.join(HERE, '..', 'repeat-4380', 'export.py'))
    ex = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ex)
    got = []
    n = export(ex.fetch, ex.api, [s['name'] for s in setup['sites']], rows, got.append, pick)
    with open(to, 'x') as f:  # only after the whole export, so a part of one is never taken for all of it
        f.writelines(json.dumps(p) + '\n' for p in got)
    print('%d log records' % n)
    return 0


# ---------- join ----------
def joiner(logs):
    """Lookups by id: one invocation, the perf line, ran more than once, lost to a reset. An invocation is found through the request id of the line that names the id."""
    inv, marks, perf = collections.defaultdict(list), collections.defaultdict(lambda: collections.defaultdict(set)), collections.defaultdict(list)
    reset, runs, home = set(), collections.Counter(), collections.defaultdict(set)
    for e in logs:
        if e.get('inv'):
            inv[e.get('rid'), e.get('model')].append(e)
        elif e['line']['m'] == 'cold':
            marks[e['line']['id']][e['line'].get('at')].add(e.get('rid'))
            runs[e['line']['id'], e['line'].get('at')] += 1
        elif e['line']['m'] != 'perf':
            reset.add(e['line']['id'])
        else:
            perf[e['line']['id']].append(e['line'])
            home[e['line']['id']].add(e.get('rid'))

    def one(rid, place):
        keys = marks[rid][place] if rid in marks else set()
        if len(keys) != 1 or (place == 'object' and home[rid] - keys):  # the perf line in another invocation: the CPU is in two parts (#5346)
            return None
        got = inv.get((next(iter(keys)), MODEL[place]), [])
        ok = len(got) == 1 and all(isinstance(got[0].get(k), (int, float)) for k in ('cpu', 'wall'))
        return got[0] if ok else None

    return (one, lambda rid: perf[rid][0] if len(perf.get(rid, [])) == 1 else None,
            lambda rid: any(runs[rid, at] > 1 for at in MODEL), reset.__contains__)


def parts_of(row, approach, one, perf_of):
    """The six parts of one request in ms, or None when it does not join in full."""
    outer, inner, line = one(row['id'], 'gateway'), one(row['id'], 'object'), perf_of(row['id'])
    if not outer or not line or (approach == 'b' and not inner):
        return None
    if approach == 'a' and not isinstance(line.get('dbMs'), (int, float)):
        return None
    total = row['totalMs']
    p = {'network': total - outer['wall'], 'hop': outer['wall'] - inner['wall'] if approach == 'b' else 0,
         'db': line['dbMs'] if approach == 'a' else 0, 'pack': 0}
    raw = (inner if approach == 'b' else outer)['cpu']
    p['cpu'] = min(raw, max(0, total - sum(p.values())))
    p['rest'] = total - sum(p.values())
    return dict(p, total=total, cpuRaw=raw, cpuOuter=outer['cpu'], below=total < outer['wall'])


# ---------- numbers ----------
def pctl(xs, p):
    xs = sorted(xs)
    i = (len(xs) - 1) * p / 100
    lo = int(i)
    return xs[lo] + (xs[min(lo + 1, len(xs) - 1)] - xs[lo]) * (i - lo)


def summary(xs):
    return {'n': len(xs), 'median': round(st.median(xs), 1), 'q1': round(pctl(xs, 25), 1), 'q3': round(pctl(xs, 75), 1), 'worst': round(max(xs), 1)} if xs else {'n': 0}


def differ(a, b):
    """The noise rule's difference of two medians: the gap over the smaller one."""
    return abs(a - b) / min(a, b)


def band(parts):
    """The mean of each field over the requests in the 40th to 60th percentile band of the total."""
    a, b = (pctl([p['total'] for p in parts], x) for x in (40, 60))
    sel = [p for p in parts if a <= p['total'] <= b] or [min(parts, key=lambda p: abs(p['total'] - a))]
    return dict({k: sum(p[k] for p in sel) / len(sel) for k in PARTS + ('total', 'cpuRaw', 'cpuOuter')}, n=len(sel))


def gap(cold, warm):
    c, w = band(cold), band(warm)
    d = {k: round(c[k] - w[k], 1) for k in PARTS + ('total', 'cpuRaw', 'cpuOuter')}
    out = {'gapMs': d, 'bandN': [c['n'], w['n']]}
    if d['total'] <= 0:
        return dict(out, valid=False, why='the cold requests are not slower')
    first = d['network'] + d['hop'] + d['db'] + d['pack']
    share = lambda x: round(x / d['total'], 3)
    over = share(first + d['cpuRaw'])
    return dict(out, explained=share(first + d['cpu']), withoutNetwork=share(first + d['cpu'] - d['network']), beforeLimit=over,
                valid=over <= OVER, **({} if over <= OVER else {'why': 'the parts before the CPU limit are over 110% of the gap'}))


# ---------- split ----------
def header(rows, purpose):
    heads, ends = [r for r in rows if r['t'] == 'start'], [r for r in rows if r['t'] == 'end']
    if len(heads) != 1 or len(ends) != 1 or rows[0] is not heads[0] or rows[-1] is not ends[0]:
        raise SystemExit('refused: the run file has no start or no end')
    if heads[0]['purpose'] not in purpose:
        raise SystemExit('refused: this is a %s run, not a %s run' % (heads[0]['purpose'], ' or '.join(purpose)))
    if ends[0].get('complete') is not True:
        raise SystemExit('refused: the run is not complete (%s), so the cell is thrown away' % ends[0].get('stop'))
    return heads[0]


def sittings(runs, purpose):
    """The start lines of the runs of one page. A result and a pilot are two sittings of the same copies, in the reverse order, hours apart."""
    heads = [header(rows, purpose) for rows in runs]
    first = heads[0]
    want = 1 if first['purpose'] == 'trial' else 2
    if len(heads) != want:
        raise SystemExit('refused: a %s is %d sitting(s), not %d' % (first['purpose'], want, len(heads)))
    for h in heads[1:]:
        if h['run'] == first['run']:
            raise SystemExit('refused: the same run is given two times')
        unlike = [k for k in ('purpose', 'cell', 'page', 'cold', 'warm', 'kinds', 'settings', 'same') if h.get(k) != first.get(k)]
        if unlike:
            raise SystemExit('refused: the sittings differ in %s' % ', '.join(unlike))
        if h['copies'] != first['copies'][::-1]:
            raise SystemExit('refused: the second sitting does not have the same copies in the reverse order')
        if h['at'] < first['at']:
            raise SystemExit('refused: the sittings are in the wrong order: give the earlier one first')
        if h['at'] - first['at'] < APART_MS:
            raise SystemExit('refused: the sittings start less than 4 hours apart')
    if want == 2 and not all(set(h.get('same') or ()) == set(h['copies']) for h in heads):
        raise SystemExit('refused: a start line has no digest of its sites, so nothing shows that the sittings have the same ones')
    marks = [{(r['copy'], m.get('obj'), m.get('build')) for r in rows if r['t'] == 'req' and r['accepted'] for m in [r.get('object') or r['gateway']]} for rows in runs]
    if any(m != marks[0] for m in marks):  # a site that was made again, or has other code, is not the same copy
        raise SystemExit('refused: the sittings are not on the same objects and build')
    if want == 2 and any(build is None for m in marks for _, _, build in m):
        raise SystemExit('refused: an answer does not name its build')
    builds = {build for m in marks for _, _, build in m}
    if want == 2 and (len(builds) != 1 or any('-dirty' in b for b in builds)):  # a dirty id does not say which code it is
        raise SystemExit('refused: the copies do not have one clean build')
    return heads


def samples(rows, h, copy, kind):
    """The accepted samples of one copy and kind in one sitting, or a refusal when the count is not the planned one."""
    ok = [r for r in rows if r['t'] == 'req' and r['copy'] == copy and r['kind'] == kind and r['accepted']]
    want = h['warm'] if kind == 'warm' else h['cold']
    if len(ok) != want:
        raise SystemExit('refused: copy %s has %d %s samples, not %d' % (copy, len(ok), kind, want))
    return ok


def split(runs):
    """runs: [(rows, logs)], one for each sitting. Each copy is judged against itself; the copies are never pooled."""
    heads = sittings([rows for rows, _ in runs], ('result', 'trial'))
    h, kinds = heads[0], heads[0]['kinds'] + (['warm'] if heads[0]['warm'] else [])
    if h['purpose'] == 'result' and (h['cold'] < MIN['cold'] or (h['page'] != 'start' and h['warm'] < MIN['warm'])):
        raise SystemExit('refused: a result has at least %(cold)d cold samples of each kind and %(warm)d warm ones per copy and sitting' % MIN)
    joins = [joiner(logs) for _, logs in runs]
    out = {'purpose': h['purpose'], 'cell': h['cell'], 'approach': h['approach'], 'woo': h['woo'], 'page': h['page'], 'kinds': {}, 'copies': {}, 'problems': []}
    bad = out['problems'].append
    med, hid = {}, set()
    for copy in h['copies']:
        mine = [(r, j) for (rows, _), j in zip(runs, joins) for r in rows if r['t'] == 'req' and r['copy'] == copy]
        o = out['copies'][copy] = {'attempts': len(mine), 'failed': sum(1 for r, _ in mine if r.get('failed')),
                                   'retried': sum(1 for r, _ in mine if 'x-isolate-retry' in r['h']), 'reset': sum(1 for r, j in mine if 'x-isolate-reset' in r['h'] or r.get('failed') == 'memory-reset' or j[3](r['id'])),
                                   'notSamples': dict(collections.Counter(r['why'] for r, _ in mine if r.get('why'))), 'kinds': {}}
        split_of = {}
        for kind in kinds:
            parts, totals, hidden, share = [], [], 0, []
            for (rows, _), (one, perf_of, twice, _reset) in zip(runs, joins):
                ok = samples(rows, h, copy, kind)
                once = [r for r in ok if not twice(r['id'])]
                hidden += len(ok) - len(once)
                if not once:
                    raise SystemExit('refused: copy %s has no %s sample that ran once' % (copy, kind))
                totals.append([r['totalMs'] for r in once])
                got = [(r, parts_of(r, h['approach'], one, perf_of)) for r in once]
                share.append((sum(1 for _, p in got if p), len(got)))
                parts += got
            if hidden:  # Cloudflare ran it again and the answer did not say so: two attempts in one time
                bad('copy %s, %s: %d samples ran more than once, so they are left out and the page cannot pass' % (copy, kind, hidden))
                hid.add(kind)
            outer_warm = sum(1 for r, _ in parts if kind != 'warm' and r['gateway']['seq'] > 1)
            parts = [p for _, p in parts if p]
            med[copy, kind] = st.median(x for t in totals for x in t)
            k = o['kinds'][kind] = {'clientMs': summary([x for t in totals for x in t]), 'sittingMs': [round(st.median(t), 1) for t in totals], 'joined': len(parts), 'joinedPerSitting': [g for g, _ in share],
                                    'belowWall': sum(p['below'] for p in parts), 'cpuMs': summary([p['cpuRaw'] for p in parts]), 'outerWarm': outer_warm}
            if len(totals) == 2:
                d = differ(*(st.median(t) for t in totals))
                k.update(difference=round(d, 3), noiseOk=d <= NOISE)
                if d > NOISE:
                    bad('copy %s, %s: its two sittings differ by %.1f%%' % (copy, kind, 100 * d))
            low = ['%d of %d' % (g, n) for g, n in share if g < JOINED * n]  # each sitting on its own, so a good one cannot hide a bad one (#5352)
            if not low:
                split_of[kind] = parts
            else:
                k['noSplit'] = 'under 90% joined'
                bad('copy %s, %s: under 90%% joined in a sitting (%s)' % (copy, kind, ', '.join(low)))
        for kind in h['kinds']:
            if kind in split_of and 'warm' in split_of:
                o['kinds'][kind]['split'] = gap(split_of[kind], split_of['warm'])
    a, b = h['copies']
    each = [out['copies'][c]['kinds'] for c in h['copies']]
    for kind in kinds:
        out['kinds'][kind] = {'copiesApart': round(differ(med[a, kind], med[b, kind]), 3)}  # shown, never a limit: identical copies differ (#5346)
    noisy = any(c[kind].get('noiseOk') is False for c in each for kind in kinds)  # the page is done again as a whole, so one bad kind voids them all (#5352)
    if len(runs) == 2:
        out['pageNoiseOk'] = not noisy
    thin = any('noSplit' in c[kind] for c in each for kind in kinds)
    broken = any(c[kind].get('split', {}).get('valid') is False for c in each for kind in kinds)
    void = [w for w, on in (('is over the noise limit', noisy), ('has too few samples joined', thin), ('has a sample that ran twice', hid), ('has a split that is not valid', broken)) if on]
    if void and h['purpose'] == 'result':
        bad('the page %s, so no kind of it passes: do the whole page again one time, and stop if this was that time' % ' and '.join(void))
    for kind in h['kinds'] if h['warm'] else []:
        good = lambda c: c[kind].get('noiseOk') and c['warm'].get('noiseOk') and 'split' in c[kind] and c[kind]['split']['valid'] and c[kind]['split']['explained'] >= PASS
        out['kinds'][kind]['pass'] = h['purpose'] == 'result' and not void and all(bool(good(c)) for c in each)
    if h['warm']:  # no pass rule applies to the start-only page
        out['pass'] = all(out['kinds'][k]['pass'] for k in h['kinds'])  # the page: every cold kind, on both copies
    if h['purpose'] != 'result':
        bad('this is a trial: it shows that the join works, and its numbers are thrown away')
    return out


# ---------- pilot ----------
def pilot(runs, draws=3000, colds=(18, 36, 54), warms=(100, 200, 400), seed=1):
    """runs: [(rows, logs)], one for each sitting. The samples per copy and sitting, and if a copy agrees with itself in two sittings."""
    h = sittings([rows for rows, _ in runs], ('pilot',))[0]
    joins = [joiner(logs) for _, logs in runs]
    if h['page'] != 'front' or h['cold'] != 10 or h['warm'] != 200 or h['cell'] != 1:
        raise SystemExit('refused: a pilot is 10 cold samples of each kind and 200 warm ones per copy and sitting, on the front page of cell 1')
    rng, out, why, broken = random.Random(seed), {}, [], []  # why: the answer is no. broken: the measurement is not good enough to judge
    for copy in h['copies']:
        for kind in h['kinds'] + ['warm']:
            totals, hidden = [], 0
            for (rows, _), (one, perf_of, twice, _reset) in zip(runs, joins):
                ok = samples(rows, h, copy, kind)
                once = [r for r in ok if not twice(r['id'])]
                hidden += len(ok) - len(once)
                if not once:
                    raise SystemExit('refused: copy %s has no %s sample that ran once' % (copy, kind))
                got = sum(1 for r in once if parts_of(r, h['approach'], one, perf_of))
                if got < JOINED * len(once):  # without its log, nothing shows that a sample ran one time
                    broken.append('copy %s, %s: under 90%% joined in a sitting (%d of %d)' % (copy, kind, got, len(once)))
                totals.append([r['totalMs'] for r in once])
            if hidden:
                broken.append('copy %s, %s: %d samples ran more than once, so they are left out' % (copy, kind, hidden))
            d = differ(*(st.median(t) for t in totals))
            pool = [x / st.median(t) for t in totals for x in t]  # each sitting around its own median, so that only the spread is left
            over = {n: sum(differ(st.median(rng.choices(pool, k=n)), st.median(rng.choices(pool, k=n))) > NOISE for _ in range(draws)) / draws for n in (warms if kind == 'warm' else colds)}
            size = next((n for n in over if over[n] <= 0.05), None)
            out['%s %s' % (copy, kind)] = {'sittingMs': [round(st.median(t), 1) for t in totals], 'difference': round(d, 3), 'over': over, 'size': size}
            if d > NOISE:
                why.append('copy %s, %s: its two sittings differ by %.1f%%' % (copy, kind, 100 * d))
            if size is None:
                why.append('copy %s, %s: no size is enough' % (copy, kind))
    step = 'stop and ask the maintainer' if why else 'do the pilot again one time, and stop if this was that time' if broken else 'use these sizes for every page'
    most = lambda warm: None if why or broken else max(v['size'] for k, v in out.items() if k.endswith('warm') == warm)
    return {'kinds': out, 'coldPerSitting': most(False), 'warmPerSitting': most(True), 'why': why + broken, 'next': step}


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('cmd', choices=('logs', 'split', 'pilot'))
    for f in ('--setup', '--out'):
        ap.add_argument(f)
    for f in ('--run', '--logs'):  # one of each for each sitting, in order
        ap.add_argument(f, action='append', default=[], required=f == '--run')
    a = ap.parse_args(argv)
    runs = [lines(f) for f in a.run]
    if a.cmd == 'logs':
        if not a.setup or not a.out or len(runs) != 1:
            ap.error('logs needs --setup, --out and one --run')
        return save_logs(a.setup, runs[0], a.out)
    if len(a.logs) != len(runs):
        ap.error('%s needs one --logs for each --run' % a.cmd)
    print(json.dumps((split if a.cmd == 'split' else pilot)(list(zip(runs, map(lines, a.logs)))), indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
