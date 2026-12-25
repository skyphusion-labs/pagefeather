"""Disposable WooCommerce checkout and scheduler trial (#3828). No network without --run."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import math
import os
import platform
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import time
from threading import Event
from urllib.parse import urlsplit

ORIGIN = re.compile(r'https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev')
ABANDON = ('claimed', 'kill-before', 'kill-after')
MODES = ('plain', 'contention', 'lost', 'reserve-get', 'reserve-post') + ABANDON
SPEED_MS = 600_000
OBSERVE_MS = 1_800_000
BASE = '/wp-json/wc/store/v1'
MESSAGES = {
    'The request did not complete, and some changes may have been saved. Check before you try again.',
    'The request did not complete. Nothing was saved in the site database. Check external services before you try again.',
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def limit(due):
    require(type(due) is int and due >= 0, 'invalid due count')
    return min(28_800_000, 900_000 + 90_000 * due)


def plan(mode, clients):
    require(mode in MODES and clients in (1, 10, 50, 100), 'unsupported trial')
    require(mode != 'contention' or clients > 1, 'contention requires concurrent shoppers')
    require(mode in ('plain', 'contention') or clients == 1, 'isolate fault controls')
    stock = clients // 2 if mode == 'contention' else clients + 1 if clients == 1 else clients
    return dict(mode=mode, clients=clients, initial=stock, expected_orders=0 if mode in ABANDON else min(stock, clients),
                intents=[] if mode in ABANDON else [dict(intent=i, quantity=1) for i in range(1, clients + 1)],
                speed_target_ms=SPEED_MS, CRON_INTERVAL_MS='unset', CRON_AS_ACTIONS='unset')


STOP = Event()
HOOK = re.compile(r'[A-Za-z0-9_.:/?-]{1,191}')


class Refused(Exception):
    """The store is unfit to start. The text holds validated hook names only."""


class QuotaStop(Exception):
    pass


def quota_guard(status=None):
    marker = os.environ.get('PF_QUOTA_STOP')
    if status in (402, 429):
        STOP.set()
        if marker:
            try:
                with os.fdopen(os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as output:
                    output.write(str(status) + '\n')
            except FileExistsError:
                pass
            except OSError as exc:
                raise QuotaStop('could not publish quota marker') from exc
    if STOP.is_set() or (marker and os.path.lexists(marker)):
        STOP.set()
        raise QuotaStop('quota stop')


def request(origin, path, headers, data=None):
    # One HTTPS connection per operation. No proxy, redirect following or shared cookie jar.
    require(ORIGIN.fullmatch(origin), 'invalid test origin')
    conn = http.client.HTTPSConnection(urlsplit(origin).hostname, timeout=90)
    started = time.monotonic()
    try:
        quota_guard()
        conn.request('GET' if data is None else 'POST', path,
                     None if data is None else json.dumps(data).encode(),
                     {'Content-Type': 'application/json', 'Accept': 'application/json', **headers})
        response = conn.getresponse()
        quota_guard(response.status)
        raw = response.read(2_000_001)
        require(len(raw) <= 2_000_000, 'response too large')
        try:
            body = json.loads(raw)
        except (ValueError, UnicodeError):
            body = None
        return response.status, response.headers, body, round(1000 * (time.monotonic() - started), 2)
    finally:
        conn.close()


def cpu_sample():
    # Linux dedicated client only. guest and guest_nice already count in user/nice.
    try:
        fields = Path('/proc/stat').read_text().splitlines()[0].split()
        ticks = [int(v) for v in fields[1:9]]
    except (OSError, ValueError, IndexError):
        return None
    if fields[0] != 'cpu' or len(ticks) != 8:
        return None
    return sum(ticks), ticks[3] + ticks[4]


def cpu_usage(start, stop):
    if not start or not stop or stop[0] <= start[0]:
        return None
    busy = 1 - (stop[1] - start[1]) / (stop[0] - start[0])
    return round(100 * busy, 2) if 0 <= busy <= 1 else None


def summarize(values):
    ordered = sorted(values)
    return {f'p{q}': ordered[math.ceil(q * len(ordered) / 100) - 1] for q in (50, 95, 99, 100)}


def attempt(intent, reply, fault):
    status, headers, body, elapsed = reply
    row = dict(intent=intent, status=status, ms=elapsed, fault=fault)
    code = body.get('code') if isinstance(body, dict) else None
    if fault == 'discard':
        require(status == 504 and headers.get('x-trial-discarded') == '1', 'discard control failed')
        return dict(row, outcome='lost')
    if fault == 'end':
        loss = headers.get('x-write-loss', '')
        require(status == 500 and code == 'skyphusion_write_loss' and body.get('message') in MESSAGES
                and re.fullmatch(r'unknown|rolled-back|[1-9]\d*', loss), 'missing rollback evidence')
        return dict(row, outcome='lost', marker=loss, message=body['message'])
    if status in (200, 201) and isinstance(body, dict) and body.get('order_id'):
        require(body.get('payment_result', {}).get('payment_status') == 'success', 'payment refused')
        require(type(body['order_id']) is int and body['order_id'] > 0, 'invalid order')
        return dict(row, outcome='accepted', order=body['order_id'])
    # Only explicit cart/stock constraints count as refusals. Preserve every other status as a failure.
    if status in (400, 409) and isinstance(code, str) and re.fullmatch(
            r'woocommerce_(?:rest_)?(?:cart_empty|product_out_of_stock|product_not_enough_stock|product_partially_out_of_stock|'
            r'cart_item_out_of_stock|cart_item_not_enough_stock|checkout_empty_cart)', code):
        return dict(row, outcome='refused', code=code)
    return dict(row, outcome='error')


def check(run, reconcile):
    """Verify the expanded journal, then apply the unchanged #3832 finite-stock oracle."""
    for k, v in plan(run['mode'], run['clients']).items():
        require(run[k] == v, 'plan mismatch')
    require(run['restarted'] is True, 'missing restart')
    require(run['other_orders'] == 0, 'unreconciled orders')
    require(run['expired_present'] is False and run['fresh_present'] is True, 'draft cleanup mismatch')
    first, second = run.get('drain_ms'), run.get('observed_ms')
    samples = run.get('samples')
    require(run['budget_ms'] == limit(run['due_at_submit']) and
            type(first) is int and type(second) is int and first >= 0 and
            first + 5000 <= second <= run['budget_ms'], 'incorrect drain limit')
    require(type(samples) is list and len(samples) >= 2 and
            all(type(sample) is dict and type(sample.get('ms')) is int for sample in samples[-2:]) and
            [sample['ms'] for sample in samples[-2:]] == [first, second], 'incorrect drain observations')
    require(run['canceled_emails'] == 0, 'canceled email')
    require(run['failed_emails'] == 0, 'failed email')
    require(run['pending'] == 0, 'unfinished work')
    # The planned failure of retry attempt 1 is the only one, of any hook.
    require(run['failed_actions'] == 1, 'unexpected failed action')
    require(all(j['attempts'] == 1 for j in run['jobs']), 'job did not run exactly once')
    require(Counter((j['task'], j['attempt'], j['status']) for j in run['jobs']) == Counter([
        ('cleanup', 1, 'complete'), ('retry', 1, 'failed'), ('retry', 2, 'complete')]), 'scheduler history')
    # Terminal actions can retain their last claim ID after the queue drops a claim.
    require(len({j['id'] for j in run['jobs']}) == 3, 'duplicate task')
    require(all(o['cod'] and o['lines'] == 1 and o['status'] == 'processing' for o in run['orders']),
            'wrong payment or line count')
    require(run['orders'] == [o for o in run['inventory'] if o['status'] != 'checkout-draft'],
            'inventory incomplete')
    events = Counter((e['kind'], e['intent'], e['order']) for e in run['events'])
    expected = Counter([('job', 2, 2)])
    for row in run['orders']:
        for effect in ('payment', 'notification'):
            expected[(effect, row['intent'], row['order'])] += 1
    if run['mode'].startswith('reserve-'):
        # The reservation may name the rolled-back order. Join by intent, retain its original ID.
        reserved = [e for e in run['before_retry']['events'] if e['kind'] == run['mode']]
        require(len(reserved) == 1 and reserved[0]['intent'] == 1, 'reservation control')
        expected[(run['mode'], 1, reserved[0]['order'])] += 1
    require(events == expected, 'missing, duplicate or unmatched external effect')
    fault = run['mode'] not in ('plain', 'contention')
    require(len(run['attempts']) == run['clients'] + int(fault), 'attempt count')
    if fault:
        require(run['attempts'][0]['outcome'] == 'lost' and run['attempts'][0]['fault'] ==
                ('discard' if run['mode'] == 'lost' else 'end'), 'fault did not fire')
        require(run['attempts'][1]['outcome'] in ('accepted', 'refused'), 'missing retry')
    require(all(a['outcome'] in ('accepted', 'refused', 'lost') for a in run['attempts']), 'unclassified response')
    if not fault:
        require(all(a['outcome'] != 'lost' and not a.get('fault') for a in run['attempts']), 'unexpected loss')
    if run['mode'] == 'lost':
        recovered = [o for o in run['before_retry']['orders'] if o['status'] == 'processing']
        require(recovered == run['orders'] and run['before_retry']['stock'] == run['final'], 'lost order changed')
    return reconcile(run)


