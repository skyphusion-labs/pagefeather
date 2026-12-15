#!/usr/bin/env python3
"""rc1212-b12 failure classes (WfP kind a). Read-only; writes README.md next to this script.
Run: python3 -I classify.py   (paths below are fixed for this run)"""
import json, gzip, os, re, glob, collections, datetime as dt

B = '/Users/conrad/scratch/rc1212-lead11/kit/out/b12'
B11 = '/Users/conrad/scratch/rc1212-lead11/kit/out/b11/x'
X, WL = B + '/x', B + '/wl'
R = '/Users/conrad/scratch/rc1212-lead12/pf/docs/results-raw'
OUT = os.path.dirname(os.path.abspath(__file__))
SLOW = 2000
NEEDLES = ('write-loss', 'isolate-reset', 'memory-reset', 'php-fatal', 'overloaded',
           'object-deadline', 'statement-failure', 'query-timeout')


def jload(p):
    if p.endswith('.gz'):
        with gzip.open(p, 'rt') as f:
            return json.load(f)
    with open(p) as f:
        return json.load(f)


def ts(s):  # ISO Z -> epoch ms
    return dt.datetime.strptime(s[:19], '%Y-%m-%dT%H:%M:%S').replace(tzinfo=dt.timezone.utc).timestamp() * 1000 \
        + (float('0.' + s[20:23]) * 1000 if len(s) > 20 and s[19] == '.' else 0)


def hhmm(ms):
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).strftime('%H:%M:%SZ')


def key(f, t):
    return (f, t)


def results(p):
    return {key(x['file'], x['title']): x['status'] for x in jload(p)}


def walk(s, path, out):
    p = path + ([s['title']] if s.get('title') and not re.search(r'\.(ts|js)$', s['title']) else [])
    for sp in s.get('specs', []):
        for t in sp['tests']:
            r = t['results'][-1]
            msg = ''
            e = r.get('error') or (r.get('errors') or [{}])[0]
            if isinstance(e, dict):
                msg = e.get('message', '') or ''
            out.append(dict(file=sp['file'], title=' > '.join(p + [sp['title']]), status=r['status'],
                            start=ts(r['startTime']), dur=r['duration'], err=msg, n=len(t['results'])))
    for c in s.get('suites', []):
        walk(c, p, out)


def report(p):
    d = jload(p)
    out = []
    for s in d['suites']:
        walk(s, [], out)
    return d['stats'], out


# job.log windows
jl = open(X + '/job.log').read()
def T(pat):
    m = re.search(r'^(\S+Z) ' + pat, jl, re.M)
    return ts(m.group(1)) if m else None
WIN = {
    'wp': (T(r'arm wp window start'), T(r'arm wp window end')),
    'wc': (T(r'arm wc seed start'), T(r'arm wc_run_exit')),
    'wc-api': (T(r'arm wc-api seed start'), T(r'arm wc-api_run_exit')),
}
RUNWIN = {
    'wp': (T(r'arm wp run start'), T(r'arm wp_run_exit')),
    'wc': (T(r'arm wc run start'), T(r'arm wc_run_exit')),
    'wc-api': (T(r'arm wc-api run start'), T(r'arm wc-api_run_exit')),
}


def perf(n):
    L = []
    for l in open(f'{WL}/perf-rc1212{n}.txt'):
        l = l.strip()
        if l:
            try:
                d = json.loads(l)
            except ValueError:
                continue
            if d.get('m') == 'perf':
                L.append(d)
    return L


def events(n):
    """(ts, name) for needle events in raw jsonl; the request records are not copied."""
    E = []
    for l in open(f'{WL}/rc1212{n}.jsonl'):
        d = json.loads(l)
        s = d.get('source')
        if isinstance(s, dict):
            m = s.get('m') or s.get('@event')
            if m in NEEDLES or s.get('@event') in NEEDLES:
                E.append((d['timestamp'], s.get('@event') or m, s.get('class')))
            msg = s.get('message', '')
            if re.search(r'fatal|write[-_ ]loss|memory limit|isolate', msg, re.I):
                E.append((d['timestamp'], 'msg:' + msg[:40], None))
        elif isinstance(s, str) and re.search(r'fatal|write[-_ ]loss|memory', s, re.I):
            E.append((d['timestamp'], 'str:' + s[:40], None))
    return E


