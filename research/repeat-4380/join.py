"""One class for each request, from the client result, the exported logs and the SQL receipts.

    python3 -B join.py --client client.json --logs site.jsonl --logs dispatcher.jsonl [--audit final.json] [--out joined.jsonl]

Exit 1 when a leave run has a reason in summary.stop: a hold that ran or is unknown, fewer than 3 ended holds, or a
stayed request over 35 s with no ended run on its isolate inside its lock wait.

Each request gets two fields.
  outcome   completed (the client got an answer), never-started (the dispatcher sent it, the site Worker has no start
            line), finished-late (the site Worker answered after the client left), cancelled (a disconnect or a platform
            cancel and no answer), unknown.
  waitedIn  for a request with no answer to the client, where it was at the client's deadline D (the client's ms):
            queue (PHP run queue), connect, query, other, unknown. waitedFrom says which rule decided.
The rule for waitedIn, first match:
  1. abort    an abort line with phase query or connect names that phase when it was open for 80% or more of D. A
              connect older than the runtime's connect limit (3 s) is not named: the runtime gave up on it. An abort
              with no open phase is queue if the lock lines show the run waiting then. Else rule 2 is applied, and then
              it is other, or unknown when the wait is not known.
  2. lock     a wait of 80% or more of D, or a granted line later than D: queue. The wait is lockWaitMs; without
              the perf line, the time from the queued to the granted line. An abort line with an open
              phase that rule 1 did not name is unknown from here.
  3. totals   without an abort line, when ageMs >= D and lockWaitMs is known: connectMs or queryMs that is 80% or
              more of ageMs names it. lockWaitMs + connectMs + queryMs of 20% or less of ageMs is other. Anything
              between is unknown.
  4. lock     no settle line and a queued line with no grant or release: queue.
A missing line is never guessed. An id with two lines of one kind, or site lines from two invocations, is unknown in
both fields and counted: another caller can write lines with an id it guessed."""
import argparse
import collections
import json
import sys

OUTCOMES = ('completed', 'never-started', 'finished-late', 'cancelled', 'unknown')
WAITS = ('queue', 'connect', 'query', 'other', 'unknown')
CONNECT_LIMIT_MS = 3000  # runtime/connector.mjs CONNECT_MS, the same on both arms
DOMINANT = 0.8
MIN_ENDED = 3  # ended holds a leave run needs
TIMEOUTS = ('connect-timeout', 'query-timeout', 'db-end-timeout')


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
    """Lines by request id, and every line of an invocation (lock, perf and timeout lines carry no request id)."""
    by_id = collections.defaultdict(lambda: dict(disp={}, obs={}, calls=set(), ambiguous=False))
    by_call = collections.defaultdict(list)
    outcome = {}
    for e in events:
        line, call = message(e), invocation(e)
        o = (e.get('$workers') or {}).get('outcome')
        if call and o:
            outcome[call] = o
        if call and line.get('m') in ('php-lock', 'perf') + TIMEOUTS:
            by_call[call].append((e.get('timestamp'), line))
        if line.get('m') in ('obs', 'disp-req') and line.get('id'):
            r = by_id[line['id']]
            kind = 'obs' if line['m'] == 'obs' else 'disp'
            if line.get('at') in r[kind]:
                r['ambiguous'] = True  # never choose between two lines
                continue
            r[kind][line.get('at')] = dict(line, ts=e.get('timestamp', line.get('t')))
            if kind == 'obs' and call:
                r['calls'].add(call)
                r['ambiguous'] |= len(r['calls']) > 1
    return by_id, by_call, outcome


def queued_at(lines, ts):
    """True when the invocation waited for the PHP run lock at time ts: a queued line, and no grant or release yet."""
    if ts is None:
        return any(l.get('event') == 'queued' for _, l in lines) and not any(l.get('event') in ('granted', 'released', 'shed') for _, l in lines)
    seen = [l.get('event') for t, l in lines if l.get('m') == 'php-lock' and t is not None and t <= ts]
    return 'queued' in seen and not any(x in seen for x in ('granted', 'released', 'shed'))


def waited(deadline, obs, lines, perf):
    """(waitedIn, waitedFrom) at the client's deadline. See the rule in the module text."""
    abort, settle, start = obs.get('abort'), obs.get('settle'), obs.get('start')
    open_phase = idle = False
    if abort:
        phase, open_ms = abort.get('phase'), abort.get('phaseMs') or 0
        open_phase = phase != 'none'
        named = phase == 'query' or (phase == 'connect' and open_ms <= CONNECT_LIMIT_MS)
        if named and open_ms >= DOMINANT * deadline:
            return phase, 'abort'
        if phase == 'none':
            if queued_at(lines, abort.get('ts')):
                return 'queue', 'abort'
            idle = True  # the run may have had the lock only for the last moment: rule 2 first
    lock = perf.get('lockWaitMs')
    wait = lock
    if wait is None:  # the perf line is lost: the two lock lines give the same wait
        at = {l.get('event'): t for t, l in lines if l.get('m') == 'php-lock' and t is not None}
        if 'queued' in at and 'granted' in at:
            wait = at['granted'] - at['queued']
    began = (start or {}).get('ts')
    if wait is not None and wait >= DOMINANT * deadline:
        return 'queue', 'lock'
    if began is not None and any(l.get('event') == 'granted' and t is not None and t > began + deadline for t, l in lines):
        return 'queue', 'lock'
    if open_phase:
        return 'unknown', None
    if idle:
        # With the wait unknown, a missing queued line proves nothing.
        return ('other', 'abort') if wait is not None else ('unknown', None)
    if settle and not abort:
        age = settle.get('ageMs') or 0
        if lock is not None and age >= deadline > 0:
            for kind in ('connect', 'query'):
                if settle.get(kind + 'Ms', 0) >= DOMINANT * age:
                    return kind, 'totals'
            if lock + settle.get('connectMs', 0) + settle.get('queryMs', 0) <= (1 - DOMINANT) * age:
                return 'other', 'totals'
    elif not settle and queued_at(lines, None):
        return 'queue', 'lock'
    return 'unknown', None


