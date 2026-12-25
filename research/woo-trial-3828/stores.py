"""Make and remove the trial Workers on Paid Test (#3828). Every Worker change is in this file.

  stores.py up      --tree <built staged checkout> --state <private new dir> --account <id> --prefix <name> --cases <list>
  stores.py remove  --state <dir>
  stores.py check   --state <dir>      (reads only)
  stores.py scope   --account <id> --other-account <id>   (reads only: what the token must be refused)
  stores.py leaks   --state <dir> --results <dir>     (no network: state values in the results)

Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. --account is the test account you mean to use (8 hex characters or
more); any other CLOUDFLARE_ACCOUNT_ID is refused. --prefix starts every Worker name. --cases is a comma list of case names. The ledger in <dir> records a name before the create and the version id after it.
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
from campaign import select  # noqa: E402

NAME_PREFIX = re.compile(r'[a-z][a-z0-9]{4,19}')  # a short prefix would match names of other work
UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')


class Refused(Exception):
    pass


def account(expected=None):
    value = os.environ.get('CLOUDFLARE_ACCOUNT_ID', '')
    if not re.fullmatch('[0-9a-f]{32}', value):
        raise Refused('CLOUDFLARE_ACCOUNT_ID is not an account id')
    if expected is not None and not (re.fullmatch('[0-9a-f]{8,32}', expected) and value.startswith(expected)):
        raise Refused('CLOUDFLARE_ACCOUNT_ID is not the account of --account')
    return value


def name_prefix(value):
    """The prefix with its hyphen."""
    if not NAME_PREFIX.fullmatch(value or ''):
        raise Refused('--prefix must be 5 to 20 lower case letters and digits, and start with a letter')
    return value + '-'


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


def whole(path, body):
    """The rows of a list answer. Refused when the answer is not a success or says that there are more rows."""
    if body.get('success') is not True or not isinstance(body.get('result'), list):
        raise Refused(path + ': the answer is not a success')
    total = (body.get('result_info') or {}).get('total_count')
    if total is None:
        print(f'{path}: no total_count, taken as one page', file=sys.stderr)
    elif total != len(body['result']):
        raise Refused(f'{path}: {len(body["result"])} rows of {total}')
    return body['result']


def listed(path):
    return whole(path, api('GET', path)[1])


def script_names():
    return {row['id'] for row in listed('/workers/scripts')}


def domains():
    return sorted(d['hostname'] for d in listed('/workers/domains'))


def workers():
    return {row['id']: row.get('modified_on') for row in listed('/workers/scripts')}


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
    deployments = body['result']['deployments']
    if not deployments:
        raise Refused(name + ': it has no deployment; read the Worker and decide by hand')
    return {v['version_id'] for v in deployments[0]['versions']}


def may_delete(ledger, name, now_serving):
    """Raise unless this run made `name` and the Worker there is still the one it made."""
    if ledger.get('account') != account():
        raise Refused('the ledger is for another account')
    if not ledger.get('prefix') or not name.startswith(ledger['prefix']):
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
    # After a failed deploy, record only what our deploy printed: another party may serve under this name.
    failed = result.returncode or not found
    state.ledger['workers'][name]['versions'] = sorted(set(found))
    state.save()
    if failed:
        raise Refused(name + ': deploy failed, see its log in the state directory')
    state.ledger['workers'][name]['versions'] = sorted(set(found) | (serving(name) or set()))
    state.save()


def up(tree, state_path, expected, prefix_name, case_names):
    account(expected or '')
    prefix = name_prefix(prefix_name)
    try:
        cases = select((case_names or '').split(','))
    except ValueError as exc:
        raise Refused('--cases: ' + str(exc)) from None
    sink_name = prefix + 'sink'
    tree = Path(tree).resolve()
    runtime = tree / 'runtime'
    templates = list(runtime.glob('wrangler.deploy.*.toml'))
    if len(templates) != 1:
        raise Refused('the built tree must hold exactly one rendered config')
    template = templates[0].read_text()
    subdomain = api('GET', '/workers/subdomain')[1]['result']['subdomain']
    before = inventory()  # everything on the account, before the first create
    taken = sorted(n for n in before['workers'] if n.startswith(prefix))
    if taken:
        raise Refused('names of this run exist already: ' + ', '.join(taken))
    state = State(state_path, new=True)
    state.ledger.update(before=before, prefix=prefix, cases=[c[0] for c in cases])
    state.save()
    woo_key = state.secret('woo.key', secrets.token_hex(32))
    sink = f'https://{sink_name}.{subdomain}.workers.dev'
    sink_dir = runtime / 'woo-sink-deploy'
    sink_dir.mkdir()
    (sink_dir / 'woo-sink.mjs').write_text((tree / 'tests/live/woo-sink.mjs').read_text())
    date = re.search(r'^compatibility_date = "(.*)"$', template, flags=re.M).group(1)
    (sink_dir / 'wrangler.toml').write_text(SINK_CONFIG % (sink_name, date))
    deploy(state, tree, sink_name, sink_dir / 'wrangler.toml', {'WOO_KEY': woo_key})
    box = ['CASES=' + ','.join(c[0] for c in cases), f'WOO_KEY={woo_key}', f'SINK={sink}']
    for case, mode, _ in cases:
        name = prefix + case
        origin = f'https://{name}.{subdomain}.workers.dev'
        keys = {k: state.secret(f'{case}.{k}', secrets.token_hex(32)) for k in ('SPIKE_TOKEN', 'LOAD_KEY', 'WP_SALT')}
        state.secret(case + '.ADMIN_PASSWORD', secrets.token_hex(24))
        config = runtime / f'wrangler.trial-{case}.toml'
        config.write_text(store_config(template, name, origin, sink, mode.startswith('reserve-')))
        deploy(state, tree, name, config, dict(keys, WOO_KEY=woo_key))
        install(state, tree, case, name, origin)
        box += [f'SITE_{case}={origin}', f'ADMIN_{case}={keys["SPIKE_TOKEN"]}', f'LOAD_{case}={keys["LOAD_KEY"]}']
        print('ready: ' + name)
    state.secret('box-creds.env', '\n'.join(box) + '\n')


def install(state, tree, case, name, origin):
    """The product's own install and activate steps (deploy/install.sh). Secrets go by environment, never argv."""
    env = {**os.environ, 'SPIKE_TOKEN': state.secret(case + '.SPIKE_TOKEN'),
           'ADMIN_PASSWORD': state.secret(case + '.ADMIN_PASSWORD'), 'ACCOUNT_ID': account(), 'NAME': name}
    script = 'set -euo pipefail; . "$1/deploy/install.sh"; install_wordpress "$2"; activate_woocommerce "$2"'
    with open(state.dir / (case + '.install.log'), 'wb') as log:
        result = subprocess.run(['bash', '-c', script, 'install', str(tree), origin], env=env, stdout=log, stderr=log)
    if result.returncode:
        raise Refused(case + ': install or activate failed, see its log in the state directory')