PERF = {'wp': perf('ka'), 'wc': perf('kb'), 'wc-api': perf('kc')}
EV = {'wp': events('ka'), 'wc': events('kb'), 'wc-api': events('kc')}


def inwin(L, a, b, k='ts'):
    return [d for d in L if a <= d[k] <= b]


def pct(v, p):
    v = sorted(v)
    if not v:
        return None
    i = max(0, int(-(-p * len(v) // 100)) - 1)
    return v[i]


def summ(L):
    n = len(L)
    if not n:
        return 'no perf lines'
    ph = [d.get('phpMs', 0) or 0 for d in L]
    dn = [d.get('dbN', 0) or 0 for d in L]
    dm = [d.get('dbMs', 0) or 0 for d in L]
    bt = sum(1 for d in L if d.get('boot'))
    ws = sum(1 for d in L if (d.get('wallMs') or 0) >= SLOW)
    s5 = sum(1 for d in L if (d.get('status') or 0) >= 500)
    return (f'requests {n} ({sum(1 for x in dn if x)} with a statement); phpMs p50 {pct(ph,50):.0f}, p95 {pct(ph,95):.0f}, '
            f'max {max(ph):.0f}; dbN mean {sum(dn)/n:.1f}; dbMs per statement mean {sum(dm)/max(1,sum(dn)):.1f}; '
            f'cold boots {bt} ({100*bt/n:.1f}%); phpMs >= {SLOW}: {sum(1 for x in ph if x>=SLOW)}; wallMs >= {SLOW}: {ws}; status 5xx: {s5}')


# ---- stock and earlier sources
def safe(p):
    try:
        return results(p)
    except Exception:
        return None


stock = {'wp': {'full': {}, 'iso': {}}, 'wc': {'full': {}, 'iso': {}}, 'wc-api': {'full': {}, 'iso': {}}}
stock['wp']['full']['cf1209'] = safe(f'{R}/cf1209/stock-wp/results-wp.json.gz')
stock['wp']['full']['ev1130'] = safe(f'{R}/ev1130/stock-wp/results.json.gz')
stock['wc']['full']['cf1209'] = safe(f'{R}/cf1209/stock-wc/results-wc.json.gz')
stock['wc']['full']['ev1130'] = safe(f'{R}/ev1130/stock-wc/results.json.gz')
for d in sorted(glob.glob(f'{R}/ev1130/stock-wc-repeat-*')) + sorted(glob.glob(f'{R}/ev1130/stock-wc-kinda-specs-repeat-*')):
    stock['wc']['iso'][os.path.basename(d)] = safe(d + '/results.json.gz')
stock['wc-api']['full']['cf1209'] = safe(f'{R}/cf1209/stock-wc/results-wc-api.json.gz')
stock['wc-api']['full']['ev1130'] = safe(f'{R}/ev1130/stock-wc-api/results.json.gz')


def stockcell(arm, k):
    full = [(n, r.get(k)) for n, r in stock[arm]['full'].items() if r is not None]
    iso = [(n, r.get(k)) for n, r in stock[arm]['iso'].items() if r is not None and k in r]
    ff = sum(1 for _, s in full if s == 'unexpected')
    fn = sum(1 for _, s in full if s is not None)
    iff = sum(1 for _, s in iso if s == 'unexpected')
    s = f'full {ff}/{fn} fail'
    if iso:
        s += f'; isolated {iff}/{len(iso)} fail'
    return s, (ff + iff) > 0


earlier = {'wp': {}, 'wc': {}, 'wc-api': {}}
earlier['wc']['cf1209 kind a (PlanetScale)'] = safe(f'{R}/cf1209/kinda-wc/results-wc.json.gz')
b11 = {}
for a, fn in (('wp', 'report-wp.json'), ('wc', 'report-wc.json'), ('wc-api', 'report-wc-api.json')):
    try:
        rr = []
        for sx in jload(f'{B11}/{fn}')['suites']:
            walk(sx, [], rr)
        b11[a] = {(t['file'], t['title']): {'passed': 'expected', 'skipped': 'skipped'}.get(t['status'], 'unexpected') for t in rr}
    except Exception:
        b11[a] = None
earlier['wc']['b11 A (Azure)'] = b11['wc']
earlier['wc-api']['b11 A (Azure)'] = b11['wc-api']
earlier['wp']['b11 A (Azure)'] = b11['wp']


def earliercell(arm, f, title):
    return '; '.join(f'{n} ' + _st(r, f, title) for n, r in earlier[arm].items())


def _st(r, f, title):
    if r is None:
        return 'n/a'
    s = r.get((f, title))
    return {None: 'not run', 'expected': 'pass', 'unexpected': 'FAIL', 'skipped': 'skip'}.get(s, s)


STRICT = re.compile(r"strict mode violation[\s\S]{0,400}alert|getByRole\('alert'\)[\s\S]{0,200}resolved to 2", re.I)


def esc(s):
    return s.replace('|', '/').replace('\n', ' ').replace('\u2014', '--').replace('\u2013', '-')


def table(arm, rep):
    stats, tests = rep
    bad = [t for t in tests if t['status'] not in ('passed', 'skipped')]
    P = PERF[arm]
    E = EV[arm]
    rows = []
    cnt = collections.Counter()
    notes = []
    for t in sorted(bad, key=lambda t: t['start']):
        a, b = t['start'], t['start'] + t['dur'] + 3000
        hk = re.search(r'hook timeout of (\d+)ms', t['err'])
        if hk and t['dur'] < 1000:  # a hook timeout reports duration 0; the hook ran for its timeout
            b = a + int(hk.group(1)) + 3000
        w = inwin(P, a, b)
        slow = max(w, key=lambda d: d.get('phpMs', 0) or 0) if w else None
        ev = [e for e in E if a <= e[0] <= b]
        sc, sfail = stockcell(arm, (t['file'], t['title']))
        if sfail:
            cls = 'SUITE'
        elif slow and (slow.get('phpMs') or 0) >= SLOW:
            cls = 'LATENCY (#1078)'
        else:
            cls = 'OPEN'
        if cls != 'SUITE' and ev:
            cls += ' + EVENT ' + ','.join(sorted({e[1] for e in ev}))
        flag = ''
        if STRICT.search(t['err']):
            flag = ' [strict-mode alert]'
        if re.search(r'browser has been closed|Target closed', t['err']):
            flag += ' [browser closed]'
        if slow:
            p = (slow.get('path') or '').split('?')[0]
            sl = f"{slow.get('method','')} {p} {slow.get('phpMs',0):.0f} ms"
        else:
            sl = 'none logged'
        # a fail with an event: note
        if ev:
            notes.append(f"{t['title'][:70]}: events {sorted({e[1] for e in ev})}")
        rows.append(f"| {esc(t['file'])} | {esc(t['title'])} | {sc} | {esc(earliercell(arm, t['file'], t['title']))} | "
                    f"{hhmm(a)}; {esc(sl)} | {cls.split(' (')[0].split(' +')[0]}{flag}{' +EVENT' if ev else ''} |")
        cnt[cls.split(' (')[0].split(' +')[0]] += 1
        if 'strict' in flag:
            cnt['(of which strict-mode alert)'] += 1
        if 'closed' in flag:
            cnt['(of which browser closed)'] += 1
    return stats, rows, cnt, notes


def tests_bad(rep):
    return [t for t in rep[1] if t['status'] not in ('passed', 'skipped')]


def evarm(arm):
    a, b = WIN[arm]
    c = collections.Counter(e[1] for e in EV[arm] if a <= e[0] <= b)
    return dict(c)


md = []
md.append('# rc1212-b12 failure classes (WfP kind a, Azure MySQL eastus, RC2 5c54b93d)\n')
md.append('Read-only analysis of one run (rc1212-b12); box outputs from `kit/out/b12`. **Method.** Failing tests are those with Playwright status `unexpected` in each arm\'s `report-*.json`. '
          'The window of a test is its `startTime` to start + duration + 3 s, joined by time to the `m=perf` lines of the arm\'s site in Workers Logs (the `ts` of the line); '
          'the slowest request is the largest `phpMs` line in that window (method, path without query, ms). Classes follow `docs/results-raw/ev1130/README.md` and `cf1209/README.md`: '
          'SUITE (the test fails on stock: ev1130 and cf1209 stock full runs, and the ev1130 isolated stock repeats; wp has no isolated repeats), '
          f'LATENCY (#1078; not SUITE and the largest phpMs in the window is {SLOW} ms or more), OPEN (neither). NOT REPRODUCED cannot apply: this is one run with no repeat. '
          'A strict-mode alert failure is flagged when the Playwright error is a strict-mode violation on `getByRole(\'alert\')` (the 2 s result-count live region effect of the cf1209 kind a wc row). '
          f'Event needles searched in the raw jsonl over each window: {", ".join(NEEDLES)}, and any log text with fatal, write loss or memory in it. '
          'Earlier rows: wc against the cf1209 WfP kind a wc run (PlanetScale) and the rc1212-b11 approach A wc run (Azure eastus), read from `kit/out/b11/x/report-wc.json`; wp and wc-api compare with b11 only. '
          'Kind a lines: project.py kept all of them (the raw jsonl has the same count of `m=perf` lines, all `tier=a`: wp 361, wc 4543, wc-api 530; the projection files hold the same), so the projected `perf-rc1212k*.txt` files are used. '
          'A test that failed in a `beforeAll` hook reports duration 0; for it the window is widened to the hook timeout (120 s). Seed and pre-seed requests lie before the run window and are in no test window. '
          'The stock column reads `full f/n fail` (stock full runs in which the test failed, of n) and `isolated f/n fail` (ev1130 isolated stock repeats that contained the test).\n')
sumry = {}
for arm, rp in (('wp', 'report-wp.json'), ('wc', 'report-wc.json'), ('wc-api', 'report-wc-api.json')):
    rep = report(f'{X}/{rp}')
    stats, rows, cnt, notes = table(arm, rep)
    sumry[arm] = (stats, cnt)
    md.append(f"\n## {arm} ({stats['expected']+stats['unexpected']+stats['skipped']} tests): {stats['expected']} expected, {stats['unexpected']} unexpected, {stats['skipped']} skipped\n")
    if rows:
        md.append('| spec | test | stock | earlier rows | window start; slowest server request in window | class |')
        md.append('| --- | --- | --- | --- | --- | --- |')
        md += rows
    else:
        md.append('No failing test.')
    md.append('')
    sk = [t for t in rep[1] if t['status'] == 'skipped']
    if sk:
        md.append('Skipped: ' + '; '.join(esc(t['file']) + ' | ' + esc(t['title'])[:90] for t in sk) + '.')
    closed = [t for t in tests_bad(rep) if re.search(r'browser has been closed|Target closed', t['err'])]
    if arm != 'wp':
        ea = [t for t in tests_bad(rep) if any(_st(r, t['file'], t['title']) == 'FAIL' for r in earlier[arm].values() if r is not None)]
        md.append(f'Failing now and failing in at least one earlier row: {len(ea)} of {len(tests_bad(rep))}; failing only now: {len(tests_bad(rep))-len(ea)}.')
    if closed:
        md.append('Failures whose error is a closed browser or context (harness, no server request involved): ' + '; '.join(esc(t['title'])[:60] + f" ({t['dur']:.0f} ms)" for t in closed) + '.')
    md.append('Counts: ' + (', '.join(f'{k} {v}' for k, v in sorted(cnt.items())) or 'none') + '.')
    md.append(f'Needle events inside the arm window ({hhmm(WIN[arm][0])} to {hhmm(WIN[arm][1])}): {evarm(arm) or "none"}.')
    if notes:
        md.append('Events inside failing-test windows: ' + '; '.join(notes) + '.')
md.append('\n## Perf summary per arm (Workers Logs `m=perf` lines of the arm site)\n')
md.append('Primary window is the job\'s arm window (seed, prepare and run). The run-only window (suite start to exit) follows.\n')
for arm in ('wp', 'wc', 'wc-api'):
    a, b = WIN[arm]
    md.append(f'- **{arm}** arm window {hhmm(a)} to {hhmm(b)}: ' + summ(inwin(PERF[arm], a, b)))
    if arm in RUNWIN:
        a, b = RUNWIN[arm]
        md.append(f'  - run only {hhmm(a)} to {hhmm(b)}: ' + summ(inwin(PERF[arm], a, b)))
open(OUT + '/README.md', 'w').write('\n'.join(md) + '\n')
print('\n'.join(l for l in md if l.startswith(('Counts', 'Needle', '- **', '  - ', '## '))))
