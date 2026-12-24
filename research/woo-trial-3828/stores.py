"""Make and remove the trial Workers on Paid Test (#3828). Every Worker change is in this file.

  stores.py up      --tree <built staged checkout> --state <private new dir>
  stores.py remove  --state <dir>
  stores.py check   --state <dir>      (reads only)
  stores.py scope   --other-account <id>              (reads only: what the token must be refused)
  stores.py leaks   --state <dir> --results <dir>     (no network: state values in the results)

Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (Paid Test). The ledger in <dir> records a name before the create and the version id after it.
remove deletes only a name in that ledger, and only while the Worker still serves a version recorded there."""
import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import tarfile
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from campaign import CASES  # noqa: E402

ACCOUNT_PREFIX = '32ce15b8'  # Paid Test. Any other account is refused.
PREFIX = 'pfwoo1224-'
SINK = PREFIX + 'sink'
UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')


class Refused(Exception):
    pass


def account():
    value = os.environ.get('CLOUDFLARE_ACCOUNT_ID', '')
    if not re.fullmatch(ACCOUNT_PREFIX + '[0-9a-f]{24}', value):
        raise Refused('CLOUDFLARE_ACCOUNT_ID is not the Paid Test account')
    return value


def api(method, path, ok=(200,)):
    request = urllib.request.Request(f'https://api.cloudflare.com/client/v4/accounts/{account()}{path}', method=method,
                                     headers={'Authorization': 'Bearer ' + os.environ['CLOUDFLARE_API_TOKEN']})
    try:
        with urllib.request.urlopen(request, timeout=60) as reply:
            status, raw = reply.status, reply.read()
    except urllib.error.HTTPError as exc:
        status, raw = exc.code, exc.read()
    if status not in ok:
        raise Refused(f'{method} {path}: HTTP {status}')
    return status, json.loads(raw) if status == 200 and raw else None


def script_names():
    return {row['id'] for row in api('GET', '/workers/scripts')[1]['result']}


def domains():
    return sorted(d['hostname'] for d in api('GET', '/workers/domains')[1]['result'])


def workers():
    return {row['id']: row.get('modified_on') for row in api('GET', '/workers/scripts')[1]['result']}


def namespaces():
    """Durable Object namespaces as id -> script/class, or None when the token cannot read them."""
    found, page = {}, 1
    while True:
        status, body = api('GET', f'/workers/durable_objects/namespaces?per_page=1000&page={page}', ok=(200, 403))
        if status == 403:
            return None
        rows = body['result']
        found.update({r['id']: f"{r.get('script')}/{r.get('class')}" for r in rows})
        if len(rows) < 1000:
            return found
        page += 1


def inventory():
    return dict(workers=workers(), namespaces=namespaces(), domains=dict.fromkeys(domains(), 'present'))


def differences(before, after):
    """Every entry added, removed or changed. A list that could not be read is not compared."""
    out = []
    for kind in ('workers', 'namespaces', 'domains'):
        old, new = before.get(kind), after.get(kind)
        if old is None or new is None:
            continue
        for key in sorted(set(old) | set(new)):
            if key not in new:
                out.append(f'{kind}: removed {key} ({old[key]})')
            elif key not in old:
                out.append(f'{kind}: added {key} ({new[key]})')
            elif old[key] != new[key]:
                out.append(f'{kind}: changed {key}: {old[key]} -> {new[key]}')
    return out


def serving(name):
    """The version ids of the newest deployment, or None when there is no such Worker."""
    status, body = api('GET', f'/workers/scripts/{name}/deployments', ok=(200, 404))
    if status == 404:
        return None
    return {v['version_id'] for v in body['result']['deployments'][0]['versions']}


def may_delete(ledger, name, now_serving):
    """Raise unless this run made `name` and the Worker there is still the one it made."""
    if ledger.get('account') != account():
        raise Refused('the ledger is for another account')
    if not name.startswith(PREFIX):
        raise Refused(name + ': not a name of this run')
    entry = ledger['workers'].get(name)
    if not entry:
        raise Refused(name + ': not in the ledger')
    if not entry.get('versions'):
        raise Refused(name + ': no version id was recorded; read the Worker and decide by hand')
    if not now_serving or not now_serving <= set(entry['versions']):
        raise Refused(name + ': it does not serve a version this run recorded')


