"""Warm the eight product reads four times, from the client machine, before the load of a window.

    python3 -B warm.py config.json warm.json

config.json is the client config of wfp.py. Exit 0: every read answered 200. Exit 75: quota. Exit 1: anything else."""
import json
import sys
import time

from load import AGENT, PRODUCT_IDS, connect, quota

ROUNDS = 4


def warm(config):
    rows, start = [], time.time()
    for n in range(ROUNDS):
        for product in PRODUCT_IDS:
            conn = connect(config['origin'], 35)
            status, body, error = None, b'', ''
            try:
                conn.request('GET', '/wp-json/wc/store/v1/products/%d' % product,
                             headers={'Authorization': 'Bearer ' + config['load_key'], 'User-Agent': AGENT,
                                      'x-perf-id': '%s-warm-%d-%d' % (config['window'], n, product)})
                r = conn.getresponse()
                status, body = r.status, r.read()
            except Exception as e:  # the class name only: an error text can carry an address
                error = type(e).__name__
            finally:
                conn.close()
            rows.append(dict(status=status, error=error))
            if quota(status, body):
                return 75, dict(started=start, ended=time.time(), requests=rows)
            if status != 200:
                return 1, dict(started=start, ended=time.time(), requests=rows)
    return 0, dict(started=start, ended=time.time(), requests=rows)


def main(argv):
    config, out = argv
    with open(config) as f:
        code, result = warm(json.load(f))
    with open(out, 'x') as f:
        json.dump(result, f)
    return code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