def classify(request, rec, lines, outcomes):
    """(outcome, waitedIn, detail) for one client request."""
    obs, disp = rec['obs'], rec['disp']
    abort, settle = obs.get('abort'), obs.get('settle')
    detail = dict(dispatcher=bool(disp.get('start')), start=bool(obs.get('start')), settle=bool(settle), abort=bool(abort),
                  phaseAtAbort=abort.get('phase') if abort else None,
                  phaseMs=abort.get('phaseMs') if abort else None, platform=sorted(set(outcomes)), waitedFrom=None)
    answered = request['status'] is not None
    if rec['ambiguous']:
        return 'unknown', None if answered else 'unknown', detail
    if answered:
        return 'completed', None, detail
    if not obs:
        return ('never-started' if disp.get('start') else 'unknown'), 'unknown', detail
    perf = next((l for _, l in lines if l.get('m') == 'perf'), {})
    waited_in, detail['waitedFrom'] = waited(request['ms'], obs, lines, perf)
    if settle:
        return 'finished-late', waited_in, detail
    if abort or 'canceled' in outcomes:
        return 'cancelled', waited_in, detail
    return 'unknown', waited_in, detail


def bursts(rows):
    """Case b of forced.py, for each burst: how many ran together on each isolate, and how many waited in the queue."""
    out = {}
    for r in rows:
        parts = r['id'].split('-forced-b-')
        if len(parts) == 2:
            burst = out.setdefault(parts[1].split('-')[0], dict(isolates=collections.Counter(), queue=0))
            burst['isolates'][r['iso'] or 'unknown'] += 1
            burst['queue'] += r['waitedIn'] == 'queue'
    return out


def hold_case(lines):
    """Where the client of a hold write was when it left, from the lock lines of its invocation. waited: still in the
    queue. ended: it held the run lock and the fix ended the run. ran: the run reached its own end. Else unknown."""
    lock = [l for _, l in lines if l.get('m') == 'php-lock']
    cancelled = any(l.get('event') == 'holder-cancelled' for l in lock)
    ended = any(l.get('event') in ('run-ended', 'stuck-released') and l.get('why') in (None, 'cancelled') for l in lock)
    shed = any(l.get('event') == 'shed' and l.get('why') == 'disconnect' for l in lock)
    released = any(l.get('event') == 'released' and l.get('outcome') in (None, 'ok') for l in lock)
    if shed:
        return 'unknown' if cancelled or ended or released else 'waited'
    if ended:
        return 'ended' if cancelled and not released else 'unknown'
    return 'ran' if released else 'unknown'


def cancelled_ends(events):
    """(isolate, log time) of each cancelled run that the fix ended."""
    return [(l.get('iso'), e.get('timestamp')) for e in events for l in [message(e)]
            if l.get('m') == 'php-lock' and l.get('event') in ('run-ended', 'stuck-released') and l.get('why') == 'cancelled']


def stops(rows):
    """Why a leave run cannot be judged a pass from these rows. Empty: go on."""
    out = []
    cases = collections.Counter(r['holdCase'] for r in rows if r['op'] == 'hold')
    out += ['%d hold(s) %s' % (cases[c], c) for c in ('ran', 'unknown') if cases[c]]
    if cases['ended'] < MIN_ENDED:
        out.append('%d hold(s) ended, need %d' % (cases['ended'], MIN_ENDED))
    return out


def over_35s(rows, events, waits):
    """Each request whose client stayed and waited over 35 s, with the ends of a cancelled run on its isolate inside
    its lock wait (1 s of slack), as ms from the start of the wait. waits: id to (waitMs, log time of the grant or
    shed line). Both ends of the comparison are log times. None in endsOnIsolate: nothing explains the wait."""
    ends = cancelled_ends(events)
    out = []
    for r in rows:
        if r.get('left') or r['clientMs'] <= 35000:
            continue
        wait, until = waits.get(r['id'], (None, None))
        since = None if until is None else until - wait
        mine = [round(t - since) for iso, t in ends if since is not None and t is not None and iso == r.get('runIso') and iso
                and since - 1000 <= t <= until + 1000]
        out.append(dict(id=r['id'], op=r['op'], status=r['status'], error=r['error'], clientMs=r['clientMs'],
                        lockWaitMs=r.get('lockWaitMs', wait), iso=r.get('runIso'), endsOnIsolate=mine or None))
    return out


