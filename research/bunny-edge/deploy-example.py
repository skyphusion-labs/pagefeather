#!/usr/bin/env python3
"""Deploy a disposable Bunny Edge fixture with SQLite or managed MySQL."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import fcntl
import hashlib
import ipaddress
import json
import mimetypes
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
from threading import Lock
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, build_opener

from smoke import NoRedirect
from releases import PUBLIC_CHECK, SiteReleases, definition
from site_transfer import transfer_env
from site_operations import azure_server, check_archive, firewall_drift, monitor_url

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(ROOT / 'deploy/wfp'))
sys.path.insert(0, str(ROOT / 'deploy/lib'))
import grants_check
from mysql_connection import read_connection

BUNNY_API = 'https://api.bunny.net'
EDGE_FEED = BUNNY_API + '/system/edgeserverlist/plain'
ARM = 'https://management.azure.com'
MYSQL_API_VERSION = '2025-06-30'
MYSQL_API = f'?api-version={MYSQL_API_VERSION}'
RUN_NAME = re.compile(r'pf-edge-[a-f0-9]{16}')
SUBSCRIPTION = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
DATABASE_ID = re.compile(r'db_[A-Za-z0-9]+')
SMTP_RELAY = re.compile(r'(?=.{1,253}:)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?:(?:465|587)', re.IGNORECASE | re.ASCII)
CLIENT = build_opener(NoRedirect())
DNS_NAME = re.compile(r'(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?')
SYSTEM_ORIGIN = re.compile(r'https://[a-z0-9-]+\.bunny\.run')


# The exit codes of this script are the shell's (pagefeather#3207): 0 done, 1 failed, 2 refused before any write, 3 partly done.
class Refused(ValueError, RuntimeError):
    """The command was refused before it changed anything: exit 2."""


class PartialTeardown(RuntimeError):
    """A teardown that left a resource behind: exit 3."""


def site_origin(state):
    system = state.get('system_origin', state.get('origin'))
    host = state.get('hostname')
    origin = state.get('origin')
    if not SYSTEM_ORIGIN.fullmatch(system or '') or (host and not DNS_NAME.fullmatch(host)):
        raise ValueError('Invalid Bunny site hostname in the ledger')
    if origin != ('https://' + host if host else system):
        raise ValueError('Unexpected WordPress origin in the Bunny ledger')
    return origin, system


def install_intent(args):
    # Store only a digest. A resume must use the same inputs and options.
    ignored = {'resume', 'prepare_only', 'qstash_token', 'resend_token', 'external_mysql', 'redis', 'optimizer'}
    options = {key: str(value) for key, value in vars(args).items() if key not in ignored}
    files = [args.assets / name for name in ('php.wasm', 'site.zip')]
    files += [path for path in (args.mysql_config, args.mysql_ca, args.restore_bundle) if path]
    if args.public_assets:
        files += [path for _, path in public_files(args.public_assets)]
    digest = hashlib.sha256(json.dumps(options, sort_keys=True).encode())
    for path in sorted(files):
        with path.open('rb') as source:
            digest.update(hashlib.file_digest(source, 'sha256').digest())
    return digest.hexdigest()


def private_write(path, content):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, prefix='.' + path.name + '-', delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(content)
            handle.flush()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def secret_file(path):
    value = path.read_text().strip()
    if not value or any(c.isspace() for c in value):
        raise Refused('A credential file must contain one token')
    return value


# Older releases gave the site the operator's QStash API token under this name (GHSA-qrp2-f3g6-rjc8).
# The site never gets it now. `update`, `up --resume` and `down --keep-data` remove what an older release left.
WAKE_SECRET = 'QSTASH_WAKE_TOKEN'
RESOURCE_KEYS = ('script_id', 'script_zone_id', 'asset_id', 'asset_zone_id', 'media_id', 'jobs')


def failure_code(error, action, path):
    """Exit code of a command that stopped: 2 refused before any write, 3 partly done, 1 failed."""
    if isinstance(error, Refused):
        return 2
    if isinstance(error, PartialTeardown):
        return 3
    if action == 'up':
        try:
            state = json.loads((path / 'run.json').read_text())
        except (OSError, ValueError):
            return 1
        if isinstance(state, dict) and any(state.get(key) for key in RESOURCE_KEYS):
            return 3
    return 1


@contextmanager
def lock_run(path):
    info = path.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise Refused('Use the private Bunny run directory owned by the current user')
    with (path / '.operation.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise Refused('Another command is operating on this Bunny site') from error
        yield


def command(args, label, *, env=None, timeout=300, quiet=True):
    result = subprocess.run(args, env=env, capture_output=quiet, text=True, timeout=timeout, check=False)
    if result.returncode:
        message = f'{label} exited {result.returncode}'
        # CLI diagnostics may contain credentials. Only repeat a known static cause.
        held = 'The storage zone is currently being deleted.'
        if label == 'Bunny storage zones' and any(held in (text or '') for text in (result.stderr, result.stdout)):
            message += f'. {held} Wait for deletion to finish, then retry with --resume.'
        raise RuntimeError(message)
    return result.stdout.strip() if quiet else ''


FIXTURE_PRIVILEGES = frozenset(('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'INDEX'))


def mysql_ca_payload(path):
    contents = path.read_bytes()
    payload = base64.b64encode(contents).decode()
    if not contents.startswith(b'-----BEGIN CERTIFICATE-----') or len(payload) > 7200:
        raise ValueError('Use a public PEM certificate bundle that fits in the four CA variables')
    return payload


def private_json(path, label):
    # Open first and check the descriptor to avoid reading a replaced or public credential file.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError(f'Use a private {label} file owned by the current user')
        try:
            return json.load(source)
        except (ValueError, UnicodeError):
            raise ValueError(f'Invalid {label} JSON') from None


def optimizer_config(path):
    values = private_json(path, 'Bunny Optimizer credential')
    fields = {
        'BUNNY_OPTIMIZER_ORIGIN': r'https://[a-z0-9-]+\.b-cdn\.net/?',
        'BUNNY_OPTIMIZER_TOKEN': r'[A-Za-z0-9_-]{16,256}',
        'BUNNY_OPTIMIZER_STORAGE_ENDPOINT': r'https://(?:[a-z]+\.)?storage\.bunnycdn\.com/[a-z0-9-]+/',
        'BUNNY_OPTIMIZER_STORAGE_KEY': r'[A-Za-z0-9_-]{16,256}',
    }
    if not isinstance(values, dict) or set(values) != set(fields) or any(
            not isinstance(values[field], str) or not re.fullmatch(pattern, values[field])
            for field, pattern in fields.items()):
        raise ValueError('Invalid Bunny Optimizer credential fields')
    return values


def terraform_storage(directory):
    data = json.loads(command(['terraform', f'-chdir={directory.resolve()}', 'output', '-json', 'deployment'],
                              'Read Bunny Terraform outputs'))
    identifiers = {'asset_id', 'asset_zone_id', 'media_id'}
    if (not isinstance(data, dict) or set(data) != identifiers | {'site_name'}
            or not isinstance(data['site_name'], str) or not RUN_NAME.fullmatch(data['site_name'])
            or any(type(data[key]) is not int or data[key] < 1 for key in identifiers)
            or data['asset_id'] == data['media_id']):
        raise ValueError('Invalid Bunny Terraform deployment output')
    return data


def terraform_upstash(directory):
    root = ['terraform', f'-chdir={directory.resolve()}', 'output', '-json']
    name = json.loads(command([*root, 'site_name'], 'Read Upstash Terraform site name'))
    data = json.loads(command([*root, 'redis_environment'], 'Read Upstash Terraform Redis settings'))
    fields = {
        'UPSTASH_REDIS_REST_URL': r'https://[a-z0-9-]+\.upstash\.io/?',
        'UPSTASH_REDIS_REST_TOKEN': r'[A-Za-z0-9_+=/.-]+',
    }
    if (not isinstance(name, str) or not RUN_NAME.fullmatch(name)
            or not isinstance(data, dict) or set(data) != set(fields) or any(
                not isinstance(data[field], str) or not re.fullmatch(pattern, data[field])
                for field, pattern in fields.items())):
        raise ValueError('Invalid Upstash Terraform outputs for Bunny Redis')
    return name, data


def external_mysql_config(path, ca_path):
    data = read_connection(path)
    if data['database'].lower() in grants_check.VITESS_SYSTEM:
        raise ValueError('Use a dedicated schema for external MySQL')
    mysql_ca_payload(ca_path)
    # Base64 keeps arbitrary password characters intact through both dotenv readers.
    size = len(base64.b64encode(data['password'].encode()))
    if size > 1800:
        raise ValueError('MySQL password exceeds the site secret size budget')
    return data


def check_external_mysql(credentials, ca_path):
    database = credentials['database']
    sql = ('SELECT DATABASE(), (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()); '
           'SHOW GRANTS FOR CURRENT_USER()')
    env = {name: os.environ[name] for name in ('PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR') if name in os.environ}
    env['MYSQL_PWD'] = credentials['password']
    client = ['mysql', '--no-defaults', '--no-login-paths', '--protocol=TCP', '--connect-timeout=5',
              '--ssl-mode=VERIFY_IDENTITY', '--ssl-ca=' + str(ca_path.resolve()),
              '--host=' + credentials['host'], '--port=' + str(credentials['port']), '--user=' + credentials['user'],
              '--database=' + database, '--batch', '--raw', '--skip-column-names']
    lines = command([*client, '--execute=' + sql],
                    'External MySQL TLS preflight', env=env, timeout=15).splitlines()
    if not lines or lines[0] != f'{database}\t0':
        raise ValueError('External MySQL must be connected to the selected empty schema')
    grants = lines[1:]
    if re.fullmatch(r'[a-z0-9-]+\.connect\.psdb\.cloud', credentials['host']):
        scope = command([*client, '--execute=SELECT VERSION(); SHOW DATABASES'],
                        'PlanetScale keyspace preflight', env=env, timeout=15).splitlines()
        if not scope or not scope[0].endswith('-Vitess') or grants_check.check(database, {
            'database': database, 'grants': grants, 'version': scope[0], 'databases': scope[1:],
        }):
            raise ValueError('PlanetScale must report one accessible site database')
        # Vitess reports its internal user in SHOW GRANTS. Test the credential's DDL role
        # on the empty install schema using a unique table name.
        table = 'pf_install_probe_' + secrets.token_hex(12)
        try:
            command([*client, f'--execute=CREATE TABLE {table} (id INT NOT NULL PRIMARY KEY)'],
                    'PlanetScale create probe', env=env, timeout=15)
        except (RuntimeError, subprocess.TimeoutExpired):
            raise ValueError('PlanetScale install requires an Admin password and direct schema changes. '
                             f'If the create request was interrupted, check for {table} before retrying.') from None
        try:
            command([*client, f'--execute=DROP TABLE {table}'],
                    'PlanetScale drop probe', env=env, timeout=15)
        except (RuntimeError, subprocess.TimeoutExpired):
            raise ValueError(f'PlanetScale install preflight could not remove {table}. '
                             'Remove that probe table before retrying.') from None
        return
    if grants_check.check(database, {'database': database, 'grants': grants}):
        raise ValueError('External MySQL needs a user scoped to the selected schema')
    granted = set()
    for grant in grants:
        if grants_check.GRANT_OPTION.search(grant):
            raise ValueError('External MySQL grant delegation is not supported')
        match = grants_check.LINE.match(grant.strip())
        if match and match.group(3) and match.group(4) == '*':
            if match.group(3) != database.replace('_', r'\_'):
                raise ValueError('External MySQL schema grants must escape underscores')
            granted.update(value.strip().upper() for value in match.group(1).split(','))
    if 'ALL PRIVILEGES' not in granted and not FIXTURE_PRIVILEGES <= granted:
        raise ValueError('External MySQL needs install privileges at schema scope')


def http(method, url, *, headers=None, body=None, statuses=(200,), read_error_body=False):
    data = json.dumps(body).encode() if body is not None else None
    request = Request(url, data=data, headers={'Content-Type': 'application/json', **(headers or {})}, method=method)
    try:
        with CLIENT.open(request, timeout=30) as response:
            status, result = response.status, response.read()
    except HTTPError as error:
        with error:
            status = error.code
            result = error.read(4096) if read_error_body and status in statuses else b''
    if status not in statuses:
        raise RuntimeError(f'{method} {urlsplit(url).hostname} returned HTTP {status}')
    return status, result


def qstash_preflight(args):
    if not args.qstash_token:
        return
    base = f'https://qstash-{args.qstash_region}.upstash.io/v2/'
    headers = {'Authorization': 'Bearer ' + args.qstash_token}
    try:
        http('GET', base + 'schedules', headers=headers)
        _, raw = http('GET', base + 'keys', headers=headers)
        keys = json.loads(raw)
        if not isinstance(keys, dict) or not all(isinstance(keys.get(k), str) and re.fullmatch(r'\S+', keys[k])
                                                 for k in ('current', 'next')):
            raise ValueError('Missing signing keys')
    except (OSError, RuntimeError, ValueError):
        raise Refused(f'Cannot read QStash schedules and signing keys in {args.qstash_region}. '
                      'Check --qstash-region and the token file.') from None
    # Keep the keys in memory only, outside the install intent and ledger.
    args.qstash_keys = keys


def firewall_ranges(feed, networks):
    """Group adjacent addresses from the full feed or selected networks."""
    prefixes = [ipaddress.IPv4Network(value) for value in networks]
    addresses = {ipaddress.IPv4Address(line) for line in feed.split()}
    if not addresses or ipaddress.IPv4Address(0) in addresses:
        raise ValueError('The Bunny IPv4 feed is empty or contains the Azure-wide access address')
    if any(not any(ip in prefix for ip in addresses) for prefix in prefixes):
        raise ValueError('A requested Bunny network has no matching published address')
    points = sorted(int(ip) for ip in addresses if not prefixes or any(ip in prefix for prefix in prefixes))
    groups = []
    for point in points:
        if groups and point == groups[-1][1] + 1:
            groups[-1][1] = point
        else:
            groups.append([point, point])
    if len(groups) >= 500:
        raise ValueError('The selected Bunny ranges and workstation exceed the Azure firewall rule limit')
    return [(str(ipaddress.IPv4Address(start)), str(ipaddress.IPv4Address(end))) for start, end in groups]


PUBLIC_EXTENSIONS = frozenset('.avif .css .gif .ico .jpg .jpeg .js .json .mjs .png .svg .webp .woff .woff2 .ttf .otf .eot'.split())


def public_files(directory):
    result = []
    for top in ('wp-admin', 'wp-includes', 'wp-content'):
        for path in (directory / top).rglob('*'):
            key = path.relative_to(directory)
            if (path.suffix.lower() not in PUBLIC_EXTENSIONS or not path.is_file() or path.is_symlink()
                    or any(part.startswith('.') for part in key.parts) or key.parts[:2] == ('wp-content', 'uploads')):
                continue
            result.append((key.as_posix(), path))
    return sorted(result)


def rule_matches(actual, expected):
    # Readback can add default fields to a rule and its chained conditions.
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(rule_matches(actual.get(key), value) for key, value in expected.items())
    if isinstance(expected, list):
        return isinstance(actual, list) and len(actual) == len(expected) and all(
            rule_matches(left, right) for left, right in zip(actual, expected))
    return actual == expected


class Deployment:
    def __init__(self, directory, key, state):
        self.directory = directory
        self.key = key
        self.state = state
        self.ledger_lock = Lock()
        self.name = state['name']
        self.backend = state.get('backend', 'mysql')
        self.subscription = state.get('subscription')
        self.storage_owner = state.get('storage_owner', 'fixture')
        if self.storage_owner not in ('fixture', 'terraform'):
            raise ValueError('Invalid Storage owner in the deployment ledger')
        self.database_owner = state.get('database_owner', 'bunny' if self.backend == 'sqlite' else 'azure')
        expected = {'sqlite': ('bunny',), 'mysql': ('azure', 'external')}
        if (not RUN_NAME.fullmatch(self.name) or self.database_owner not in expected.get(self.backend, ())
                or (self.database_owner == 'azure' and not SUBSCRIPTION.fullmatch(self.subscription or ''))
                or (self.database_owner == 'external' and self.subscription is not None)):
            raise ValueError('Invalid deployment ledger')
        self.group = self.name + '-rg'

    def save(self, **values):
        with self.ledger_lock:
            self.state.update(values)
            private_write(self.directory / 'run.json', json.dumps(self.state, indent=2) + '\n')

    def az(self, *args, timeout=300):
        return command(['az', *args, '--only-show-errors', '--subscription', self.subscription],
                       'Azure ' + ' '.join(args[:2]), timeout=timeout)

    def jobs(self, action, token, region, *, cron=None, snapshot=False):
        args = ['node', str(ROOT / 'bin/pagefeather.mjs'), 'bunny-jobs', action,
                '--ledger', str(self.directory / 'run.json'), '--region', region]
        if cron:
            args.extend(['--cron', cron])
        if snapshot:
            args.append('--snapshot')
        env = {**os.environ, 'QSTASH_TOKEN': token}
        if action == 'check':
            env['BUNNY_PROBE_TOKEN'] = secret_file(self.directory / 'probe-token')
            result = subprocess.run(args, env=env, capture_output=True, text=True, timeout=60, check=False)
            if result.returncode:
                diagnostic = re.fullmatch(r'error: ((?:Bunny job status|QStash (?:schedule|delivery) read) returned HTTP [0-9]{3})',
                                          result.stderr.strip())
                if diagnostic:
                    raise RuntimeError(diagnostic[1])
                if result.stdout:
                    failures = json.loads(result.stdout).get('failures', [])
                    names = ('scheduled-delivery', 'heartbeat', 'claim', 'mail', 'snapshot')
                    detail = ', '.join(name for name in names if name in failures)
                    if detail:
                        raise RuntimeError('Bunny job checks failed for ' + detail)
                raise RuntimeError('Bunny job check could not verify QStash and the site')
            return json.loads(result.stdout)['health']
        command(args, f'Bunny jobs {action}', env=env)
        self.state.update(json.loads((self.directory / 'run.json').read_text()))

    def sqlite_name(self):
        return 'pf-site-' + self.name[-8:]

    def provision_sqlite(self):
        name = self.sqlite_name()
        _, created = self.bunny_api('POST', '/database/v2/databases', body={
            'name': name, 'storage_region': 'us-east-1', 'primary_regions': ['NY'], 'replicas_regions': [],
        }, statuses=(200, 201))
        identifier = created['db_id']
        if not DATABASE_ID.fullmatch(identifier):
            raise RuntimeError('Unexpected Bunny Database identifier')
        self.save(database_id=identifier)
        _, detail = self.bunny_api('GET', f'/database/v2/databases/{identifier}')
        host = urlsplit(detail['db']['url']).hostname
        if detail['db']['name'] != name or not re.fullmatch(r'[a-z0-9-]+\.lite\.bunnydb\.net', host or ''):
            raise RuntimeError('Unexpected Bunny Database configuration')
        # This site credential must survive restarts. Rotate it with the other site secrets.
        token = self.bunny('db', 'tokens', 'create', identifier, '--no-save', '--force', output=True)['token']
        return {'BUNNY_SQL_URL': f'https://{host}/v2/pipeline', 'BUNNY_SQL_TOKEN': token, 'PROBE_OPTIMIZED': '1'}

    def down_sqlite(self):
        identifier = self.state.get('database_id')
        if not identifier:
            return
        if not DATABASE_ID.fullmatch(identifier):
            raise RuntimeError('Invalid Bunny Database identifier in the ledger')
        path = f'/database/v2/databases/{identifier}'
        status, detail = self.bunny_api('GET', path, statuses=(200, 404, 410))
        if status == 200:
            if detail['db']['name'] != self.sqlite_name():
                raise RuntimeError('Refusing to delete an unrelated Bunny Database')
            self.bunny_api('DELETE', path, statuses=(200, 204, 404, 410))
            self.bunny_api('GET', path, statuses=(404, 410))

    def bunny(self, *args, output=False):
        cli = self.directory / 'tools/node_modules/.bin/bunny'
        result = command([str(cli), *args, '--output', 'json'], 'Bunny ' + ' '.join(args[:2]),
                         env={**os.environ, 'BUNNYNET_API_KEY': self.key})
        return json.loads(result) if output else None

    def bunny_api(self, method, path, *, body=None, statuses=(200,)):
        status, response = http(method, BUNNY_API + path, headers={'AccessKey': self.key},
                                body=body, statuses=statuses)
        return status, json.loads(response) if response else None

    def scrub_wake_token(self):
        envfile = self.directory / 'site.env'
        if not envfile.is_file():
            return False
        lines = envfile.read_text().splitlines(keepends=True)
        kept = [line for line in lines if line.partition('=')[0].strip().upper() != WAKE_SECRET]
        if len(kept) == len(lines):
            return False
        private_write(envfile, ''.join(kept))
        return True

    def wake_token_entries(self, script_id):
        path = f'/compute/script/{script_id}'
        _, secret_list = self.bunny_api('GET', path + '/secrets')
        _, script = self.bunny_api('GET', path)
        return [f'{path}/{kind}/{int(entry["Id"])}'
                for kind, entries in (('secrets', secret_list['Secrets']), ('variables', script.get('EdgeScriptVariables')))
                for entry in entries or () if (entry['Name'] or '').upper() == WAKE_SECRET]

    def retire_wake_token(self):
        """Remove the operator's QStash token from an existing site, and read back that it is gone."""
        local = self.scrub_wake_token()
        script_id = int(self.state['script_id'])
        try:
            entries = self.wake_token_entries(script_id)
            for entry in entries:
                self.bunny_api('DELETE', entry, statuses=(204, 404))
            if entries and self.wake_token_entries(script_id):
                raise RuntimeError('Bunny still lists it after the delete')
        except (OSError, RuntimeError, ValueError, KeyError, TypeError, AttributeError) as error:
            raise RuntimeError(f'Could not remove {WAKE_SECRET} from Edge Script {script_id}: {error}. '
                               'The site may still hold your QStash API token. No release was switched. Run this command again.') from error
        if local or entries:
            print('Removed the QStash API token from this site and its run directory. '
                  'The site held it, so rotate the QStash token in Upstash now.', flush=True)

    def search(self, kind):
        entries = []
        for page in range(1, 101):
            query = urlencode({'page': page, 'perPage': 100, 'search': self.name})
            _, data = self.bunny_api('GET', f'/{kind}?{query}')
            entries.extend(data['Items'])
            if not data['HasMoreItems']:
                return entries
        raise RuntimeError('Bunny resource search exceeded 100 pages')

    def provision_azure(self, ca_file, workstation, ranges):
        print(f'Creating Azure group {self.group}', flush=True)
        if self.az('group', 'exists', '--name', self.group, '-o', 'tsv') != 'false':
            raise RuntimeError('Azure group already exists')
        self.az('group', 'create', '--name', self.group, '--location', 'eastus',
                '--tags', 'pagefeather-run=' + self.name, '-o', 'none')
        password = 'Az9!' + secrets.token_urlsafe(32)
        access = self.az('account', 'get-access-token', '--resource', ARM + '/',
                         '--query', 'accessToken', '-o', 'tsv')
        headers = {'Authorization': 'Bearer ' + access}
        server = (f'{ARM}/subscriptions/{self.subscription}/resourceGroups/{self.group}'
                  f'/providers/Microsoft.DBforMySQL/flexibleServers/{self.name}')
        http('PUT', server + MYSQL_API, headers=headers, statuses=(200, 201, 202), body={
            'location': 'eastus', 'sku': {'name': 'Standard_B1ms', 'tier': 'Burstable'},
            'properties': {
                'version': '8.0.21', 'administratorLogin': 'pftestadmin',
                'administratorLoginPassword': password, 'createMode': 'Default',
                'storage': {'storageSizeGB': 20, 'autoGrow': 'Disabled'},
                'backup': {'backupRetentionDays': 7, 'geoRedundantBackup': 'Disabled'},
                'highAvailability': {'mode': 'Disabled'},
                'network': {'publicNetworkAccess': 'Enabled'},
            },
        })
        print('Waiting for Azure MySQL', flush=True)
        for _ in range(60):
            status, response = http('GET', server + MYSQL_API, headers=headers, statuses=(200, 404))
            if status == 200:
                state = json.loads(response)['properties']['state']
                if state == 'Ready':
                    break
                if state in ('Failed', 'Inaccessible'):
                    raise RuntimeError(f'Azure MySQL entered state {state}')
            time.sleep(15)
        else:
            raise RuntimeError('Azure MySQL did not become ready')
        self.provision_firewall(workstation, ranges)
        host = self.name + '.mysql.database.azure.com'
        # Azure can report a firewall update before it reaches the data plane.
        # Retry a read-only login before creating the schema or user.
        for _ in range(24):
            try:
                command(['mysql', '--protocol=TCP', '--connect-timeout=5', '--host=' + host,
                         '--user=pftestadmin', '--ssl-mode=VERIFY_IDENTITY', '--ssl-ca=' + str(ca_file),
                         '--execute=SELECT 1'], 'Azure TLS login',
                        env={**os.environ, 'MYSQL_PWD': password}, timeout=10)
                break
            except (RuntimeError, subprocess.TimeoutExpired):
                time.sleep(10)
        else:
            raise RuntimeError('The workstation could not connect to Azure MySQL over verified TLS')
        credentials = self.directory / 'mysql-site.json'
        command([sys.executable, str(ROOT / 'deploy/azure-mysql/site_db.py'), 'create',
                 '--database', 'wordpress', '--user', 'pfwp', '--out', str(credentials)],
                'Azure site schema and user', env={
                    **os.environ, 'AZ_MYSQL_HOST': host, 'AZ_MYSQL_ADMIN_USER': 'pftestadmin',
                    'AZ_MYSQL_ADMIN_PASSWORD': password, 'AZ_MYSQL_SSL_CA': str(ca_file),
                })
        print('Azure MySQL and scoped WordPress user ready', flush=True)
        return json.loads(credentials.read_text())

    def provision_firewall(self, workstation, ranges):
        rules = {'workstation': (workstation, workstation)}
        rules.update({f'bunny-feed-{int(ipaddress.IPv4Address(first)):08x}': (first, last)
                      for first, last in ranges})
        template = {
            '$schema': 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
            'contentVersion': '1.0.0.0',
            'resources': [
                {'type': 'Microsoft.DBforMySQL/flexibleServers/firewallRules',
                 'apiVersion': MYSQL_API_VERSION,
                 'name': f'{self.name}/{rule}',
                 'properties': {'startIpAddress': first, 'endIpAddress': last}}
                for rule, (first, last) in rules.items()
            ],
        }
        path = self.directory / 'azure-firewall.json'
        private_write(path, json.dumps(template))
        print(f'Applying {len(ranges)} Bunny IPv4 firewall ranges to Azure', flush=True)
        scope = ('--resource-group', self.group, '--name', 'bunny-firewall')
        self.az('deployment', 'group', 'create', *scope, '--mode', 'Incremental',
                '--template-file', str(path), '--no-wait', '-o', 'none')
        # Azure serializes many rules on one server. Budget for the number of rules sent.
        deadline = time.monotonic() + max(1800, len(rules) * 120)
        while True:
            state = self.az('deployment', 'group', 'show', *scope,
                            '--query', 'properties.provisioningState', '-o', 'tsv')
            if state == 'Succeeded':
                break
            if state in ('Canceled', 'Failed'):
                raise RuntimeError(f'Azure MySQL firewall deployment ended in state {state}')
            if time.monotonic() >= deadline:
                raise RuntimeError('Azure MySQL firewall deployment timed out')
            time.sleep(15)
        rows = json.loads(self.az('mysql', 'flexible-server', 'firewall-rule', 'list',
                                  '--resource-group', self.group, '--name', self.name, '-o', 'json'))
        applied = {row['name']: (row['startIpAddress'], row['endIpAddress']) for row in rows}
        if any(applied.get(rule) != bounds for rule, bounds in rules.items()):
            raise RuntimeError('Azure MySQL firewall readback does not match the requested rules')

    def configure_wordpress_cache(self, zone_id):
        path = f'/pullzone/{zone_id}'
        settings = {'CacheControlMaxAgeOverride': 0, 'CacheControlPublicMaxAgeOverride': -1,
                    'CacheErrorResponses': False, 'DisableCookies': False}
        self.bunny_api('POST', path, body=settings)
        header = 'X-Pagefeather-Cache-Control'
        has_policy = {'Type': 2, 'Parameter1': header, 'PatternMatchingType': 0, 'PatternMatches': ['*']}
        absent = {**has_policy, 'PatternMatches': ['(absent)']}
        rules = (
            {'Description': 'Pagefeather browser cache policy', 'ActionType': 5,
             'ActionParameter1': 'Cache-Control', 'ActionParameter2': f'%{{ResponseHeaders.{header}}}',
             'Triggers': [has_policy, {**absent, 'PatternMatchingType': 2}]},
            {'Description': 'Pagefeather absent cache policy', 'ActionType': 26, 'Triggers': [absent]},
        )
        zone = self.apply_edge_rules(zone_id, rules)
        if any(zone.get(key) != value for key, value in settings.items()):
            raise RuntimeError('Bunny did not apply the WordPress Pull Zone cache settings')

    def configure_asset_cache(self, zone_id):
        path = f'/pullzone/{zone_id}'
        settings = {'CacheControlMaxAgeOverride': 3600, 'CacheErrorResponses': False}
        self.bunny_api('POST', path, body=settings)
        _, zone = self.bunny_api('GET', path)
        if any(zone.get(key) != value for key, value in settings.items()):
            raise RuntimeError('Bunny did not apply the asset Pull Zone cache settings')

    def configure_wordpress_security(self, zone_id):
        blocked = {
            'Pagefeather protected WordPress paths': ['*://*/wp-config.php*', '*://*/wp-content/debug.log',
                                                     '*://*/.env', '*://*/.git/*', '*://*/wp-content/uploads/*.php*'],
            'Pagefeather XML-RPC block': ['*://*/xmlrpc.php', '*://*/xmlrpc.php?*'],
        }
        self.apply_edge_rules(zone_id, [
            {'Description': name, 'ActionType': 4,
             'Triggers': [{'Type': 0, 'PatternMatchingType': 0, 'PatternMatches': patterns}]}
            for name, patterns in blocked.items()
        ])
        self.configure_shield(zone_id)

    def configure_shield(self, zone_id):
        path = f'/shield/shield-zone/get-by-pullzone/{zone_id}'
        policy = {'planType': 0, 'learningMode': False, 'wafEnabled': True, 'wafExecutionMode': 1,
                  'wafRequestHeaderLoggingEnabled': False, 'requestBodyLoggingEnabled': False,
                  'wafRequestBodyLimitAction': 2, 'wafResponseBodyLimitAction': 2}
        status, result = self.bunny_api('GET', path, statuses=(200, 202))
        shield = result.get('data')
        if status == 202 and (result.get('error') or {}).get('errorKey') == 'not_found_or_unauthorised_access.shieldzone':
            self.bunny_api('POST', '/shield/shield-zone', body={'pullZoneId': zone_id, 'shieldZone': policy})
            _, result = self.bunny_api('GET', path)
            shield = result['data']
        if (not shield or shield.get('pullZoneId') != zone_id or type(shield.get('shieldZoneId')) is not int
                or any(shield.get(key) != value for key, value in policy.items())):
            raise RuntimeError('Bunny Shield Basic policy could not be verified on the site Pull Zone')
        identifier = shield['shieldZoneId']
        self.save(shield_zone_id=identifier)
        limit_path = f'/shield/rate-limits/{identifier}'
        rule_name = 'Pagefeather WordPress login submissions'
        rule = {
            'actionType': 1, 'variableTypes': {'REQUEST_URI': ''}, 'operatorType': 14,
            'value': r'^/wp-login\.php(?:\?|$)', 'requestCount': 5, 'counterKeyType': 0,
            'timeframe': 10, 'blockTime': 30,
            'chainedRuleConditions': [{'variableTypes': {'REQUEST_METHOD': ''}, 'operatorType': 15, 'value': 'POST'}],
        }
        _, result = self.bunny_api('GET', limit_path)
        matches = [item for item in result['data'] if item['ruleName'] == rule_name]
        if not matches:
            self.bunny_api('POST', '/shield/rate-limit', body={
                'shieldZoneId': identifier, 'ruleName': rule_name, 'ruleConfiguration': rule,
            }, statuses=(200, 202))
            _, result = self.bunny_api('GET', limit_path)
            matches = [item for item in result['data'] if item['ruleName'] == rule_name]
        if len(matches) != 1 or matches[0].get('shieldZoneId') != identifier or not rule_matches(
                matches[0].get('ruleConfiguration'), rule):
            raise RuntimeError('Bunny Shield login rate limit could not be verified')

    def apply_edge_rules(self, zone_id, rules):
        path = f'/pullzone/{zone_id}'
        _, zone = self.bunny_api('GET', path)
        for rule in rules:
            existing = [item for item in zone['EdgeRules'] if item['Description'] == rule['Description']]
            if len(existing) > 1:
                raise RuntimeError('Duplicate Pagefeather Edge Rule')
            identity = {'Guid': existing[0]['Guid']} if existing else {}
            self.bunny_api('POST', path + '/edgerules/addOrUpdate',
                           body={**rule, **identity, 'Enabled': True, 'TriggerMatchingType': 1},
                           statuses=(200, 201, 204))
        _, zone = self.bunny_api('GET', path)
        for rule in rules:
            saved = next((item for item in zone['EdgeRules'] if item['Description'] == rule['Description']), {})
            triggers = saved.get('Triggers', [])
            if (not saved.get('Enabled') or saved.get('TriggerMatchingType') != 1
                    or any(saved.get(key) != value for key, value in rule.items() if key != 'Triggers')
                    or len(triggers) != len(rule['Triggers'])
                    or any(actual.get(key) != value for actual, expected in zip(triggers, rule['Triggers'])
                           for key, value in expected.items())):
                raise RuntimeError('Bunny did not apply a Pagefeather Edge Rule')
        return zone

    def terraform_zones(self):
        _, asset = self.bunny_api('GET', f"/storagezone/{self.state['asset_id']}")
        _, media = self.bunny_api('GET', f"/storagezone/{self.state['media_id']}")
        _, zone = self.bunny_api('GET', f"/pullzone/{self.state['asset_zone_id']}")
        host_pattern = r'(?:[a-z]+\.)?storage\.bunnycdn\.com'
        if (asset['Name'] != self.name + '-assets' or media['Name'] != self.name + '-media'
                or zone['Name'] != asset['Name'] or zone.get('StorageZoneId') != asset['Id']
                or media['PullZones'] or zone.get('CacheControlMaxAgeOverride') != 3600
                or zone.get('CacheErrorResponses') is not False
                or any(not re.fullmatch(host_pattern, item['StorageHostname']) for item in (asset, media))):
            raise RuntimeError('Bunny Storage and Pull Zones do not match Terraform deployment outputs')
        asset['PullZone'] = {'id': zone['Id'], 'url': f"https://{zone['Name']}.b-cdn.net"}
        return asset, media


    def provision_bunny(self):
        print(f'Creating Bunny resources for {self.name}', flush=True)
        if self.storage_owner == 'terraform':
            asset, media = self.terraform_zones()
            if self.find('compute/script', self.name) is not None:
                raise RuntimeError('A Bunny site already uses this Terraform deployment')
        script = self.bunny('scripts', 'create', self.name, '--type', 'standalone', '--no-link', output=True)
        system = script['hostname']
        if not SYSTEM_ORIGIN.fullmatch(system):
            raise RuntimeError('Bunny returned an unexpected system origin')
        hostname = self.state.get('hostname')
        self.save(script_id=script['id'], system_origin=system, origin='https://' + hostname if hostname else system)
        if self.storage_owner == 'fixture':
            asset = self.bunny('storage', 'zones', 'create', self.name + '-assets', '--region', 'NY',
                               '--tier', 'hdd', '--pull-zone', '--no-link', '--force', output=True)
            self.save(asset_id=asset['Id'], asset_zone_id=asset['PullZone']['id'])
            media = self.bunny('storage', 'zones', 'create', self.name + '-media', '--region', 'NY',
                               '--tier', 'hdd', '--no-pull-zone', '--no-link', '--force', output=True)
            self.save(media_id=media['Id'])
        for _ in range(15):
            script_zone = self.script_zone(script['id'])
            if script_zone is not None:
                break
            time.sleep(2)
        else:
            raise RuntimeError('Could not locate the Edge Script pull zone')
        updates = {'script_zone_id': script_zone['Id'], 'script_zone_name': script_zone['Name']}
        if self.state.get('hostname'):
            target = script_zone['Name'] + '.b-cdn.net'
            if not any(host.get('Value') == target for host in script_zone['Hostnames']):
                raise RuntimeError('Bunny returned an unexpected CNAME target')
            updates['cname_target'] = target
        self.save(**updates)
        self.configure_wordpress_cache(script_zone['Id'])
        if self.storage_owner == 'fixture':
            self.configure_asset_cache(asset['PullZone']['id'])
        self.configure_wordpress_security(script_zone['Id'])
        _, media_info = self.bunny_api('GET', f"/storagezone/{media['Id']}")
        if media_info['Name'] != self.name + '-media' or media_info['PullZones']:
            raise RuntimeError('The media zone must be private')
        media_cfg = {'endpoint': f"https://{media['StorageHostname']}/{media['Name']}/",
                     'accessKey': media_info['Password']}
        return script, asset, media_cfg

    def upload_build_asset(self, filename, asset, *, directory=None, prefix=''):
        for delay in (3, 8, None):
            try:
                self.bunny('storage', 'files', 'upload', str((directory or self.directory) / filename), '-z', str(asset['Id']),
                           '--to', prefix + '/' + filename, '--checksum')
                return
            except (RuntimeError, subprocess.TimeoutExpired):
                if delay is None:
                    raise
                print(f'Retrying Bunny asset upload for {filename}', flush=True)
                time.sleep(delay)

    def upload_public(self, directory, asset, *, prefix=''):
        _, details = self.bunny_api('GET', f"/storagezone/{asset['Id']}")
        if details['Name'] != self.name + '-assets':
            raise RuntimeError('The public assets zone has an unexpected name')
        host = asset['StorageHostname']
        if not re.fullmatch(r"(?:[a-z]+\.)?storage\.bunnycdn\.com", host):
            raise RuntimeError('The public assets zone has an unexpected API host')
        endpoint = f"https://{host}/{details['Name']}{prefix}/public/"
        candidates = public_files(directory)
        print(f'Uploading {len(candidates)} public assets to Bunny', flush=True)

        def upload(item):
            key, path = item
            body = path.read_bytes()
            headers = {
                'AccessKey': details['Password'],
                'Content-Type': mimetypes.guess_type(path.name)[0] or 'application/octet-stream',
                'Checksum': hashlib.sha256(body).hexdigest().upper(),
            }
            request = Request(endpoint + quote(key, safe='/'), data=body, headers=headers, method='PUT')
            with CLIENT.open(request, timeout=25) as response:
                if response.status != 201:
                    raise RuntimeError('Bunny did not create a public asset')

        with ThreadPoolExecutor(max_workers=12) as pool:
            for _ in pool.map(upload, candidates):
                pass

    def script_zone(self, script_id):
        zones = [item for item in self.search('pullzone') if item.get('EdgeScriptId') == script_id]
        if len(zones) > 1:
            raise RuntimeError('The Edge Script has more than one linked pull zone')
        return zones[0] if zones else None

    def find(self, kind, name):
        matches = [item for item in self.search(kind) if item['Name'] == name]
        if len(matches) > 1:
            raise RuntimeError(f'Multiple {kind} entries named {name}')
        return matches[0] if matches else None

    def owned_bunny(self, kind, identifier, name):
        path = f'/{kind}/{int(identifier)}'
        status, current = self.bunny_api('GET', path, statuses=(200, 404, 410))
        if status in (404, 410):
            return None
        if current['Name'] != name:
            raise RuntimeError(f'Refusing to delete a {kind} with an unexpected name')
        return current

    def verify_release_site(self):
        if not self.state.get('published') or self.state.get('removed'):
            raise RuntimeError('The Bunny ledger does not identify a published site')
        origin, system = site_origin(self.state)
        script_id = self.state['script_id']
        script = self.owned_bunny('compute/script', script_id, self.name)
        zone = self.owned_bunny('pullzone', self.state['script_zone_id'], self.state['script_zone_name'])
        if (not script or not zone or zone.get('EdgeScriptId') != int(script_id)
                or script.get('DefaultHostname') != system
                or not any(item.get('Value') == urlsplit(origin).hostname
                           and (origin == system or (item.get('HasCertificate') and item.get('ForceSSL')))
                           for item in zone.get('Hostnames', []))):
            raise RuntimeError('Bunny no longer links the recorded Pull Zone and Edge Script')

    def serves_public_assets(self, current=None):
        current = current or self.state.get('current_release', 'legacy')
        if current in ('initial', 'legacy'):
            return 'PROBE_PUBLIC_ASSETS=1' in (self.directory / 'site.env').read_text().splitlines()
        return (self.directory / 'releases' / current / 'public-assets').is_file()

    def probe_release(self, release):
        headers = {'X-Pagefeather-Probe': secret_file(self.directory / 'probe-token'), 'Cache-Control': 'no-cache'}
        origin = self.state['origin']
        request = Request(origin + '/?pf-release-check=' + secrets.token_hex(8), headers=headers)
        with CLIENT.open(request, timeout=20) as response:
            active = response.headers.get('x-pagefeather-release')
            expected = None if release == 'legacy' else release
            if (response.status != 200 or active != expected or
                    response.headers.get('x-pagefeather-probe-cold') not in ('0', '1')):
                raise RuntimeError(f'WordPress did not serve the expected release {release}')
        if self.state.get('hostname'):
            try:
                with CLIENT.open(origin.replace('https:', 'http:', 1) + '/', timeout=15):
                    raise RuntimeError('The custom hostname did not redirect to HTTPS')
            except HTTPError as error:
                with error:
                    if error.code not in (301, 302, 307, 308) or error.headers.get('Location') != origin + '/':
                        raise RuntimeError('The custom hostname did not redirect to its HTTPS URL') from None
        if self.serves_public_assets(release):
            http('GET', origin + '/' + PUBLIC_CHECK, headers=headers)
        if 'BUNNY_PUBLIC_SITE=1' in (self.directory / 'site.env').read_text().splitlines():
            with CLIENT.open(origin + '/?pf-public-check=' + secrets.token_hex(8), timeout=20) as response:
                if response.status != 200 or response.headers.get('x-pagefeather-release') is not None:
                    raise RuntimeError('The public WordPress home page did not pass its unauthenticated check')

    def check_release_jobs(self, qstash_token):
        env = (self.directory / 'site.env').read_text().splitlines()
        if not any(line.startswith('QSTASH_CURRENT_SIGNING_KEY=') for line in env):
            return None
        if qstash_token and self.state.get('jobs'):
            return self.jobs('check', qstash_token, self.state['jobs']['region'])
        headers = {'X-Pagefeather-Probe': secret_file(self.directory / 'probe-token')}
        _, raw = http('GET', self.state['origin'] + '/_jobs/status', headers=headers)
        status = json.loads(raw)
        now = int(time.time() * 1000)
        cutoff = now - 900_000
        if (not status.get('completedAt') or status['completedAt'] < cutoff
                or (status.get('claimStartedAt') and status['claimStartedAt'] < cutoff)
                or status.get('deadMail')
                or (status.get('oldestMailAt') and status['oldestMailAt'] < cutoff)
                or ('BUNNY_JOB_SNAPSHOTS=1' in env and (not status.get('snapshotAt') or status['snapshotAt'] < now - 93_600_000))):
            raise RuntimeError('The Bunny job heartbeat, claim, mail outbox, or snapshot check failed')
        return status

    def check_database(self):
        headers = {'X-Pagefeather-Probe': secret_file(self.directory / 'probe-token')}
        status, raw = http('GET', self.state['origin'] + '/_ops/status', headers=headers,
                           statuses=(200, 404, 503), read_error_body=True)
        if status == 404:
            return {'database': self.backend, 'status': 'legacy-probe'}
        try:
            result = json.loads(raw)
        except ValueError:
            result = {}
        if not isinstance(result, dict):
            result = {}
        if status != 200 or result.get('status') != 'ready' or result.get('database') != self.backend:
            phase = result.get('phase', result.get('status'))
            errno = result.get('errno')
            if phase not in ('tcp', 'greeting', 'tls', 'authentication', 'session', 'query', 'empty'):
                phase = 'unknown'
            code = f' (MySQL {errno})' if type(errno) is int else ''
            raise RuntimeError(f'{self.backend} database unavailable at {phase}{code}')
        return result

    def check_admin(self, password_file=None, user="admin"):
        origin, _ = site_origin(self.state)
        credentials = password_file or self.directory / 'wp-password'
        password = ''.join(credentials.read_text().split())
        if not password or not re.fullmatch(r'[^\s:]{1,60}', user):
            raise ValueError('Use an administrator login and application password')
        headers = {'X-Pagefeather-Probe': secret_file(self.directory / 'probe-token')}
        unauthenticated, _ = http('GET', origin + '/_ops/status', statuses=(404,))
        if unauthenticated != 404:
            raise RuntimeError('Unauthenticated operator access was accepted')
        auth = base64.b64encode((user + ':' + password).encode()).decode()
        _, raw = http('GET', origin + '/?rest_route=/wp/v2/users/me&context=edit',
                      headers={**headers, 'Authorization': 'Basic ' + auth})
        if 'administrator' not in json.loads(raw).get('roles', []):
            raise RuntimeError('WordPress did not confirm administrator access')
        return 'verified'

    def check_firewall(self, resource, networks):
        config = dict(line.split('=', 1) for line in (self.directory / 'site.env').read_text().splitlines())
        subscription, group, server = azure_server(resource, config.get('BUNNY_MYSQL_HOST', ''))
        _, feed = http('GET', EDGE_FEED)
        output = command(['az', 'mysql', 'flexible-server', 'firewall-rule', 'list',
                          '--resource-group', group, '--name', server, '--subscription', subscription,
                          '--only-show-errors', '-o', 'json'], 'Read Azure MySQL firewall')
        rules = json.loads(output)
        cloudflare = http('GET', 'https://www.cloudflare.com/ips-v4')[1].decode() if any(
            rule['name'].startswith('cf-') for rule in rules) else ''
        report = firewall_drift(feed.decode(), networks, rules, cloudflare)
        if any(report[key] for key in ('missingAddresses', 'unexpectedRules', 'unlistedNetworks', 'wildcardRules')):
            raise RuntimeError('Azure firewall drift: ' + json.dumps(report, separators=(',', ':')))
        return report

    def check_backup(self, max_age):
        path = self.directory / 'backup.json'
        if not path.is_file():
            raise RuntimeError('No verified backup has been recorded')
        return check_archive(private_json(path, 'backup record'), max_age)

    def backup(self, output, quiesce=None):
        if self.state.get('removed') and self.state.get('retained_data'):
            site_origin(self.state)
            if self.storage_owner == 'fixture' and self.owned_bunny('storagezone', self.state['media_id'], self.name + '-media') is None:
                raise RuntimeError('The retained Bunny media zone is missing')
        else:
            self.verify_release_site()
        config = dict(line.split('=', 1) for line in (self.directory / 'site.env').read_text().splitlines())
        media = private_json(self.directory / 'storage-access.json', 'Bunny media credential')
        try:
            if quiesce:
                command([str(quiesce), 'pause'], 'Pause site writes and drain jobs', timeout=300)
            with transfer_env(self.directory, config, media, self.state['origin'], self.backend, self.name) as env:
                command(['bash', str(ROOT / 'deploy/export.sh')], 'Export Bunny site',
                        env={**env, 'OUT': str(output.resolve())}, timeout=1800, quiet=False)
        finally:
            if quiesce:
                command([str(quiesce), 'resume'], 'Resume site writes and jobs', timeout=300)
        with tempfile.TemporaryDirectory(dir=self.directory, prefix='verify-backup-') as scratch:
            command([sys.executable, '-I', str(ROOT / 'deploy/import/transfer-bundle.py'), 'unpack',
                     str(output), str(Path(scratch) / 'archive')], 'Verify database and media checksums', timeout=1800)
        info = output.stat()
        private_write(self.directory / 'backup.json', json.dumps({
            'archive': str(output.resolve()), 'verifiedAt': int(time.time()),
            'bytes': info.st_size, 'modifiedAtNs': info.st_mtime_ns,
        }) + '\n')
        print('Verified database and media archive checksums', flush=True)

    def remove_bunny(self, kind, identifier, name, *, edge_script_id=None):
        current = self.owned_bunny(kind, identifier, name)
        if current is None:
            return
        if edge_script_id is not None and current.get('EdgeScriptId') != edge_script_id:
            raise RuntimeError('Refusing to delete a pull zone linked to a different Edge Script')
        path = f'/{kind}/{int(identifier)}'
        self.bunny_api('DELETE', path, statuses=(200, 204, 404, 410))
        self.bunny_api('GET', path, statuses=(404, 410))

    def down_bunny(self, keep_data=False):
        # Capture the automatically linked pull zone before removing the script.
        script_id = self.state.get('script_id')
        if script_id is None and self.storage_owner == 'fixture':
            found = self.find('compute/script', self.name)
            script_id = found['Id'] if found else None
        if script_id is not None and 'script_zone_id' not in self.state:
            linked = self.script_zone(script_id)
            if linked is not None:
                self.save(script_zone_id=linked['Id'], script_zone_name=linked['Name'])
        if 'script_zone_id' in self.state:
            zone_id = self.state['script_zone_id']
            zone_name = self.state['script_zone_name']
            if script_id is not None and self.owned_bunny('compute/script', script_id, self.name) is not None:
                self.remove_bunny('pullzone', zone_id, zone_name, edge_script_id=int(script_id))
            elif self.owned_bunny('pullzone', zone_id, zone_name) is not None:
                raise RuntimeError('Refusing to delete a pull zone without its fixture Edge Script')
        if script_id is not None:
            self.remove_bunny('compute/script', script_id, self.name)
        if self.storage_owner == 'fixture':
            for kind, field, suffix in (
                ('pullzone', 'asset_zone_id', '-assets'),
                ('storagezone', 'asset_id', '-assets'),
                ('storagezone', 'media_id', '-media'),
            ):
                if keep_data and field == 'media_id':
                    continue
                name = self.name + suffix
                identifier = self.state.get(field)
                if identifier is None:
                    found = self.find(kind, name)
                    identifier = found['Id'] if found else None
                if identifier is not None:
                    self.remove_bunny(kind, identifier, name)
        self.down_shield(self.state.get('script_zone_id'))

    def down_shield(self, zone_id):
        identifier = self.state.get('shield_zone_id')
        if identifier is None:
            return
        path = f'/shield/shield-zone/get-by-pullzone/{int(zone_id)}'
        _, result = self.bunny_api('GET', path, statuses=(200, 202, 404))
        shield = (result or {}).get('data')
        if not shield:
            return
        if shield['pullZoneId'] != zone_id or shield['shieldZoneId'] != identifier or shield['planType'] != 0:
            raise RuntimeError('Refusing to change Shield on another Pull Zone or plan')
        # The API can retain a Shield record after a Pull Zone is deleted.
        # Remove the installer rule and disable the managed WAF on that detached record.
        limits = f'/shield/rate-limits/{identifier}'
        _, result = self.bunny_api('GET', limits)
        name = 'Pagefeather WordPress login submissions'
        for rule in result['data']:
            if rule['ruleName'] == name and rule['shieldZoneId'] == identifier:
                self.bunny_api('DELETE', f"/shield/rate-limit/{int(rule['id'])}", statuses=(200, 202, 204, 404))
        if shield['wafEnabled']:
            self.bunny_api('PATCH', '/shield/shield-zone',
                           body={'shieldZoneId': identifier, 'shieldZone': {'wafEnabled': False}}, statuses=(200, 202))
        _, result = self.bunny_api('GET', path, statuses=(200, 202, 404))
        if (result or {}).get('data'):
            _, limits_after = self.bunny_api('GET', limits)
            if result['data']['wafEnabled'] or any(rule['ruleName'] == name for rule in limits_after['data']):
                raise RuntimeError('Bunny Shield cleanup could not be verified')

    def down_azure(self):
        if self.az('group', 'exists', '--name', self.group, '-o', 'tsv') == 'true':
            owner = self.az('group', 'show', '--name', self.group, '--query', 'tags."pagefeather-run"', '-o', 'tsv')
            if owner != self.name:
                raise RuntimeError('Refusing to delete an Azure group with a different ownership tag')
            self.az('group', 'delete', '--name', self.group, '--yes', '--no-wait')
            self.az('group', 'wait', '--name', self.group, '--deleted', '--timeout', '600', timeout=620)
        if self.az('group', 'exists', '--name', self.group, '-o', 'tsv') != 'false':
            raise RuntimeError('The Azure group still exists')

    def down_cache(self):
        namespace = self.state.get('cache_namespace')
        endpoint = self.state.get('cache_endpoint')
        if namespace is None and endpoint is None:
            return  # No managed namespace. Never guess keys from a legacy installation.
        config = dict(line.split('=', 1) for line in (self.directory / 'site.env').read_text().splitlines())
        token = config.get('UPSTASH_REDIS_REST_TOKEN', '')
        if (not isinstance(namespace, str) or not re.fullmatch(self.name + r':[a-f0-9]{32}', namespace)
                or namespace != config.get('BUNNY_CACHE_NAMESPACE')
                or not isinstance(endpoint, str) or not re.fullmatch(r'https://[a-z0-9-]+\.upstash\.io/?', endpoint)
                or endpoint != config.get('UPSTASH_REDIS_REST_URL')
                or not re.fullmatch(r'[A-Za-z0-9_+=/.-]+', token)):
            raise RuntimeError('Cannot verify Bunny cache ownership')
        prefix = 'pagefeather:bunny:' + namespace
        keys = [prefix + ':theme-json', prefix + ':guest'] + [f'{prefix}:guest:{i}' for i in range(32)]
        for operation in ('DEL', 'EXISTS'):
            try:
                _, body = http('POST', endpoint.rstrip('/') + '/pipeline',
                               headers={'Authorization': 'Bearer ' + token},
                               body=[[operation, key] for key in keys])
                replies = json.loads(body)
            except (RuntimeError, OSError, ValueError):
                raise RuntimeError('Redis cleanup request failed') from None
            allowed = (0, 1) if operation == 'DEL' else (0,)
            if (not isinstance(replies, list) or len(replies) != len(keys)
                    or any(not isinstance(row, dict) or 'error' in row or type(row.get('result')) is not int
                           or row['result'] not in allowed for row in replies)):
                raise RuntimeError('Redis cleanup could not be verified')

    def down(self, qstash_token=None, keep_data=False):
        if self.state.get('removed') and (keep_data or not self.state.get('retained_data')):
            print('This run is already marked deleted', flush=True)
            return
        if self.state.get('jobs'):
            if not qstash_token:
                raise Refused('Supply the QStash token to remove the recorded schedules first')
            self.jobs('stop', qstash_token, self.state['jobs']['region'])
        # `--keep-data` keeps site.env. A full removal deletes it below.
        self.scrub_wake_token()
        errors = []
        cleanup = [('Bunny', lambda: self.down_bunny(keep_data))]
        if not keep_data and self.database_owner == 'bunny':
            cleanup.append(('Bunny Database', self.down_sqlite))
        elif not keep_data and self.database_owner == 'azure':
            cleanup.append(('Azure', self.down_azure))
        for label, clean in cleanup:
            try:
                clean()
            except (RuntimeError, OSError, subprocess.TimeoutExpired, ValueError) as error:
                errors.append(f'{label}: {error}')
        if not errors and not keep_data:
            try:
                self.down_cache()
            except (RuntimeError, OSError, ValueError):
                errors.append('Redis cleanup incomplete. Check the recorded site settings and retry')
        if errors:
            raise PartialTeardown('Teardown incomplete. ' + '. '.join(errors))
        for name in (() if keep_data else ('site.env', 'mysql-site.json', 'admin-password', 'wp-password', 'probe-token', 'storage-access.json',
                     'sqlite-token', 'wordpress.sqlite', 'wordpress.sqlite-wal', 'wordpress.sqlite-shm')):
            (self.directory / name).unlink(missing_ok=True)
        self.save(removed=True, retained_data=keep_data)
        print('Site taken offline. Database and media retained.' if keep_data else 'Fixture resources verified deleted', flush=True)
        if self.storage_owner == 'terraform':
            print('Terraform-owned Bunny Storage and asset Pull Zone retained', flush=True)
        if self.database_owner == 'external':
            print('Operator-owned MySQL database and user retained', flush=True)

    def restart_preparation(self, *, fixed_name):
        if self.state.get('install_database_started') or self.state.get('published'):
            raise RuntimeError('Refusing to restart resource preparation after WordPress database writes')
        self.down_bunny()
        if self.database_owner == 'bunny':
            self.down_sqlite()
        elif self.database_owner == 'azure':
            self.down_azure()
        fields = ['script_id', 'script_zone_id', 'script_zone_name', 'system_origin', 'origin', 'cname_target',
                  'shield_zone_id', 'database_id']
        if self.storage_owner == 'fixture':
            fields.extend(['asset_id', 'asset_zone_id', 'media_id'])
        for field in fields:
            self.state.pop(field, None)
        if self.storage_owner == 'fixture' and not fixed_name:
            # Bunny can reserve the old Storage name after confirming deletion.
            self.name = 'pf-edge-' + secrets.token_hex(8)
            self.group = self.name + '-rg'
        self.save(name=self.name)

    def prepare_site(self, args, ranges):
        for name in ('php.wasm', 'site.zip'):
            shutil.copyfile(args.assets / name, self.directory / name)
        build_release(self.directory, definition(self.directory, 'initial', args.public_assets))
        with ThreadPoolExecutor(max_workers=1) as pool:
            sqlite = self.backend == 'sqlite'
            external = self.database_owner == 'external'
            if sqlite:
                database = pool.submit(self.provision_sqlite)
            elif not external:
                database = pool.submit(self.provision_azure, args.azure_ca, str(args.workstation_ip), ranges)
            script, asset, media = self.provision_bunny()
            private_write(self.directory / 'storage-access.json', json.dumps(media))
            for name in ('php.wasm', 'site.zip'):
                self.upload_build_asset(name, asset)
            if args.public_assets:
                self.upload_public(args.public_assets, asset)
            credentials = args.external_mysql if external else database.result()
        token = secrets.token_hex(32)
        private_write(self.directory / 'probe-token', token)
        private_write(self.directory / 'admin-password', secrets.token_urlsafe(30))
        configuration = {
            'PROBE_ORIGIN': self.state.get('origin', script['hostname']), 'PROBE_ASSETS': asset['PullZone']['url'],
            'PROBE_DB': self.backend, 'PROBE_TOKEN': token, 'WORDPRESS_SALT': secrets.token_hex(32),
            'BUNNY_STORAGE_ENDPOINT': media['endpoint'], 'BUNNY_STORAGE_ACCESS_KEY': media['accessKey'],
        }
        if self.state.get('hostname'):
            configuration['BUNNY_CUSTOM_HOSTNAME'] = self.state['hostname']
        configuration.update(getattr(args, 'optimizer', {}))
        configuration.update(getattr(args, 'redis', {}))
        if 'UPSTASH_REDIS_REST_URL' in configuration:
            configuration['BUNNY_CACHE_NAMESPACE'] = self.name + ':' + secrets.token_hex(16)
        if getattr(args, 'guest_cache', False):
            configuration['BUNNY_GUEST_CACHE'] = '1'
        if sqlite:
            configuration.update(credentials)
        else:
            configuration.update(BUNNY_MYSQL_HOST=credentials['host'], BUNNY_MYSQL_PORT=str(credentials['port']),
                                 BUNNY_MYSQL_DATABASE=credentials['database'], BUNNY_MYSQL_USER=credentials['user'])
            if external:
                configuration['BUNNY_MYSQL_PASSWORD_B64'] = base64.b64encode(credentials['password'].encode()).decode()
            else:
                configuration['BUNNY_MYSQL_PASSWORD'] = credentials['password']
            bundle = mysql_ca_payload(args.mysql_ca) if external else base64.b64encode(args.azure_ca.read_bytes()).decode()
            for index, offset in enumerate(range(0, len(bundle), 1800), 1):
                configuration[f'BUNNY_MYSQL_CA_{index}'] = bundle[offset:offset + 1800]
        qstash_token = getattr(args, 'qstash_token', None)
        if qstash_token:
            keys = args.qstash_keys
            configuration.update(QSTASH_CURRENT_SIGNING_KEY=keys['current'], QSTASH_NEXT_SIGNING_KEY=keys['next'],
                                 QSTASH_REGION=args.qstash_region)
            if args.snapshot:
                configuration['BUNNY_JOB_SNAPSHOTS'] = '1'
        if getattr(args, 'resend_token', None):
            configuration.update(BUNNY_RESEND_TOKEN=args.resend_token, MAIL_FROM=args.mail_from)
        smtp_relay = getattr(args, 'smtp_plugin_relay', None)
        if smtp_relay:
            configuration['SMTP_PLUGIN_RELAY'] = smtp_relay
        if getattr(args, 'mail_allowed_to', None):
            configuration['MAIL_ALLOWED_TO'] = args.mail_allowed_to
        if args.public_assets:
            configuration['PROBE_PUBLIC_ASSETS'] = '1'
            (self.directory / 'public-assets').touch()
        if getattr(args, 'public', False):
            configuration['BUNNY_PUBLIC_SITE'] = '1'
        for filename, key in (('php.wasm', 'PHP_WASM_SHA256'), ('site.zip', 'SITE_ZIP_SHA256')):
            configuration[key] = hashlib.sha256((self.directory / filename).read_bytes()).hexdigest()
        envfile = self.directory / 'site.env'
        if any('\r' in value or '\n' in value for value in configuration.values()):
            raise ValueError('An environment value contains a newline')
        private_write(envfile, ''.join(f'{name}={value}\n' for name, value in configuration.items()))
        cache = {}
        if 'BUNNY_CACHE_NAMESPACE' in configuration:
            cache = dict(cache_namespace=configuration['BUNNY_CACHE_NAMESPACE'],
                         cache_endpoint=configuration['UPSTASH_REDIS_REST_URL'])
        self.save(install_prepared=True, **cache, script_id=script['id'], origin=configuration['PROBE_ORIGIN'])

    def prepare_hostname(self):
        hostname = self.state.get('hostname')
        if not hostname:
            return
        _, system = site_origin(self.state)
        zone_id = self.state['script_zone_id']
        script_id = self.state['script_id']
        zone = self.owned_bunny('pullzone', zone_id, self.state['script_zone_name'])
        if not zone or zone.get('EdgeScriptId') != int(script_id):
            raise RuntimeError('Bunny no longer links the recorded Pull Zone and Edge Script')
        if not any(item.get('Value') == hostname for item in zone['Hostnames']):
            self.bunny('scripts', 'domains', 'add', hostname, str(script_id), '--pull-zone', str(zone_id))
        expected = self.state.get('cname_target', urlsplit(system).hostname)
        registered = self.owned_bunny('pullzone', zone_id, self.state['script_zone_name'])
        if not any(item.get('Value') == hostname and item.get('HasCertificate') and item.get('ForceSSL')
                   for item in registered['Hostnames']):
            print(f'Point {hostname} to {expected} with a CNAME, then repeat add with --resume.', flush=True)
            self.bunny('scripts', 'domains', 'ssl', hostname, str(script_id), '--pull-zone', str(zone_id))
        zone = self.owned_bunny('pullzone', zone_id, self.state['script_zone_name'])
        if not any(item.get('Value') == hostname and item.get('HasCertificate') and item.get('ForceSSL')
                   for item in zone['Hostnames']):
            raise RuntimeError('Bunny has not yet verified the custom hostname and forced HTTPS')
        self.save(install_hostname_ready=True)

    def install_database(self, args, configuration, media, origin):
        external = self.database_owner == 'external'
        sqlite = self.backend == 'sqlite'
        envfile = self.directory / 'site.env'
        net = [] if sqlite else [f"--allow-net={configuration['BUNNY_MYSQL_HOST']}:{configuration['BUNNY_MYSQL_PORT']}"]
        credentials = args.external_mysql if external else None
        if external:
            # The schema must still be empty when the fixture installer starts.
            check_external_mysql(credentials, args.mysql_ca)
        restoring = getattr(args, 'restore_bundle', None)
        if restoring:
            with transfer_env(self.directory, configuration, media, origin, self.backend, self.name) as env:
                command(['bash', str(ROOT / 'deploy/import.sh')], 'Restore Bunny site',
                        env={**env, 'BUNDLE': str(restoring.resolve()), 'BUNNY_DEFER_SITE_CHECK': '1',
                             'BUNNY_BUILD_ARCHIVE': str(self.directory / 'site.zip')},
                        timeout=1800, quiet=False)
        else:
            command(['deno', 'run', '--no-prompt', f'--env-file={envfile}', '--allow-env',
                     f'--allow-read={self.directory}', f'--allow-write={self.directory}',
                     *net,
                     str(self.directory / 'prepare-fixture.mjs'), str(self.directory),
                     str(self.directory / 'admin-password'), *([] if args.wordpress_only else ['--woo'])],
                    'Prepare WordPress' if args.wordpress_only else 'Prepare WordPress and WooCommerce', timeout=600)
            if sqlite:
                token_file = self.directory / 'sqlite-token'
                private_write(token_file, configuration['BUNNY_SQL_TOKEN'])
                command([sys.executable, '-I', str(HERE / 'seed.py'), str(self.directory / 'wordpress.sqlite'),
                         origin, configuration['BUNNY_SQL_URL'], '--token-file', str(token_file),
                         *(['--hostname', self.state['hostname']] if self.state.get('hostname') else [])],
                        'Import SQLite fixture')
        self.save(install_database_ready=True)
        if restoring:
            (self.directory / 'admin-password').unlink(missing_ok=True)

    def up(self, args, ranges):
        if not self.state.get('install_prepared'):
            if getattr(args, 'resume', False):
                fixed_name = bool(args.terraform_storage or args.terraform_upstash)
                self.restart_preparation(fixed_name=fixed_name)
            self.prepare_site(args, ranges)
        else:
            # An interrupted install by an older release can hold the token in site.env and on the script.
            self.retire_wake_token()
        if getattr(args, 'prepare_only', False):
            hostname = self.state.get('hostname')
            if hostname:
                print(f"Point {hostname} to {self.state['cname_target']} with a CNAME.", flush=True)
            print('Preparation complete. Repeat add with --resume to install and publish.', flush=True)
            return
        if not self.state.get('install_hostname_ready'):
            self.prepare_hostname()
        origin = self.state['origin']
        envfile = self.directory / 'site.env'
        configuration = dict(line.split('=', 1) for line in envfile.read_text().splitlines())
        token = configuration['PROBE_TOKEN']
        restoring = getattr(args, 'restore_bundle', None)
        qstash_token = getattr(args, 'qstash_token', None)
        if not self.state.get('install_database_ready'):
            if self.state.get('install_database_started') and (restoring or self.backend == 'sqlite'
                    or not (self.directory / 'wp-password').is_file()):
                raise RuntimeError('The database write was interrupted. Inspect its state before installing into a fresh schema.')
            if not self.state.get('install_database_started'):
                self.save(install_database_started=True)
                media = private_json(self.directory / 'storage-access.json', 'Bunny media credential')
                self.install_database(args, configuration, media, origin)
            else:
                # The fixture writes its application password only after installing WordPress and WooCommerce.
                self.save(install_database_ready=True)
        script_id = self.state['script_id']
        secrets_names = ('PROBE_TOKEN', 'WORDPRESS_SALT', 'BUNNY_MYSQL_PASSWORD', 'BUNNY_MYSQL_PASSWORD_B64', 'BUNNY_STORAGE_ACCESS_KEY',
                         'BUNNY_OPTIMIZER_TOKEN', 'BUNNY_OPTIMIZER_STORAGE_KEY', 'BUNNY_SQL_TOKEN', 'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY', 'BUNNY_RESEND_TOKEN',
                         'UPSTASH_REDIS_REST_TOKEN')
        if not self.state.get('published'):
            self.publish_initial(script_id, envfile, configuration, secrets_names, token, restoring, origin)
        if qstash_token and not getattr(args, 'qstash_external_schedules', False):
            self.jobs('start', qstash_token, args.qstash_region, cron=args.cron, snapshot=args.snapshot)
        self.save(install_complete=True)
        print(f'WordPress is ready at {origin}', flush=True)
        if args.font:
            self.smoke_fixture(args, origin)

    def publish_initial(self, script_id, envfile, configuration, secrets_names, token, restoring, origin):
        self.bunny('scripts', 'env', 'push', str(envfile), '--id', str(script_id), '--all',
                   '--secrets', ','.join(name for name in secrets_names if name in configuration))
        self.bunny('scripts', 'deploy', str(self.directory / 'wordpress.mjs'), str(script_id))
        for _ in range(25):
            try:
                status, body = http('GET', origin + '/', headers={'X-Pagefeather-Probe': token},
                                    statuses=(200, 404, 502, 503, 504))
                if status == 200 and (restoring or b'Pagefeather Bunny research' in body):
                    if not restoring or self.check_database()['status'] == 'ready':
                        break
            except (OSError, RuntimeError, TimeoutError):
                pass
            time.sleep(8)
        else:
            raise RuntimeError('WordPress did not become reachable on Bunny Edge')
        self.save(published=True, current_release='initial')

    def smoke_fixture(self, args, origin):
        for path in (() if args.wordpress_only else ('classic', 'store-api')):
            command([sys.executable, '-B', str(HERE / 'woo-smoke.py'), origin,
                 '--fixture', str(self.directory), '--token-file', str(self.directory / 'probe-token'),
                 '--path', path], f'WooCommerce {path} smoke', timeout=600, quiet=False)
        command([sys.executable, '-B', str(HERE / 'media-smoke.py'), origin,
                 '--token-file', str(self.directory / 'probe-token'), '--font', str(args.font),
                 '--password-file', str(self.directory / 'wp-password'),
                 '--storage-access-file', str(self.directory / 'storage-access.json')],
                'WordPress media and fonts smoke', timeout=600, quiet=False)


