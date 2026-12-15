#!/usr/bin/env python3
"""rc1212-b13 failure classes (WfP tier b-dosql). Read-only; writes README.md next to this script.
Run: python3 -I classify.py   (paths below are fixed for this run)"""
import json, gzip, os, re, glob, collections, datetime as dt

B = '/Users/conrad/scratch/rc1212-lead11/kit/out/b13'
B12 = '/Users/conrad/scratch/rc1212-lead11/kit/out/b12/x'
B11 = '/Users/conrad/scratch/rc1212-lead11/kit/out/b11/x'
X, WL = B + '/x', B + '/wl'
PERFD = os.path.dirname(os.path.abspath(__file__))
R = '/Users/conrad/scratch/rc1212-lead12/pf/docs/results-raw'
OUT = os.path.dirname(os.path.abspath(__file__))
SLOW = 2000
NEEDLES = ('write-loss', 'isolate-reset', 'memory-reset', 'php-fatal', 'overloaded',
           'object-deadline', 'statement-failure', 'query-timeout', 'x-write-loss', 'x-platform-error',
           'frame-recover', 'frame-stranded', 'frame-rollback-failed', 'frame-stranded-refused')
LOSS = ('write-loss', 'memory-reset', 'php-fatal', 'frame-recover', 'x-write-loss', 'x-platform-error')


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
    for l in open(f'{PERFD}/perf-rc1212{n}.txt'):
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
            nm = s.get('@event') or m
            if nm in NEEDLES:
                if nm == 'frame-recover':
                    nm = 'frame-recover(active=%s)' % s.get('active')
                E.append((d['timestamp'], nm, s.get('class')))
            msg = s.get('message', '')
            if re.search(r'fatal|write[-_ ]loss|memory limit|isolate', msg, re.I):
                E.append((d['timestamp'], 'msg:' + msg[:40], None))
        elif isinstance(s, str) and re.search(r'fatal|write[-_ ]loss|memory', s, re.I):
            E.append((d['timestamp'], 'str:' + s[:40], None))
    return E


PERF = {'wp': perf('da'), 'wc': perf('db'), 'wc-api': perf('dc')}
EV = {'wp': events('da'), 'wc': events('db'), 'wc-api': events('dc')}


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
    bt = sum(1 for d in L if d.get('boot'))
    return (f'perf lines {n}; phpMs p50 {pct(ph,50):.0f}, p95 {pct(ph,95):.0f}, max {max(ph):.0f}; '
            f'dbN mean {sum(dn)/n:.1f} (dbMs is 0 on this tier: no per-statement time); '
            f'cold boots (boot=1) {bt} ({100*bt/n:.1f}%); phpMs >= {SLOW}: {sum(1 for x in ph if x>=SLOW)}')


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
    if fn == 0 and not iso:
        return 'not in stock results', False
    s = f'full {ff}/{fn} fail'
    if iso:
        s += f'; isolated {iff}/{len(iso)} fail'
    return s, (ff + iff) > 0


earlier = {'wp': {}, 'wc': {}, 'wc-api': {}}
earlier['wc']['cf1209 kind a (PlanetScale)'] = safe(f'{R}/cf1209/kinda-wc/results-wc.json.gz')


def walkrep(p):
    rr = []
    for sx in jload(p)['suites']:
        walk(sx, [], rr)
    return {(t['file'], t['title']): {'passed': 'expected', 'skipped': 'skipped'}.get(t['status'], 'unexpected') for t in rr}


def tryrep(p):
    try:
        return walkrep(p)
    except Exception:
        return None


for a, fn in (('wp', 'report-wp.json'), ('wc', 'report-wc.json'), ('wc-api', 'report-wc-api.json')):
    earlier[a]['b11 A (Azure)'] = tryrep(f'{B11}/{fn}')
    earlier[a]['b12 kind a (Azure)'] = tryrep(f'{B12}/{fn}')