class State:
    def __init__(self, path, new=False):
        self.dir = Path(path).resolve()
        if new:
            self.dir.mkdir(mode=0o700)
            self.ledger = dict(account=account(), workers={})
            self.save()
        else:
            self.ledger = json.loads((self.dir / 'ledger.json').read_text())

    def save(self):
        (self.dir / 'ledger.json').write_text(json.dumps(self.ledger, indent=1, sort_keys=True) + '\n')

    def secret(self, name, value=None):
        path = self.dir / name
        if value is None:
            return path.read_text()
        with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as handle:
            handle.write(value)
        return value


def replace_line(text, pattern, new):
    text, count = re.subn(pattern, lambda _: new, text, flags=re.M)
    if count != 1:
        raise Refused(f'config: expected one line {pattern!r}, found {count}')
    return text


def store_config(template, name, origin, sink, fault):
    """The rendered b-dosql config (deploy/render-conf.sh) with the changes the trial needs, and no other."""
    host = sink.removeprefix('https://')
    text = replace_line(template, r'^name = "(?!PHP_RUNTIME")[^"]*"$', f'name = "{name}"')
    text = replace_line(text, r'^main = "index\.js"$', 'main = "woo-entry.js"')
    # One public name for each Worker.
    text = replace_line(text, r'^workers_dev = true$', 'workers_dev = true\npreview_urls = false')
    # Without global_fetch_strictly_public a fetch to another workers.dev Worker on the account fails (error 1042).
    text = replace_line(text, r'^compatibility_flags = .*$',
                        'compatibility_flags = ["nodejs_compat", "enable_request_signal", "global_fetch_strictly_public"]')
    # Nothing is served around the gate.
    text = replace_line(text, r'^run_worker_first = .*$', 'run_worker_first = true')
    text = replace_line(text, r'^SITE_ORIGIN = ".*"$', f'SITE_ORIGIN = "{origin}"\nTRIAL_SINK = "{sink}"\nPAGE_CACHE_TTL = "0"'
                        + ('\nFAULT_INJECT = "sql-fail"' if fault else ''))
    text = replace_line(text, r'^SITE_NAME = ".*"$', f'SITE_NAME = "{name}"')
    allow = re.search(r'^HTTP_ALLOW_HOSTS = "(.*)"$', text, flags=re.M)
    if not allow:
        raise Refused('config: no HTTP_ALLOW_HOSTS')
    hosts = ','.join(filter(None, [allow.group(1), host]))
    return replace_line(text, r'^HTTP_ALLOW_HOSTS = ".*"$', f'HTTP_ALLOW_HOSTS = "{hosts}"')


SINK_CONFIG = '''name = "%s"
main = "woo-sink.mjs"
compatibility_date = "%s"
workers_dev = true
preview_urls = false
[[durable_objects.bindings]]
name = "LEDGER"
class_name = "WooLedger"
[[migrations]]
tag = "v1"
new_sqlite_classes = ["WooLedger"]
'''


def deploy(state, tree, name, config, values):
    """One Worker with its secrets in the same version. The name is written to the ledger first."""
    if name in script_names():
        raise Refused(name + ': a Worker with this name exists already')
    state.ledger['workers'][name] = dict(versions=[])
    state.save()
    secrets_file = state.dir / (name + '.secrets.json')
    state.secret(secrets_file.name, json.dumps(values))
    try:
        result = subprocess.run([str(tree / 'deploy/wr'), 'deploy', '--config', str(config), '--secrets-file',
                                 str(secrets_file)], cwd=config.parent, capture_output=True, text=True,
                                env={**os.environ, 'CLOUDFLARE_ACCOUNT_ID': account()})
    finally:
        secrets_file.unlink()
    (state.dir / (name + '.deploy.log')).write_text(result.stdout + result.stderr)
    found = re.findall(r'Current Version ID: (' + UUID.pattern + ')', result.stdout)
    # Record what serves even after a failed deploy, so that remove can still judge it.
    state.ledger['workers'][name]['versions'] = sorted(set(found) | (serving(name) or set()))
    state.save()
    if result.returncode or not found:
        raise Refused(name + ': deploy failed, see its log in the state directory')


