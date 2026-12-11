import json,sys,re,math
def p(xs,q):
    xs=sorted(xs); return xs[max(0,math.ceil(q*len(xs))-1)] if xs else None
rows={}
for f in sys.argv[1:]:
    arm='wp' if 'perf-wp' in f else 'serial'
    for l in open(f):
        o=json.loads(l)
        if o.get('method')!='POST': continue
        path=re.sub(r'/\d+$','/N',o.get('path',''))
        if path=='/wp-admin/post.php': k='quickdraft'
        elif path=='/wp-json/wp/v2/posts/N': k='rest_save'
        else: continue
        b='boot' if o.get('boot') else 'warm'
        rows.setdefault((k,arm,b),[]).append((o['wallMs'],o.get('dbN'),o.get('status')))
for k in sorted(rows):
    v=rows[k]; w=[x[0] for x in v]; d=[x[1] for x in v if x[1] is not None]
    print(k, 'n=%d p50=%s p95=%s max=%s dbN p50=%s max=%s status=%s'%(len(w),p(w,.5),p(w,.95),max(w),p(d,.5),max(d) if d else None,sorted(set(x[2] for x in v))))
