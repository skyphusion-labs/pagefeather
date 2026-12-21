import json,time,threading,concurrent.futures as cf,os,statistics,urllib.request as u,http.client as http,collections,math,platform
def put(key,data):
 for n in range(4):
  try:
   with u.urlopen(u.Request(urls[key],method='PUT',data=json.dumps(data).encode()),timeout=15) as r:
    if r.status==200:return
  except Exception:time.sleep(2)
 raise RuntimeError('upload')
def cpu():
 v=list(map(int,open('/proc/stat').readline().split()[1:9]))
 return sum(v),v[3]+v[4]
import ssl,re
tls=ssl.create_default_context()
def pair(b,slot=0):
 j=json.loads(b)
 if 'sku' in j:
  assert j['sku']=='WC-TRIAL-'+str(slot+1) and j['prices']['price']==str((11+slot)*100)
  assert j['id']==(product_ids[slot] if slot else product_id)
  j={'title':{'rendered':j['name']},'content':{'rendered':j['description']}}
 n=int(re.fullmatch('Version([0-9]+)',j['title']['rendered'])[1])
 assert int(re.search(r'Pair([0-9]+)',j['content']['rendered'])[1])==n and n<90000
 return n
def summary(v):
 v=sorted(v)
 return {str(p):round(v[math.ceil(p*len(v)/100)-1],2) for p in (50,95,99,100)} if v else {}
def reset_store(mode):
 conn=http.HTTPSConnection(hosts[mode],timeout=60,context=tls)
 try:
  for slot in range(8 if mode=='wide' else 1):
   conn.request('POST','/commit/6/'+str(slot),b'n=1',headers={'Authorization':'Bearer '+key,'User-Agent':'Pagefeather-Research/1.0'})
   r=conn.getresponse();b=r.read()
   if r.status==429 or b'quota exceeded' in b.lower() or b'error code: 1027' in b.lower():
    stop.set()
    return
   assert r.status==200 and json.loads(b)['after']=='Version6'
 finally:conn.close()
