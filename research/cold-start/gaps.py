#!/usr/bin/env python3
"""Experiment 2a: the log export and the decision. README.md holds the rules. gaps.mjs takes the samples.

    python3 -B gaps.py logs  --setup setup.json --run run.jsonl --out logs.jsonl   (CF_OBS_READ_TOKEN, CLOUDFLARE_ACCOUNT_ID)
    python3 -B gaps.py judge --run run.jsonl --logs logs.jsonl [--run second.jsonl --logs second-logs.jsonl]   files only

`logs` keeps ids, numbers, how each invocation ended, and three kinds of log line: a marked page, an alarm, and a start of PHP. It never saves a URL,
a header or any other text. The second run is the one doubling of the sample, and only after a first run that asks for it.
"""
import argparse, collections, importlib.util, json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('split', os.path.join(HERE, 'split.py'))
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)

ARMS, SAMPLES, NEEDED = ('shipped', 'out'), 10, 0.90
FIELDS = {'cold': ('m', 'id', 'at', 'obj', 'seq'), 'cold-alarm': ('m', 'obj'), 'boot': ('m',)}  # a boot line also has a URL: never kept
ALARM_BY = 120  # a request sets the shipped alarm at most 60 s ahead, so a gap of this length holds at least one


def project(event):
    """The whitelisted fields of one log event, or None. A line is told from the others of its invocation by its request id."""
    w, meta, src = event.get('$workers') or {}, event.get('$metadata') or {}, event.get('source')
    rid = meta.get('requestId') or w.get('requestId')
    if meta.get('type') == 'cf-worker-event':
        return {'rid': rid, 't': event.get('timestamp'), 'inv': 1, 'outcome': w.get('outcome')}
    if isinstance(src, str):
        try:
            src = json.loads(src)
        except ValueError:
            return None
    m = src.get('m') if isinstance(src, dict) else None
    if not isinstance(m, str) or m not in FIELDS:
        return None
    line = {k: src[k] for k in FIELDS[m] if isinstance(src.get(k), (int, float, str))}
    return {'rid': rid, 't': event.get('timestamp'), 'line': line}


def share(part, whole):
    return round(part / whole, 3) if whole else None


def check(rows):
    h = S.header(rows, ('result', 'trial'))
    want = {(arm, g): h['samples'] for arm in ARMS for g in h['gaps']}
    got = collections.Counter((r['arm'], r['gap']) for r in rows if r['t'] == 'gap' and r['result'])
    if got != want:
        raise SystemExit('refused: a gap does not have %d samples in each arm' % h['samples'])
    if h['purpose'] == 'result' and h['samples'] != SAMPLES:
        raise SystemExit('refused: a result has %d samples of each gap in each arm' % SAMPLES)
    return h


def objects(rows):
    """The object that answered for each site. Two sites never share one, so it tells the sites of two runs apart."""
    return {(r['arm'], r['copy']): r['object']['obj'] for r in rows if r['t'] in ('gap', 'prime') and r.get('object')}


def decide(warm, n, doubled):
    """The fixed rules. warm[arm, gap] is how many of the n gaps stayed warm."""
    nine = lambda arm, gap: 10 * warm[arm, gap] >= 9 * n
    if not all(nine(arm, 3) for arm in ARMS):
        return 'control failed: something other than quiet ends PHP, so #394 comes first'
    if 2 * (n - warm['shipped', 60]) >= n:
        return 'go on to 2b'
    if nine('shipped', 60) and nine('shipped', 300):
        return 'drop 2b: quiet is not the cause, so the work goes to #394'
    return 'drop 2b: under half of the 60 s gaps ended cold after the doubling' if doubled else 'double the sample once, then decide'


def read(rows, logs):
    """Each counted gap with the alarms inside it, and how much of the log could be read."""
    pages, started, alarms, ended = collections.defaultdict(list), set(), [], {}
    for e in logs:
        if e.get('inv'):
            ended[e['rid']] = e.get('outcome')
            continue
        m = e['line']['m']
        if m == 'boot':
            started.add(e['rid'])
        elif m == 'cold-alarm':
            alarms.append(e)
        elif e['line'].get('at') == 'object':
            pages[e['line']['id']].append(e)
    asked = {r['id']: r for r in rows if r['t'] in ('gap', 'prime')}
    gaps = []
    for r in rows:
        if r['t'] != 'gap' or not r['result']:
            continue
        a, b = pages.get(r['before'], []), pages.get(r['id'], [])
        g = dict(r, joined=bool(a and b))
        if g['joined']:
            # Both ends and the alarms are on Cloudflare's clock. An alarm during the first page counts as inside.
            obj, lo, hi = a[0]['line'].get('obj'), min(e['t'] for e in a), min(e['t'] for e in b)
            inside = [e for e in alarms if e['line'].get('obj') == obj and lo <= e['t'] <= hi]
            g.update(alarms=len(inside), started=sum(e['rid'] in started for e in inside),
                     notOk=[ended[e['rid']] for e in inside if ended.get(e['rid'], 'ok') != 'ok'])
        gaps.append(g)
    # The start of PHP by a page is known from the page itself, so it tests whether a start can be seen in the log.
    boots = [i for i, r in asked.items() if r.get('boot') == 1 and i in pages]
    return gaps, (sum(any(e['rid'] in started for e in pages[i]) for i in boots), len(boots))


