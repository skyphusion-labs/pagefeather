#!/usr/bin/env python3
"""Deploy the disposable Azure MySQL and Bunny Edge research fixture."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import ipaddress
import json
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, build_opener

from smoke import NoRedirect

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
BUNNY_API = 'https://api.bunny.net'
EDGE_FEED = BUNNY_API + '/system/edgeserverlist/plain'
ARM = 'https://management.azure.com'
MYSQL_API_VERSION = '2025-06-30'
MYSQL_API = f'?api-version={MYSQL_API_VERSION}'
RUN_NAME = re.compile(r'pf-edge-[a-f0-9]{16}')
SUBSCRIPTION = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
CLIENT = build_opener(NoRedirect())


def private_write(path, content):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, prefix='.' + path.name + '-', delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(content)
            handle.flush()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def command(args, label, *, env=None, timeout=300, quiet=True):
    result = subprocess.run(args, env=env, capture_output=quiet, text=True, timeout=timeout, check=False)
    if result.returncode:
        raise RuntimeError(f'{label} exited {result.returncode}')
    return result.stdout.strip() if quiet else ''


def http(method, url, *, headers=None, body=None, statuses=(200,)):
    data = json.dumps(body).encode() if body is not None else None
    request = Request(url, data=data, headers={'Content-Type': 'application/json', **(headers or {})}, method=method)
    try:
        with CLIENT.open(request, timeout=30) as response:
            status, result = response.status, response.read()
    except HTTPError as error:
        status, result = error.code, b''
        error.close()
    if status not in statuses:
        raise RuntimeError(f'{method} {urlsplit(url).hostname} returned HTTP {status}')
    return status, result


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


class Deployment:
    def __init__(self, directory, key, state):
        self.directory = directory
        self.key = key
        self.state = state
        self.name = state['name']
        self.subscription = state['subscription']
        if not RUN_NAME.fullmatch(self.name) or not SUBSCRIPTION.fullmatch(self.subscription):
            raise ValueError('Invalid deployment ledger')
        self.group = self.name + '-rg'

    def save(self, **values):
        self.state.update(values)
        private_write(self.directory / 'run.json', json.dumps(self.state, indent=2) + '\n')

    def az(self, *args, timeout=300):
        return command(['az', *args, '--only-show-errors', '--subscription', self.subscription],
                       'Azure ' + ' '.join(args[:2]), timeout=timeout)

    def bunny(self, *args, output=False):
        cli = self.directory / 'tools/node_modules/.bin/bunny'
        result = command([str(cli), *args, '--output', 'json'], 'Bunny ' + ' '.join(args[:2]),
                         env={**os.environ, 'BUNNYNET_API_KEY': self.key})
        return json.loads(result) if output else None

    def bunny_api(self, method, path, *, body=None, statuses=(200,)):
        status, response = http(method, BUNNY_API + path, headers={'AccessKey': self.key},
                                body=body, statuses=statuses)
        return status, json.loads(response) if response else None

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
        _, zone = self.bunny_api('GET', path)
        for rule in rules:
            existing = [item for item in zone['EdgeRules'] if item['Description'] == rule['Description']]
            if len(existing) > 1:
                raise RuntimeError('Duplicate Pagefeather cache Edge Rule')
            identity = {'Guid': existing[0]['Guid']} if existing else {}
            self.bunny_api('POST', path + '/edgerules/addOrUpdate',
                           body={**rule, **identity, 'Enabled': True, 'TriggerMatchingType': 1},
                           statuses=(200, 201, 204))
        _, zone = self.bunny_api('GET', path)
        if any(zone.get(key) != value for key, value in settings.items()):
            raise RuntimeError('Bunny did not apply the WordPress Pull Zone cache settings')
        for rule in rules:
            saved = next((item for item in zone['EdgeRules'] if item['Description'] == rule['Description']), {})
            triggers = saved.get('Triggers', [])
            if (not saved.get('Enabled') or saved.get('TriggerMatchingType') != 1
                    or any(saved.get(key) != value for key, value in rule.items() if key != 'Triggers')
                    or len(triggers) != len(rule['Triggers'])
                    or any(actual.get(key) != value for actual, expected in zip(triggers, rule['Triggers'])
                           for key, value in expected.items())):
                raise RuntimeError('Bunny did not apply a WordPress cache Edge Rule')

    def provision_bunny(self):
        print(f'Creating Bunny resources for {self.name}', flush=True)
        script = self.bunny('scripts', 'create', self.name, '--type', 'standalone', '--no-link', output=True)
        self.save(script_id=script['id'], origin=script['hostname'])
        asset = self.bunny('storage', 'zones', 'create', self.name + '-assets', '--region', 'NY',
                           '--tier', 'hdd', '--pull-zone', '--no-link', '--force', output=True)
        self.save(asset_id=asset['Id'], asset_zone_id=asset['PullZone']['id'])
        media = self.bunny('storage', 'zones', 'create', self.name + '-media', '--region', 'NY',
                            '--tier', 'hdd', '--no-pull-zone', '--no-link', '--force', output=True)
        self.save(media_id=media['Id'])
        script_zone = self.script_zone(script['id'])
        if script_zone is None:
            raise RuntimeError('Could not locate the Edge Script pull zone')
        self.save(script_zone_id=script_zone['Id'], script_zone_name=script_zone['Name'])
        self.configure_wordpress_cache(script_zone['Id'])
        _, media_info = self.bunny_api('GET', f"/storagezone/{media['Id']}")
        if media_info['Name'] != self.name + '-media' or media_info['PullZones']:
            raise RuntimeError('The media zone must be private')
        media_cfg = {'endpoint': f"https://{media['StorageHostname']}/{media['Name']}/",
                     'accessKey': media_info['Password']}
        return script, asset, media_cfg

    def upload_public(self, directory, asset):
        _, details = self.bunny_api('GET', f"/storagezone/{asset['Id']}")
        if details['Name'] != self.name + '-assets':
            raise RuntimeError('The public assets zone has an unexpected name')
        host = asset['StorageHostname']
        if not re.fullmatch(r"(?:[a-z]+\.)?storage\.bunnycdn\.com", host):
            raise RuntimeError('The public assets zone has an unexpected API host')
        endpoint = f"https://{host}/{details['Name']}/public/"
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

    def remove_bunny(self, kind, identifier, name, *, edge_script_id=None):
        current = self.owned_bunny(kind, identifier, name)
        if current is None:
            return
        if edge_script_id is not None and current.get('EdgeScriptId') != edge_script_id:
            raise RuntimeError('Refusing to delete a pull zone linked to a different Edge Script')
        path = f'/{kind}/{int(identifier)}'
        self.bunny_api('DELETE', path, statuses=(200, 204, 404, 410))
        self.bunny_api('GET', path, statuses=(404, 410))

    def down_bunny(self):
        # Capture the automatically linked pull zone before removing the script.
        script_id = self.state.get('script_id')
        if script_id is None:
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
        for kind, field, suffix in (
            ('pullzone', 'asset_zone_id', '-assets'),
            ('storagezone', 'asset_id', '-assets'),
            ('storagezone', 'media_id', '-media'),
        ):
            name = self.name + suffix
            identifier = self.state.get(field)
            if identifier is None:
                found = self.find(kind, name)
                identifier = found['Id'] if found else None
            if identifier is not None:
                self.remove_bunny(kind, identifier, name)

    def down_azure(self):
        if self.az('group', 'exists', '--name', self.group, '-o', 'tsv') == 'true':
            owner = self.az('group', 'show', '--name', self.group, '--query', 'tags."pagefeather-run"', '-o', 'tsv')
            if owner != self.name:
                raise RuntimeError('Refusing to delete an Azure group with a different ownership tag')
            self.az('group', 'delete', '--name', self.group, '--yes', '--no-wait')
            self.az('group', 'wait', '--name', self.group, '--deleted', '--timeout', '600', timeout=620)
        if self.az('group', 'exists', '--name', self.group, '-o', 'tsv') != 'false':
            raise RuntimeError('The Azure group still exists')
    def down(self):
        if self.state.get('removed'):
            print('This run is already marked deleted', flush=True)
            return
        errors = []
        for label, clean in (('Bunny', self.down_bunny), ('Azure', self.down_azure)):
            try:
                clean()
            except (RuntimeError, OSError, subprocess.TimeoutExpired, ValueError) as error:
                errors.append(f'{label}: {error}')
        if errors:
            raise RuntimeError('Teardown incomplete. ' + '. '.join(errors))
        for name in ('site.env', 'mysql-site.json', 'admin-password', 'wp-password', 'probe-token', 'storage-access.json'):
            (self.directory / name).unlink(missing_ok=True)
        self.save(removed=True)
        print('Bunny and Azure resources verified deleted', flush=True)

    def up(self, args, ranges):
        for name in ('php.wasm', 'site.zip'):
            shutil.copyfile(args.assets / name, self.directory / name)
        command(['bash', str(HERE / 'bundle.sh'), str(self.directory)], 'Build the Edge and fixture bundles')
        with ThreadPoolExecutor(max_workers=1) as pool:
            mysql = pool.submit(self.provision_azure, args.azure_ca, str(args.workstation_ip), ranges)
            script, asset, media = self.provision_bunny()
            private_write(self.directory / 'storage-access.json', json.dumps(media))
            for name in ('php.wasm', 'site.zip'):
                self.bunny('storage', 'files', 'upload', str(self.directory / name), '-z', str(asset['Id']),
                           '--to', '/' + name, '--checksum')
            if args.public_assets:
                self.upload_public(args.public_assets, asset)
            credentials = mysql.result()
        token = secrets.token_hex(32)
        private_write(self.directory / 'probe-token', token)
        private_write(self.directory / 'admin-password', secrets.token_urlsafe(30))
        configuration = {
            'PROBE_ORIGIN': script['hostname'], 'PROBE_ASSETS': asset['PullZone']['url'],
            'PROBE_DB': 'mysql', 'PROBE_TOKEN': token, 'WORDPRESS_SALT': secrets.token_hex(32),
            'BUNNY_STORAGE_ENDPOINT': media['endpoint'], 'BUNNY_STORAGE_ACCESS_KEY': media['accessKey'],
            'BUNNY_MYSQL_HOST': credentials['host'], 'BUNNY_MYSQL_PORT': str(credentials['port']),
            'BUNNY_MYSQL_DATABASE': credentials['database'], 'BUNNY_MYSQL_USER': credentials['user'],
            'BUNNY_MYSQL_PASSWORD': credentials['password'],
        }
        if args.public_assets:
            configuration['PROBE_PUBLIC_ASSETS'] = '1'
        bundle = base64.b64encode(args.azure_ca.read_bytes()).decode()
        for index, offset in enumerate(range(0, len(bundle), 1800), 1):
            configuration[f'BUNNY_MYSQL_CA_{index}'] = bundle[offset:offset + 1800]
        for filename, key in (('php.wasm', 'PHP_WASM_SHA256'), ('site.zip', 'SITE_ZIP_SHA256')):
            configuration[key] = hashlib.sha256((self.directory / filename).read_bytes()).hexdigest()
        envfile = self.directory / 'site.env'
        if any('\r' in value or '\n' in value for value in configuration.values()):
            raise ValueError('An environment value contains a newline')
        private_write(envfile, ''.join(f'{name}={value}\n' for name, value in configuration.items()))
        command(['deno', 'run', '--no-prompt', f'--env-file={envfile}', '--allow-env',
                 f'--allow-read={self.directory}', f'--allow-write={self.directory}',
                 f'--allow-net={credentials["host"]}:{credentials["port"]}',
                 str(self.directory / 'prepare-fixture.mjs'), str(self.directory),
                 str(self.directory / 'admin-password'), *([] if args.wordpress_only else ['--woo'])],
                'Prepare WordPress' if args.wordpress_only else 'Prepare WordPress and WooCommerce', timeout=600)
        self.bunny('scripts', 'env', 'push', str(envfile), '--id', str(script['id']), '--all',
                   '--secrets', 'PROBE_TOKEN,WORDPRESS_SALT,BUNNY_MYSQL_PASSWORD,BUNNY_STORAGE_ACCESS_KEY')
        self.bunny('scripts', 'deploy', str(self.directory / 'wordpress.mjs'), str(script['id']))
        for _ in range(25):
            try:
                status, body = http('GET', script['hostname'] + '/', headers={'X-Pagefeather-Probe': token},
                                    statuses=(200, 404, 502, 503, 504))
                if status == 200 and b'Pagefeather Bunny research' in body:
                    break
            except (OSError, TimeoutError):
                pass
            time.sleep(8)
        else:
            raise RuntimeError('WordPress did not become reachable on Bunny Edge')
        self.save(published=True)
        print(f'WordPress is ready at {script["hostname"]}', flush=True)
        if args.font:
            for path in (() if args.wordpress_only else ('classic', 'store-api')):
                command([sys.executable, '-B', str(HERE / 'woo-smoke.py'), script['hostname'],
                         '--fixture', str(self.directory), '--token-file', str(self.directory / 'probe-token'),
                         '--path', path], f'WooCommerce {path} smoke', timeout=600, quiet=False)
            command([sys.executable, '-B', str(HERE / 'media-smoke.py'), script['hostname'],
                     '--token-file', str(self.directory / 'probe-token'), '--font', str(args.font),
                     '--password-file', str(self.directory / 'wp-password'),
                     '--storage-access-file', str(self.directory / 'storage-access.json')],
                    'WordPress media and fonts smoke', timeout=600, quiet=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='action', required=True)
    for action in ('up', 'down'):
        entry = actions.add_parser(action)
        entry.add_argument('directory', type=Path, help='Private run directory created by up')
        entry.add_argument('--bunny-key-file', type=Path, required=True)
        if action == 'up':
            entry.add_argument('--subscription', required=True, help='Azure subscription UUID')
            entry.add_argument('--assets', type=Path, required=True, help='Directory containing php.wasm and MySQL site.zip')
            entry.add_argument('--azure-ca', type=Path, required=True, help='Public Azure MySQL CA bundle')
            entry.add_argument('--workstation-ip', type=ipaddress.IPv4Address, required=True)
            coverage = entry.add_mutually_exclusive_group(required=True)
            coverage.add_argument('--bunny-network', action='append', default=[], help='IPv4 address or CIDR from the Bunny feed (repeatable)')
            coverage.add_argument('--all-bunny-networks', action='store_true', help='Apply every IPv4 address in the Bunny feed')
            entry.add_argument('--wordpress-only', action='store_true', help='Install the WordPress fixture without WooCommerce')
            entry.add_argument('--public-assets', type=Path, help='The runtime/build/public directory for browser conformance')
            entry.add_argument('--font', type=Path, help='Run the checkout and media smoke tests with this test WOFF2 file')
    args = parser.parse_args()
    os.umask(0o077)
    path = args.directory.resolve()
    try:
        key = args.bunny_key_file.read_text().strip()
        if not key or any(c.isspace() for c in key):
            raise ValueError('The Bunny key file must contain one account API key')
        if args.action == 'up':
            missing = [name for name in ('az', 'npm', 'deno', 'mysql', 'bash') if not shutil.which(name)]
            if missing:
                raise ValueError('Missing required programs: ' + ', '.join(missing))
            if args.workstation_ip.is_unspecified:
                raise ValueError('Use your workstation public IP, not the Azure-wide access rule')
            if not SUBSCRIPTION.fullmatch(args.subscription):
                raise ValueError('Use an Azure subscription UUID')
            for asset in ('php.wasm', 'site.zip'):
                if not (args.assets / asset).is_file():
                    raise ValueError(f'Missing {asset} in the asset directory')
            ca = args.azure_ca.read_bytes()
            if not ca.startswith(b'-----BEGIN CERTIFICATE-----') or len(base64.b64encode(ca)) > 7200:
                raise ValueError('Use a public PEM certificate bundle that fits in the four CA variables')
            if args.public_assets:
                if not (args.public_assets / 'wp-includes/js/jquery/jquery.min.js').is_file():
                    raise ValueError('Use a generated WordPress public asset directory')
            if args.font and not args.font.read_bytes().startswith(b'wOF2'):
                raise ValueError('Use a WOFF2 test font')
            _, feed = http('GET', EDGE_FEED)
            ranges = firewall_ranges(feed.decode(), args.bunny_network)
            path.mkdir(mode=0o700)
            deployment = Deployment(path, key, {'name': 'pf-edge-' + secrets.token_hex(8), 'subscription': args.subscription})
            deployment.save()
            deployment.up(args, ranges)
        else:
            deployment = Deployment(path, key, json.loads((path / 'run.json').read_text()))
            deployment.down()
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired, KeyboardInterrupt) as error:
        print(f'{args.action} stopped: {error}', file=sys.stderr)
        if (path / 'run.json').is_file():
            print(f'Keep the ledger and use down on {path} to remove these resources.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
