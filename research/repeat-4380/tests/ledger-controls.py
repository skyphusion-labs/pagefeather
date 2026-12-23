"""Offline controls for reconcile.py. No network access or real store."""
from copy import deepcopy
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from reconcile import reconcile

def audit(version):
    products = [[i + 20, 'Version'+str(v), 'Pair'+str(v), 'WC-TRIAL-'+str(i+1)]
                for i, v in enumerate(version)]
    return dict(products=products, receipts=[], published=2609, count=2609, orders=900, error='',
                heads=[dict(ID=p[0], post_title=p[1], post_content=p[2]) for p in products])

start = audit([6]*8)
end = audit(range(100,108))
run = dict(mode='wide', timeline=[], failures=[], valid=24, admitted=24, errors={})
for slot in range(8):
    v = 100 + slot
    op = 'commit' if slot % 2 else 'savepoint'
    run['timeline'] += [[0, 1, op, v, dict(slot=slot, before=6, after=v)],
                        [1, 2, 'abort', 90000+slot, dict(slot=slot, before=v, after=v)],
                        [2, 3, 'read', v, dict(slot=slot, reader='1', calls=1)]]
    end['receipts'] += [dict(intent=v, lane=slot, kind=op, prior_version=6),
                        dict(intent=90000+slot, lane=slot, kind='abort', prior_version=v)]
assert reconcile(run, start, end, True)['strict']
direct = deepcopy(run)
for e in direct['timeline']:
    if e[2] == 'read':
        e[4]['reader'] = None
assert reconcile(direct, start, end, False)['strict']
lost = deepcopy(run)
lost['timeline'].pop(0)
lost.update(valid=23, failures=[dict(version=100, slot=0, op='savepoint')], errors={'timeout':1})
out = reconcile(lost, start, end, True)
assert not out['strict'] and out['recovered'] == [100]
for case in ('missing', 'duplicate', 'wrong-slot', 'stale', 'stock-pair', 'unknown', 'rollback'):
    bad = deepcopy(end)
    rows = bad['receipts']
    if case == 'missing': rows.pop()
    if case == 'duplicate': rows.append(rows[0])
    if case == 'wrong-slot': rows[0]['lane'] = 3
    if case == 'stale': bad['products'][1][1] = 'Version6'
    if case == 'stock-pair': bad['heads'][0]['post_content'] = 'Pair8'
    if case == 'unknown': rows.append(dict(intent=500, lane=0, kind='abort', prior_version=6))
    if case == 'rollback': rows[1]['kind'] = 'forbidden'
    try:
        reconcile(run, start, bad, True)
    except ValueError:
        continue
    raise AssertionError(case)
print('two routes, lost reply, seven negative controls passed')
fallback = deepcopy(run)
fallback['timeline'][2][4] = dict(slot=0,reader=None,fallback='overloaded')
def reject(data, allow_primary=True):
    try:
        reconcile(data,start,end,True,allow_primary=allow_primary)
    except (ValueError, AssertionError):
        return
    raise AssertionError('bad history accepted')
reject(fallback,False)
result = reconcile(fallback,start,end,True,allow_primary=True)
assert result['audited'] and not result['strict'] and result['fallbacks']=={'overloaded':1}
for reason in ('retryable','exception','refused'):
    marked = deepcopy(fallback)
    marked['timeline'][2][4]['fallback'] = reason
    assert reconcile(marked,start,end,True,allow_primary=True)['audited']
for case in ('missing','unknown','ambiguous','stale','missing-call'):
    bad = deepcopy(fallback)
    info = bad['timeline'][2][4]
    if case=='missing': del info['fallback']
    if case=='unknown': info['fallback']='other'
    if case=='ambiguous': info['reader']='2'
    if case=='stale': bad['timeline'][2][3]=6
    if case=='missing-call': del bad['timeline'][5][4]['calls']
    reject(bad)
assert not reconcile(lost,start,end,True,allow_primary=True)['audited']
print('strict and audited fallback controls passed')