def remove(state_path):
    state = State(state_path)
    if state.ledger.get('account') != account():
        raise Refused('the ledger is for another account')
    failed = []
    # The stores first, the sink last.
    sink_name = state.ledger.get('prefix', '') + 'sink'
    for name in sorted(state.ledger['workers'], key=lambda n: (n == sink_name, n)):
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
    if state.ledger.get('account') != account():
        raise Refused('the ledger is for another account')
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
    """GET any API path with the run's token. Returns the status and, for a 200, the whole answer."""
    request = urllib.request.Request('https://api.cloudflare.com/client/v4' + path,
                                     headers={'Authorization': 'Bearer ' + os.environ['CLOUDFLARE_API_TOKEN']})
    try:
        with urllib.request.urlopen(request, timeout=60) as reply:
            return reply.status, json.loads(reply.read())
    except urllib.error.HTTPError as exc:
        return exc.code, {}


ZONE_READS = ('dns_records', 'workers/routes', 'settings', 'rulesets')
PAGE = 50


def scope(other, expected):
    """A fixed sample of reads that the token must be refused: one other account, the R2 bucket list, the account
    list, the zone list and four parts of each zone. Other rights on the run account (for example KV, D1 or another
    zone part) are not tested. Its own Workers list is read first, so a dead token cannot pass. A token that can edit
    Workers sees the zone names of its account, so a zone list is allowed when every zone is of this account and the
    four parts are refused. Prints statuses and counts only."""
    own = account(expected or '')
    if not re.fullmatch('[0-9a-f]{32}', other or '') or other == own:
        raise Refused('--other-account must be the id of a different account')
    wide = []

    def check_read(label, path, allowed=()):
        """Refused with one of `allowed`, else a finding. Returns the status and the answer."""
        status, body = read(path)
        rows = body.get('result')
        print(f'{label}: HTTP {status}, {len(rows) if isinstance(rows, list) else 0} rows')
        if allowed and status not in allowed:
            wide.append(label)
        return status, body

    def all_rows(label, path, good):
        """A list that may be answered only whole: success, a total_count equal to the rows, and each row good."""
        status, body = check_read(label, path)
        if status in (401, 403):
            return []
        rows, info = body.get('result'), body.get('result_info') or {}
        complete = status == 200 and body.get('success') is True and isinstance(rows, list) \
            and info.get('total_count') == len(rows)
        if not complete or not good(rows):
            wide.append(label)
        return rows if isinstance(rows, list) else []

    status, body = check_read('own account Workers list', f'/accounts/{own}/workers/scripts')
    if status != 200 or body.get('success') is not True:
        raise Refused('the token cannot read its own account')
    check_read('other account Workers list', f'/accounts/{other}/workers/scripts', (401, 403))
    check_read('own account R2 buckets', f'/accounts/{own}/r2/buckets', (401, 403))
    all_rows('accounts', f'/accounts?per_page={PAGE}', lambda rows: [r['id'] for r in rows] in ([], [own]))
    zones = all_rows('zones', f'/zones?per_page={PAGE}',
                     lambda rows: all((z.get('account') or {}).get('id') == own for z in rows))
    for number, zone in enumerate(zones, 1):
        if not re.fullmatch('[0-9a-f]{32}', str(zone.get('id', ''))):
            raise Refused('a zone row has no zone id')
        for part in ZONE_READS:
            check_read(f'zone {number} {part}', f'/zones/{zone["id"]}/{part}', (403,))
    if wide:
        raise Refused('the token reaches more than the run needs, or a list is not whole: ' + ', '.join(wide))


def state_values(state_dir):
    """The keys in the state directory, and apart from them the store addresses in box-creds.env."""
    keys, addresses = set(), set()
    for path in sorted(Path(state_dir).iterdir()):
        if path.name == 'box-creds.env':
            for line in path.read_text().splitlines():
                name, _, value = line.partition('=')
                value = value.strip()
                if value and name != 'CASES':  # case names are not secret and are in the results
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
    parser.add_argument('--account')
    parser.add_argument('--prefix')
    parser.add_argument('--cases')
    args = parser.parse_args()
    try:
        if args.command == 'up':
            up(args.tree, args.state, args.account, args.prefix, args.cases)
        elif args.command == 'scope':
            scope(args.other_account, args.account)
        elif args.command == 'leaks':
            leaks(args.state, args.results)
        else:
            (remove if args.command == 'remove' else check)(args.state)
    except Refused as exc:
        sys.exit('refused: ' + str(exc))


if __name__ == '__main__':
    main()
