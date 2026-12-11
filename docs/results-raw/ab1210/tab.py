import json,sys,os
# usage: tab.py <kitdir> run...   pq1210 method: requests with dbN>=1; ms/stmt = sum dbMs / sum dbN; excl connect subtracts dbConnMs
K=sys.argv[1]
print('| Run | Arm | boots / requests | boot share | all | warm | boot | boot / warm | isolates |')
print('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
for r in sys.argv[2:]:
  for arm in ('serial','wp'):
    f=f'{K}/out/{r}/perf-{arm}.txt'
    if not os.path.exists(f): continue
    L=[json.loads(l) for l in open(f)]; L=[o for o in L if o.get('dbN',0)>=1]
    def ms(xs,ex=False):
      n=sum(o['dbN'] for o in xs); m=sum(o['dbMs']-(o.get('dbConnMs',0) if ex else 0) for o in xs); return m/n if n else float('nan')
    w=[o for o in L if not o.get('boot')]; b=[o for o in L if o.get('boot')]
    iso=len({o.get('iso') for o in L if o.get('iso')})
    print(f'| {r} | {arm} | {len(b)}/{len(L)} | {100*len(b)/len(L):.0f}% | {ms(L):.1f} | {ms(w):.1f} ({ms(w,1):.1f}) | {ms(b):.1f} ({ms(b,1):.1f}) | {ms(b)/ms(w):.1f}x | {iso} |')
