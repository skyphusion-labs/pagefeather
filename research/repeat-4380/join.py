"""One class for each request, from the client result, the exported logs and the SQL receipts.

    python3 -B join.py --client client.json --logs site.jsonl --logs dispatcher.jsonl [--audit final.json] [--out joined.jsonl]

The classes: completed (the client got an answer), never-started (the dispatcher sent it, the site Worker has no
start line), queue (PHP run queue), connect, query, finished-late, cancelled, unknown. A missing line is never
guessed: with too little evidence the class is unknown."""
import argparse
import collections
import json
import sys

CLASSES = ('completed', 'never-started', 'queue', 'connect', 'query', 'finished-late', 'cancelled', 'unknown')


def message(event):
    """The line a Worker logged, from a telemetry export event or a bare line."""
    if not isinstance(event, dict):
        return {}
    for key in ('source', 'message'):
        v = event.get(key)
        if isinstance(v, str):
            try:
                v = json.loads(v)
            except ValueError:
                continue
        if isinstance(v, dict) and ('m' in v):
            return v
    return event if 'm' in event else {}


def invocation(event):
    for key in ('$metadata', '$workers'):
        v = (event.get(key) or {}).get('requestId')
        if v:
            return v
    return None


def index(events):
    """Lines by request id, and every line of an invocation (lock and perf lines carry no request id)."""
    by_id = collections.defaultdict(lambda: dict(disp={}, obs={}, calls=set()))
    by_call = collections.defaultdict(list)
    outcome = {}
    for e in events:
        line, call = message(e), invocation(e)
        o = (e.get('$workers') or {}).get('outcome')
        if call and o:
            outcome[call] = o
        if call and line.get('m') in ('php-lock', 'perf'):
            by_call[call].append((e.get('timestamp'), line))
        if line.get('m') in ('obs', 'disp-req') and line.get('id'):
            r = by_id[line['id']]
            if line['m'] == 'obs':
                r['obs'][line.get('at')] = dict(line, ts=e.get('timestamp', line.get('t')))
                if call:
                    r['calls'].add(call)
            else:
                r['disp'][line.get('at')] = line
    return by_id, by_call, outcome


def queued_at(lines, ts):
    """True when the invocation waited for the PHP run lock at time ts: a queued line, and no grant or release yet."""
    if ts is None:
        return any(l.get('event') == 'queued' for _, l in lines) and not any(l.get('event') in ('granted', 'released') for _, l in lines)
    seen = [l.get('event') for t, l in lines if l.get('m') == 'php-lock' and t is not None and t <= ts]
    return 'queued' in seen and not any(x in seen for x in ('granted', 'released', 'shed'))


def classify(request, rec, lines, outcomes):
    """(class, detail) for one client request."""
    obs, disp = rec['obs'], rec['disp']
    abort, settle = obs.get('abort'), obs.get('settle')
    detail = dict(dispatcher=bool(disp.get('start')), start=bool(obs.get('start')), settle=bool(settle), abort=bool(abort),
                  phaseAtAbort=abort.get('phase') if abort else None, outcome=sorted(set(outcomes)))
    if request['status'] is not None:
        return 'completed', detail
    if not obs:
        return ('never-started' if disp.get('start') else 'unknown'), detail
    if abort and abort.get('phase') == 'none':
        detail['queuedAtAbort'] = queued_at(lines, abort.get('ts'))
        if detail['queuedAtAbort']:
            detail['phaseAtAbort'] = 'queue'
    if settle:
        return 'finished-late', detail
    if abort:
        if abort.get('phase') in ('connect', 'query'):
            return abort['phase'], detail
        return ('queue' if detail.get('queuedAtAbort') else 'cancelled'), detail
    if queued_at(lines, None):
        return 'queue', detail
    if 'canceled' in outcomes:
        return 'cancelled', detail
    return 'unknown', detail


def join(client, events, audit=None):
    by_id, by_call, outcome = index(events)
    receipts = {int(r['intent']) for r in audit['receipts']} if audit else None
    rows = []
    for q in client['requests']:
        rec = by_id.get(q['id']) or dict(disp={}, obs={}, calls=set())
        lines = [x for c in rec['calls'] for x in by_call.get(c, [])]
        kind, detail = classify(q, rec, lines, [outcome[c] for c in rec['calls'] if c in outcome])
        perf = next((l for _, l in lines if l.get('m') == 'perf'), {})
        row = dict(id=q['id'], op=q['op'], status=q['status'], error=q['error'], stage=q['stage'], clientMs=q['ms'], cls=kind, **detail,
                   **{k: v for k, v in rec['obs'].get('settle', {}).items() if k in ('ageMs', 'connectMs', 'queryMs')},
                   **{k: perf[k] for k in ('lockWaitMs', 'ocCalls', 'ocHits') if k in perf})
        if receipts is not None and q.get('number') is not None:
            row['receipt'] = q['number'] in receipts
        rows.append(row)
    full = sum(r['dispatcher'] and r['start'] and (r['settle'] or r['abort']) for r in rows)
    unattributed = max([l.get('unknownCalls', 0) for r in by_id.values() for l in r['obs'].values()] or [0])
    summary = dict(requests=len(rows), classes={c: sum(r['cls'] == c for r in rows) for c in CLASSES},
                   failed={c: sum(r['cls'] == c and bool(r['error']) for r in rows) for c in CLASSES},
                   fullRecord=full, fullRecordShare=round(full / len(rows), 4) if rows else 0,
                   failedWithoutStart=sum(bool(r['error']) and not r['start'] for r in rows), maxUnknownCallsPerIsolate=unattributed)
    return summary, rows


def main(argv):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--client', required=True)
    p.add_argument('--logs', action='append', required=True)
    p.add_argument('--audit')
    p.add_argument('--out')
    a = p.parse_args(argv)
    events = [json.loads(line) for path in a.logs for line in open(path) if line.strip()]
    summary, rows = join(json.load(open(a.client)), events, json.load(open(a.audit)) if a.audit else None)
    if a.out:
        with open(a.out, 'x') as f:
            f.writelines(json.dumps(r) + '\n' for r in rows)
    print(json.dumps(summary, indent=2))


if __name__ == '__main__':
    main(sys.argv[1:])
