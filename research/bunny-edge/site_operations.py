"""Health checks and archive records for the external Bunny operator host."""

import ipaddress
import re
from pathlib import Path
import time
from urllib.parse import urlsplit

AZURE_SERVER_ID = re.compile(
    r'/subscriptions/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/resourceGroups/([A-Za-z0-9_.()-]{1,90})'
    r'/providers/Microsoft\.DBforMySQL/flexibleServers/([a-z0-9-]{3,63})', re.IGNORECASE)


def azure_server(resource, mysql_host):
    match = AZURE_SERVER_ID.fullmatch(resource)
    if not match or mysql_host.lower() != match[3].lower() + '.mysql.database.azure.com':
        raise ValueError('Azure resource ID must identify the MySQL server configured for this site')
    return match.groups()


def firewall_drift(feed, networks, rules, cloudflare_feed=''):
    published = {ipaddress.IPv4Address(value) for value in feed.split()}
    if not published or ipaddress.IPv4Address(0) in published:
        raise ValueError('Invalid published Bunny IPv4 feed')
    prefixes = [ipaddress.IPv4Network(value) for value in networks]
    expected = sorted({int(ip) for ip in published if any(ip in prefix for prefix in prefixes)})
    empty = [str(prefix) for prefix in prefixes if not any(ip in prefix for ip in published)]
    cloudflare = [ipaddress.IPv4Network(value) for value in cloudflare_feed.split()]
    cloudflare_rules = {
        (int(network.network_address), int(network.broadcast_address), 'cf-' + str(network).replace('.', '_').replace('/', '-'))
        for network in cloudflare
    }
    active = []
    wildcard = []
    for rule in rules:
        first, last = (int(ipaddress.IPv4Address(rule[key])) for key in ('startIpAddress', 'endIpAddress'))
        identity = (first, last, rule['name'])
        if first == 0 or last < first or (last - first + 1 > 2**16 and identity not in cloudflare_rules):
            wildcard.append(rule['name'])
        if rule['name'].startswith('bunny-'):
            active.append((first, last, rule['name']))
    missing = [str(ipaddress.IPv4Address(ip)) for ip in expected
               if not any(first <= ip <= last for first, last, _ in active)]
    extra = [name for first, last, name in active
             if sum(first <= ip <= last for ip in expected) != last - first + 1]
    return {'expectedAddresses': len(expected), 'missingAddresses': missing,
            'unexpectedRules': sorted(extra), 'unlistedNetworks': empty, 'wildcardRules': sorted(wildcard)}


def check_archive(record, max_age_hours, now=None):
    now = time.time() if now is None else now
    age = int(now - record['verifiedAt'])
    if age < 0 or age > max_age_hours * 3600:
        raise RuntimeError('The last verified backup is outside the allowed age')
    archive = Path(record['archive'])
    if not archive.is_file():
        raise RuntimeError('The last verified backup archive is missing')
    info = archive.stat()
    if info.st_size != record['bytes'] or info.st_mtime_ns != record['modifiedAtNs']:
        raise RuntimeError('The last verified backup changed after verification')
    return {'ageSeconds': age, 'verifiedAt': record['verifiedAt'], 'bytes': info.st_size}


def monitor_url(value, failed):
    url = urlsplit(value)
    if (url.scheme != 'https' or not url.hostname or url.username or url.password or url.query or url.fragment
            or not url.path or not re.fullmatch(r'/[A-Za-z0-9_./~-]+', url.path)):
        raise ValueError('Use a private HTTPS monitor ping URL without a query or fragment')
    return value.rstrip('/') + ('/fail' if failed else '')
