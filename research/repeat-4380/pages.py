"""#4408: forced reads on both routes of a --pages deploy, and what the logs say about each.

    python3 -B pages.py run --config client.config.json --mysql-cnf mysql.cnf --database NAME --out pages.json
    python3 -B pages.py report --client pages.json --logs site.jsonl [--out rows.jsonl]

The route "pages" is a guest page view with a new URL each time: it misses the page cache and goes through the cached
Pages entrypoint. The route "default" is the product read the gate always had. For each route:
  queue  three times: the table lock held 20 s, 24 reads that each leave after 1 s; then 10 reads after the release.
  beat   once: the lock held 20 s, 6 reads with x-pf-beat (the first waits 35 s, the control; five leave after 3 s);
         then 12 reads that print the beat counts their isolates hold."""
import argparse
import collections
import concurrent.futures as cf
import json
import secrets
import sys
import time

from forced import Lock
from join import invocation, message
from load import AGENT, PRODUCT_IDS, connect

ROUTES = ('pages', 'default')


def path_of(route, i):
    if route == 'pages':
        return '/?pf4408=' + secrets.token_hex(16)
    return '/wp-json/wc/store/v1/products/%d' % PRODUCT_IDS[i % 8]


def one(config, route, kind, i, limit, beat=False):
    rid = '%s-pg-%s-%s-%d-%s' % (config['window'], route, kind, i, secrets.token_hex(8))
    headers = {'Authorization': 'Bearer ' + config['load_key'], 'User-Agent': AGENT, 'x-perf-id': rid}
    if beat:
        headers['x-pf-beat'] = '1'
    conn = connect(config['origin'], limit)
    t, sent = time.monotonic(), time.time()
    row = dict(id=rid, route=route, kind=kind, limit=limit, status=None, error='', entrypoint=None, cache=None)
    try:
        conn.request('GET', path_of(route, i), headers=headers)
        r = conn.getresponse()
        row.update(status=r.status, entrypoint=r.getheader('x-entrypoint'), cache=r.getheader('cf-cache-status'))
        r.read()
    except Exception as e:
        row['error'] = type(e).__name__
    finally:
        conn.close()  # the client leaves: this is the disconnect under test
    row.update(utc=round(sent, 3), ms=round(1000 * (time.monotonic() - t), 1))
    return row


def locked(take_lock, hold, jobs):
    """Run the jobs while the lock is held, then release it after `hold` seconds."""
    lock = take_lock()
    started = time.monotonic()
    try:
        with cf.ThreadPoolExecutor(len(jobs)) as ex:
            rows = [j.result() for j in [ex.submit(job) for job in jobs]]
            time.sleep(max(0, hold - (time.monotonic() - started)))
    finally:
        lock.release()
    return rows


def run(config, take_lock, bursts=3, waiters=24, hold=20, rest=45, say=print):
    rows = []
    for route in ROUTES:
        # a booted PHP first: with the lock held, a cold isolate waits in its boot and not in the run queue
        rows += [one(config, route, 'warm', i, 35) for i in range(8)]
        say(route, 'warm', dict(collections.Counter(r['status'] for r in rows[-8:])))
        for b in range(bursts):
            got = locked(take_lock, hold, [lambda i=i, b=b: one(config, route, 'left', b * 100 + i, 1) for i in range(waiters)])
            after = [one(config, route, 'after', b * 100 + i, 35) for i in range(10)]
            say(route, 'burst', b, 'left without an answer', sum(r['status'] is None for r in got), 'follow-ups', dict(collections.Counter(r['status'] for r in after)))
            rows += got + after
            time.sleep(rest)
        got = locked(take_lock, hold, [lambda i=i: one(config, route, 'beat', i, 35 if i == 0 else 3, beat=True) for i in range(6)])
        time.sleep(rest)
        rows += got + [one(config, route, 'state', i, 35) for i in range(12)]
        say(route, 'beat batch done')
    return rows


def count(values):
    return dict(collections.Counter(str(v) for v in values))