for a, d in (('wp', 'wp'), ('wc', 'wc'), ('wc-api', 'wc-api')):
    earlier[a]['bl1203 b-dosql'] = tryrep(f'{R}/bl1203/bdosql/{d}/report.json.gz')
    if a == 'wc-api':
        earlier[a]['bl1203 b-dosql repeat'] = tryrep(f'{R}/bl1203/bdosql-repeat/wc-api/report.json.gz')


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
        elif t['dur'] < 1000:  # any other hook failure also reports duration 0: window to the start of the next test
            nxt = [u['start'] for u in tests if u['start'] > a]
            b = (min(nxt) if nxt else a + 123000) + 0
        w = inwin(P, a, b)
        slow = max(w, key=lambda d: d.get('phpMs', 0) or 0) if w else None
        ev = [e for e in E if a <= e[0] <= b and e[1] != 'frame-recover(active=0)' and not e[1].startswith('msg:')]
        sc, sfail = stockcell(arm, (t['file'], t['title']))
        if sfail:
            cls = 'SUITE'
        elif slow and (slow.get('phpMs') or 0) >= SLOW:
            cls = 'LATENCY (#1078)'
        else:
            cls = 'OPEN'
        err5 = re.search(r'status code 5\d\d|Received: 5\d\d', re.sub(r'\x1b\[[0-9;]*m', '', t['err']))
        if cls != 'SUITE' and err5 and ev:  # the test's own error is a 5xx and the window holds a loss event: not latency
            cls = 'OPEN'
        if cls != 'SUITE' and ev:
            cls += ' + EVENT ' + ','.join(sorted({e[1] for e in ev}))
        flag = ''
        if any(e[1] in ('write-loss', 'x-write-loss', 'memory-reset') for e in ev):
            flag += ' [write-loss in window]'
        if any(e[1].startswith('frame-recover(active=1)') or e[1] == 'frame-stranded-refused' for e in ev):
            flag += ' [frame rollback in window]'
        if err5:
            flag += ' [5xx in test error]'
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
                    f"{hhmm(a)}; {esc(sl)} | {esc(', '.join(f'{k} {v}' for k, v in sorted(collections.Counter(e[1] for e in ev).items())) or 'none')} | {cls.split(' (')[0].split(' +')[0]}{flag} |")
        cnt[cls.split(' (')[0].split(' +')[0]] += 1
        if 'write-loss in window' in flag:
            cnt['(of which write-loss in window)'] += 1
        if '5xx in test error' in flag:
            cnt['(of which 5xx in test error)'] += 1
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
md.append('# rc1212-b13 failure classes (WfP tier b-dosql, built-in Durable Object SQLite, RC2 5c54b93d)\n')
md.append('Read-only analysis of one run (rc1212-b13); box outputs from `kit/out/b13`. **Method.** Failing tests are those with Playwright status `unexpected` in each arm\'s `report-*.json`. '
          'The window of a test is its `startTime` to start + duration + 3 s, joined by time to the `m=perf` lines of the arm\'s site in Workers Logs (the `ts` of the line); '
          'the slowest request is the largest `phpMs` line in that window (method, path without query, ms; the method comes from the event\'s platform metadata, because b-dosql perf lines carry no method key). Classes follow `docs/results-raw/ev1130/README.md` and `cf1209/README.md`: '
          'SUITE (the test fails on stock: ev1130 and cf1209 stock full runs, and the ev1130 isolated stock repeats; wp has no isolated repeats; a Playwright serial group that skips its later tests after an earlier failure is also SUITE, harness cause), '
          f'LATENCY (#1078; not SUITE and the largest phpMs in the window is {SLOW} ms or more), OPEN (neither). NOT REPRODUCED cannot apply: this is one run with no repeat. '
          'A strict-mode alert failure is flagged when the Playwright error is a strict-mode violation on `getByRole(\'alert\')` (the 2 s result-count live region effect of the cf1209 kind a wc row). '
          f'Event needles searched in the raw jsonl over each window: {", ".join(NEEDLES)} (a `frame-recover` is named with its `active` value), and any log text with fatal, write loss or memory in it. '
          'Earlier rows: the cf1209 WfP kind a wc run (PlanetScale), b11 approach A (Azure eastus), rc1212-b12 kind a (Azure eastus), and the bl1203 b-dosql run and its repeat (the same tier as this run), read from `kit/out/b11/x`, `kit/out/b12/x` and `docs/results-raw/bl1203`. '
          'Perf lines: `project-d.py` keeps only `m=perf` lines (no `tier` key on this tier) on an allowlist of numeric keys plus path and method; the projected `perf-rc1212d{a,b,c}.txt` files are used (wp 336, wc 4085, wc-api 703 lines; the raw jsonl has the same counts of `m=perf` events). '
          'Perf lines carry no `status` or `wallMs` and `dbMs` is 0 on this tier (no per-statement time), so 5xx counts come from the `answered` field of write-loss events and the `status` field of php-fatal events, not from perf lines. '
          'A test that failed in a `beforeAll` hook reports duration 0; for it the window is widened to the hook timeout (120 s). Seed and pre-seed requests lie before the run window and are in no test window. '
          'The stock column reads `full f/n fail` (stock full runs in which the test failed, of n) and `isolated f/n fail` (ev1130 isolated stock repeats that contained the test).\n')
