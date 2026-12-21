import os,json,secrets,http.client,sys,time,pathlib
os.umask(0o077)
s=pathlib.Path(os.environ['S'])
tok=json.loads((s/'tokens.json').read_text())['SPIKE_TOKEN']
class BadResponse(Exception):pass
def hit(url,path,primary=False):
 post=not path.startswith(('/wp-json/','/direct/'))
 c=http.client.HTTPConnection(url,timeout=110) if url.startswith('127.') else http.client.HTTPSConnection(url,timeout=150)
 c.request('POST' if post else 'GET',path,b'n=1' if post else None,{'x-probe-primary':'1' if primary else '0','Authorization':'Bearer '+tok,'User-Agent':'Pagefeather-Woo-Trial/1.0'})
 r=c.getresponse();b=r.read();rid=r.getheader('x-pf-reader');metrics=r.getheader('x-pf-reader-metrics')
 print(path,r.status,rid,metrics,b[:145],flush=True)
 if r.status==429 or b'quota exceeded' in b.lower() or b'error code: 1027' in b:raise RuntimeError('quota stop')
 if r.status!=200:raise BadResponse(r.status)
 return json.loads(b),rid,json.loads(metrics or '{}')
if __name__=='__main__' and len(sys.argv)>1:
 url=sys.argv[1]
 def q(path):return hit(url,path)[0]
 if 'resume' not in sys.argv and 'recheck' not in sys.argv:
  assert q('/_install')['installed']
  assert q('/_activate')['active']
 if 'recheck' in sys.argv:
  j=q('/catalog/0')
  assert j['count']==160
 for n in range(0 if 'recheck' in sys.argv else int(os.getenv('BATCHES','40'))):
  j=q('/catalog/'+str(n));assert j['active'] and j['count']>=4*(n+1) and j['id']>1
 assert j['count']==160 and len(set(j['ids']))==9 and min(j['ids'])>1
 (s/(url+'.ids')).write_text(json.dumps(j['ids']))
 pid=j['id'];(s/(url+'.product')).write_text(str(pid))
 for _ in range(3):hit(url,'/wp-json/wc/store/v1/products/'+str(pid),True)
 def check(n):
  v,r,m=hit(url,'/wp-json/wc/store/v1/products/'+str(pid))
  assert v['id']==pid and v['sku']=='WC-TRIAL-1' and v['name']=='Version'+str(n) and ('Pair'+str(n)) in v['description']
  assert r is not None and m['calls']>0
  return m['hits']
 assert q('/commit/1')['after']=='Version1';check(1)
 b=q('/abort/999');assert b['during']=='Version999' and b['after']=='Version1';check(1)
 assert q('/savepoint/6')['after']=='Version6';check(6)
 if not any(check(6) for _ in range(40)): raise AssertionError('no measured object cache hits')
 print('store verified',j,flush=True)
