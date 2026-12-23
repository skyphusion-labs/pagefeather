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

# One product that no commit reached: its own result, never a pass, and never in the way of a real fault (#4391).
quiet, quiet_end = deepcopy(run), deepcopy(end)
quiet['timeline'] = [e for e in quiet['timeline'] if not (e[4]['slot'] == 3 and e[2] != 'read')]
quiet['timeline'] += [[1, 2, 'abort', 90003, dict(slot=3, before=6, after=6)]]
for e in quiet['timeline']:
    if e[4]['slot'] == 3 and e[2] == 'read':
        e[3] = 6
quiet.update(valid=23, admitted=23)
quiet_end['receipts'] = [r for r in quiet_end['receipts'] if r['lane'] != 3] + [dict(intent=90003, lane=3, kind='abort', prior_version=6)]
quiet_end['products'][3] = [23, 'Version6', 'Pair6', 'WC-TRIAL-4']
quiet_end['heads'][3] = dict(ID=23, post_title='Version6', post_content='Pair6')
out = reconcile(quiet, start, quiet_end, True)
assert out['result'] == 'coverage incomplete' and not out['strict'] and out['audited']
assert out['coverage'] == ['no committed write on product 4'] and out['uncommitted'] == 1
assert reconcile(run, start, end, True)['result'] == 'pass'
for case in ('read', 'durable'):
    bad, bad_end = deepcopy(quiet), deepcopy(quiet_end)
    if case == 'read':
        next(e for e in bad['timeline'] if e[4]['slot'] == 3 and e[2] == 'read')[3] = 103
    else:
        bad_end['heads'][3]['post_content'] = 'Pair103'
    try:
        reconcile(bad, start, bad_end, True)
    except (ValueError, AssertionError):
        continue
    raise AssertionError('a wrong value passed in a window with a quiet product: ' + case)
print('a product with no committed write is coverage incomplete; a wrong value still fails')

# One lost reply with no receipt: the order check is skipped, so the window is "not audited", and reads are still checked.
dropped, dropped_end = deepcopy(quiet), deepcopy(quiet_end)
dropped['timeline'] = [e for e in dropped['timeline'] if not (e[4]['slot'] == 0 and e[2] == 'abort')]
dropped.update(valid=22, admitted=23, failures=[dict(version=90000, slot=0, op='abort')], errors={'timeout': 1})
dropped_end['receipts'] = [r for r in dropped_end['receipts'] if r['intent'] != 90000]
out = reconcile(dropped, start, dropped_end, True)
assert out['result'] == 'not audited' and not out['strict'] and not out['audited'], out
assert out['coverage'] == ['no committed write on product 4'] and out['unmatched'] == [90000]
next(e for e in dropped['timeline'] if e[4]['slot'] == 1 and e[2] == 'read')[3] = 4242
try:
    reconcile(dropped, start, dropped_end, True)
except ValueError:
    pass
else:
    raise AssertionError('a read of 4242 passed in a window with a failed request')

# A product with an abort and no read, and one with no request at all, are named and not a data fault.
for events, products in ((('read',), [4]), (('read', 'abort'), [4])):
    bad, bad_end = deepcopy(quiet), deepcopy(quiet_end)
    bad['timeline'] = [e for e in bad['timeline'] if not (e[4]['slot'] == 3 and e[2] in events)]
    bad.update(valid=len(bad['timeline']), admitted=len(bad['timeline']))
    if 'abort' in events:
        bad_end['receipts'] = [r for r in bad_end['receipts'] if r['lane'] != 3]
    out = reconcile(bad, start, bad_end, True)
    assert out['result'] == 'coverage incomplete' and out['audited'], out
    assert out['coverage'] == ['no committed write on product %d' % n for n in products] + ['no read on product %d' % n for n in products]
# A value that a commit before the window left is a stale read, and the error says so.
earlier, bad = dict(intent=50, lane=1, kind='commit', prior_version=6), deepcopy(run)
next(e for e in bad['timeline'] if e[4]['slot'] == 1 and e[2] == 'read')[3] = 50
before, after = deepcopy(start), deepcopy(end)
before['receipts'].append(earlier)
after['receipts'].append(earlier)
try:
    reconcile(bad, before, after, True)
except ValueError as error:
    assert str(error) == 'a read saw a value from before the window', error
else:
    raise AssertionError('a read of a value from before the window passed')
print('a failed request gives not audited; reads are still checked; an unreached product is named')
