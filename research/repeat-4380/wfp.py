"""Deploy and remove the two scripts of one window on Workers for Platforms. Terraform (deploy/wfp/terraform/shared)
makes the dispatch namespace and the site map KV first, and the Hyperdrive config and database are made per window.

    python3 -B wfp.py render  --run DIR --namespace NS --dispatcher NAME --kv ID --hyperdrive ID --subdomain SUB --window c1
    python3 -B wfp.py deploy  --run DIR ...same...
    python3 -B wfp.py remove  --run DIR ...same...

Run it inside the arm checkout. Token in CLOUDFLARE_API_TOKEN, account in CLOUDFLARE_ACCOUNT_ID. DIR is private:
it must be outside the checkout and mode 700 (it is made so), gets the two secrets and the client and operator
configs mode 600, and `remove` deletes those three. `deploy` stops unless all three names are free, and records them
in DIR/target.json; `remove` deletes only what that file names. WFP_API replaces the API base URL, and the token goes to it:
for the tests only."""
import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SITE = 'site-a'
CONF = os.path.join(HERE, 'conf')
ASSETS = os.path.join(ROOT, 'runtime', 'build', 'trial-assets')  # only the _pf tree, made by prepare-arm.sh
NAME_RE = r'[a-z0-9][a-z0-9-]{0,62}'
# The vars of the failed run (#4377), the same for every arm; SITE_ORIGIN is added at render. A test pins the set.
VARS = {
    'PHP_ENV': '{"USE_ZEND_ALLOC":"0"}',
    'OBJECT_CACHE': 'on',
    'OBJECT_CACHE_L2': 'off',
    'OBJECT_CACHE_VERSIONS': 'on',
    'OPCACHE_REMOTE': 'on',
    'PAGE_CACHE_TTL': '0',
    'SITE_REMOTE': 'on',
    'HYPERDRIVE_SQL_MODE': 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION',
}
COMPAT_DATE = '2026-07-01'
OBSERVABILITY = """[observability]
enabled = true
head_sampling_rate = 1
[observability.logs]
enabled = true
invocation_logs = true
head_sampling_rate = 1
"""


def q(value):
    return json.dumps(value)


def origin(a):
    return 'https://%s.%s.workers.dev' % (a.dispatcher, a.subdomain)


def site_toml(a):
    lines = ['name = ' + q(SITE), 'main = "../entry.mjs"', 'compatibility_date = ' + q(COMPAT_DATE),
             'compatibility_flags = ["nodejs_compat", "enable_request_signal"]', '',
             '[[rules]]', 'type = "Data"', 'globs = ["**/*.zip"]', 'fallthrough = false', '',
             '[assets]', 'directory = "../../../runtime/build/trial-assets"', 'binding = "ASSETS"', 'run_worker_first = ["/_pf/*"]',
             'not_found_handling = "none"', '',
             '[limits]', 'cpu_ms = 30000', '',
             '[vars]', 'SITE_ORIGIN = ' + q(origin(a))]
    if getattr(a, 'client_signal', False):  # #4404: off is the form of the failed run
        lines.append('GATE_CLIENT_SIGNAL = "on"')
    lines += ['%s = %s' % (k, q(v)) for k, v in VARS.items()]
    lines += ['', '[[hyperdrive]]', 'binding = "HYPERDRIVE"', 'id = ' + q(a.hyperdrive), '']
    return '\n'.join(lines) + '\n' + OBSERVABILITY


def dispatcher_toml(a):
    lines = ['name = ' + q(a.dispatcher), 'main = "../../../deploy/wfp/dispatcher/worker.js"', 'compatibility_date = ' + q(COMPAT_DATE),
             'compatibility_flags = ["enable_request_signal"]', 'workers_dev = true', 'preview_urls = false', '',
             '[[kv_namespaces]]', 'binding = "SITES"', 'id = ' + q(a.kv), '',
             '[[dispatch_namespaces]]', 'binding = "DISPATCHER"', 'namespace = ' + q(a.namespace), '',
             '[vars]', 'DISPATCH_PERF_LOG = "on"', '']
    return '\n'.join(lines) + '\n' + OBSERVABILITY


def render(a):
    os.makedirs(CONF, exist_ok=True)
    for name, text in (('site.toml', site_toml(a)), ('dispatcher.toml', dispatcher_toml(a))):
        with open(os.path.join(CONF, name), 'w') as f:
            f.write(text)


