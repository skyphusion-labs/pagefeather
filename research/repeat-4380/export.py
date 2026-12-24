"""Save the Workers Logs of one window to a file, before teardown.

    python3 -B export.py --service SCRIPT --from UNIX --to UNIX --keys DIR/keys.json --out site.jsonl

Token in CF_OBS_READ_TOKEN, account in CLOUDFLARE_ACCOUNT_ID. Only the fields join.py reads are written: no
header, address or user agent reaches the file, and of a URL only the path in the dispatcher's own line. Before
anything is saved, every raw event is searched for the two token values of keys.json and for a credential header
that Cloudflare did not redact. A hit, or an event of a shape this file does not know, stops with nothing saved. A
query that reaches the row limit is split in two, so no rows are cut; a slice that cannot be split is an error."""
import argparse
import json
import os
import sys
import urllib.request

LIMIT = 2000
KEEP_META = ('id', 'requestId', 'service', 'type', 'level')
KEEP_WORKERS = ('requestId', 'outcome', 'wallTimeMs', 'cpuTimeMs', 'scriptName', 'eventType', 'entrypoint')


def project(event):
    """The fields that may be saved. A source that is not one of the engine's JSON lines is dropped."""
    out = dict(timestamp=event.get('timestamp'))
    out['$metadata'] = {k: v for k, v in (event.get('$metadata') or {}).items() if k in KEEP_META}
    out['$workers'] = {k: v for k, v in (event.get('$workers') or {}).items() if k in KEEP_WORKERS}
    src = event.get('source')
    if isinstance(src, str):
        try:
            src = json.loads(src)
        except ValueError:
            src = None
    if isinstance(src, dict):
        if src.get('m') in ('pages', 'beat'):  # #4408 probe.mjs: an id, counts and times only
            out['source'] = {k: src[k] for k in ('m', 'at', 'id', 'entry', 'iso', 't', 'n', 'ageMs', 'done', 'status') if k in src}
        elif src.get('m') in ('obs', 'disp-req'):
            # disp-req has a path: the gate admits no query string, and the path holds only the operation.
            out['source'] = src
        elif src.get('m') == 'php-lock':
            out['source'] = {k: src[k] for k in ('m', 'event', 'iso', 'depth', 'headMs', 'waitMs', 'ranMs', 'outcome', 'why', 'at') if k in src}
        elif src.get('m') in ('connect-timeout', 'query-timeout', 'db-end-timeout'):
            out['source'] = {k: src[k] for k in ('m', 'attempt', 'ms', 'inTx', 'write', 'oneShot', 'after') if k in src}
        elif src.get('m') == 'perf':
            out['source'] = {k: src[k] for k in ('m', 'iso', 'status', 'lockWaitMs', 'wallMs', 'dbN', 'dbMs', 'ocCalls', 'ocHits', 'boot') if k in src}
    return out


def masked(value):
    """The marks that hold nothing of the value: the word REDACTED, or asterisks alone (read live on 2026-12-24)."""
    return isinstance(value, str) and ('REDACTED' in value.upper() or bool(value) and not value.strip('*'))


def unredacted(event):
    """True when a request header that holds a credential has a value other than a redaction mark."""
    headers = (((event.get('$workers') or {}).get('event') or {}).get('request') or {}).get('headers') or {}
    return any(k.lower() in ('authorization', 'cookie') and not masked(v) for k, v in headers.items())


def fetch(query, service, lo, hi):
    """Every event with lo < timestamp < hi. The log service leaves out both ends of a timeframe (read live on
    2026-12-24), so the two halves overlap by one millisecond on purpose: (lo, mid + 1) and (mid, hi)."""
    body = dict(queryId='pf-4380-export', view='events', dry=True, limit=LIMIT, timeframe={'from': lo, 'to': hi},
                parameters=dict(datasets=['cloudflare-workers'], filterCombination='and',
                                filters=[dict(key='$metadata.service', operation='eq', type='string', value=service)]))
    rows = query(body)
    if len(rows) < LIMIT:
        return rows
    if hi - lo <= 2:
        raise RuntimeError('more than %d events in 1 ms: the export would cut rows' % LIMIT)
    mid = (lo + hi) // 2
    return fetch(query, service, lo, mid + 1) + fetch(query, service, mid, hi)


def api(body):
    url = 'https://api.cloudflare.com/client/v4/accounts/%s/workers/observability/telemetry/query' % os.environ['CLOUDFLARE_ACCOUNT_ID']
    req = urllib.request.Request(url, json.dumps(body).encode(),
                                 {'Authorization': 'Bearer ' + os.environ['CF_OBS_READ_TOKEN'], 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=60) as r:
        d = json.load(r)
    if d.get('success') is not True:
        raise RuntimeError('the log query was not successful')
    return d['result']['events']['events']


def refuse(event, tokens):
    """Why this raw event must stop the export, or None. The text never holds a value."""
    if not (isinstance(event, dict) and 'timestamp' in event and isinstance(event.get('$metadata'), dict)
            and isinstance(event.get('$workers'), dict)):
        return 'an event of an unknown shape'
    text = json.dumps(event, ensure_ascii=False)
    if any(t in text for t in tokens):
        return 'a token value of keys.json is in an event'
    if unredacted(event):
        return 'a credential header is not redacted'
    return None


def tokens_of(path):
    with open(path) as f:
        values = list(json.load(f).values())
    if len(values) != 2 or not all(isinstance(v, str) and len(v) >= 32 for v in values):
        raise SystemExit('--keys does not hold the two tokens')
    return values


def export(query, service, lo, hi, path, tokens):
    events = fetch(query, service, lo - 1, hi + 1)
    for e in events:
        why = refuse(e, tokens)
        if why:
            raise SystemExit('nothing saved: ' + why)
    # $metadata.id is not unique: records of different requests in the same millisecond can share it (read live on
    # 2026-12-24). Only a record that is the same in every field is a repeat.
    unique = {json.dumps(e, sort_keys=True): e for e in events}
    with open(path, 'x') as f:
        f.writelines(json.dumps(project(e)) + '\n' for e in unique.values())
    return dict(events=len(unique))


def main(argv):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--service', required=True)
    p.add_argument('--from', dest='lo', type=int, required=True)
    p.add_argument('--to', dest='hi', type=int, required=True)
    p.add_argument('--keys', required=True)
    p.add_argument('--out', required=True)
    a = p.parse_args(argv)
    report = export(api, a.service, a.lo * 1000, a.hi * 1000, a.out, tokens_of(a.keys))
    print(json.dumps(report))
    sys.exit(0 if report['events'] else 1)


if __name__ == '__main__':
    main(sys.argv[1:])
