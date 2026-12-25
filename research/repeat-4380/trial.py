"""The operator steps of one window. The config holds {"origin", "spike_token", "window"} (mode 600).

    python3 -B trial.py preflight config.json DIR     preflight writes, then DIR/initial.json
    python3 -B trial.py audit config.json DIR/final.json
    python3 -B trial.py reconcile DIR/client.json DIR/initial.json DIR/final.json [DIR/joined.jsonl]
    (the last file is needed after a leave load: it says what happened to each hold write)"""
import http.client
import json
import secrets
import sys
import time

from load import AGENT, connect
from reconcile import reconcile


class Operator:
    def __init__(self, config):
        self.c = config
        self.n = 0

    def post(self, path, discard=False):
        self.n += 1
        conn = connect(self.c['origin'], 90)
        try:
            headers = {'Authorization': 'Bearer ' + self.c['spike_token'], 'User-Agent': AGENT,
                       'x-perf-id': '%s-op-%d-%d-%s' % (self.c['window'], int(time.time()), self.n, secrets.token_hex(8))}
            if discard:
                headers['x-discard-response'] = '1'
            conn.request('POST', path, b'n=1', headers=headers)
            r = conn.getresponse()
            body = r.read()
            return r.status, json.loads(body) if body else None
        finally:
            conn.close()

    def audit(self):
        status, body = self.post('/audit')
        assert status == 200 and body['published'] == body['count'] == 2609 and body['orders'] == 900 and not body['error'], 'audit %s' % status
        return body

    def preflight(self):
        first = self.audit()
        assert first['cache'] and not first['receipts'], 'the database is not fresh, or the object cache is off'
        assert self.post('/commit/701/0', discard=True)[0] == 504, 'discarded reply'
        status, body = self.post('/commit/701/0')
        assert status == 200 and body['replayed'], 'replay'
        assert self.post('/savepoint/702/0')[0] == 200 and self.post('/abort/703/0')[0] == 200, 'savepoint or abort'
        status, body = self.post('/commit/6/0')
        assert status == 200 and body['after'] == 'Version6', 'reset'
        return self.audit()


def save(path, data):
    with open(path, 'x') as f:
        json.dump(data, f)


def main(argv):
    if argv[0] == 'preflight':
        op = Operator(json.load(open(argv[1])))
        save(argv[2] + '/initial.json', op.preflight())
        print('preflight ok')
    elif argv[0] == 'audit':
        save(argv[2], Operator(json.load(open(argv[1]))).audit())
        print('audit saved')
    else:
        data, initial, final = [json.load(open(p)) for p in argv[1:4]]
        assert not data['quota_stop'], 'quota stop: the window is incomplete'
        joined = [json.loads(line) for line in open(argv[4])] if argv[4:] else None
        result = reconcile(data['runs'][0], initial, final, False, joined=joined)
        print(json.dumps(result))
        sys.exit(0 if result['strict'] else 1)


if __name__ == '__main__':
    main(sys.argv[1:])