md.append('\n## wc arm run length: no time cap was hit\n')
md.append('The wc arm ran 59.7 min (Playwright `duration` 3579944 ms) and the report shows 8 skipped tests. Neither is a time cap. Evidence: (1) the per-arm limit of this job is `ARM_SECS=14400` (4 h; `conditions.txt` line 5), applied as `timeout "$ARM_SECS" bash vps-run.sh run ...` (`tests/conformance/box-job.sh:628`); a timeout would end the arm with exit 124 and fail the job (`box-job.sh:630-631`), but `job.log:108` reads `arm wc_run_exit:1` (Playwright exit for failing tests) and `conditions.txt` reads `job failures: none`. '
          '(2) Playwright has no run-level limit here: the generated config (`runner.py:486`, `workers: 1, retries: 0`) sets none, and `report-wc.json` `config` reads `globalTimeout: 0` and `maxFailures: 0` (0 is off). '
          '(3) The run reached its last test: test 229 `logged-in customer can comment on a post` started 22:12:25Z and the arm exited 22:12:41Z; all 229 tests are in the report. The 59.7 min is the sum of 229 sequential tests on one worker. '
          '(4) The 8 skipped tests are `product/update-variations.spec.ts` tests 196 to 203 (`run-wc.log:677-684`, marked `-`). They were skipped at 22:07:32Z, 5 min before the end, when test 195 `can individually edit variations` failed in a hook with duration 0 (`TypeError: Cannot read properties of undefined (reading \'data\')`, `run-wc.log:676`); Playwright skips the rest of a serial group after a failed hook. The suite then ran tests 204 to 229. The b12 run skipped 3 tests of the same spec the same way. '
          'These 8 are SUITE (harness) skips that follow one failed hook, not tests cut by a run-level time limit; the hook failure itself is the row `can individually edit variations` below.\n')
sumry = {}
for arm, rp in (('wp', 'report-wp.json'), ('wc', 'report-wc.json'), ('wc-api', 'report-wc-api.json')):
    rep = report(f'{X}/{rp}')
    stats, rows, cnt, notes = table(arm, rep)
    sumry[arm] = (stats, cnt)
    md.append(f"\n## {arm} ({stats['expected']+stats['unexpected']+stats['skipped']} tests): {stats['expected']} expected, {stats['unexpected']} unexpected, {stats['skipped']} skipped\n")
    if rows:
        md.append('| spec | test | stock | earlier rows | window start; slowest server request in window | log events in window | class |')
        md.append('| --- | --- | --- | --- | --- | --- | --- |')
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
        md.append(esc('Events inside failing-test windows: ' + '; '.join(notes) + '.'))
md.append('\n## Perf summary per arm (Workers Logs `m=perf` lines of the arm site)\n')
md.append('Primary window is the job\'s arm window (seed, prepare and run). The run-only window (suite start to exit) follows.\n')
for arm in ('wp', 'wc', 'wc-api'):
    a, b = WIN[arm]
    md.append(f'- **{arm}** arm window {hhmm(a)} to {hhmm(b)}: ' + summ(inwin(PERF[arm], a, b)))
    if arm in RUNWIN:
        a, b = RUNWIN[arm]
        md.append(f'  - run only {hhmm(a)} to {hhmm(b)}: ' + summ(inwin(PERF[arm], a, b)))

md.append('\n## Data-loss scan per arm window (raw Workers Logs events of the arm site)\n')
for arm in ('wp', 'wc', 'wc-api'):
    a, b = WIN[arm]
    c = collections.Counter(e[1] for e in EV[arm] if a <= e[0] <= b)
    md.append(f'- **{arm}** ({hhmm(a)} to {hhmm(b)}): ' + (', '.join(f'{k} {v}' for k, v in sorted(c.items())) or 'none'))
    n5 = []
    for l in open(f'{WL}/rc1212{ {"wp":"da","wc":"db","wc-api":"dc"}[arm] }.jsonl'):
        d = json.loads(l); s_ = d.get('source')
        if isinstance(s_, dict) and a <= d['timestamp'] <= b:
            st = s_.get('answered') if s_.get('m') == 'write-loss' else s_.get('status') if s_.get('m') == 'php-fatal' else None
            if isinstance(st, int) and st >= 500:
                n5.append((s_['m'], st))
    md.append(f'  - 5xx answers named by those events: {len(n5)} ' + str(dict(collections.Counter(n5))))

