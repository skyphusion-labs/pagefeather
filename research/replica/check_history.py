"""Check successful mixed runs against a single serial order of unique commits."""
import json,sys
def check(run, replicas=True):
    assert run['admitted']==run['valid']==len(run['timeline']) and not run['errors']
    if run['mode']=='wide':
        assert {event[4]['slot'] for event in run['timeline']}==set(range(8))
        results=[]
        for slot in range(8):
            events=[e for e in run['timeline'] if e[4]['slot']==slot]
            results.append(check(dict(mode='woo',admitted=len(events),valid=len(events),timeline=events,errors={}), replicas=replicas))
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
            assert op=='read' and (info['reader'] is not None) == replicas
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
    assert not writes and len(rank)>1 and others
    constraints.extend((2*rank[v],start,end) for start,end,v in others)
    # No operation may finish before a strictly earlier group has begun.
    lower=0
    for group in sorted(set(g for g,_,_ in constraints)):
        batch=[(lo,hi) for g,lo,hi in constraints if g==group]
        assert min(hi for lo,hi in batch)>=lower,(group,lower)
        lower=max(lower,max(lo for lo,hi in batch))
    return len(rank)-1,v
if __name__=='__main__':
    for file in sys.argv[1:]:
        for run in json.load(open(file))['runs']:
            if run['mode'] in ('mixed','woo','wide'):print(check(run))
