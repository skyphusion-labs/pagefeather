#!/usr/bin/env python3
"""rc1212-b13 projector for tier b-dosql (built-in Durable Object SQLite). Read-only on the input.
  python3 -I project-d.py <events.jsonl> <out.txt>
Keeps ONLY m=perf lines (a missing `tier` is fine: b-dosql perf lines carry none) and, from each, only the keys on the
allowlist below, plus the event timestamp (ms as `ts`) and, when present, `method` taken from the event's platform
metadata ($workers.event.request.method). Everything else is dropped: the request record, other log lines, ids,
the frame object, the iso id. A value must be a number or a short string that matches its pattern; `path` has no
query string by construction. Prints counts."""
import json, re, sys

NUM = {'status', 'isoAgeS', 'rt', 'rtServed', 'rtAgeS', 'boot', 'bootWaitMs', 'phpMs', 'dbN', 'dbMs', 'wallMs',
       'inflates', 'inflateKiB', 'reinflates', 'lazyWrites', 'wasm0MiB', 'wasm1MiB', 'rsN', 'rsKiB', 'rsMs', 'rsFail',
       'rfN', 'rfKiB', 'rfMs', 'rfFail', 'bytes', 'httpCalls', 'txnOps', 'undoRows', 'ocCalls', 'ocHits', 'ocKeys',
       'opHits', 'opMisses', 'opCached', 'opFull'}
STR = {'path': re.compile(r'^/[A-Za-z0-9/._%-]{0,200}$'), 'method': re.compile(r'^[A-Z]{3,7}$')}


def project(s, ts, method):
    o = {'ts': ts if isinstance(ts, int) else None}
    for k, v in s.items():
        if k in NUM and isinstance(v, (int, float)) and not isinstance(v, bool):
            o[k] = v
        elif k in STR and isinstance(v, str) and STR[k].match(v):
            o[k] = v
    if 'method' not in o and isinstance(method, str) and STR['method'].match(method):
        o['method'] = method
    return o


src, dst = sys.argv[1], sys.argv[2]
n = kept = keys_dropped = 0
with open(dst, 'w') as fo:
    for l in open(src):
        l = l.strip()
        if not l:
            continue
        n += 1
        try:
            e = json.loads(l)
        except ValueError:
            continue
        s = e.get('source') if isinstance(e, dict) else None
        if not (isinstance(s, dict) and s.get('m') == 'perf'):
            continue
        w = e.get('$workers') if isinstance(e.get('$workers'), dict) else {}
        m = (((w.get('event') or {}).get('request')) or {}).get('method')
        o = project(s, e.get('timestamp'), m)
        keys_dropped += sum(1 for k in s if k not in o and k != 'm')
        o['m'] = 'perf'
        fo.write(json.dumps(o, sort_keys=True) + '\n')
        kept += 1
print(f'{src}: events {n}, perf lines kept {kept}, keys dropped (not allowlisted) {keys_dropped}')
