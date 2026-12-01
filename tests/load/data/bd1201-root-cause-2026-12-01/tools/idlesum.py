import json,datetime,sys
f=lambda t:datetime.datetime.fromtimestamp(t/1000,datetime.UTC).strftime('%H:%M:%S')
rows=[]; reqs=0
for l in open(sys.argv[1]):
    e=json.loads(l); s=e.get('source'); ts=e['timestamp']
    if not isinstance(s,dict): continue
    m=s.get('@event') or s.get('m')
    if m=='req': reqs+=1
    if m=='cron' and s.get('mark')=='start': rows.append((ts,'CRON-START %s %s id=%s'%(s.get('k'),s.get('hook'),s.get('id'))))
    elif m=='cron' and 'done' in s: rows.append((ts,'CRON-DONE legMs=%s wasm=%s'%(s.get('legMs'),s.get('wasmMib'))))
    elif m=='cron' and 'skipped' in s: rows.append((ts,'CRON-SKIP %s'%s.get('skipped')))
    elif m=='cron' and 'fatal' in s: rows.append((ts,'CRON-FATAL '+str(s.get('msg'))[:100]))
    elif m=='cron' and 'died' in s: rows.append((ts,'CRON-DIED '+str(s.get('died'))))
    elif 'memory limit' in json.dumps(s) and 'exception' in s: rows.append((ts,'MEMRESET '+e.get('$workers',{}).get('eventType','?')+' '+(s['exception'].get('stack') or '').replace('\n','|')[:70]))
    elif m=='boot': rows.append((ts,'BOOT'))
    elif m in ('write-loss','isolate-reset'): rows.append((ts,m.upper()+' '+str(s.get('kind'))))
print('requests(m=req)',reqs)
for r in sorted(rows): print(f(r[0]),r[1])