def up(tree, state_path):
    tree = Path(tree).resolve()
    runtime = tree / 'runtime'
    templates = list(runtime.glob('wrangler.deploy.*.toml'))
    if len(templates) != 1:
        raise Refused('the built tree must hold exactly one rendered config')
    template = templates[0].read_text()
    subdomain = api('GET', '/workers/subdomain')[1]['result']['subdomain']
    before = inventory()  # everything on the account, before the first create
    taken = sorted(n for n in before['workers'] if n.startswith(PREFIX))
    if taken:
        raise Refused('names of this run exist already: ' + ', '.join(taken))
    state = State(state_path, new=True)
    state.ledger['before'] = before
    state.save()
    woo_key = state.secret('woo.key', secrets.token_hex(32))
    sink = f'https://{SINK}.{subdomain}.workers.dev'
    sink_dir = runtime / 'woo-sink-deploy'
    sink_dir.mkdir()
    (sink_dir / 'woo-sink.mjs').write_text((tree / 'tests/live/woo-sink.mjs').read_text())
    date = re.search(r'^compatibility_date = "(.*)"$', template, flags=re.M).group(1)
    (sink_dir / 'wrangler.toml').write_text(SINK_CONFIG % (SINK, date))
    deploy(state, tree, SINK, sink_dir / 'wrangler.toml', {'WOO_KEY': woo_key})
    box = [f'WOO_KEY={woo_key}', f'SINK={sink}']
    for case, mode, _ in CASES:
        name = PREFIX + case
        origin = f'https://{name}.{subdomain}.workers.dev'
        keys = {k: state.secret(f'{case}.{k}', secrets.token_hex(32)) for k in ('SPIKE_TOKEN', 'LOAD_KEY', 'WP_SALT')}
        state.secret(case + '.ADMIN_PASSWORD', secrets.token_hex(24))
        config = runtime / f'wrangler.trial-{case}.toml'
        config.write_text(store_config(template, name, origin, sink, mode.startswith('reserve-')))
        deploy(state, tree, name, config, dict(keys, WOO_KEY=woo_key))
        install(state, tree, case, origin)
        box += [f'SITE_{case}={origin}', f'ADMIN_{case}={keys["SPIKE_TOKEN"]}', f'LOAD_{case}={keys["LOAD_KEY"]}']
        print('ready: ' + name)
    state.secret('box-creds.env', '\n'.join(box) + '\n')


def install(state, tree, case, origin):
    """The product's own install and activate steps (deploy/install.sh). Secrets go by environment, never argv."""
    env = {**os.environ, 'SPIKE_TOKEN': state.secret(case + '.SPIKE_TOKEN'),
           'ADMIN_PASSWORD': state.secret(case + '.ADMIN_PASSWORD'), 'ACCOUNT_ID': account(), 'NAME': PREFIX + case}
    script = 'set -euo pipefail; . "$1/deploy/install.sh"; install_wordpress "$2"; activate_woocommerce "$2"'
    with open(state.dir / (case + '.install.log'), 'wb') as log:
        result = subprocess.run(['bash', '-c', script, 'install', str(tree), origin], env=env, stdout=log, stderr=log)
    if result.returncode:
        raise Refused(case + ': install or activate failed, see its log in the state directory')


def remove(state_path):
    state = State(state_path)
    failed = []
    # The stores first, the sink last.
    for name in sorted(state.ledger['workers'], key=lambda n: (n == SINK, n)):
        try:
            now = serving(name)
            if now is None:
                print('absent: ' + name)
                continue
            may_delete(state.ledger, name, now)
            api('DELETE', f'/workers/scripts/{name}?force=true')
            if serving(name) is not None:
                raise Refused(name + ': still there after the delete')
            print('removed: ' + name)
        except Refused as exc:
            failed.append(str(exc))
    if failed:
        raise Refused('; '.join(failed))


