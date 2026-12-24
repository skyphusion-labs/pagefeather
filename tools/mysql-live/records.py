#!/usr/bin/env python3
"""pagefeather#4317: the four-field record of every failed request of a load step.

    records.py client --vmstat vmstat.log --out errors.jsonl errlog-*.jsonl       (on the load client)
    records.py join --errors errors.jsonl --service SCRIPT --from UNIX --to UNIX --out records.jsonl

`client` fills the exact status, the client time, the request ID (cf-ray) and the client CPU in that second.
`join` adds the Worker log line and the database connection state from Workers Logs, with the query of
research/repeat-4380/export.py (token in CF_OBS_READ_TOKEN, account in CLOUDFLARE_ACCOUNT_ID). A field that
cannot be read says so; it is never left to look like a good answer. The files are private: they hold request IDs."""
import argparse
import collections
import datetime
import importlib.util
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def utc(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S')


def cpu_by_second(path):
    """{'YYYY-MM-DD HH:MM:SS': percent busy} from `TZ=UTC vmstat -n -t 1`."""
    out, names = {}, None
    with open(path) as f:
        for line in f:
            p = line.split()
            if 'us' in p and 'sy' in p:
                names = p
            elif names and len(p) > names.index('sy') + 2 and p[0].isdigit():
                out['%s %s' % (p[-2], p[-1])] = int(p[names.index('us')]) + int(p[names.index('sy')])
    return out


def client(paths, cpu):
    for path in paths:
        step = os.path.basename(path)[:-len('.jsonl')].replace('errlog-', '')
        with open(path) as f:
            for line in f:
                r = json.loads(line)
                end = r['t0'] + r['s']
                yield dict(step=step, users=r['users'], kind=r['k'], status=r['c'], sent_utc=utc(r['t0']), answered_utc=utc(end),
                           answered=round(end, 3), seconds=r['s'], request_id=(r.get('h') or {}).get('cf-ray'),
                           client_cpu_pct=cpu.get(utc(end), 'could not measure'), worker_log=None, db_state=None)


def parsed(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return None
    return value if isinstance(value, dict) else None


def join(records, events):
    rays, lines = {}, collections.defaultdict(list)
    for e in events:
        meta, workers = e.get('$metadata') or {}, e.get('$workers') or {}
        request = meta.get('requestId') or workers.get('requestId')
        event = workers.get('event') or {}
        ray = meta.get('rayId') or ((event.get('request') or {}).get('headers') or {}).get('cf-ray')
        if ray and request:
            seen = rays.setdefault(ray.split('-')[0], dict(log_request_id=request))
            status = (event.get('response') or {}).get('status')
            for key, value in (('outcome', workers.get('outcome')), ('status', status), ('version', (workers.get('scriptVersion') or {}).get('id'))):
                if value is not None:
                    seen[key] = value
        for source in (parsed(e.get('source')), parsed(meta.get('message'))):
            if source and source.get('@event') == 'mysql-direct-failure':
                line = dict(reason=source.get('reason'), errno=source.get('errno'))
                if request and line not in lines[request]:
                    lines[request].append(line)
    for r in records:
        found = rays.get(str(r.get('request_id') or '').split('-')[0]) if r.get('request_id') else None
        r['worker_log'] = found or 'not found'
        r['db_state'] = (lines.get(found['log_request_id']) or 'no mysql-direct-failure line') if found else 'could not measure'
        yield r


def exporter():
    path = os.path.join(HERE, '..', '..', 'research', 'repeat-4380', 'export.py')
    spec = importlib.util.spec_from_file_location('pf_export', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write(path, rows):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
        for row in rows:
            f.write(json.dumps(row) + '\n')


def main(argv, query=None):
    p = argparse.ArgumentParser(prog='records.py', description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='cmd', required=True)
    c = sub.add_parser('client')
    c.add_argument('--vmstat', required=True)
    c.add_argument('--out', required=True)
    c.add_argument('errlogs', nargs='*')
    j = sub.add_parser('join')
    j.add_argument('--errors', required=True)
    j.add_argument('--service', required=True)
    j.add_argument('--from', dest='lo', type=int, required=True)
    j.add_argument('--to', dest='hi', type=int, required=True)
    j.add_argument('--out', required=True)
    a = p.parse_args(argv)
    if a.cmd == 'client':
        rows = list(client(a.errlogs, cpu_by_second(a.vmstat)))
        write(a.out, rows)
        print(json.dumps(dict(failed=len(rows), status=collections.Counter(str(r['status']) for r in rows))))
        return 0
    with open(a.errors) as f:
        records = [json.loads(line) for line in f]
    ex = exporter()
    events = ex.fetch(query or ex.api, a.service, a.lo * 1000 - 1, a.hi * 1000 + 1) if records else []
    rows = list(join(records, events))
    write(a.out, rows)
    missing = sum(1 for r in rows if r['worker_log'] == 'not found' or r['client_cpu_pct'] == 'could not measure')
    print(json.dumps(dict(failed=len(rows), incomplete=missing)))
    return 1 if missing else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