def run(mode,n,seconds):
 events=[];loads=[];start=0;failures=[]
 wide=mode=='wide'
 store=wide or mode=='woo'
 mixed=mode=='mixed' or store
 host=hosts[mode]
 def ready():
  nonlocal start
  start=time.monotonic()
 gate=threading.Barrier(n+1,action=ready)
 def lane(i):
  conn=http.HTTPSConnection(host,timeout=35,context=tls)
  writer=mixed and i<4
  gate.wait();k=0
  while not stop.is_set() and time.monotonic()<start+seconds:
   k+=1
   op=['commit','savepoint','abort'][(k+i)%3] if writer else 'read'
   number=(90000 if op=='abort' else 1000)+4*k+i
   slot=(i+k)%8 if wide else 0
   if writer:path='/'+op+'/'+str(number)+('/'+str(slot) if wide else '')
   elif store:path='/wp-json/wc/store/v1/products/'+str(product_ids[slot] if wide else product_id)
   else:path='/wp-json/wp/v2/posts/1' if mixed else '/'
   t=time.monotonic();status='exception';info={};error='';ver=None;stage='connect';r=None
   try:
    conn.request('POST' if writer else 'GET',path,b'n=1' if writer else None,headers={'Authorization':'Bearer '+key,'User-Agent':'Pagefeather-Research/1.0'})
    stage='headers';r=conn.getresponse();stage='body';b=r.read();status=r.status;stage='validate'
    if status==429 or b'quota exceeded' in b.lower() or b'error code: 1027' in b:stop.set()
    if status!=200:error='http'+str(status)
    elif writer:
     j=json.loads(b);ver=number
     assert (not globals().get('ledger_trial') or j.get('intent')==number) and not j['error'] and j['during']=='Version'+str(number) and j['after']==(j['before'] if op=='abort' else j['during'])
     info=dict(before=int(j['before'][7:]),after=int(j['after'][7:]))
     if store:
      q=json.loads(r.getheader('x-trial-timing') or '{}')
      for field in ['waitMs','inMs','inboxMs','ahead','x-php-ms','x-d1-ms','floorMs','queueMs','turnMs']:
       if isinstance(q.get(field),(float,int)):info[field]=q[field]
      if globals().get('ledger_trial'):
       assert r.getheader('x-d1-failures','0')=='0'
      else:assert 'waitMs' in info and 'x-php-ms' in info
      if 'floorMs' in q:
       assert min(info[k] for k in ('floorMs','queueMs','turnMs'))>=0
    elif mixed:
     ver=pair(b,slot);info=dict(reader=r.getheader('x-pf-reader'),tables=r.getheader('x-pf-reader-tables'))
     if store:
      if globals().get('ledger_trial') and reader_count==0:
       info.update(json.loads(r.getheader('x-load-cache') or '{}'))
       assert info['reader'] is None
      else:info.update(json.loads(r.getheader('x-pf-reader-metrics') or '{}'))
      stage='reader-metrics'
      assert info['calls']>0
     if reader_count:assert info['reader'] in [str(j) for j in range(reader_count)]
    else:
     info=json.loads(r.getheader('x-trial') or '{}')
     assert b'Hello world!' in b and b'wp-block-post-title' in b and 'served' in info and info['n']>0
    if wide:info['slot']=slot
    if globals().get('ledger_trial') and status==200:info['boot']=r.getheader('x-boot')
   except Exception as e:
    error=type(e).__name__
    if isinstance(e,KeyError) and e.args[0] in ('calls','sku','price','prices','name','description','id','title','before','during','after','error'):error+=':'+e.args[0]
    conn.close()
   end=time.monotonic()
   events.append((t-start,end-start,op,status,error,ver,info))
   if error:
    failures.append(dict(start=round(t-start,5),end=round(end-start,5),op=op,slot=slot,lane=i,status=status,error=error,stage=stage,reader=info.get('reader'),
      version=number if writer else None,
      fallback=r.getheader('x-pf-fallback') if r else None,loss=r.getheader('x-write-loss') if r else None,
      reset=r.getheader('x-isolate-reset') if r else None,ray=r.getheader('cf-ray') if status!='exception' else None))
    time.sleep(.2)
  conn.close()
 with cf.ThreadPoolExecutor(n) as ex:
  tasks=[ex.submit(lane,i) for i in range(n)]
  gate.wait();a,b=cpu()
  while not all(f.done() for f in tasks):
   time.sleep(1);c,d=cpu();loads.append(round(100*(1-(d-b)/max(1,c-a)),1));a,b=c,d
  for f in tasks:f.result()
 valid=[e for e in events if not e[4]]
 result=dict(failures=failures,mode=mode,clients=n,seconds=seconds,admitted=len(events),valid=len(valid),drain=round(max([e[1] for e in events]+[seconds])-seconds,2),rps=round(sum(e[1]<=seconds for e in valid)/seconds,2),cpu=summary(loads),status=dict(collections.Counter(e[3] for e in events)),errors=dict(collections.Counter(e[4] for e in events if e[4])),latency_ms={})
 for op in sorted(set(e[2] for e in events)):
  group=[e for e in valid if e[2]==op];result['latency_ms'][op]=dict(count=len(group),ms=summary([1000*(e[1]-e[0]) for e in group]))
 if mixed:
  reads=[e for e in valid if e[2]=='read'];writes=[e for e in valid if e[2]!='read']
  if store:
   result['writerTiming']={key:summary([e[6][key] for e in writes if key in e[6]]) for key in ['waitMs','inMs','inboxMs','ahead','x-php-ms','x-d1-ms','floorMs','queueMs','turnMs']}
   result['retained']=sum(e[6].get('retained',0) for e in reads)
   result['joined']=sum(bool(e[6].get('joined')) for e in reads)
   result.update(phases={k:summary([e[6][k] for e in reads if k in e[6]]) for k in ['queue','sync','render','hits','calls','rows']},cacheHits=sum(e[6]['hits'] for e in reads),warmReads=sum(e[6]['hits']>0 for e in reads),partial=sum(e[6].get('partial',0)>0 for e in reads))
  result.update(readers=dict(collections.Counter(e[6]['reader'] for e in reads)),tables=dict(collections.Counter(e[6]['tables'] for e in reads)),overlap=sum(any(e[0]<w[1] and e[1]>w[0] for w in writes) for e in reads),timeline=[[round(t,5),round(end,5),op,v,info] for t,end,op,_,_,v,info in valid])
 else:
  result.update(metrics={k:summary([e[6][k] for e in valid if isinstance(e[6].get(k),(float,int))]) for k in ['php','db','lock','n']},served=dict(collections.Counter(str(e[6]['served']) for e in valid)),boots=sum(e[6]['boot'] for e in valid))
 return result
try:
 stop=threading.Event()
 try:pair(b'{"title":{"rendered":"Version3"},"content":{"rendered":"Pair4"}}')
 except AssertionError:pass
 else:raise RuntimeError('negative control')
 results=dict(cpu_count=os.cpu_count(),utc=time.strftime('%FT%TZ',time.gmtime()),runs=[])
 put('start',results)
 for mode,n,seconds in plan:
  if stop.is_set():break
  if results['runs'] and mode in ('wide','woo'):
   reset_store(mode)
   if stop.is_set():
    results['quota_stop']=True
    break
  results['runs'].append(run(mode,n,seconds));results['quota_stop']=stop.is_set()
  put('progress',results)
 put('result',results)
except Exception as e:put('error',type(e).__name__)
