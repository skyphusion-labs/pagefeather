import json, gzip, os, sys, datetime, collections, glob
H=os.path.expanduser("~/scratch/hb1202-conf"); O=H+"/fetch2/x/out"
R=os.path.expanduser("~/dev/pagefeather-hb1202/docs/results-raw/ev1130")
logs=json.load(open(H+"/logs2.json"))
ms=lambda s:int(datetime.datetime.fromisoformat(s.replace("Z","+00:00")).timestamp()*1000)
LOSS=("write-loss","isolate-reset","php-fatal","frame-stranded","frame-rollback-failed","statement-failure")
def tests(rep):
    out=[]
    def walk(s,path):
        for sp in s.get("specs",[]):
            for t in sp["tests"]:
                r=t["results"][-1] if t["results"] else {}
                out.append({"file":sp["file"],"title":" > ".join(path+[sp["title"]]) ,"st":t["status"],"start":r.get("startTime"),"dur":r.get("duration",0)})
        for c in s.get("suites",[]): walk(c,path+([c["title"]] if c.get("title") and not c["title"].endswith((".js",".ts")) else []))
    for s in rep["suites"]: walk(s,[])
    return out
def stockfail(dirs):
    bad=set()
    for d in dirs:
        p="%s/%s/results.json.gz"%(R,d)
        if not os.path.exists(p): continue
        for t in json.load(gzip.open(p,"rt")):
            if t["status"]=="unexpected": bad.add((t["file"].split("/")[-1],t["title"]))
    return bad
def classify(label,svc,stock):
    rep=json.load(open("%s/report-%s.json"%(O,label))); ev=logs[svc]
    rows=[]
    for t in tests(rep):
        if t["st"] in ("expected","skipped"): continue
        a=ms(t["start"]); b=a+t["dur"]+3000
        w=[e for e in ev if a<=e["t"]<=b]
        loss=collections.Counter(e["m"] for e in w if e["m"] in LOSS)
        loss.update("do-memory-reset" for e in w if e["m"]=="msg" and "exceeded its memory" in e.get("msg",""))
        slow=max([e.get("phpMs") or 0 for e in w if e["m"]=="perf"]+[0])
        key=(t["file"].split("/")[-1],t["title"])
        onstock=any(k[0]==key[0] and (k[1]==key[1] or key[1].endswith(k[1]) or k[1].endswith(key[1])) for k in stock)
        if loss: cl="OURS (write-loss/reset in window: %s)"%", ".join("%s %d"%kv for kv in loss.items())
        elif onstock: cl="SUITE (also fails on stock, ev1130)"
        elif slow>=2000: cl="LATENCY (slowest php %d ms)"%slow
        else: cl="NOT CLASSIFIED (no loss event, slowest php %d ms)"%slow
        rows.append((t["file"],t["title"],t["st"],cl))
    return rows
sw=stockfail(["stock-wp"]); sc=stockfail(["stock-wc"]+["stock-wc-repeat-%d"%i for i in (1,2,3)])
res={"wp":classify("wp","site-hb1202c",sw),"wc":classify("wc","site-hb1202d",sc)}
json.dump(res,open(H+"/classified.json","w"))
for k,v in res.items():
    print("==",k,len(v),collections.Counter(r[3].split(" (")[0] for r in v))
    if k=="wp":
        for r in v: print(" |".join(r))