def check(state_path):
    """After remove: no name of this run is left, and the account lists are as they were before the first create."""
    state = State(state_path)
    before, after = state.ledger.get('before'), inventory()
    if not before:
        raise Refused('the ledger has no inventory from before the run')
    left = sorted(set(state.ledger['workers']) & set(after['workers']))
    found = differences(before, after)
    unread = [k for k in ('workers', 'namespaces', 'domains') if before.get(k) is None or after.get(k) is None]
    for line in found:
        print(line)
    print(json.dumps(dict(left=left, differences=len(found), not_compared=unread)))
    if left or found:
        raise Refused('read-back is not clean')


def read(path):
    """GET an API path outside the run's account. Returns the status and the count of results."""
    request = urllib.request.Request('https://api.cloudflare.com/client/v4' + path,
                                     headers={'Authorization': 'Bearer ' + os.environ['CLOUDFLARE_API_TOKEN']})
    try:
        with urllib.request.urlopen(request, timeout=60) as reply:
            return reply.status, len(json.loads(reply.read()).get('result') or [])
    except urllib.error.HTTPError as exc:
        return exc.code, 0


def scope(other):
    """Two reads the token must be refused. Its own Workers list is read first, so a dead token cannot pass."""
    own = account()
    if not re.fullmatch('[0-9a-f]{32}', other or '') or other == own:
        raise Refused('--other-account must be the id of a different account')
    status, count = read(f'/accounts/{own}/workers/scripts')
    print(f'own account Workers list: HTTP {status}, {count} rows')
    if status != 200:
        raise Refused('the token cannot read its own account')
    status, count = read(f'/accounts/{other}/workers/scripts')
    print(f'other account Workers list: HTTP {status}, {count} rows')
    zones, found = read('/zones')
    print(f'zones: HTTP {zones}, {found} rows')
    if status not in (401, 403) or not (zones in (401, 403) or (zones == 200 and not found)):
        raise Refused('the token reaches more than the run needs')


def state_values(state_dir):
    """The keys in the state directory, and apart from them the store addresses in box-creds.env."""
    keys, addresses = set(), set()
    for path in sorted(Path(state_dir).iterdir()):
        if path.name == 'box-creds.env':
            for line in path.read_text().splitlines():
                value = line.partition('=')[2].strip()
                if value:
                    (addresses if value.startswith('https://') else keys).add(value)
        elif path.name == 'woo.key' or path.suffix in ('.SPIKE_TOKEN', '.LOAD_KEY', '.WP_SALT', '.ADMIN_PASSWORD'):
            keys.add(path.read_text().strip())
    return {v.encode() for v in keys if v}, {v.encode() for v in addresses}


def contents(results):
    """(name, bytes) of every file under results. Archives are read in memory, never unpacked to disk."""
    for path in sorted(Path(results).rglob('*')):
        if not path.is_file():
            continue
        if not path.name.endswith('.tgz'):
            yield path.name, path.read_bytes()
            continue
        with tarfile.open(path, 'r:gz') as archive:
            for member in archive:
                if member.isfile():
                    yield f'{path.name}:{member.name}', archive.extractfile(member).read()


def leaks(state_dir, results):
    """Counts and file names only. A value is never printed."""
    keys, addresses = state_values(state_dir)
    if not keys:
        raise Refused('the state directory holds no key, so a count of 0 would mean nothing')
    files, found, public = 0, 0, []
    for name, data in contents(results):
        files += 1
        hits = sum(data.count(value) for value in keys)
        if hits:
            found += hits
            print(f'KEY in {name}: {hits}')
        if b'.workers.dev' in data or any(value in data for value in addresses):
            public.append(name)
    for name in public:
        print('workers.dev address in ' + name)
    print(json.dumps(dict(keys_searched=len(keys), files_searched=files, key_hits=found, files_with_addresses=len(public))))
    if not files or found:
        raise Refused('the results are not clear to publish')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('up', 'remove', 'check', 'scope', 'leaks'))
    parser.add_argument('--tree')
    parser.add_argument('--state')
    parser.add_argument('--results')
    parser.add_argument('--other-account')
    args = parser.parse_args()
    try:
        if args.command == 'up':
            up(args.tree, args.state)
        else:
            (remove if args.command == 'remove' else check)(args.state)
    except Refused as exc:
        sys.exit('refused: ' + str(exc))


if __name__ == '__main__':
    main()
