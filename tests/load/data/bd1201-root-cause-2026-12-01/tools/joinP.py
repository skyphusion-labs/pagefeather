import json,sys,subprocess,datetime
# usage: joinP.py file.ndjson  : per heavy request (perf line id bd1201-P*) outcome from isolate-reset/write-loss by call id
perf={}; bad={}
for l in open(sys.argv[1]):
    e=json.loads(l); s=e.get('source')
    if not isinstance(s,dict): continue
    m=s.get('@event') or s.get('m')
    if m=='perf' and str(s.get('id','')).startswith('bd1201-P'): perf[s['call']]=s
    if m in('isolate-reset','write-loss') and s.get('call'): bad[s['call']]=m
for c,s in sorted(perf.items(), key=lambda kv: kv[1].get('isoAgeS',0)):
    print(s['id'],'iso',s['iso'],'age',s.get('isoAgeS'),'boot',s.get('boot'),'wasm',s.get('wasm0MiB'),'>',s.get('wasm1MiB'),'phpMs',s.get('phpMs'),'dbN',s.get('dbN'),'rf',s.get('rfHeldKiB'),'->','FAIL' if c in bad else 'ok')
print('perf lines',len(perf),'failed',sum(1 for c in perf if c in bad),'bad total',len(bad))
