"""The load of one window: 96 readers and 4 writers for 120 s on eight products, 35 s client limit.

    python3 -B load.py client.config.json client.json

The config is {"origin": "https://...", "load_key": "...", "window": "c1"}. It holds no operator token.
Every request carries a unique x-perf-id with 64 random bits. Every request is recorded, failed or not."""
import collections
import concurrent.futures as cf
import http.client
import json
import os
import re
import secrets
import sys
import threading
import time
from urllib.parse import urlsplit

PRODUCT_IDS = list(range(2710, 2702, -1))
AGENT = 'Pagefeather-Research/1.0'


def connect(origin, timeout):
    u = urlsplit(origin)
    kind = http.client.HTTPSConnection if u.scheme == 'https' else http.client.HTTPConnection
    return kind(u.netloc, timeout=timeout)


def pair(body, slot):
    j = json.loads(body)
    assert j['id'] == PRODUCT_IDS[slot] and j['sku'] == 'WC-TRIAL-' + str(slot + 1) and j['prices']['price'] == str((11 + slot) * 100)
    n = int(re.fullmatch('Version([0-9]+)', j['name'])[1])
    assert int(re.search(r'Pair([0-9]+)', j['description'])[1]) == n and n < 90000
    return n


def quota(status, body):
    return status == 429 or b'quota exceeded' in body.lower() or b'error code: 1027' in body.lower()


def cpu():
    try:
        v = list(map(int, open('/proc/stat').readline().split()[1:9]))
    except OSError:
        return None
    return sum(v), v[3] + v[4]


def busy(a, b):
    return None if a is None or b is None else round(100 * (1 - (b[1] - a[1]) / max(1, b[0] - a[0])), 1)


def run(origin, key, window, clients=100, writers=4, seconds=120, timeout=35):
    assert re.fullmatch('[a-z0-9-]{1,20}', window), 'window'
    events, failures, requests, loads = [], [], [], []
    stop = threading.Event()
    start = [0.0, 0.0]

    def ready():
        start[0], start[1] = time.monotonic(), time.time()

    barrier = threading.Barrier(clients + 1, action=ready)

    def lane(i):
        conn = connect(origin, timeout)
        writer = i < writers
        barrier.wait()
        k = 0
        while not stop.is_set() and time.monotonic() < start[0] + seconds:
            k += 1
            op = ['commit', 'savepoint', 'abort'][(k + i) % 3] if writer else 'read'
            number = (90000 if op == 'abort' else 1000) + 4 * k + i
            slot = (i + k) % 8
            path = '/%s/%d/%d' % (op, number, slot) if writer else '/wp-json/wc/store/v1/products/%d' % PRODUCT_IDS[slot]
            rid = '%s-%d-%d-%s' % (window, i, k, secrets.token_hex(8))  # random: a stranger cannot name it
            t = time.monotonic()
            sent = time.time()
            status, error, version, stage, ray, info = None, '', number if writer else None, 'connect', None, dict(slot=slot)
            try:
                conn.request('POST' if writer else 'GET', path, b'n=1' if writer else None,
                             headers={'Authorization': 'Bearer ' + key, 'User-Agent': AGENT, 'x-perf-id': rid})
                stage = 'headers'
                r = conn.getresponse()
                status, ray = r.status, r.getheader('cf-ray')
                stage = 'body'
                body = r.read()
                stage = 'validate'
                if quota(status, body):
                    stop.set()
                if status != 200:
                    error = 'http' + str(status)
                elif writer:
                    j = json.loads(body)
                    assert j['intent'] == number and not j['error'] and j['during'] == 'Version' + str(number)
                    assert j['after'] == (j['before'] if op == 'abort' else j['during'])
                    info.update(before=int(j['before'][7:]), after=int(j['after'][7:]))
                else:
                    version = pair(body, slot)
                    info.update(reader=None)
            except Exception as e:  # the class name only: an error text can carry an address
                error = type(e).__name__
                conn.close()
            end = time.monotonic()
            requests.append(dict(id=rid, op=op, slot=slot, number=number if writer else None, utc=round(sent, 3),
                                 ms=round(1000 * (end - t), 1), status=status, error=error, stage=stage, ray=ray))
            events.append((t - start[0], end - start[0], op, status, error, version, info))
            if error:
                failures.append(dict(id=rid, start=round(t - start[0], 5), end=round(end - start[0], 5), op=op, slot=slot, lane=i,
                                     status=status, error=error, stage=stage, version=version, utc=round(sent, 3), ray=ray))
                time.sleep(.2)
        conn.close()

    with cf.ThreadPoolExecutor(clients) as ex:
        tasks = [ex.submit(lane, i) for i in range(clients)]
        barrier.wait()
        last = cpu()
        while not all(f.done() for f in tasks):
            time.sleep(1)
            now = cpu()
            loads.append(busy(last, now))
            last = now
        for f in tasks:
            f.result()
    valid = [e for e in events if not e[4]]
    result = dict(mode='wide', clients=clients, seconds=seconds, window=window, started=round(start[1], 3), admitted=len(events),
                  valid=len(valid), failures=failures, errors=dict(collections.Counter(e[4] for e in events if e[4])),
                  status=dict(collections.Counter(str(e[3]) for e in events)), cpu=[x for x in loads if x is not None],
                  timeline=[[round(t, 5), round(end, 5), op, v, info] for t, end, op, _, _, v, info in valid])
    return dict(quota_stop=stop.is_set(), cpu_count=os.cpu_count(), runs=[result], requests=requests)


def main(argv):
    config, out = argv
    c = json.load(open(config))
    data = run(c['origin'], c['load_key'], c['window'])
    with open(out, 'x') as f:
        json.dump(data, f)
    r = data['runs'][0]
    print('admitted', r['admitted'], 'valid', r['valid'], 'errors', r['errors'], 'quota_stop', data['quota_stop'])


if __name__ == '__main__':
    main(sys.argv[1:])
