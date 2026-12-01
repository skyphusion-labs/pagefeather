#!/usr/bin/env python3
"""timeline.py file.ndjson : one compact row per perf / reset / write-loss line, time ordered."""
import json, sys, datetime
rows = []
for f in sys.argv[1:]:
    for l in open(f):
        e = json.loads(l); s = e.get("source")
        t = datetime.datetime.fromtimestamp(e["timestamp"] / 1000, datetime.UTC).strftime("%H:%M:%S.%f")[:12]
        if not isinstance(s, dict):
            md = e.get("$metadata", {})
            rows.append((e["timestamp"], t, "MSG", str(md.get("message") or s)[:160])); continue
        m = s.get("@event") or s.get("m")
        if m == "perf":
            rows.append((e["timestamp"], t, "perf", "%s iso=%s rt=%s boot=%s wasm %s>%s oc=%sKiB rf=%sKiB undo=%s phpMs=%s call=%s" % (s.get("path"), s.get("iso"), s.get("rt"), s.get("boot"), s.get("wasm0MiB"), s.get("wasm1MiB"), s.get("ocKiB"), s.get("rfHeldKiB"), s.get("undoRows"), s.get("phpMs"), str(s.get("call"))[:8])))
        elif m in ("write-loss", "isolate-reset", "platform-internal", "statement-failure", "php-fatal", "frame-stranded", "frame-rollback-failed", "frame-recover", "boot", "recycle", "runtime-recycle"):
            d = {k: v for k, v in s.items() if k not in ("m", "@event", "ocDroppedGroups", "rows")}
            rows.append((e["timestamp"], t, m, json.dumps(d)[:330]))
seen = set()
for r in sorted(rows):
    if r in seen: continue
    seen.add(r); print(r[1], r[2], r[3])
