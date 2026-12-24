"""Check successful mixed runs against a single serial order of unique commits."""
import argparse, json
from collections import Counter
def check(run, replicas=True, *, allow_primary=False, allow_gaps=False):
    if not __debug__:
        raise RuntimeError("history checks require assertions")
    count = run.get('readerCount', 16 if replicas else 0)
    assert type(count) is int and (1 <= count <= 16 if replicas else count == 0)
    assert not run.get('failures')
    assert run['admitted']==run['valid']==len(run['timeline']) and not run['errors']
    reads=[event[4] for event in run['timeline'] if event[2]=='read']
    assert reads or allow_gaps  # reconcile.py names a product that nothing reached
    if 'readCount' in run or 'fallbacks' in run:
        assert run.get('readCount') == len(reads)
        assert run.get('fallbacks') == dict(Counter(r['fallback'] for r in reads if 'fallback' in r))
        if replicas:
            assert run.get('readers') == dict(Counter(r['reader'] for r in reads if r['reader'] is not None))
    if run['mode']=='wide':
        slots={event[4]['slot'] for event in run['timeline']}
        assert slots<=set(range(8)) and (allow_gaps or len(slots)==8)
        results=[]
        for slot in range(8):
            events=[e for e in run['timeline'] if e[4]['slot']==slot]
            results.append(check(dict(mode='woo',admitted=len(events),valid=len(events),timeline=events,errors={},readerCount=count),
                                 replicas, allow_primary=allow_primary, allow_gaps=allow_gaps))
        return results
    writes={}
    others=[]
    for start,end,op,v,info in run['timeline']:
        assert start<=end
        if op in ('commit','savepoint'):
            assert v==info['after'] and info['before'] not in writes
            writes[info['before']]=(v,start,end)
        elif op=='abort':
            assert info['before']==info['after'] and v>=90000
            others.append((start,end,info['after']))
        else:
            assert op=='read' and type(v) is int and 0 <= v < 90000
            if not replicas:
                assert info['reader'] is None and 'fallback' not in info and info.get('tables') is None
            elif info['reader'] is None:
                assert allow_primary and info.get('fallback') in ('refused','overloaded','retryable','exception')
                assert not (set(info) - {'reader', 'slot', 'fallback', 'boot'})
            else:
                assert info['reader'] in {str(i) for i in range(count)} and 'fallback' not in info
                if run['mode']=='woo':
                    assert type(info.get('calls')) is int and info['calls'] > 0
            others.append((start,end,v))
    # Establish each value's valid window, including overlapping requests.
    rank={6:0}
    constraints=[]
    v=6
    while v in writes:
        nxt,start,end=writes.pop(v)
        assert nxt not in rank
        rank[nxt]=len(rank)
        constraints.append((2*rank[nxt]-1,start,end))
        v=nxt
    # Every value seen must be one of the order, also for a product with no committed write.
    assert not writes and (others or allow_gaps) and all(v in rank for start,end,v in others)
    constraints.extend((2*rank[v],start,end) for start,end,v in others)
    # No operation may finish before a strictly earlier group has begun.
    lower=0
    for group in sorted(set(g for g,_,_ in constraints)):
        batch=[(lo,hi) for g,lo,hi in constraints if g==group]
        assert min(hi for lo,hi in batch)>=lower,(group,lower)
        lower=max(lower,max(lo for lo,hi in batch))
    return len(rank)-1,v
if __name__=='__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--allow-primary', action='store_true',
                        help='audit marked primary fallbacks in the same version order as readers')
    parser.add_argument('files', nargs='+')
    args = parser.parse_args()
    for file in args.files:
        with open(file) as stream:
            report = json.load(stream)
        if report.get('quota_stop') or not report['runs']:
            raise SystemExit('incomplete run')
        mixed = [r for r in report['runs'] if r['mode'] in ('mixed','woo','wide')]
        if not mixed:
            raise SystemExit('no mixed histories')
        for run in mixed:
            result = check(run, allow_primary=args.allow_primary)
            print('audited primary' if args.allow_primary else 'strict', result)