def build_release(directory, release):
    command(['bash', str(HERE / 'bundle.sh'), str(directory), release], 'Build the Edge and fixture bundles')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='action', required=True)
    for action in ('up', 'down', 'check', 'update', 'rollback', 'backup'):
        entry = actions.add_parser(action)
        entry.add_argument('directory', type=Path, help='Private run directory created by up')
        entry.add_argument('--bunny-key-file', type=Path, required=True)
        entry.add_argument('--qstash-token-file', type=Path)
        if action == 'down':
            entry.add_argument('--keep-data', action='store_true')
        if action == 'update':
            entry.add_argument('--assets', type=Path, required=True)
            entry.add_argument('--public-assets', type=Path)
        if action in ('check', 'backup'):
            entry.add_argument('--alert-url-file', type=Path)
        if action == 'check':
            entry.add_argument('--backup-max-age-hours', type=int)
            entry.add_argument('--azure-firewall-id')
            entry.add_argument('--bunny-network', action='append', default=[])
            entry.add_argument('--verify-admin', action='store_true')
            entry.add_argument('--admin-app-password-file', type=Path)
            entry.add_argument('--admin-user', default='admin')
        if action == 'backup':
            output = entry.add_mutually_exclusive_group(required=True)
            output.add_argument('--out', type=Path)
            output.add_argument('--archive-dir', type=Path)
            entry.add_argument('--quiesce-script', type=Path)
        if action == 'up':
            entry.add_argument('--hostname')
            entry.add_argument('--resume', action='store_true')
            entry.add_argument('--prepare-only', action='store_true')
            backend = entry.add_mutually_exclusive_group()
            backend.add_argument('--sqlite', action='store_true', help='Use a fresh Bunny Database with the SQLite build')
            backend.add_argument('--mysql-config', type=Path, help='Private JSON credentials for an empty operator-owned MySQL schema')
            entry.add_argument('--mysql-ca', type=Path, help='Public PEM CA bundle for --mysql-config')
            entry.add_argument('--subscription', help='Azure subscription UUID')
            entry.add_argument('--terraform-storage', type=Path, help='Applied Bunny Terraform storage root')
            entry.add_argument('--terraform-upstash', type=Path, help='Applied Upstash Terraform root with the same site name')
            entry.add_argument('--assets', type=Path, required=True, help='Directory containing php.wasm and the matching site.zip')
            entry.add_argument('--azure-ca', type=Path, help='Public Azure MySQL CA bundle')
            entry.add_argument('--workstation-ip', type=ipaddress.IPv4Address)
            coverage = entry.add_mutually_exclusive_group()
            coverage.add_argument('--bunny-network', action='append', default=[], help='IPv4 address or CIDR from the Bunny feed (repeatable)')
            coverage.add_argument('--all-bunny-networks', action='store_true', help='Apply every IPv4 address in the Bunny feed')
            entry.add_argument('--wordpress-only', action='store_true', help='Install the WordPress fixture without WooCommerce')
            entry.add_argument('--public-assets', type=Path, help='The runtime/build/public directory for browser conformance')
            entry.add_argument('--public', action='store_true', help='Serve ordinary WordPress requests at the Bunny system hostname')
            entry.add_argument('--guest-cache', action='store_true', help='Cache eligible guest HTML at the Bunny edge')
            entry.add_argument('--restore-bundle', type=Path, help='Restore a transfer archive into the newly created site')
            entry.add_argument('--font', type=Path, help='Run the checkout and media smoke tests with this test WOFF2 file')
            entry.add_argument('--qstash-region', choices=('us-east-1', 'eu-central-1'), default='us-east-1')
            entry.add_argument('--qstash-external-schedules', action='store_true', help='Configure the QStash receiver while an operator manages schedules')
            entry.add_argument('--cron', default='*/2 * * * *')
            entry.add_argument('--snapshot', action='store_true', help='Schedule a daily private SQLite snapshot')
            entry.add_argument('--optimizer-config', type=Path, help='Private JSON credentials for an operator-owned Optimizer staging zone')
            entry.add_argument('--resend-token-file', type=Path)
            entry.add_argument('--mail-from')
            entry.add_argument('--mail-allowed-to')
            entry.add_argument('--smtp-plugin-relay', help='WordPress SMTP relay DNS name and port 465 or 587')
    args = parser.parse_args()
    os.umask(0o077)
    path = args.directory.resolve()
    alert = None
    try:
        if getattr(args, 'alert_url_file', None):
            alert = monitor_url(secret_file(args.alert_url_file), False)
        key = secret_file(args.bunny_key_file)
        args.qstash_token = secret_file(args.qstash_token_file) if args.qstash_token_file else None
        if args.action == 'up':
            external = args.mysql_config is not None
            programs = ('npm', 'deno', 'bash', 'node') + (() if args.sqlite else ('mysql',) if external else ('az', 'mysql'))
            if args.terraform_storage or args.terraform_upstash:
                programs += ('terraform',)
            if args.terraform_storage and not (external or args.sqlite):
                raise Refused('Terraform-backed storage requires --mysql-config or --sqlite')
            missing = [name for name in programs if not shutil.which(name)]
            if missing:
                raise Refused('Missing required programs: ' + ', '.join(missing))
            azure_options = (args.subscription, args.azure_ca, args.workstation_ip, args.bunny_network or args.all_bunny_networks)
            if (args.sqlite or external) and any(azure_options):
                raise Refused('SQLite and operator-owned MySQL accept no Azure provisioning options')
            if external != bool(args.mysql_ca):
                raise Refused('--mysql-config and --mysql-ca must be used together')
            if not args.sqlite and not external and (
                    not all(azure_options) or not SUBSCRIPTION.fullmatch(args.subscription) or args.workstation_ip.is_unspecified):
                raise Refused('Azure MySQL needs a subscription, CA bundle, workstation IP and Bunny firewall coverage')
            if args.snapshot and not (args.sqlite and args.qstash_token):
                raise Refused('Daily snapshots need SQLite and a QStash token')
            if args.qstash_external_schedules and not args.qstash_token:
                raise Refused('External schedules require a QStash token to configure the receiver')
            if args.smtp_plugin_relay and not SMTP_RELAY.fullmatch(args.smtp_plugin_relay):
                raise Refused('--smtp-plugin-relay requires a DNS hostname followed by :465 or :587')
            if args.smtp_plugin_relay and (args.resend_token_file or args.mail_from):
                raise Refused('Choose either a WordPress SMTP relay or Resend for this fixture')
            if bool(args.resend_token_file) != bool(args.mail_from) or (args.mail_from and not args.qstash_token):
                raise Refused('Resend requires a token file, a verified sender and a QStash token')
            if args.mail_allowed_to and not (args.mail_from or args.smtp_plugin_relay):
                raise Refused('--mail-allowed-to requires an SMTP relay or a Resend sender')
            args.resend_token = secret_file(args.resend_token_file) if args.resend_token_file else None
            args.optimizer = optimizer_config(args.optimizer_config) if args.optimizer_config else {}
            for asset in ('php.wasm', 'site.zip'):
                if not (args.assets / asset).is_file():
                    raise Refused(f'Missing {asset} in the asset directory')
            if args.azure_ca:
                mysql_ca_payload(args.azure_ca)
            if args.public_assets:
                if not (args.public_assets / 'wp-includes/js/jquery/jquery.min.js').is_file():
                    raise Refused('Use a generated WordPress public asset directory')
            if args.hostname and (not DNS_NAME.fullmatch(args.hostname) or not args.public
                                  or args.hostname.endswith(('.bunny.run', '.b-cdn.net'))):
                raise Refused('Use a custom DNS hostname with --public')
            if args.resume and not (path / 'run.json').is_file():
                raise Refused('Resume requires the original Bunny run directory')
            if args.public and not args.public_assets:
                raise Refused('A public Bunny site requires --public-assets from its WordPress build')
            if args.guest_cache and not (args.public and args.terraform_upstash):
                raise Refused('Guest caching requires --public and Redis from --terraform-upstash')
            if args.restore_bundle and not args.restore_bundle.is_file():
                raise Refused('Use a readable Pagefeather transfer archive')
            if args.hostname and args.font:
                raise Refused('The disposable media harness uses the Bunny system hostname. Run check --verify-admin on the custom hostname.')
            if args.restore_bundle and args.font:
                raise Refused('The fixture smoke uses a fresh site installation. Run site checks after restoring the archive')
            if args.font and not args.font.read_bytes().startswith(b'wOF2'):
                raise Refused('Use a WOFF2 test font')
            ranges = []
            if external:
                args.external_mysql = external_mysql_config(args.mysql_config, args.mysql_ca)
                if not args.resume:
                    check_external_mysql(args.external_mysql, args.mysql_ca)
            elif not args.sqlite:
                _, feed = http('GET', EDGE_FEED)
                ranges = firewall_ranges(feed.decode(), args.bunny_network)
            state = {}
            name = 'pf-edge-' + secrets.token_hex(8)
            if args.terraform_storage:
                state = terraform_storage(args.terraform_storage)
                name = state.pop('site_name')
                state['storage_owner'] = 'terraform'
            if args.terraform_upstash:
                upstash_name, args.redis = terraform_upstash(args.terraform_upstash)
                if args.terraform_storage and upstash_name != name:
                    raise Refused('Bunny Storage and Upstash Terraform roots must use the same site name')
                name = upstash_name
            intent = install_intent(args)
            if not args.resume:
                if path.exists():
                    raise Refused('Choose a new Bunny run path that does not exist or use --resume with the original ledger')
                if args.sqlite and not args.restore_bundle:
                    # seed.py uses this interpreter to read STRICT tables.
                    import sqlite3
                    if sqlite3.sqlite_version_info < (3, 37, 0):
                        raise Refused("Use Python linked to SQLite 3.37.0 or later for --sqlite (STRICT tables)")
                qstash_preflight(args)
                path.mkdir(mode=0o700)
            with lock_run(path):
                if args.resume:
                    state = private_json(path / 'run.json', 'Bunny ledger')
                    if state.get('install_intent') != intent or state.get('removed'):
                        raise Refused('Resume requires the original install inputs and an active ledger')
                    if (args.terraform_storage or args.terraform_upstash) and state.get('name') != name:
                        raise Refused('The Terraform site name differs from the Bunny ledger. Check the original root before resuming.')
                    if state.get('install_complete'):
                        print(f"WordPress is already installed at {state['origin']}", flush=True)
                        return 0
                    qstash_preflight(args)
                else:
                    state.update(name=name, subscription=args.subscription, hostname=args.hostname,
                                 backend='sqlite' if args.sqlite else 'mysql',
                                 database_owner='bunny' if args.sqlite else 'external' if external else 'azure',
                                 install_intent=intent)
                deployment = Deployment(path, key, state)
                deployment.save()
                deployment.up(args, ranges)
        else:
            with lock_run(path):
                deployment = Deployment(path, key, private_json(path / 'run.json', 'Bunny ledger'))
                if args.action == 'down':
                    deployment.down(args.qstash_token, args.keep_data)
                elif args.action == 'backup':
                    output = args.out
                    if args.archive_dir:
                        archive = args.archive_dir.resolve()
                        if not archive.is_dir() or archive.stat().st_uid != os.getuid() or archive.stat().st_mode & 0o077:
                            raise Refused('Use an existing private backup directory owned by the current user')
                        stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
                        output = archive / f'{deployment.name}-{stamp}-{secrets.token_hex(4)}.tar.gz'
                    deployment.backup(output, args.quiesce_script.resolve(strict=True) if args.quiesce_script else None)
                else:
                    releases = SiteReleases(deployment, build_release)
                    if args.action == 'check':
                        checks = []
                        if args.admin_user != 'admin' and not args.admin_app_password_file:
                            raise Refused('--admin-user requires --admin-app-password-file')
                        if args.verify_admin or args.admin_app_password_file:
                            checks.append(('admin', lambda: deployment.check_admin(args.admin_app_password_file, args.admin_user)))
                        if args.backup_max_age_hours is not None:
                            if not 1 <= args.backup_max_age_hours <= 8760:
                                raise Refused('Backup age must be 1 to 8760 hours')
                            checks.append(('backup', lambda: deployment.check_backup(args.backup_max_age_hours)))
                        if args.azure_firewall_id or args.bunny_network:
                            if deployment.backend != 'mysql' or not args.azure_firewall_id or not args.bunny_network:
                                raise Refused('Azure firewall check needs MySQL, an Azure resource ID and Bunny networks')
                            checks.append(('azureFirewall', lambda: deployment.check_firewall(args.azure_firewall_id, args.bunny_network)))
                        releases.check(args.qstash_token, checks)
                    elif args.action == 'update':
                        releases.update(args.assets, args.public_assets)
                    else:
                        releases.rollback()
    except (Exception, KeyboardInterrupt) as error:  # any stop, so a surprise (KeyError, TypeError) after resources exist still exits 3, never a bare traceback with exit 1 (pagefeather#3307)
        if alert:
            try:
                http('POST', monitor_url(alert, True), body={}, statuses=(200, 201, 202, 204))
            except (OSError, RuntimeError):
                print('The failure ping could not reach the external monitor.', file=sys.stderr)
        print(f'{args.action} stopped: {error}', file=sys.stderr)
        if args.action in ('up', 'down') and (path / 'run.json').is_file():
            print(f'Keep the run ledger at {path}.', file=sys.stderr)
        return failure_code(error, args.action, path)
    if alert:
        try:
            http('POST', alert, body={}, statuses=(200, 201, 202, 204))
        except (OSError, RuntimeError):
            print('The success ping could not reach the external monitor.', file=sys.stderr)
            return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
