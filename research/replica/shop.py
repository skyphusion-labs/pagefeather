"""Use the guest Store API and verify persistence independently through WooCommerce."""
import http.client,json,sys
from woo import s,tok,hit
def checkout(host):
    pid=json.loads((s/(host+'.ids')).read_text())[8]
    before=hit(host,'/audit/0')[0]['stock']
    headers={'Authorization':'Bearer '+tok,'Content-Type':'application/json'}
    def cart(path,body=None):
        c=http.client.HTTPConnection(host,timeout=120) if host.startswith('127.') else http.client.HTTPSConnection(host,timeout=120)
        c.request('POST' if body else 'GET',path,json.dumps(body) if body else None,headers)
        r=c.getresponse()
        raw=r.read()
        print(path,r.status,flush=True)
        assert r.status in (200,201), (path,r.status,raw[:100])
        for h in ['Cart-Token','Nonce']:
            if r.getheader(h):headers[h]=r.getheader(h)
        return json.loads(raw)
    assert cart('/cart')['items_count']==0
    assert headers['Nonce'] and headers['Cart-Token']
    assert cart('/cart/add-item',dict(id=pid,quantity=2))['items_count']==2
    assert cart('/cart')['items_count']==2
    addr=dict(first_name='Ada',last_name='Test',address_1='1 Worker Way',city='Austin',state='TX',postcode='78701',country='US',phone='5555550100')
    order=cart('/checkout',dict(billing_address=dict(addr,email='test@example.invalid'),shipping_address=addr,payment_method='cod'))
    assert order['order_id']>0
    audit=hit(host,'/audit/'+str(order['order_id']))[0]
    assert audit['stock']==before-2 and audit['items']==2 and float(audit['total'])==38 and audit['state']=='processing',audit
    print('verified order and stock',before,audit,flush=True)
if __name__=='__main__':checkout(sys.argv[1])
