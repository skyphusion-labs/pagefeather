"""Run the cases in order on the dedicated client (#3828). One submission window at a time; drains overlap.

Input: a KEY=value file (CASES, WOO_KEY, SINK, and SITE_<case>, ADMIN_<case>, LOAD_<case> per case).
Stop rule: plain 1 must record correctness "pass", else nothing else starts. A quota stop ends all."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
from reconcile_abandon import EFFECTS, reconcile  # noqa: E402

CASES = (('plain1', 'plain', 1), ('cont10', 'contention', 10), ('plain10', 'plain', 10), ('lost', 'lost', 1),
         ('claimed', 'claimed', 1), ('killb', 'kill-before', 1), ('killa', 'kill-after', 1),
         ('resg', 'reserve-get', 1), ('resp', 'reserve-post', 1), ('plain50', 'plain', 50), ('plain100', 'plain', 100))
GATE = 'plain1'


def select(names):
    """The rows of CASES for a list of case names, in the order of CASES. The gate must be in the list."""
    known = [c[0] for c in CASES]
    unknown = sorted(set(names) - set(known))
    if unknown:
        raise ValueError('unknown case: ' + ', '.join(repr(n) for n in unknown))
    if len(set(names)) != len(names):
        raise ValueError('a case is named twice')
    if GATE not in names:
        raise ValueError('the list must hold ' + GATE)
    return tuple(c for c in CASES if c[0] in names)


def gate_allows(result):
    """May the other cases start? The grade read is correctness, not the exit code: speed is not a gate."""
    return isinstance(result, dict) and result.get('correctness') == 'pass' and not result.get('quota_stop')


def quota_hit(marker, code, result):
    return code == 75 or os.path.lexists(marker) or bool(isinstance(result, dict) and result.get('quota_stop'))


def schedule_changes(record):
    """Email actions whose stored schedule length differs after the restart. None means not measured."""
    if not isinstance(record, dict) or not all(isinstance(record.get(k), list) for k in ('before', 'after')):
        return None
    after = {r['id']: r['bytes'] for r in record['after']}
    return [dict(id=r['id'], before=r['bytes'], after=after[r['id']])
            for r in record['before'] if r['id'] in after and after[r['id']] != r['bytes']]


def load(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return None


def secret_file(path, text):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as handle:
        handle.write(text)


def stamp():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def send_progress(body):
    """Put the rows so far at the box's progress.json url (tools/box). No url, no key, no payload in the body.
    Never raises and never changes a case."""
    target, config = os.environ.get('PF_PROGRESS_FILE'), os.environ.get('PF_PROGRESS_CFG')
    if not target or not config:
        return
    try:
        Path(target).write_text(json.dumps(body, sort_keys=True) + '\n')
        # The url and the file to upload are both in the config, never in an argument.
        done = subprocess.run(['curl', '-q', '-fsS', '-m', '15', '-o', '/dev/null', '-K', config],
                              capture_output=True, timeout=30, check=False)
        if done.returncode:
            print('progress upload failed: curl exit %d' % done.returncode, file=sys.stderr)
    except Exception as exc:
        print('progress upload failed: ' + type(exc).__name__, file=sys.stderr)


def finished_row(row, result, code):
    row.update(finished_at=stamp(), exit=code, correctness=result.get('correctness') if result else 'no result')
    if not result:
        return
    try:
        row.update(speed=result.get('speed'), drain_ms=result.get('drain_ms'), budget_ms=result.get('budget_ms'),
                   due_at_submit=result.get('due_at_submit'),
                   schedule_changes=schedule_changes(result.get('schedule_bytes')))
        if row['mode'] in EFFECTS:
            row['reconcile_faults'] = reconcile(result)
    except Exception as exc:  # an odd record must not end the other cases
        row['record_error'] = type(exc).__name__


def run(creds, out, start=None, poll=5, send=send_progress):
    values = dict(line.split('=', 1) for line in Path(creds).read_text().splitlines() if '=' in line)
    cases = select(values.get('CASES', '').split(','))
    out = Path(out)
    out.mkdir(mode=0o700)
    private = out.parent / (out.name + '.private')
    private.mkdir(mode=0o700)
    quota = str(private / 'quota')

    def launch(case, mode, clients):
        config = private / (case + '.json')
        secret_file(config, json.dumps(dict(site=values['SITE_' + case], sink=values['SINK'], woo_key=values['WOO_KEY'],
                                            admin_key=values['ADMIN_' + case], load_key=values['LOAD_' + case])))
        command = [sys.executable, '-IB', str(HERE / 'run_case.py'), '--mode', mode, '--clients', str(clients),
                   '--config', str(config), '--verifier', str(ROOT / 'research/checkout-reconcile/reconcile.py'),
                   '--out', str(out / (case + '.json')), '--run']
        if case == GATE:
            command.append('--email-diagnostics')
        with open(out / (case + '.log'), 'wb') as log:
            return subprocess.Popen(command, stdout=log, stderr=log, env={**os.environ, 'PF_QUOTA_STOP': quota})

    start = start or launch
    running, rows, stop = {}, {}, None
    began, began_at = time.monotonic(), stamp()

    def publish(state, case):
        try:
            send(dict(state=state, cell=case, cfg='woo-trial-3828', started_at=began_at, at=stamp(),
                      elapsed_s=int(time.monotonic() - began), stop=stop or '', cases=rows))
        except Exception as exc:
            print('progress upload failed: ' + type(exc).__name__, file=sys.stderr)

    def sweep():
        """Record every case that has ended since the last look."""
        nonlocal stop
        for case, process in list(running.items()):
            code = process.poll()
            if code is None:
                continue
            del running[case]
            result = load(out / (case + '.json'))
            if quota_hit(quota, code, result):
                stop = 'quota'
            elif case == GATE and not gate_allows(result):
                stop = 'plain 1 did not pass correctness'
            finished_row(rows[case], result, code)
            publish('running', case)

    for case, mode, clients in cases:
        sweep()
        if os.path.lexists(quota):
            stop = stop or 'quota'
        if stop:
            rows[case] = dict(mode=mode, clients=clients, started=False, reason=stop)
            continue
        process = start(case, mode, clients)
        running[case] = process
        rows[case] = dict(mode=mode, clients=clients, started=True, started_at=stamp())
        publish('running', case)
        while process.poll() is None and (case == GATE or not (out / (case + '.json.submitted')).exists()):
            sweep()
            time.sleep(poll)
        sweep()
    while running:
        sweep()
        if running:
            time.sleep(poll)
    publish('stopped' if stop else 'done', '')
    (out / 'summary.json').write_text(json.dumps(dict(stop=stop, cases=rows), indent=1, sort_keys=True) + '\n')
    return stop


if __name__ == '__main__':
    stopped = run(sys.argv[1], sys.argv[2])
    sys.exit(75 if stopped == 'quota' else 1 if stopped else 0)
