"""Reconcile one isolated 8-SKU window against the primary, including missing replies."""
import argparse
from collections import Counter
import json
import sys
from check_history import check


def require(ok, message):
    if not ok:
        raise ValueError(message)


def receipts(audit):
    require(not audit['error'] and audit['count'] == audit['published'] == 2609 and audit['orders'] == 900,
            'wrong store or incomplete audit')
    result = {}
    for row in audit['receipts']:
        n = int(row['intent'])
        require(n not in result, 'duplicate receipt')
        result[n] = int(row['lane']), row['kind'], int(row['prior_version'])
    return result


def reconcile(run, initial, final, replicas, *, allow_primary=False):
    require(__debug__ and run['mode']=='wide', 'need assertions and one wide trial')
    require(replicas or not allow_primary, 'fallback audit requires readers')
    fallbacks = Counter()
    baseline = receipts(initial)
    current = receipts(final)
    require(baseline.items() <= current.items(), 'existing receipt changed')
    require(len(initial['products']) == len(final['products']) == len(final['heads']) == 8, 'missing SKU')
    require(len({row[0] for row in initial['products']}) == 8, 'duplicate SKU')
    heads = {int(row['ID']): (row['post_title'], row['post_content']) for row in final['heads']}
    events = run['timeline']
    failed = run['failures']
    require(run['valid'] == len(events) and run['admitted'] == len(events) + len(failed), 'incomplete history')
    writes = {}
    for _, _, op, n, info in events:
        if op == 'read':
            if replicas and info['reader'] is None:
                require(allow_primary and info.get('fallback') in ('refused','overloaded','exception','retryable'),
                        'unaccounted primary read')
                fallbacks[info['fallback']] += 1
            else:
                require((info['reader'] is not None) == replicas and 'fallback' not in info, 'wrong read path')
            continue
        require(op in ('commit', 'savepoint', 'abort') and n not in writes, 'invalid writer')
        expected = info['slot'], op, info['before']
        require(current.get(n) == expected and n not in baseline, 'acknowledged write missing or changed')
        writes[n] = expected
    missing = []
    recovered = []
    for f in failed:
        if f['op'] == 'read':
            continue
        n = f['version']
        require(n not in writes and n not in missing and n not in baseline, 'reused writer id')
        if n not in current:
            missing.append(n)
            continue
        require(current[n][:2] == (f['slot'], f['op']), 'receipt does not match attempted write')
        writes[n] = current[n]
        recovered.append(n)
    require(set(current) - set(baseline) == set(writes), 'unexplained receipt')
    endings, uncommitted, unread = [], [], []
    for slot, (pid, title, content, sku) in enumerate(initial['products']):
        require((title, content, sku) == ('Version6', 'Pair6', 'WC-TRIAL-' + str(slot+1)), 'wrong seed')
        edges, aborted = {}, []
        for n, (lane, op, before) in writes.items():
            require(0 <= lane < 8, 'invalid slot')
            if lane != slot:
                continue
            if op == 'abort':
                aborted.append(before)
            else:
                require(before not in edges, 'forked commit chain')
                edges[before] = n
        if not edges:
            uncommitted.append(slot + 1)
        v, seen = 6, {6}
        while v in edges:
            v = edges.pop(v)
            require(v not in seen, 'commit cycle')
            seen.add(v)
        require(not edges and all(x in seen for x in aborted), 'disconnected history')
        # The receipts name every committed value, also when the order cannot be checked: no read may show another.
        values = [e[3] for e in events if e[2] == 'read' and e[4]['slot'] == slot]
        old = {n for n, (lane, op, _) in baseline.items() if lane == slot and op != 'abort'}
        require(all(x in seen or x not in old for x in values), 'a read saw a value from before the window')
        require(all(x in seen for x in values), 'a read saw a value that was never committed')
        if not values:
            unread.append(slot + 1)
        pair = 'Version'+str(v), 'Pair'+str(v)
        require(heads[pid] == pair, 'durable product mismatch')
        require(final['products'][slot] == [pid, *pair, sku], 'WooCommerce readback mismatch')
        endings.append(v)
    audited = False
    if not failed:
        # The serial-order check also validates read intervals and rollback observations.
        serial = check(run, replicas=replicas, allow_primary=allow_primary, allow_gaps=True)
        require([v for _, v in serial] == endings, 'serial order and database disagree')
        audited = True
    # A product that no commit or no read reached proves nothing: never a pass. Without the order check, neither does
    # the rest of the window, so "not audited" wins.
    coverage = (['no committed write on product %d' % n for n in uncommitted]
                + ['no read on product %d' % n for n in unread])
    strict = audited and not fallbacks and not coverage
    result = ('not audited' if not audited else 'not strict' if fallbacks
              else 'coverage incomplete' if coverage else 'pass')
    return dict(result=result, coverage=coverage, uncommitted=len(uncommitted), receipts=len(writes),
                unmatched=missing, recovered=recovered, heads=endings, strict=strict, audited=audited,
                fallbacks=dict(fallbacks))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--allow-primary',action='store_true',
                        help='audit bounded fallback reads on b without counting them as a strict pass')
    parser.add_argument('path', choices=['a','b'])
    parser.add_argument('files', nargs=3, metavar='FILE', help='client, initial audit and final audit JSON')
    args = parser.parse_args()
    data, initial, final = [json.loads(open(p).read()) for p in args.files]
    require(not data['quota_stop'] and len(data['runs']) == 1, 'incomplete trial')
    result = reconcile(data['runs'][0], initial, final, args.path == 'b', allow_primary=args.allow_primary)
    print(json.dumps(result))
    sys.exit(0 if result['audited' if args.allow_primary else 'strict'] and not result['coverage'] else 1)