def private(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(data, f)


def private_dir(run):
    """The run directory holds the two secrets: outside the checkout, and closed to everyone else."""
    real = os.path.realpath(run)
    if os.path.commonpath([real, os.path.realpath(ROOT)]) == os.path.realpath(ROOT):
        raise SystemExit('--run is inside the checkout')
    os.makedirs(real, mode=0o700, exist_ok=True)
    if os.stat(real).st_mode & 0o777 != 0o700:
        raise SystemExit('--run is not mode 700')


def check_assets(directory):
    """A file outside _pf/ is served before the Worker runs, so with no token. The failed run had none."""
    entries = [os.path.relpath(os.path.join(d, n), directory) for d, dirs, files in os.walk(directory) for n in dirs + files]
    files = [e for e in entries if os.path.isfile(os.path.join(directory, e))]
    outside = sorted(e for e in entries if os.path.islink(os.path.join(directory, e))
                     or (e != '_pf' and not e.startswith('_pf' + os.sep)))
    if outside or not files:
        raise SystemExit('the asset folder must hold the _pf tree and nothing else: %s' % (', '.join(outside[:5]) or 'it is empty'))


def api(method, path, body=None):
    base = os.environ.get('WFP_API') or 'https://api.cloudflare.com/client/v4/accounts/%s' % os.environ['CLOUDFLARE_ACCOUNT_ID']
    req = urllib.request.Request(base + path, body, {'Authorization': 'Bearer ' + os.environ['CLOUDFLARE_API_TOKEN']}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, b''


def observability_ok(settings):
    """The read-back the trace depends on: every request sampled, invocation logs on, query strings redacted."""
    o = settings or {}
    logs = o.get('logs') or {}
    return (o.get('enabled') is True and logs.get('enabled') is True and logs.get('invocation_logs') is True
            and logs.get('head_sampling_rate', o.get('head_sampling_rate')) == 1 and o.get('redact_query_string') is True)


def readback(namespace, script):
    out = subprocess.check_output([sys.executable, '-I', '-c',
                                   'import json,sys; sys.path.insert(0, sys.argv[1]); import obs_settings as s; print(json.dumps(s.show(sys.argv[2], sys.argv[3])))',
                                   os.path.join(ROOT, 'deploy', 'wfp'), namespace, script])
    settings = json.loads(out.decode().strip().splitlines()[-1])
    if not observability_ok(settings):
        raise SystemExit('%s: observability does not read back as required: %s' % (script, json.dumps(settings)))
    print('%s: observability read back: %s' % (script, json.dumps(settings)))


def gate_readback(a):
    """The gate form the script has, read back from its bindings, must be the form asked for (#4406)."""
    status, body = api('GET', site_paths(a)[2] + '/bindings')
    got = None
    try:
        found = json.loads(body)['result'] if status == 200 else None
        # #4425: an absent binding proves the default form only in a list that has the bindings of the script.
        if isinstance(found, list) and any(b.get('name') == 'SITE_ORIGIN' for b in found):
            got = [b.get('text') for b in found if b.get('name') == 'GATE_CLIENT_SIGNAL']
    except (ValueError, KeyError, TypeError, AttributeError):
        pass
    if got is None:
        raise SystemExit('%s: the gate form could not be read back: HTTP %d' % (SITE, status))
    want = ['on'] if getattr(a, 'client_signal', False) else []
    if got != want:
        raise SystemExit('%s: the gate form reads back as %s, asked for %s' % (SITE, json.dumps(got), json.dumps(want)))
    print('%s: gate form read back: client signal %s' % (SITE, 'on' if want else 'off'))


def wr(*args):
    subprocess.run([os.path.join(ROOT, 'deploy', 'wr'), *args], check=True, cwd=HERE)


def host(a):
    return '%s.%s.workers.dev' % (a.dispatcher, a.subdomain)


def site_paths(a):
    """What deploy writes and remove deletes: the dispatcher, the site map key and the site script."""
    return ('/workers/scripts/%s' % a.dispatcher, '/storage/kv/namespaces/%s/values/%s' % (a.kv, host(a)),
            '/workers/dispatch/namespaces/%s/scripts/%s' % (a.namespace, SITE))


def readback_paths(a):
    dispatcher, key, site = site_paths(a)
    return (dispatcher + '/settings', key, site)


def there(path):
    """The status of a thing that exists, else None. A GET of a script that a dispatch namespace does
    not have answers 200 with "script": null, as deploy/provision/ops.mjs also handles."""
    status, body = api('GET', path)
    if status == 404:
        return None
    if status == 200:
        try:
            result = json.loads(body)['result']
            if 'dispatch_namespace' in result and 'script' in result and result['script'] is None:
                return None
        except (ValueError, KeyError, TypeError):
            pass
    return status


def target(a):
    return dict(account=os.environ.get('CLOUDFLARE_ACCOUNT_ID', ''), namespace=a.namespace, dispatcher=a.dispatcher,
                kv=a.kv, host=host(a))


def deploy(a):
    private_dir(a.run)
    check_assets(ASSETS)
    status, body = api('GET', '/hyperdrive/configs/' + a.hyperdrive)
    conf = json.loads(body)['result'] if status == 200 else None
    if not conf or (conf.get('caching') or {}).get('disabled') is not True:
        raise SystemExit('the Hyperdrive config is not readable, or its query cache is on')
    print('hyperdrive: query cache off, origin_connection_limit %s' % conf.get('origin_connection_limit'))
    for path in readback_paths(a):
        status = there(path)
        if status is not None:
            raise SystemExit('nothing is written over what is there: HTTP %d for %s' % (status, path))
    private(os.path.join(a.run, 'target.json'), target(a))
    render(a)
    print('gate: client signal %s' % ('on' if getattr(a, 'client_signal', False) else 'off (the form of the failed run)'))
    keys = dict(LOAD_KEY=secrets.token_hex(32), SPIKE_TOKEN=secrets.token_hex(32))
    private(os.path.join(a.run, 'keys.json'), keys)
    private(os.path.join(a.run, 'client.config.json'), dict(origin=origin(a), load_key=keys['LOAD_KEY'], window=a.window))
    private(os.path.join(a.run, 'operator.config.json'), dict(origin=origin(a), spike_token=keys['SPIKE_TOKEN'], window=a.window))
    wr('deploy', '--config', os.path.join(CONF, 'site.toml'), '--dispatch-namespace', a.namespace,
       '--secrets-file', os.path.abspath(os.path.join(a.run, 'keys.json')))
    readback(a.namespace, SITE)
    gate_readback(a)  # before the site map entry, so a wrong form gets no request
    entry = json.dumps(dict(script=SITE, outbound=False)).encode()
    status, _ = api('PUT', '/storage/kv/namespaces/%s/values/%s' % (a.kv, host(a)), entry)
    if status != 200:
        raise SystemExit('the site map entry was not written: HTTP %d' % status)
    wr('deploy', '--config', os.path.join(CONF, 'dispatcher.toml'))
    readback('-', a.dispatcher)


def remove(a):
    private_dir(a.run)
    try:
        with open(os.path.join(a.run, 'target.json')) as f:
            made = json.load(f)
    except FileNotFoundError:
        raise SystemExit('no target.json in --run: nothing is deleted')
    if made != target(a):
        raise SystemExit('the arguments are not those of the deploy in --run: nothing is deleted')
    dispatcher, key, site = site_paths(a)
    for path in (dispatcher + '?force=true', key, site + '?force=true'):
        status, _ = api('DELETE', path)
        print('DELETE', path.split('?')[0], status)
    left = [path for path in readback_paths(a) if there(path) is not None]
    if left:
        raise SystemExit('still there after removal: ' + ', '.join(left))
    print('removed: dispatcher, site map entry and site script all read back absent')
    for name in ('keys.json', 'client.config.json', 'operator.config.json'):
        if os.path.exists(os.path.join(a.run, name)):
            os.remove(os.path.join(a.run, name))
    print('removed: the two secrets and the two configs in --run')


def main(argv):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('action', choices=('render', 'deploy', 'remove'))
    p.add_argument('--run', required=True)
    for name in ('namespace', 'dispatcher', 'kv', 'hyperdrive', 'subdomain', 'window'):
        p.add_argument('--' + name, required=True)
    p.add_argument('--client-signal', action='store_true', help='the gate passes the client disconnect signal to the runtime (#4404)')
    a = p.parse_args(argv)
    for name in ('namespace', 'dispatcher', 'kv', 'hyperdrive', 'subdomain', 'window'):
        if not re.fullmatch(NAME_RE, getattr(a, name)):
            raise SystemExit('bad --' + name)
    dict(render=render, deploy=deploy, remove=remove)[a.action](a)


if __name__ == '__main__':
    main(sys.argv[1:])