def report(client, events):
    lines = collections.defaultdict(list)  # id -> (line, platform outcome)
    calls = collections.defaultdict(set)  # id -> invocations
    by_call = collections.defaultdict(list)
    for e in events:
        line, call = message(e), invocation(e)
        w = e.get('$workers') or {}
        if line.get('m') in ('obs', 'pages', 'beat') and line.get('id'):
            lines[line['id']].append((line, w.get('outcome')))
            if call and line.get('at') != 'state' and line.get('m') != 'beat':
                calls[line['id']].add(call)
        elif line.get('m') == 'php-lock' and call:
            by_call[call].append(line)
    rows = []
    for q in client['requests']:
        got = lines.get(q['id'], [])
        lock = [l for c in calls.get(q['id'], ()) for l in by_call.get(c, [])]
        has = lambda m, at: any(l['m'] == m and l.get('at') == at for l, _ in got)
        outcome = lambda m: next((o for l, o in got if l['m'] == m and l.get('at') == 'start'), None)
        beats = {}
        for l, _ in got:
            if l['m'] == 'beat':
                b = beats.setdefault(l['entry'], dict(logged=0, held=None, done=None))
                if l['at'] == 'tick':
                    b['logged'] = max(b['logged'], l['n'])
                else:
                    b['held'], b['done'] = max(b['held'] or 0, l['n']), bool(b['done']) or l['done']
        rows.append(dict(
            q, gatewayStart=has('obs', 'start'), gatewaySignal=has('obs', 'abort'), gatewaySettle=has('obs', 'settle'),
            gatewayOutcome=outcome('obs'), pagesStart=has('pages', 'start'), pagesSignal=has('pages', 'abort'),
            pagesSettle=has('pages', 'settle'), pagesOutcome=outcome('pages'), beats=beats,
            lock=['%s%s' % (l.get('event'), ':' + l['why'] if l.get('why') else '') for l in lock],
            shedWaitMs=[l.get('waitMs') for l in lock if l.get('event') == 'shed'],
            ranMs=[l.get('ranMs') for l in lock if l.get('event') == 'released']))
    summary = {}
    for route in ROUTES:
        mine = [r for r in rows if r['route'] == route]
        left = [r for r in mine if r['kind'] == 'left' and r['status'] is None]
        after = [r for r in mine if r['kind'] == 'after']
        inner = 'pages' if route == 'pages' else 'gateway'
        summary[route] = dict(
            left=len(left),
            gateway=dict(start=sum(r['gatewayStart'] for r in left), signalFired=sum(r['gatewaySignal'] for r in left),
                         ranToEnd=sum(r['gatewaySettle'] for r in left), outcome=count(r['gatewayOutcome'] for r in left)),
            pages=dict(start=sum(r['pagesStart'] for r in left), signalFired=sum(r['pagesSignal'] for r in left),
                       ranToEnd=sum(r['pagesSettle'] for r in left), outcome=count(r['pagesOutcome'] for r in left)),
            # cancelled by the platform, and the PHP lock logged nothing that ends its wait
            cancelledLockNotTold=sum(r[inner + 'Outcome'] == 'canceled' and 'queued' in r['lock']
                                     and not any(x.startswith(('granted', 'shed', 'released')) for x in r['lock']) for r in left),
            lockEventsLeft=count(x for r in left for x in r['lock']),
            lockEventsAll=count(x for r in mine for x in r['lock']),
            maxShedWaitMs=max([w for r in left for w in r['shedWaitMs'] if w is not None], default=None),
            maxRanMs=max([w for r in mine for w in r['ranMs'] if w is not None], default=None),
            after=dict(requests=len(after), status=count(r['status'] for r in after), maxMs=max([r['ms'] for r in after], default=None),
                       entrypoint=count(r['entrypoint'] for r in after), cache=count(r['cache'] for r in after)),
            beat=[dict(limit=r['limit'], status=r['status'], gatewayOutcome=r['gatewayOutcome'], pagesOutcome=r['pagesOutcome'], beats=r['beats'])
                  for r in mine if r['kind'] == 'beat'])
    return summary, rows


def main(argv):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('action', choices=('run', 'report'))
    p.add_argument('--config')
    p.add_argument('--mysql-cnf')
    p.add_argument('--database')
    p.add_argument('--mysql', default='mysql')
    p.add_argument('--client')
    p.add_argument('--logs', action='append')
    p.add_argument('--out')
    a = p.parse_args(argv)
    if a.action == 'run':
        config = json.load(open(a.config))
        command = [a.mysql, '--defaults-extra-file=' + a.mysql_cnf, a.database]
        rows = run(config, lambda: Lock(command))
        with open(a.out, 'x') as f:
            json.dump(dict(requests=rows), f)
        return
    events = [json.loads(line) for path in a.logs for line in open(path) if line.strip()]
    summary, rows = report(json.load(open(a.client)), events)
    if a.out:
        with open(a.out, 'x') as f:
            f.writelines(json.dumps(r) + '\n' for r in rows)
    print(json.dumps(summary, indent=2))


if __name__ == '__main__':
    main(sys.argv[1:])
