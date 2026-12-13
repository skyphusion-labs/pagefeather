#!/usr/bin/env python3
"""az1212 copy of pq1210 project.py (+ dbPfServed, dbLiveN, recycled, opFull). pq1210 (#2098, TM-PQ1210-9): project Workers Logs events onto an ALLOWLIST of our own perf fields.

  project.py <events.jsonl> <out.txt>

Reads Workers Logs query events. Keeps ONLY approach A perf lines (m=perf, tier=a) and, from each, only the keys named
below, plus the event timestamp (ms). Everything else is dropped: the request record, $workers, $metadata, every other
log line. A key that is not on the list does not pass. A value must be a number, an int list (histogram), or, for the
few string keys, a short string with no '?' (path has no query string by construction in aPerfLine). Prints counts."""
import json, re, sys

NUM = {'status', 'isoAgeS', 'rt', 'rtAgeS', 'boot', 'bootWaitMs', 'phpMs', 'dbN', 'dbMs', 'dbAvgMs', 'wallMs',
       'lockWaitMs', 'dbConnN', 'dbConnMs', 'wasm1MiB', 'opHits', 'opMisses', 'opCached', 'opCompiled', 'rfN', 'rfKiB',
       'rfMs', 'rfFail', 'rsN', 'rsKiB', 'rsMs', 'rsFail', 'httpN', 'httpMs', 'inflates', 'inflateKiB', 'ocCalls',
       'ocHits', 'l2N', 'l2Hits', 'l2Misses', 'l2Ms',
       # pq1210 post-fix (#2114) and pre-fix (#2104) DB clock fields
       'dbWaitMs', 'dbWaitMax', 'dbInflSendMax', 'dbInflSendSum', 'dbInflDoneMax', 'dbInflDoneSum',
       'dbRttMs', 'dbRttMax', 'dbGapMs', 'dbGapMax',
       # az1212 (#2201 P11): statements served from the boot prefetch, and the live remainder; recycled/opFull when numeric
       'dbPfServed', 'dbLiveN', 'recycled', 'opFull'}
HIST = {'dbWaitHist', 'dbRttHist', 'dbGapHist'}
STR = {'m': re.compile(r'^perf$'), 'tier': re.compile(r'^a$'), 'method': re.compile(r'^[A-Z]{3,7}$'),
       'path': re.compile(r'^/[A-Za-z0-9/._%-]{0,200}$'), 'iso': re.compile(r'^[a-z0-9]{1,16}$')}

KEY = re.compile(r'^[A-Za-z0-9]{1,12}$')
def nums(v, depth=0):
    # bootPh: the boot's phases, a small dict of numbers (one level of nesting). Numbers and short plain keys only.
    if isinstance(v, (int, float)) and not isinstance(v, bool): return v
    if isinstance(v, dict) and depth < 2:
        o = {k: nums(x, depth + 1) for k, x in v.items() if isinstance(k, str) and KEY.match(k)}
        o = {k: x for k, x in o.items() if x is not None}
        return o or None
    return None

def perf(e):
    s = e.get('source') if isinstance(e, dict) else None
    return s if isinstance(s, dict) and s.get('m') == 'perf' and s.get('tier') == 'a' else None

def project(s, ts):
    o = {'ts': ts if isinstance(ts, int) else None}
    for k, v in s.items():
        if k in NUM and isinstance(v, (int, float)) and not isinstance(v, bool): o[k] = v
        elif k in HIST and isinstance(v, list) and len(v) == 6 and all(isinstance(x, int) for x in v): o[k] = v
        elif k == 'bootPh' and nums(v) is not None: o[k] = nums(v)
        elif k in STR and isinstance(v, str) and STR[k].match(v): o[k] = v
    return o

src, dst = sys.argv[1], sys.argv[2]
n = kept = dropped_keys = 0
with open(dst, 'w') as fo:
    for raw in open(src):
        n += 1
        e = json.loads(raw); s = perf(e)
        if s is None: continue
        o = project(s, e.get('timestamp')); kept += 1; dropped_keys += len(s) + 1 - len(o)
        fo.write(json.dumps(o, sort_keys=True) + '\n')
print(f'{src}: events {n}, perf lines kept {kept}, keys dropped {dropped_keys}')
