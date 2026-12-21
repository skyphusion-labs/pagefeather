"""Reconcile one isolated 8-SKU window against the primary, including missing replies."""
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


def reconcile(run, initial, final, replicas):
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
            require((info['reader'] is not None) == replicas, 'wrong read path')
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
    endings = []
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
        v, seen = 6, {6}
        while v in edges:
            v = edges.pop(v)
            require(v not in seen, 'commit cycle')
            seen.add(v)
        require(not edges and all(x in seen for x in aborted), 'disconnected history')
        pair = 'Version'+str(v), 'Pair'+str(v)
        require(heads[pid] == pair, 'durable product mismatch')
        require(final['products'][slot] == [pid, *pair, sku], 'WooCommerce readback mismatch')
        endings.append(v)
    strict = False
    if not failed:
        # The serial-order check also validates read intervals and rollback observations.
        serial = check(run, replicas=replicas)
        require([v for _, v in serial] == endings, 'serial order and database disagree')
        strict = True
    return dict(receipts=len(writes), unmatched=missing, recovered=recovered, heads=endings, strict=strict)


if __name__ == '__main__':
    args = sys.argv[1:]
    if len(args) != 4 or args[0] not in ('a', 'b') or not __debug__:
        raise SystemExit('python3 reconcile.py a|b client.json initial.json final.json (without -O)')
    data, initial, final = [json.loads(open(p).read()) for p in args[1:]]
    require(not data['quota_stop'] and len(data['runs']) == 1, 'incomplete trial')
    result = reconcile(data['runs'][0], initial, final, args[0] == 'b')
    print(json.dumps(result))
    sys.exit(0 if result['strict'] else 1)
