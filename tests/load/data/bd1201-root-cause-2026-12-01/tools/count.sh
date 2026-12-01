#!/bin/bash
# count.sh START END (HH:MM:SS UTC, 2026-12-01): write-loss, platform resets by event type, boots, in 2 min windows
cd ~/scratch/bd1201-rc; set -a; . ./cf.env; set +a
F=cnt.$$.ndjson; : > $F
s=$(date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "2026-12-01T$1Z" +%s); e=$(date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "2026-12-01T$2Z" +%s)
while [ $s -lt $e ]; do n=$((s+120)); [ $n -gt $e ] && n=$e
  python3 -I logq.py $(date -u -r $s +%FT%TZ) $(date -u -r $n +%FT%TZ) >> $F 2>/dev/null; s=$n; done
python3 - $F <<'PY'
import json,sys,collections
c=collections.Counter(); seen=set(); cron=collections.Counter()
for l in open(sys.argv[1]):
    e=json.loads(l); s=e.get('source'); w=e.get('$workers',{}); md=e.get('$metadata',{})
    if not isinstance(s,dict): continue
    t=json.dumps(s)
    if 'exception' in s and ('memory limit' in t or 'caused object to be reset' in t):
        k=(md.get('requestId'),s['exception'].get('timestamp'))
        if k in seen: continue
        seen.add(k); c['reset-%s-%s'%('mem' if 'memory limit' in t else 'storage', w.get('eventType'))]+=1; continue
    m=s.get('@event') or s.get('m'); k=(e['timestamp'],t)
    if k in seen: continue
    seen.add(k)
    if m in('write-loss','boot','statement-failure'): c[m]+=1
    if m=='cron' and s.get('mark')=='start': cron[s.get('hook')]+=1
    if m=='cron' and s.get('fatal'): c['cron-fatal']+=1
    if m=='cron' and s.get('stop') is None and s.get('as_stop'): c['as_stop-'+str(s.get('as_stop'))]+=1
print(dict(c)); print('cron hooks',dict(cron))
PY
rm -f $F
