"""Reset committed versions on the test store. Verify all active SKUs on replicas."""
import sys,json,concurrent.futures as cf
from woo import hit,s

def prime(host,count=96):
    ids=json.loads((s/(host+'.ids')).read_text())
    for slot in range(8):
        v=hit(host,'/commit/6/'+str(slot))[0]
        assert v['after']=='Version6' and not v['error']
    def check(i):
        slot=i%8
        j,r,m=hit(host,'/wp-json/wc/store/v1/products/'+str(ids[slot]))
        assert r and m['calls'] and j['id']==ids[slot]
        assert j['name']=='Version6' and 'Pair6' in j['description']
        assert j['sku']=='WC-TRIAL-'+str(slot+1) and j['prices']['price']==str((11+slot)*100)
        return r,m['hits']
    with cf.ThreadPoolExecutor(6) as pool:
        outcomes=list(pool.map(check,range(count)))
    hits=sum(n for _,n in outcomes)
    print('primed',count,len(set(r for r,_ in outcomes)),hits,flush=True)
    assert hits>0
if __name__=='__main__':prime(sys.argv[1])