def join(client, events, audit=None):
    by_id, by_call, outcome = index(events)
    receipts = {int(r['intent']) for r in audit['receipts']} if audit else None
    rows, mismatch = [], dict(compared=0, observerAbove=0, observerBelow=0)
    lock_waits = {}
    for q in client['requests']:
        rec = by_id.get(q['id']) or dict(disp={}, obs={}, calls=set(), ambiguous=False)
        lines = [x for c in rec['calls'] for x in by_call.get(c, [])]
        result, waited_in, detail = classify(q, rec, lines, [outcome[c] for c in rec['calls'] if c in outcome])
        perf = next((l for _, l in lines if l.get('m') == 'perf'), {})
        settle = rec['obs'].get('settle', {})
        if not rec['ambiguous'] and 'dbN' in perf and 'queries' in settle:
            mismatch['compared'] += 1
            mismatch['observerAbove'] += settle['queries'] > perf['dbN']
            mismatch['observerBelow'] += settle['queries'] < perf['dbN']
        row = dict(id=q['id'], op=q['op'], status=q['status'], error=q['error'], stage=q['stage'], clientMs=q['ms'],
                   outcome=result, waitedIn=waited_in, iso=rec['obs'].get('start', {}).get('iso'), **detail,
                   timeouts=[l['m'] for _, l in lines if l.get('m') in TIMEOUTS],
                   **{k: v for k, v in settle.items() if k in ('ageMs', 'connectMs', 'queryMs', 'queries')},
                   **{k: perf[k] for k in ('lockWaitMs', 'dbN', 'ocCalls', 'ocHits') if k in perf})
        row.update({k: q[k] for k in ('left', 'leftUtc', 'leftAfterMs') if k in q})
        # The isolate as the lock and perf lines name it. The observer's iso is another id for the same isolate.
        row['runIso'] = next((l['iso'] for _, l in lines if l.get('m') in ('php-lock', 'perf') and l.get('iso')), None)
        if q.get('left'):
            row['shedLeft'] = any(l.get('m') == 'php-lock' and l.get('event') == 'shed' and l.get('why') == 'disconnect'
                                  for _, l in lines)
        if receipts is not None and q.get('number') is not None:
            row['receipt'] = q['number'] in receipts
        if q['op'] == 'hold':
            row['holdCase'] = hold_case(lines)
        waits = [(l['waitMs'], t) for t, l in lines
                 if l.get('m') == 'php-lock' and l.get('event') in ('granted', 'shed') and 'waitMs' in l and t is not None]
        if waits:
            lock_waits[q['id']] = max(waits)
        rows.append(row)
    full = sum(r['dispatcher'] and r['start'] and (r['settle'] or r['abort']) for r in rows)
    unattributed = max([l.get('unknownCalls', 0) for r in by_id.values() for l in r['obs'].values()] or [0])
    failed = [r for r in rows if r['error'] and not r.get('left')]
    left = [r for r in rows if r.get('left')]
    summary = dict(requests=len(rows), outcome={c: sum(r['outcome'] == c for r in rows) for c in OUTCOMES},
                   failedOutcome={c: sum(r['outcome'] == c for r in failed) for c in OUTCOMES},
                   failedWaitedIn={c: sum(r['waitedIn'] == c for r in failed) for c in WAITS},
                   ambiguousIds=sum(r['ambiguous'] for r in by_id.values()),
                   fullRecord=full, fullRecordShare=round(full / len(rows), 4) if rows else 0,
                   failedWithoutStart=sum(not r['start'] for r in failed), maxUnknownCallsPerIsolate=unattributed,
                   queryCount=mismatch, timeoutLines=dict(collections.Counter(
                       l['m'] for x in by_call.values() for _, l in x if l.get('m') in TIMEOUTS)))
    if left:
        summary['left'] = dict(requests=len(left), op=dict(collections.Counter(r['op'] for r in left)),
                               outcome=dict(collections.Counter(r['outcome'] for r in left)),
                               waitedIn=dict(collections.Counter(str(r['waitedIn']) for r in left)))
        holds = [r for r in rows if r['op'] == 'hold']
        if holds:
            summary['holds'] = dict(collections.Counter(r['holdCase'] for r in holds))
        slow = over_35s(rows, events, lock_waits)
        summary['stayedOver35s'] = slow
        summary['stayedOver35sWithoutAnEnd'] = sum(not r['endsOnIsolate'] for r in slow)
    if left or any(r['op'] == 'hold' for r in rows):
        summary['stayedFailed'] = len(failed)
        summary['stop'] = stops(rows)
        unexplained = summary.get('stayedOver35sWithoutAnEnd', 0)
        if unexplained:
            summary['stop'].append('%d long wait(s) with no end' % unexplained)
    if bursts(rows):
        summary['caseB'] = bursts(rows)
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
    return 1 if summary.get('stop') else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
