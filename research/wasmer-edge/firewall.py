"""Collect individual observed addresses for a reviewed Azure firewall plan."""

from ipaddress import IPv4Address
import json
import sys

from wasmer import app_request

INPUT = 'additional_firewall_ipv4'


def public_ipv4(value):
    if not isinstance(value, str):
        raise ValueError('An observed or existing address is not a public IPv4 address')
    try:
        address = IPv4Address(value)
    except ValueError:
        raise ValueError('An observed or existing address is not a public IPv4 address') from None
    if not address.is_global or address.is_multicast or address.is_reserved:
        raise ValueError('An observed or existing address is not a public IPv4 address')
    return address


def plan(provider, app, origin, credentials, args):
    addresses = set()
    if args.existing is not None:
        existing = json.loads(args.existing.read_text())
        if not isinstance(existing, dict) or not isinstance(existing.get(INPUT), list):
            raise ValueError(f'Use a Terraform JSON fragment with an {INPUT} list')
        addresses.update(public_ipv4(value) for value in existing[INPUT])

    targets = {'primary': origin}
    if args.version:
        versions = provider.versions(app)
        for identifier in args.version:
            version = versions.get(identifier)
            if not version:
                raise ValueError('Wasmer did not list that version under this app')
            targets[identifier] = version['url']

    token = credentials['PF_PROBE_TOKEN']
    for label, url in targets.items():
        samples = set()
        for _ in range(args.samples):
            status, body = app_request(url, token, 'egress', timeout=12)
            if status != 200 or not isinstance(body, dict):
                raise RuntimeError(f'Could not sample HTTPS egress for {label} (HTTP {status})')
            samples.add(public_ipv4(body.get('ip')))
        try:
            status, body = app_request(url, token, 'database', timeout=12)
        except (OSError, ValueError):
            status, body = None, {}
        if status == 502 and isinstance(body, dict) and body.get('error') == 'mysqli_sql_exception' and body.get('client_ip'):
            source = public_ipv4(body['client_ip'])
            print(f'{label}: Azure reported denied client IPv4 {source}', file=sys.stderr)
            addresses.add(source)
        print(f'{label}: observed HTTPS egress {", ".join(map(str, sorted(samples)))}', file=sys.stderr)
        addresses.update(samples)

    return {INPUT: [str(address) for address in sorted(addresses)]}
