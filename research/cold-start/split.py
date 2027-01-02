#!/usr/bin/env python3
"""Experiment 1: the log export, the split and the pilot. README.md holds the rules and the meaning of each part.

    python3 -B split.py logs  --setup setup.json --run run.jsonl --out logs.jsonl   (CF_OBS_READ_TOKEN, CLOUDFLARE_ACCOUNT_ID)
    python3 -B split.py split --run run.jsonl --logs logs.jsonl                     files only
    python3 -B split.py pilot --run pilot.jsonl                                     files only

`logs` keeps numbers, ids and a few log lines of each request. It never saves a URL, a header or any other text.
"""
import argparse, collections, importlib.util, json, os, random, statistics as st, sys

HERE = os.path.dirname(os.path.abspath(__file__))
PARTS = ('network', 'hop', 'db', 'pack', 'cpu', 'rest')
NOISE, PASS, OVER, JOINED = 0.10, 0.80, 1.10, 0.90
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


def split(rows, logs):
    h = header(rows, ('result', 'trial'))
    reqs = [r for r in rows if r['t'] == 'req']
    one, perf_of, twice, was_reset = joiner(logs)
    out = {'purpose': h['purpose'], 'cell': h['cell'], 'approach': h['approach'], 'woo': h['woo'], 'page': h['page'], 'kinds': {}, 'copies': {}, 'problems': []}
    bad = out['problems'].append
    med, hid = {}, set()
    for copy in h['copies']:
        mine = [r for r in reqs if r['copy'] == copy]
        o = out['copies'][copy] = {'attempts': len(mine), 'failed': sum(1 for r in mine if r.get('failed')),
                                   'retried': sum(1 for r in mine if 'x-isolate-retry' in r['h']), 'reset': sum(1 for r in mine if 'x-isolate-reset' in r['h'] or r.get('failed') == 'memory-reset' or was_reset(r['id'])),
                                   'notSamples': dict(collections.Counter(r['why'] for r in mine if r.get('why'))), 'kinds': {}}
        split_of = {}
        for kind in h['kinds'] + (['warm'] if h['warm'] else []):
            ok = [r for r in mine if r['kind'] == kind and r['accepted']]
            want = h['warm'] if kind == 'warm' else h['cold']
            if len(ok) != want:
                raise SystemExit('refused: copy %s has %d %s samples, not %d' % (copy, len(ok), kind, want))
            hidden = [r for r in ok if twice(r['id'])]
            if hidden:  # Cloudflare ran it again and the answer did not say so: two attempts in one time
                bad('copy %s, %s: %d samples ran more than once, so they are left out and the page cannot pass' % (copy, kind, len(hidden)))
                ok = [r for r in ok if r not in hidden]
                hid.add(kind)
                if not ok:
                    raise SystemExit('refused: copy %s has no %s sample that ran once' % (copy, kind))
            parts = [p for p in (parts_of(r, h['approach'], one, perf_of) for r in ok) if p]
            med[copy, kind] = st.median(r['totalMs'] for r in ok)
            k = o['kinds'][kind] = {'clientMs': summary([r['totalMs'] for r in ok]), 'joined': len(parts),
                                    'belowWall': sum(p['below'] for p in parts), 'cpuMs': summary([p['cpuRaw'] for p in parts]),
                                    'outerWarm': sum(1 for r in ok if kind != 'warm' and r['gateway']['seq'] > 1)}
            if len(parts) >= JOINED * len(ok):
                split_of[kind] = parts
            else:
                k['noSplit'] = 'under 90% joined'
                bad('copy %s, %s: under 90%% joined (%d of %d)' % (copy, kind, len(parts), len(ok)))
        for kind in h['kinds']:
            if kind in split_of and 'warm' in split_of:
                o['kinds'][kind]['split'] = gap(split_of[kind], split_of['warm'])
    a, b = h['copies']
    for kind in h['kinds'] + (['warm'] if h['warm'] else []):
        d = differ(med[a, kind], med[b, kind])
        out['kinds'][kind] = k = {'difference': round(d, 3), 'noiseOk': d <= NOISE}
        if not k['noiseOk']:
            bad('%s: the two copies differ by %.1f%%' % (kind, 100 * d))
    for kind in h['kinds'] if h['warm'] else []:
        s = [out['copies'][c]['kinds'][kind].get('split') for c in h['copies']]
        k = out['kinds'][kind]
        k['pass'] = h['purpose'] == 'result' and not hid and bool(all(x and x['valid'] and x['explained'] >= PASS for x in s) and k['noiseOk'] and out['kinds']['warm']['noiseOk'])
    if h['purpose'] != 'result':
        bad('this is a trial: it shows that the join works, and its numbers are thrown away')
    return out


# ---------- pilot ----------
def pilot(rows, draws=3000, sizes=(36, 72, 108), seed=1):
    h = header(rows, ('pilot',))
    if h['page'] != 'front' or h['cold'] != 20:
        raise SystemExit('refused: a pilot is 20 cold samples of each kind on the front page')
    rng, out = random.Random(seed), {}
    for kind in h['kinds']:
        pool = [r['totalMs'] for r in rows if r['t'] == 'req' and r['kind'] == kind and r['accepted']]
        if len(pool) != 20:
            raise SystemExit('refused: %d %s samples, not 20' % (len(pool), kind))
        over = {n: sum(differ(st.median(rng.choices(pool, k=n)), st.median(rng.choices(pool, k=n))) > NOISE for _ in range(draws)) / draws for n in sizes}
        out[kind] = {'clientMs': summary(pool), 'over': over, 'size': next((n for n in sizes if over[n] <= 0.05), None)}
    got = [v['size'] for v in out.values()]
    return {'kinds': out, 'cold': None if None in got else max(got), 'next': 'stop and ask the maintainer' if None in got else 'use this size for every kind'}


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('cmd', choices=('logs', 'split', 'pilot'))
    for f in ('--run', '--setup', '--logs', '--out'):
        ap.add_argument(f, required=f == '--run')
    a = ap.parse_args(argv)
    rows = lines(a.run)
    if a.cmd == 'logs':
        if not a.setup or not a.out:
            ap.error('logs needs --setup and --out')
        return save_logs(a.setup, rows, a.out)
    if a.cmd == 'split' and not a.logs:
        ap.error('split needs --logs')
    print(json.dumps(split(rows, lines(a.logs)) if a.cmd == 'split' else pilot(rows), indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
