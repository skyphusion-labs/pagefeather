"""Force client timeouts before the first window, so the trace is proved on a known fault (both arms).

    python3 -B forced.py --config config.json --mysql-cnf mysql.cnf --database NAME --out client.json [--case a|b|c]

config.json is {"origin", "load_key", "window"}. mysql.cnf is a mode-600 client option file for the window's
database. Then export the logs and run join.py on the output.
  a  table lock held 20 s, one product read with a 10 s limit
  b  24 reads with a 1 s limit on the same lock, all left; three bursts, so that one puts several on one isolate
  c  lock released 1 s after a 10 s client limit
README.md gives the outcome and waitedIn that join.py should show for each. Cases that no live fault forces
(never-started, cancelled, connect) are proved by local tests only."""
import argparse
import concurrent.futures as cf
import json
import secrets
import subprocess
import sys
import time

from load import AGENT, PRODUCT_IDS, connect

# name: (seconds the lock is held, client limit in seconds, number of requests)
CASES = {'a': (20, 10, 1), 'b': (20, 1, 24), 'c': (11, 10, 1)}
BURSTS = {'b': 3}


class Lock:
    """One mysql session that holds LOCK TABLES wp_options WRITE until release()."""

    def __init__(self, command):
        self.p = subprocess.Popen(command + ['--batch', '--skip-column-names', '--unbuffered'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.p.stdin.write("LOCK TABLES wp_options WRITE;\nSELECT 'locked';\n")
        self.p.stdin.flush()
        if self.p.stdout.readline().strip() != 'locked':
            raise RuntimeError('the table lock was not taken')

    def release(self):
        self.p.stdin.write('UNLOCK TABLES;\n')
        self.p.stdin.close()
        if self.p.wait(30) != 0:
            raise RuntimeError('the lock session failed')


def one(origin, key, rid, limit, slot=0):
    conn = connect(origin, limit)
    t, sent = time.monotonic(), time.time()
    status, error, stage = None, '', 'connect'
    try:
        conn.request('GET', '/wp-json/wc/store/v1/products/%d' % PRODUCT_IDS[slot],
                     headers={'Authorization': 'Bearer ' + key, 'User-Agent': AGENT, 'x-perf-id': rid})
        stage = 'headers'
        status = conn.getresponse().status
    except Exception as e:
        error = type(e).__name__
    finally:
        conn.close()  # the client leaves: this is the disconnect under test
    return dict(id=rid, op='read', slot=slot, number=None, utc=round(sent, 3), ms=round(1000 * (time.monotonic() - t), 1),
                status=status, error=error, stage=stage, ray=None)


def force(name, config, take_lock, hold=None, limit=None, count=None):
    h, l, n = CASES[name]
    hold, limit, count = hold or h, limit or l, count or n
    lock = take_lock()
    started = time.monotonic()
    try:
        with cf.ThreadPoolExecutor(count) as ex:
            stamp = int(time.time())
            jobs = [ex.submit(one, config['origin'], config['load_key'], '%s-forced-%s-%d-%d-%s' % (config['window'], name, stamp, i, secrets.token_hex(8)), limit, i % 8)
                    for i in range(count)]
            rows = [j.result() for j in jobs]
            time.sleep(max(0, hold - (time.monotonic() - started)))
    finally:
        lock.release()
    return rows


def main(argv):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--config', required=True)
    p.add_argument('--mysql-cnf', required=True)
    p.add_argument('--database', required=True)
    p.add_argument('--mysql', default='mysql')
    p.add_argument('--out', required=True)
    p.add_argument('--case', choices=sorted(CASES), action='append')
    a = p.parse_args(argv)
    config = json.load(open(a.config))
    command = [a.mysql, '--defaults-extra-file=' + a.mysql_cnf, a.database]
    rows = []
    for name in a.case or sorted(CASES):
        for _ in range(BURSTS.get(name, 1)):
            got = force(name, config, lambda: Lock(command))
            print(name, 'requests', len(got), 'answered', sum(r['status'] is not None for r in got))
            rows += got
            time.sleep(45)  # let the abandoned requests end before the next one
    with open(a.out, 'x') as f:
        json.dump(dict(requests=rows), f)


if __name__ == '__main__':
    main(sys.argv[1:])