def judge(runs):
    """runs: one or two (rows, logs), in the order they were taken."""
    heads = [check(rows) for rows, _ in runs]
    if not all(rows[-1].get('build') for rows, _ in runs):
        raise SystemExit('refused: a run does not say which build it tested')
    h, bad = heads[0], []
    if len(runs) > 2 or (len(runs) == 2 and {x['purpose'] for x in heads} != {'result'}):
        raise SystemExit('refused: the sample is doubled once, with two result runs')
    if len(runs) == 2:
        (one, _), (two, _) = runs
        if heads[0]['run'] == heads[1]['run'] or two[0]['at'] < one[-1]['at']:
            raise SystemExit('refused: the second run must come after the first')
        if any(heads[0][k] != heads[1][k] for k in ('settings', 'gaps', 'sites')) or one[-1]['build'] != two[-1]['build'] or objects(one) != objects(two):
            raise SystemExit('refused: the two runs do not have the same build, sites and settings')
        alone = judge(runs[:1])['next']
        if alone != 'double the sample once, then decide':
            raise SystemExit('refused: the first run does not ask for a doubling (%s)' % alone)
    gaps, seen, boots = [], 0, 0
    for rows, logs in runs:
        g, (s, b) = read(rows, logs)
        gaps, seen, boots = gaps + g, seen + s, boots + b
    n = h['samples'] * len(runs)
    out = {'purpose': h['purpose'], 'samples': n, 'build': runs[0][0][-1]['build'], 'settings': h['settings'], 'gaps': {}}
    warm = collections.Counter((g['arm'], g['gap']) for g in gaps if g['result'] == 'warm')
    for arm in ARMS:
        out['gaps'][arm] = {}
        for gap in h['gaps']:
            sel = [g for g in gaps if (g['arm'], g['gap']) == (arm, gap)]
            on = [g for g in sel if g['joined']]
            lost = [g for g in sel if g['result'] == 'lost']
            void = [r for rows, _ in runs for r in rows if r['t'] == 'gap' and not r['result'] and (r['arm'], r['gap']) == (arm, gap)]
            mem = {k: [g['memLive'] for g in sel if g['result'] == k and isinstance(g.get('memLive'), (int, float))] for k in ('warm', 'lost')}
            o = {'n': n, 'warm': warm[arm, gap], 'lost': len(lost), 'how': dict(collections.Counter(g['kind'] for g in lost)),
                 'memoryResets': sum(g.get('failed') == 'memory-reset' for g in sel),
                 'startedByAnother': sum(g.get('boot') == 0 for g in lost),  # PHP was lost, and not this page started it again
                 'joined': len(on), 'withAlarm': sum(g['alarms'] > 0 for g in on), 'alarms': sum(g['alarms'] for g in on),
                 'alarmStartedPhp': sum(g['started'] > 0 for g in on),
                 'alarmsNotOk': dict(collections.Counter(x for g in on for x in g['notOk'])),  # a memory reset of an alarm shows here
                 'noAlarm': {'n': sum(not g['alarms'] for g in on), 'warm': sum(not g['alarms'] and g['result'] == 'warm' for g in on)},
                 'notSamples': dict(collections.Counter(r['why'] for r in void)), 'memLive': {k: S.summary(v) for k, v in mem.items() if v}}
            out['gaps'][arm][str(gap)] = o
            if len(on) < NEEDED * n:
                bad.append('%s, %s s: under 90%% of the gaps joined to the log (%d of %d)' % (arm, gap, len(on), n))
            elif arm == 'shipped' and gap >= ALARM_BY and o['withAlarm'] < NEEDED * len(on):
                bad.append('shipped, %s s: the log shows an alarm in only %d of %d gaps' % (gap, o['withAlarm'], len(on)))
            elif arm == 'out' and o['withAlarm']:
                out.setdefault('notes', []).append('out, %s s: %d gap(s) had an alarm all the same; read noAlarm too' % (gap, o['withAlarm']))
    out['startsSeen'] = {'n': boots, 'inLog': seen, 'share': share(seen, boots)}
    out['resetsOnOtherPages'] = sum(r.get('failed') == 'memory-reset' for rows, _ in runs for r in rows if r['t'] == 'prime' or (r['t'] == 'gap' and not r['result']))
    # With no start to test and no gap lost, no alarm can have started PHP either: that would have lost its gap.
    if seen < NEEDED * boots or (not boots and any(g['result'] == 'lost' for g in gaps)):
        bad.append('the log shows %d of the %d starts of PHP that the pages report' % (seen, boots))
    if h['purpose'] != 'result':
        bad.append('this is a trial: it shows that the tools work, and its numbers are thrown away')
    step = decide(warm, n, len(runs) == 2)
    # A page without any answer counts as lost, but it can also be the client's network. Such gaps must not decide.
    if step != decide(warm + collections.Counter((g['arm'], g['gap']) for g in gaps if g.get('kind') == 'no-answer'), n, len(runs) == 2):
        bad.append('the decision depends on gaps whose page gave no answer, which can also be a fault of the client')
    out['problems'] = bad
    out['next'] = None if bad else step
    return out


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('cmd', choices=('logs', 'judge'))
    ap.add_argument('--run', action='append', required=True)
    ap.add_argument('--logs', action='append', default=[])
    ap.add_argument('--setup')
    ap.add_argument('--out')
    a = ap.parse_args(argv)
    if a.cmd == 'logs':
        if not a.setup or not a.out or len(a.run) != 1:
            ap.error('logs needs --setup, --out and one --run')
        return S.save_logs(a.setup, S.lines(a.run[0]), a.out, project)
    if len(a.logs) != len(a.run):
        ap.error('judge needs one --logs for each --run')
    out = judge([(S.lines(r), S.lines(g)) for r, g in zip(a.run, a.logs)])
    print(json.dumps(out, indent=2))
    return 0 if out['next'] else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