# ---- frame-recover section
md.append('\n## frame-recover events (wc arm: 60; all arms: wp %d, wc %d, wc-api %d)\n' % tuple(sum(1 for e in EV[x] if e[1].startswith('frame-recover') and WIN[x][0] <= e[0] <= WIN[x][1]) for x in ('wp', 'wc', 'wc-api')))
md.append('`frame-recover` is logged by `recover()` in `runtime/undo-log.mjs` (lines 777, 784, 819), which runs once per isolate, before the first request reads the database (lines 759 to 762: `if (recovered) return null`). '
          'It is the start-up check of the request-frame undo log: did the previous isolate die while a write frame was open? The field `active` says. '
          '`active:0` (lines 777 and 784) means no frame was open: either no undo tables exist yet (`tables:false`, line 777) or the frame was closed (line 784); nothing is undone and no data is touched. It is a routine isolate start (a cold or reset isolate), not a loss. '
          '`active:1` (line 819) means the previous isolate died with a frame open; recovery undid that frame\'s row writes (`undone` rows, `undoTo` at line 805, listed per row in `frame-recover-rows`, line 818) and marked the frame `rolled-back`. '
          'That is the recovery working as designed: the request that was open when the isolate died is reverted. It marks a lost request, not a lost commit: '
          'the table below shows each `active:1` event next to the `write-loss` or refused 503 (`frame-stranded-refused`) that answered the request (one of 17 has none within 5 s: a cron leg or an earlier request). The `write-loss` event is the product\'s own signal that a request\'s writes may be partly saved (`runtime/write-loss.mjs:1-13`: statements before an isolate memory reset are durable, later ones fail), answered 500 "The request did not complete, and some changes may have been saved" (`write-loss.mjs:15`). So the 46 `active:0` events are not a loss; each `active:1` event is one isolate memory reset mid-write whose open frame was undone on the next start and whose request the client saw as a 500 or 503. Whether rows written before the reset stay is the write-loss question, and this scan reports the events, not row counts.\n')
md.append('| arm | time (UTC) | active | undone rows | write-loss within 5 s before | inside a failing test window |')
md.append('| --- | --- | --- | --- | --- | --- |')
WINS = {}
for arm, rp in (('wp', 'report-wp.json'), ('wc', 'report-wc.json'), ('wc-api', 'report-wc-api.json')):
    WINS[arm] = [(t['start'], t['start'] + (t['dur'] if t['dur'] >= 1000 else 0) + 3000, t['title']) for t in report(f'{X}/{rp}')[1] if t['status'] not in ('passed', 'skipped')]
RAW = {}
for arm, n in (('wp', 'da'), ('wc', 'db'), ('wc-api', 'dc')):
    for l in open(f'{WL}/rc1212{n}.jsonl'):
        d = json.loads(l); s_ = d.get('source')
        if isinstance(s_, dict) and s_.get('m') in ('frame-recover', 'write-loss', 'frame-stranded-refused') and WIN[arm][0] <= d['timestamp'] <= WIN[arm][1]:
            RAW.setdefault(arm, []).append((d['timestamp'], s_))
for arm in ('wp', 'wc', 'wc-api'):
    L = sorted(RAW.get(arm, []), key=lambda x: x[0])
    for t_, s_ in L:
        if s_['m'] == 'frame-recover' and s_.get('active') == 1:
            wl = [x for x in L if x[1]['m'] in ('write-loss', 'frame-stranded-refused') and t_ - 5000 <= x[0] <= t_]
            wl_s = '; '.join(f"{x[1]['m']} {x[1].get('method','')} {x[1].get('path','')} answered {x[1].get('answered')}".replace('  ', ' ') for x in wl) or 'none'
            inw = [w[2][:60] for w in WINS[arm] if w[0] <= t_ <= w[1]]
            md.append(f"| {arm} | {hhmm(t_)} | 1 | {s_.get('undone')} | {esc(wl_s)} | {esc('; '.join(inw)) or 'no'} |")
act0 = {arm: sum(1 for t_, s_ in RAW.get(arm, []) if s_['m'] == 'frame-recover' and s_.get('active') == 0) for arm in ('wp', 'wc', 'wc-api')}
md.append(f"\n`active:0` counts in the arm windows: {act0}. None is a loss.")
open(OUT + '/README.md', 'w').write('\n'.join(md) + '\n')
print('\n'.join(l for l in md if l.startswith(('Counts', 'Needle', '- **', '  - ', '## '))))
