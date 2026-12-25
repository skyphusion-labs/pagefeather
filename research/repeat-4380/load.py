"""The load of one window: 96 readers and 4 writers for 120 s on eight products, 35 s client limit.

    python3 -B load.py client.config.json client.json

The config is {"origin": "https://...", "load_key": "...", "window": "c1"}. It holds no operator token.
Every request carries a unique x-perf-id with 64 random bits. Every request is recorded, failed or not."""
import collections
import concurrent.futures as cf
import http.client
import json
import socket
import random
import itertools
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


# The leave load (--leave, off by default): on top of the same load, some clients close their own connection before the
# answer. (count, first second, last second) is spread evenly; a request that was answered first gives its turn back.
# A hold is a write that runs for 55 s (ledger.php), so its client can leave while it holds the PHP run lock.
# The site admits it only when it was deployed with wfp.py --hold.
# The client limit is longer, so a request that stayed and waited behind an ended run is counted and not cut off.
LEAVE = dict(reads=(72, 40.0, 118.0), writes=(8, 40.0, 110.0), holds=(10, 40.0, 89.0),
             delay=(1.0, 3.0), holdDelay=16.0, timeout=150)


class Due:
    def __init__(self, count, first, last):
        self.count, self.first, self.last, self.taken, self.lock = count, first, last, 0, threading.Lock()

    def claim(self, elapsed):
        step = max(1e-9, (self.last - self.first) / max(1, self.count - 1))  # one turn: first == last
        due = 0 if elapsed < self.first else min(self.count, 1 + int((elapsed - self.first) / step))
        with self.lock:
            if self.taken >= due:
                return False
            self.taken += 1
            return True

    def back(self):
        with self.lock:
            self.taken -= 1


def run(origin, key, window, clients=100, writers=4, seconds=120, timeout=35, *, leave=None):
    assert re.fullmatch('[a-z0-9-]{1,20}', window), 'window'
    events, failures, requests, loads = [], [], [], []
    stop = threading.Event()
    due = {kind: Due(*leave[kind]) for kind in ('reads', 'writes', 'holds')} if leave else {}
    holds = itertools.count(70001)
    if leave:
        timeout = leave['timeout']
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
            post, turn, wait = writer, None, None
            if leave:
                elapsed = time.monotonic() - start[0]
                if not writer and due['holds'].claim(elapsed):
                    op, number, post, turn, wait = 'hold', next(holds), True, due['holds'], leave['holdDelay']
                else:
                    kind = due['writes' if writer else 'reads']
                    if kind.claim(elapsed):
                        turn, wait = kind, random.uniform(*leave['delay'])
            path = '/%s/%d/%d' % (op, number, slot) if post else '/wp-json/wc/store/v1/products/%d' % PRODUCT_IDS[slot]
            rid = '%s-%d-%d-%s' % (window, i, k, secrets.token_hex(8))  # random: a stranger cannot name it
            t = time.monotonic()
            sent = time.time()
            status, error, version, stage, ray, info = None, '', number if post else None, 'connect', None, dict(slot=slot)
            left = {}
            try:
                conn.request('POST' if post else 'GET', path, b'n=1' if post else None,
                             headers={'Authorization': 'Bearer ' + key, 'User-Agent': AGENT, 'x-perf-id': rid})
                stage = 'headers'
                sock = conn.sock
                if turn:
                    sock.settimeout(max(.05, wait - (time.monotonic() - t)))
                try:
                    r = conn.getresponse()
                except socket.timeout:
                    if not turn:
                        raise
                    # on purpose: only this time limit, and only before the answer. Any other error is a real failure.
                    left = dict(left=True, leftUtc=round(time.time(), 3), leftAfterMs=round(1000 * (time.monotonic() - t), 1))
                    raise
                if turn:
                    turn.back()
                    sock.settimeout(timeout)
                status, ray = r.status, r.getheader('cf-ray')
                stage = 'body'
                body = r.read()
                stage = 'validate'
                if quota(status, body):
                    stop.set()
                if status != 200:
                    error = 'http' + str(status)
                elif op == 'hold':
                    raise AssertionError('a hold was answered before its client left')
                elif writer:
                    j = json.loads(body)
                    assert j['intent'] == number and not j['error'] and j['during'] == 'Version' + str(number)
                    assert j['after'] == (j['before'] if op == 'abort' else j['during'])
                    info.update(before=int(j['before'][7:]), after=int(j['after'][7:]))
                else:
                    version = pair(body, slot)
                    info.update(reader=None)
            except Exception as e:  # the class name only: an error text can carry an address
                error = 'Left' if left else type(e).__name__
                conn.close()
                if turn and not left:
                    turn.back()
            end = time.monotonic()
            requests.append(dict(id=rid, op=op, slot=slot, number=number if post else None, utc=round(sent, 3),
                                 ms=round(1000 * (end - t), 1), status=status, error=error, stage=stage, ray=ray, **left))
            events.append((t - start[0], end - start[0], op, status, error, version, info))
            if error:
                failures.append(dict(id=rid, start=round(t - start[0], 5), end=round(end - start[0], 5), op=op, slot=slot, lane=i,
                                     status=status, error=error, stage=stage, version=version, utc=round(sent, 3), ray=ray, **left))
                if not left:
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
    if leave:
        stayed = [r for r in requests if not r.get('left')]
        result.update(leave=leave, timeout=timeout, left=dict(collections.Counter(r['op'] for r in requests if r.get('left'))),
                      stayedFailed=sum(bool(r['error']) for r in stayed), stayedOver35s=sum(r['ms'] > 35000 for r in stayed),
                      stayedMaxMs=max((r['ms'] for r in stayed), default=None))
    return dict(quota_stop=stop.is_set(), cpu_count=os.cpu_count(), runs=[result], requests=requests)


def main(argv):
    assert len(argv) == 2 or argv[2:] == ['--leave'], 'usage: load.py config.json out.json [--leave]'
    config, out = argv[:2]
    c = json.load(open(config))
    data = run(c['origin'], c['load_key'], c['window'], leave=LEAVE if argv[2:] else None)
    with open(out, 'x') as f:
        json.dump(data, f)
    r = data['runs'][0]
    print('admitted', r['admitted'], 'valid', r['valid'], 'errors', r['errors'], 'quota_stop', data['quota_stop'])
    if 'left' in r:
        print('left', r['left'], 'stayed failed', r['stayedFailed'], 'stayed over 35 s', r['stayedOver35s'], 'stayed longest ms', r['stayedMaxMs'])


if __name__ == '__main__':
    main(sys.argv[1:])