LENGTHS = ('full', 'prefix', 'other')
EMAIL_FIELDS = {
    'sqlBytes': LENGTHS, 'sqlText': LENGTHS, 'jsLength': LENGTHS,
    'phpBytes': (*LENGTHS, 'unobserved'), 'phpArgs': ('valid', 'invalid', 'unobserved'),
    'state': ('failed', 'canceled', 'complete', 'other'),
    'event': ('processing', 'other', 'unknown'),
    'reason': ('corrupt_before_attempt', 'corrupt', 'canceled', 'sink_refused', 'timeout',
               'missing_callback', 'execution', 'unclassified', 'none'),
    'fetch': ('invalid_arguments', 'invalid_schedule', 'other', 'mixed', 'no_failure_hook', 'unobserved'),
    'source': ('args', 'extended_args'), 'data': ('array', 'object', 'scalar', 'invalid'),
    'schedule': ('simple', 'truncated_at_nul', 'escaped_nul', 'other', 'empty')
}


def sample_log(path):
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_APPEND
    return os.fdopen(os.open(str(path) + '.samples.jsonl', flags, 0o600), 'a')


class Trial:
    progress = None

    def record_sample(self, sample):
        self.run['samples'].append(sample)
        if self.progress is not None:
            print(json.dumps(sample, sort_keys=True), file=self.progress, flush=True)


    def __init__(self, config, run):
        self.site, self.sink = config['site'], config['sink']
        require(ORIGIN.fullmatch(self.site) and ORIGIN.fullmatch(self.sink) and self.site != self.sink,
                'invalid deployment')
        keys = [config[k] for k in ('admin_key', 'load_key', 'woo_key')]
        require(len(set(keys)) == 3 and all(re.fullmatch('[0-9a-f]{64}', k) for k in keys), 'invalid keys')
        self.admin = {'Authorization': 'Bearer ' + keys[0]}
        self.load = {'Authorization': 'Bearer ' + keys[1]}
        self.ledger = {'X-PF-Woo-Key': keys[2]}
        self.run = run
        self.control = '/wp-json/pf-woo/v1/run/' + run['run']

    def read(self, path, data=None, sink=False):
        status, _, body, _ = request(self.sink if sink else self.site, path,
                                     self.ledger if sink else self.admin, data)
        require(status == 200 and body is not None, 'control request failed')
        return body

    def email_readback(self, phase):
        if 'email_diagnostics' not in self.run:
            return
        report = self.read('/diagnostics/email', {})
        require(set(report) == {'groups'} and type(report['groups']) is list, 'unexpected email report')
        for group in report['groups']:
            require(set(group) == set(EMAIL_FIELDS) | {'count'} and
                    type(group['count']) is int and 0 < group['count'] <= 100 and
                    all(group[key] in values for key, values in EMAIL_FIELDS.items()), 'unexpected email group')
        require(sum(g['count'] for g in report['groups']) <= 100, 'too many email actions')
        self.run['email_diagnostics'][phase] = report['groups']

    def snapshot(self):
        state = self.read(self.control)
        require(state['run'] == self.run['run'] and state['sku'] == self.run['sku'], 'wrong cohort')
        state['events'] = self.read('/v1/' + self.run['run'], sink=True)
        # Never copy arbitrary control payloads or backend errors into result files.
        require(set(state) == {'run', 'mode', 'sku', 'orders', 'jobs', 'stock', 'events', 'expired_present',
                               'fresh_present', 'queue'} and state['mode'] == self.run['mode'] and
                type(state['stock']) is int and type(state['expired_present']) is bool and
                type(state['fresh_present']) is bool, 'unexpected inventory')
        q = state['queue']
        require(set(q) == {'due', 'running', 'future', 'oldest_s', 'email_wait_s', 'failed_emails', 'canceled_emails',
                           'failed_actions', 'canceled_actions'} and type(q['canceled_actions']) is dict and
                all(HOOK.fullmatch(k) and type(v) is int and v > 0 for k, v in q['canceled_actions'].items()) and
                all(type(v) is int and v >= 0 for k, v in q.items() if k != 'canceled_actions'), 'unexpected queue')
        for event in state['events']:
            require(set(event) == {'kind', 'intent', 'order'} and
                    event['kind'] in ('job', 'kill', 'reserve-post', 'reserve-get', 'notification', 'payment') and
                    type(event['intent']) is int and type(event['order']) is int, 'unexpected event')
        for order in state['orders']:
            require(set(order) == {'order', 'sku', 'status', 'lines', 'intent', 'cod', 'quantity'} and
                    all(type(order[k]) is int for k in ('order', 'sku', 'lines', 'intent', 'quantity')) and
                    type(order['cod']) is bool and order['status'] in ('pending', 'processing', 'on-hold',
                        'completed', 'cancelled', 'refunded', 'failed', 'checkout-draft', 'trash'), 'unexpected order')
        for job in state['jobs']:
            require(set(job) == {'id', 'task', 'attempt', 'status', 'claim', 'attempts'} and
                    all(type(job[k]) is int for k in ('id', 'attempt', 'claim', 'attempts')) and
                    job['task'] in ('retry', 'held', 'cleanup', 'kill-before', 'kill-after') and job['status'] in
                    ('pending', 'in-progress', 'complete', 'failed', 'canceled'), 'unexpected scheduler state')
        return state

    def cart(self, intent):
        status, headers, body, cart_ms = request(self.site, BASE + '/cart', self.load)
        require(status == 200 and body['items'] == [], 'cart not empty')
        auth = {'Nonce': headers['Nonce'], 'Cart-Token': headers['Cart-Token']}
        require(all(auth.values()), 'missing cart credentials')
        status, headers, body, add_ms = request(self.site, BASE + '/cart/add-item', {**self.load, **auth},
                                                dict(id=self.run['sku'], quantity=1))
        require(status in (200, 201) and [(i['id'], i['quantity']) for i in body['items']] ==
                [(self.run['sku'], 1)], 'wrong cart')
        return intent, {k: headers.get(k) or v for k, v in auth.items()}, cart_ms, add_ms

    def submit(self, shopper, fault=None):
        intent, auth, _, _ = shopper
        address = dict(first_name='Pagefeather', last_name='Trial', address_1='1 Edge Way',
                       city='Detroit', state='MI', postcode='48201', country='US')
        data = dict(payment_method='cod', shipping_address=address,
                    billing_address=dict(address, email=f"pf{self.run['run']}-{intent}@example.invalid",
                                         phone='3135550100'))
        headers = {**self.admin, **auth, 'X-Trial-Fault': fault} if fault else {**self.load, **auth}
        try:
            reply = request(self.site, BASE + '/checkout', headers, data)
        except (socket.timeout, OSError, http.client.HTTPException):
            return dict(intent=intent, status=0, outcome='error', fault=fault)
        return attempt(intent, reply, fault)

    def execute(self):
        run = self.run
        require(request(self.site, self.control, {})[0] == 404 and
                request(self.sink, '/v1/' + run['run'], {})[0] == 403, 'public control')
        require(self.read('/v1/' + run['run'], sink=True) == [], 'nonempty sink')
        before = self.read('/identity/primary', {})['id'] if run['mode'] in ABANDON else None
        status, _, start, _ = request(self.site, self.control, self.admin,
                                      dict(stock=run['initial'], mode=run['mode']))
        if status == 409 and isinstance(start, dict) and start.get('code') == 'failed_actions':
            data = start.get('data')
            hooks = data.get('hooks') if isinstance(data, dict) else None
            require(type(hooks) is list and 0 < len(hooks) <= 100 and
                    all(type(h) is str and HOOK.fullmatch(h) for h in hooks), 'unexpected refusal')
            run['refused_hooks'] = hooks
            raise Refused('the store already has failed actions: ' + ', '.join(hooks))
        require(status == 200 and start is not None, 'control request failed')
        require(start['run'] == run['run'] and start['stock'] == run['initial'] and
                start['orders'] == [] and start['mode'] == run['mode'] and
                type(start['sku']) is int and start['sku'] > 0, 'fixture mismatch')
        run.update(sku=start['sku'])
        if run['mode'] in ABANDON:
            return self.abandoned(start, before)
        require(start['expired_present'] and start['fresh_present'], 'missing drafts')
        with ThreadPoolExecutor(max_workers=run['clients']) as pool:
            shoppers = list(pool.map(self.cart, range(1, run['clients'] + 1)))
            require(len({s[1]['Cart-Token'] for s in shoppers}) == run['clients'], 'shared cart')
            run['cart_ms'] = summarize([s[2] for s in shoppers])
            run['add_ms'] = summarize([s[3] for s in shoppers])
            start_cpu = cpu_sample()
            t0 = time.monotonic()
            if run['mode'] in ('plain', 'contention'):
                run['attempts'] = list(pool.map(self.submit, shoppers))
            else:
                fault = 'discard' if run['mode'] == 'lost' else 'end'
                run['attempts'] = [self.submit(shoppers[0], fault)]
                run['before_retry'] = self.snapshot()
                require(run['attempts'][0]['outcome'] == 'lost', 'unexpected interruption')
                run['attempts'].append(self.submit(shoppers[0]))
        end = time.monotonic()
        stop_cpu = cpu_sample()
        self.email_readback('after_submit')
        run['before_restart'] = self.snapshot()
        run['due_at_submit'] = run['before_restart']['queue']['due']
        run['budget_ms'] = limit(run['due_at_submit'])
        run['mean_host_cpu_percent'] = cpu_usage(start_cpu, stop_cpu)
        run['window_ms'] = round(1000 * (end - t0), 2)
        run['checkout_ms'] = summarize([a['ms'] for a in run['attempts'] if 'ms' in a]) if any(
            'ms' in a for a in run['attempts']) else None
        self.email_readback('before_restart')
        before = self.read('/identity/primary', {})['id']
        require(self.read('/restart/primary', {})['disconnected'] is True, 'restart refused')
        after = self.read('/identity/primary', {})['id']
        run['restarted'] = bool(before and after and before != after)
        require(run['restarted'], 'restart not verified')
        self.email_readback('after_restart')
        run['samples'] = []
        previous = None
        first_done = None
        while True:
            state = self.snapshot()
            queue = state['queue']
            waiting = max(queue['due'] + queue['running'],
                          sum(j['status'] in ('pending', 'in-progress') for j in state['jobs']))
            drafts = sum(o['status'] == 'checkout-draft' and o['lines'] == 1 and o['quantity'] == 1
                         and o['sku'] == run['sku'] for o in state['orders'])
            notified = sum(e['kind'] == 'notification' for e in state['events'])
            elapsed = math.ceil(1000 * (time.monotonic() - end))
            self.record_sample(dict(ms=elapsed, jobs=state['jobs'], drafts=drafts,
                                       notifications=notified, stock=state['stock'], queue=queue))
            # Observe the same settled inventory and sink twice across a poll interval.
            done = not waiting
            stable = done and state == previous
            if elapsed >= run['budget_ms'] or stable:
                break
            previous = state if done else None
            first_done = elapsed
            time.sleep(5)
        run['drain_ms'] = first_done if stable else None
        run['observed_ms'] = elapsed
        run['speed'] = 'pass' if stable and first_done <= SPEED_MS else 'fail'
        # Keep both timestamps for a matching pair even when confirmation
        # was late. Only an in-budget pair can proceed to reconciliation.
        run['correctness'] = 'incomplete' if not stable or elapsed > run['budget_ms'] else 'fail'
        run['max_email_wait_s'] = max(sample['queue']['email_wait_s']
                                      for sample in [run['before_restart'], *run['samples']])
        committed = [o for o in state['orders'] if o['status'] == 'processing' and o['cod'] and o['lines'] == 1
                     and o['sku'] == run['sku']]
        run.update(final=state['stock'], orders=committed, inventory=state['orders'], drafts=drafts,
                   expired_present=state['expired_present'], fresh_present=state['fresh_present'],
                   other_orders=len(state['orders']) - len(committed) - drafts, pending=waiting,
                   failed_emails=queue['failed_emails'], canceled_emails=queue['canceled_emails'],
                   failed_actions=queue['failed_actions'], canceled_actions=queue['canceled_actions'],
                   events=state['events'], jobs=state['jobs'])
        for effect in ('payment', 'notification'):
            run[effect + '_events'] = [e['order'] for e in run['events'] if e['kind'] == effect]


        self.email_readback('final')

    def abandoned(self, start, before):
        run = self.run
        claimed = run['mode'] == 'claimed'
        job, = start['jobs']
        require(job['status'] == 'pending' and job['attempts'] == 0 and
                job['task'] == ('held' if claimed else run['mode']), 'unexpected initial job')
        if claimed:
            require(job['claim'] > 0, 'claim missing')
        require(type(job['claim']) is int and type(job['id']) is int, 'invalid trial job')
        run.update(initial_job={k: job[k] for k in ('task', 'id', 'status', 'attempts', 'claim')},
                   samples=[], correctness='incomplete')
        start_time = time.monotonic()
        killed_ms = None
        while True:
            state = self.snapshot()
            current, = state['jobs']
            require(current['id'] == job['id'], 'job changed')
            ms = math.ceil((time.monotonic() - start_time) * 1000)
            markers = sum(e['kind'] == 'kill' for e in state['events'])
            effects = sum(e['kind'] == 'job' for e in state['events'])
            self.record_sample(dict(ms=ms, job=current, effects=effects, markers=markers, queue=state['queue']))
            if markers and killed_ms is None:
                killed_ms = ms
                run['restarted'] = self.read('/identity/primary', {})['id'] != before
                run['kill_observed_ms'] = ms
            if current['status'] != 'pending':
                run.setdefault('status_ms', {}).setdefault(current['status'], ms)
            if (claimed and current['status'] == 'complete') or ms >= (killed_ms or 0) + OBSERVE_MS:
                break
            time.sleep(5)
        run.update(events=state['events'], final_job=current, effects=effects, orders=state['orders'],
                   final=state['stock'], failed_actions=state['queue']['failed_actions'],
                   canceled_actions=state['queue']['canceled_actions'])
        trial_events = [dict(kind=kind, intent=1, order=1) for kind in (('job',) if claimed else ('job', 'kill'))]
        if (state['orders'] or state['stock'] != run['initial'] or
                any(e not in trial_events for e in state['events']) or
                run['failed_actions'] != int(current['status'] == 'failed')):
            run['correctness'] = 'fail'
            require(False, 'unexpected order, stock, event or failed action')
        if claimed:
            require(current['status'] == 'complete' and current['claim'] != job['claim'] and
                    current['attempts'] == effects == 1 and not markers, 'claim recovery failed')
        else:
            require(markers == 1 and run.get('restarted') and 'in-progress' in run.get('status_ms', {}),
                    'kill evidence missing')
            if effects != 1:
                run['correctness'] = 'fail'
            require(current['status'] == 'failed' and current['attempts'] == 1, 'unexpected killed state')
            run['correctness'] = 'fail'
            require(effects == 1, 'lost or duplicate effect')
        run['correctness'] = 'pass'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=MODES, required=True)
    parser.add_argument('--clients', type=int, required=True)
    parser.add_argument('--config', type=Path)
    parser.add_argument('--out', type=Path)
    parser.add_argument('--verifier', type=Path)
    parser.add_argument('--run', action='store_true')
    parser.add_argument('--email-diagnostics', action='store_true')
    args = parser.parse_args()
    run = plan(args.mode, args.clients)
    if args.email_diagnostics:
        require(args.mode == 'plain' and args.clients == 1, 'diagnostics require one plain checkout')
        run['email_diagnostics'] = {}
    if not args.run:
        print(json.dumps(run))
        return
    require(platform.system() == 'Linux', 'dedicated Linux client required')
    require(args.config and args.out and args.verifier and args.verifier.is_file(), 'missing input')
    require(not args.config.stat().st_mode & 0o077 and not args.config.is_symlink(), 'insecure config')
    run['run'] = secrets.token_hex(8)
    trial = Trial(json.loads(args.config.read_text()), run)
    run.update(correctness='incomplete', verdict=False)

    def oracle(data):
        result = subprocess.run([sys.executable, '-IB', str(args.verifier)], input=json.dumps(data),
                                text=True, capture_output=True)
        require(result.returncode == 0, 'finite stock reconciliation failed')
        return json.loads(result.stdout)

    with os.fdopen(os.open(args.out, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as output:
        try:
            with sample_log(args.out) as trial.progress:
                trial.execute()
            if run['mode'] not in ABANDON and run['correctness'] != 'incomplete':
                run['reconciliation'] = check(run, oracle)
                run['correctness'] = 'pass'
            run['verdict'] = run['correctness'] == 'pass' and run.get('speed', 'pass') == 'pass'
        finally:
            if STOP.is_set():
                run.update(quota_stop=True, verdict=False, correctness='incomplete')
            json.dump(run, output, sort_keys=True)
    print(json.dumps(run['verdict']))
    require(run['verdict'], 'trial failed')


if __name__ == '__main__':
    try:
        main()
    except Refused as exc:
        sys.exit('Woo trial refused: ' + str(exc))
    except Exception as exc:
        if STOP.is_set():
            print('Woo trial stopped on quota', file=sys.stderr)
            sys.exit(75)
        # Never log HTTP bodies, credentials, URLs or exception text.
        sys.exit('Woo trial failed: ' + type(exc).__name__)
