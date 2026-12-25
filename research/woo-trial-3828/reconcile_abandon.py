"""Orders, stock and jobs for claimed, kill-before and kill-after (#3828 comment 8031406294).

The driver's verifier does not run in these modes. This reads a finished result file and judges the
record on its own. It does not change the driver's grade."""
import json
import sys

EFFECTS = {'claimed': 1, 'kill-before': 0, 'kill-after': 1}  # kill-before loses its one effect: a known result


def reconcile(run):
    """The list of faults. Empty means orders, stock and jobs are as the mode allows."""
    mode = run.get('mode')
    if mode not in EFFECTS:
        return ['not an abandon mode']
    need = ('orders', 'final', 'initial', 'final_job', 'initial_job', 'effects', 'events', 'failed_actions')
    missing = [k for k in need if k not in run]
    if missing:
        return ['record is missing ' + ', '.join(missing)]
    bad = []
    job, first = run['final_job'], run['initial_job']
    kills = sum(e['kind'] == 'kill' for e in run['events'])
    effects = sum(e['kind'] == 'job' for e in run['events'])
    claimed = mode == 'claimed'
    if run['orders']:
        bad.append('an order exists')
    if run['final'] != run['initial']:
        bad.append('stock changed')
    if job['id'] != first['id']:
        bad.append('another job')
    if job['status'] != ('complete' if claimed else 'failed'):
        bad.append('job status ' + str(job['status']))
    if job['attempts'] != 1:
        bad.append('job attempts %s' % job['attempts'])
    if effects != run['effects'] or effects != EFFECTS[mode]:
        bad.append('job effects %d' % effects)
    if kills != (0 if claimed else 1):
        bad.append('kill markers %d' % kills)
    if run['failed_actions'] != (0 if claimed else 1):
        bad.append('failed actions %s' % run['failed_actions'])
    if not claimed and run.get('restarted') is not True:
        bad.append('no restart seen')
    return bad


if __name__ == '__main__':
    with open(sys.argv[1]) as handle:
        faults = reconcile(json.load(handle))
    print(json.dumps(faults))
    sys.exit(1 if faults else 0)
