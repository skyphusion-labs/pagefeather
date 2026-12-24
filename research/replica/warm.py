"""Warm the readers of a disposable store and save one line for each read (#4379).

A reader keeps its object cache only in memory, and an idle object can lose it
after about 10 s. So the reads go at the same time, as many as there are readers,
and each reader is used again after about one read.

    S=PRIVATE_DIR python3 warm.py HOST OUTPUT.jsonl [--readers 16] [--rounds 4]

S holds tokens.json and HOST.ids, as for woo.py. The exit code is 0 only if a
read had a cache hit on an object that had served an earlier read, no read
failed or fell back to the primary, and each reader served a read.
"""
import argparse, concurrent.futures as cf, http.client, json, os, pathlib, re, sys, threading, time

PRODUCTS = 8


def read(host, key, slot, product):
    """One product read. Returns fixed fields only: no body and no error text."""
    local = host.startswith('127.')
    conn = (http.client.HTTPConnection if local else http.client.HTTPSConnection)(host, timeout=110)
    row = dict(status=None, reader=None, object=None, hits=None, fallback=None, error=None)
    try:
        conn.request('GET', '/wp-json/wc/store/v1/products/' + str(product),
                     headers={'Authorization': 'Bearer ' + key, 'User-Agent': 'Pagefeather-Research/1.0'})
        reply = conn.getresponse()
        body = reply.read()
        row['status'] = reply.status
        if reply.status == 429 or b'quota exceeded' in body.lower() or b'error code: 1027' in body.lower():
            row['error'] = 'quota'
            return row
        if reply.status != 200:
            row['error'] = 'status'
            return row
        item = json.loads(body)
        version = re.fullmatch('Version([0-9]+)', item['name'])
        if (item['id'] != product or item['sku'] != 'WC-TRIAL-' + str(slot + 1)
                or not version or 'Pair' + version[1] not in item['description']):
            row['error'] = 'content'
            return row
        metrics = json.loads(reply.getheader('x-pf-reader-metrics') or '{}')
        reader = reply.getheader('x-pf-reader')
        row.update(reader=int(reader) if reader else None, hits=metrics.get('hits'), object=metrics.get('object'),
                   fallback=reply.getheader('x-pf-fallback') is not None)
        if reader is None or type(row['hits']) is not int or not row['object']:
            row['error'] = 'metrics'
    except Exception as e:
        row['error'] = type(e).__name__
    finally:
        conn.close()
    return row


def warm(fetch, ids, readers, rounds, out):
    """Keep `readers` reads in progress until readers * rounds reads are done."""
    start, lock, stop, rows, order = time.monotonic(), threading.Lock(), threading.Event(), [], iter(range(readers * rounds))

    def lane(_):
        while not stop.is_set():
            with lock:
                n = next(order, None)
            if n is None:
                return
            slot = n % PRODUCTS
            at, began = time.time(), time.monotonic()
            row = fetch(slot, ids[slot])
            row = dict(n=n, at=round(at, 3), start=round(began - start, 3),
                       seconds=round(time.monotonic() - began, 3), product=ids[slot], **row)
            with lock:
                rows.append(row)
                out.write(json.dumps(row) + '\n')
                out.flush()
            if row['error'] == 'quota':
                stop.set()

    with cf.ThreadPoolExecutor(readers) as pool:
        list(pool.map(lane, range(readers)))
    return rows


def summarize(rows, readers):
    """The gate: see the module text. Idle is from the client clock."""
    seen, ended, idle, repeat_hits = set(), {}, [], 0
    for row in sorted(rows, key=lambda r: r['start']):
        if row['error']:
            continue
        if row['object'] in seen and row['hits'] > 0:
            repeat_hits += 1
        seen.add(row['object'])
        if row['reader'] in ended:
            idle.append(max(0, row['start'] - ended[row['reader']]))
        ended[row['reader']] = row['start'] + row['seconds']
    failed = sum(bool(r['error']) for r in rows)
    fallbacks = sum(r['fallback'] is True for r in rows)
    return dict(reads=len(rows), failed=failed, fallbacks=fallbacks,
                quota=any(r['error'] == 'quota' for r in rows), readers=len(ended), of=readers,
                objects=len(seen), repeatHits=repeat_hits,
                longestIdle=round(max(idle), 3) if idle else None,
                passed=repeat_hits > 0 and not failed and not fallbacks and len(ended) == readers)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('host')
    parser.add_argument('output', type=pathlib.Path)
    parser.add_argument('--readers', type=int, choices=range(1, 17), default=16)
    parser.add_argument('--rounds', type=int, choices=range(2, 21), default=4)
    opts = parser.parse_args(argv)
    os.umask(0o077)
    private = pathlib.Path(os.environ['S'])
    key = json.loads((private / 'tokens.json').read_text())['SPIKE_TOKEN']
    ids = json.loads((private / (opts.host + '.ids')).read_text())
    if len(ids) < PRODUCTS:
        sys.exit('need %d product ids' % PRODUCTS)
    with opts.output.open('x') as out:
        rows = warm(lambda slot, product: read(opts.host, key, slot, product), ids, opts.readers, opts.rounds, out)
    result = summarize(rows, opts.readers)
    print(json.dumps(result))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
