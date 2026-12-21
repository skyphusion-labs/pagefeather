"""Pin one replica and check restart, lag and interrupted transfer on a private store."""
import sys,time
from woo import hit,s,BadResponse

def verify(host):
    pid=(s/(host+'.product')).read_text()
    def post(path):return hit(host,path)[0]
    def direct(n,slot=0):
        data=post('/direct/'+pid+'/'+str(slot))
        product=data['product']
        assert product['name']=='Version'+str(n) and 'Pair'+str(n) in product['description']
        assert product['sku']=='WC-TRIAL-1' and product['prices']['price']=='1100'
        return data['metrics']
    def commit(n):
        j=post('/commit/'+str(n))
        assert not j['error'] and j['after']==j['during']=='Version'+str(n)
    def identity(target):return post('/identity/'+target)['id']
    def restart(target):
        before=identity(target)
        assert post('/restart/'+target)['disconnected']
        time.sleep(1)
        assert identity(target)!=before
    hit(host,'/wp-json/wc/store/v1/products/'+pid,True)
    commit(6)
    direct(6)
    for n in range(20,54):
        commit(n)
        direct(n,1)
    lag=direct(53)
    assert lag['rows']>1 and not lag['partial'],lag
    restart('0')
    direct(53)
    commit(54)
    restart('primary')
    fresh=direct(54)
    assert fresh['rows']>160
    commit(55)
    before=post('/interrupt/primary')['id']
    # The primary aborts after capture and before delivery. Only a complete
    # response or an explicit failure is allowed. Never accept a stale page.
    try:
        product,_,_=hit(host,'/wp-json/wc/store/v1/products/'+pid)
        assert product['name']=='Version55' and 'Pair55' in product['description']
    except BadResponse as exc:
        assert exc.args[0] in (500,502,503)
        print('interrupted request failed explicitly',flush=True)
    assert identity('primary')!=before
    assert direct(55)['rows']>160
    assert post('/abort/999')['after']=='Version55'
    direct(55)
    hit(host,'/wp-json/wc/store/v1/products/'+pid,True)
    commit(6)
    direct(6)
    print('PASS lag, replica restart, primary restart, interrupted transfer, rollback',flush=True)
if __name__=='__main__':verify(sys.argv[1])
