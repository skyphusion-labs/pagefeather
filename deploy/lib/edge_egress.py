#!/usr/bin/env python3
"""Read provider-published origin address lists for deployment planning."""

import argparse
import csv
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.request import Request

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

import cf_retry
from http_no_redirect import urlopen_no_redirect

BUNNY_IPV4 = "https://api.bunny.net/system/edgeserverlist/plain"
BUNNY_IPV6 = "https://api.bunny.net/system/edgeserverlist/ipv6/plain"
CLOUDFLARE_IPS = "https://api.cloudflare.com/client/v4/ips"
CLOUDFLARE_LOCAL = "https://api.cloudflare.com/local-ip-ranges.csv"
GCORE_IPS = "https://api.gcore.com/cdn/public-ip-list"
AZION_SHIELD = "https://api.azion.com/v6/workspace/network_lists/origin_shield"
SOURCES = ("bunny-cdn", "cloudflare-hyperdrive", "cloudflare-direct", "gcore-cdn", "azion-origin-shield")
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
LOCAL_RESPONSE_BYTES = 8 * 1024 * 1024
DIRECT_MIN_PREFIX = 17
DIRECT_MAX_ADDRESSES = 262144
AZURE_KEYS = {"bunny-cdn": "bunny_ipv4_cidrs", "cloudflare-direct": "cloudflare_direct_ipv4_cidrs"}
# Cloudflare publishes IPv4 ranges broader than /24. Bunny's IPv4 feed lists individual addresses.
MIN_PREFIX_LENGTH = {4: 12, 6: 24}
BUNNY_IPV4_MIN_PREFIX = 24


def bounded_read(response, url):
    limit = LOCAL_RESPONSE_BYTES if url == CLOUDFLARE_LOCAL else MAX_RESPONSE_BYTES
    data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError("The address feed exceeded the response size limit")
    return data


def cloudflare_open(request, **kwargs):
    # cf_retry buffers each attempt. Limit the very first read, including error bodies.
    url = request.full_url
    try:
        with urlopen_no_redirect(request, **kwargs) as reply:
            data = bounded_read(reply, url)
            size = reply.headers.get("Content-Length")
            if size is not None and int(size) != len(data):
                raise ValueError("Incomplete Cloudflare feed")
            return cf_retry.Response(reply.status, reply.headers, data, url)
    except HTTPError as error:
        with error:
            data = bounded_read(error, url)
        raise HTTPError(url, error.code, error.msg, error.headers, io.BytesIO(data)) from None


def download(url, token=None):
    headers = {"Accept": "application/json, text/plain"}
    if url in (CLOUDFLARE_IPS, CLOUDFLARE_LOCAL):
        headers["User-Agent"] = "Pagefeather/edge-egress (+https://github.com/skyphusion-labs/pagefeather)"
        if url == CLOUDFLARE_LOCAL:
            headers["Accept"] = "text/csv, text/plain, application/octet-stream"
        response = cf_retry.urlopen(Request(url, headers=headers), timeout=20, opener=cloudflare_open)
    else:
        if token is not None:
            headers["Authorization"] = "Token " + token
        response = urlopen_no_redirect(Request(url, headers=headers), timeout=20)
    with response as reply:
        return bounded_read(reply, url).decode("utf-8")


def read_token(path):
    if path is None:
        raise ValueError("Azion Origin Shield requires --azion-token-file")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Use a private Azion token file owned by the current user")
        token = stream.read(8192).strip()
    if not re.fullmatch(r"[A-Za-z0-9_.~+/-]+={0,2}", token):
        raise ValueError("The Azion token file must contain one token")
    return token


def networks(values, version, *, minimum_prefix=None):
    if not isinstance(values, list) or not values:
        raise ValueError(f"The provider returned an empty or invalid IPv{version} feed")
    minimum = MIN_PREFIX_LENGTH[version] if minimum_prefix is None else minimum_prefix
    result = []
    for value in values:
        if not isinstance(value, str):
            raise ValueError("Address feed entries must be strings")
        network = ipaddress.ip_network(value)
        if network.version != version:
            raise ValueError(f"The provider returned an unexpected address family for IPv{version}")
        if network.prefixlen < minimum:
            raise ValueError(f"The provider returned an IPv{version} prefix that is too broad. Use /{minimum} or narrower")
        if not network.is_global or network.network_address.is_multicast or network.broadcast_address.is_multicast:
            raise ValueError(f"The provider returned a nonpublic IPv{version} prefix")
        result.append(network)
    collapsed = list(ipaddress.collapse_addresses(result))
    if any(network.prefixlen < minimum for network in collapsed):
        raise ValueError(
            f"Combining IPv{version} entries would produce a prefix that is too broad. Use /{minimum} or narrower"
        )
    return [str(network) for network in collapsed]


def azion_items(token, read_feed):
    try:
        payload = json.loads(read_feed(AZION_SHIELD, token))
    except HTTPError as error:
        if error.code != 403:
            raise
        with error:
            result = json.loads(error.read(MAX_RESPONSE_BYTES))
        if any(str(item.get("code")) == "10069" for item in result.get("errors", [])):
            raise ValueError("The Azion account requires an Origin Shield subscription") from None
        raise
    items = payload["data"]["ip_addresses"]
    if not isinstance(items, list) or not all(isinstance(item, str) for item in items):
        raise ValueError("Azion returned invalid prefix entries")
    return {4: [item for item in items if ":" not in item], 6: [item for item in items if ":" in item]}


def direct_ipv4(text, published):
    """Return only supplemental IPv4 rules. Azure already admits the published ranges."""
    base = [ipaddress.IPv4Network(value) for value in networks(published, 4)]
    if any(net.prefixlen > 24 for net in base):
        raise ValueError("Published ranges do not align with direct /24 rules")
    blocks = set()
    try:
        for row in csv.reader(io.StringIO(text), strict=True):
            # Cloudflare's headerless geofeed: prefix, country, region, city, postal code.
            if (len(row) != 5 or not re.fullmatch(r"[a-fA-F0-9.:]+/[0-9]{1,3}", row[0])
                    or not re.fullmatch(r"(?:[A-Z]{2})?", row[1])):
                raise ValueError("Invalid Cloudflare local address row")
            net = ipaddress.ip_network(row[0])
            if net.version == 6:
                if net.prefixlen < MIN_PREFIX_LENGTH[6] or not net.is_global or net.network_address.is_multicast:
                    raise ValueError("Invalid Cloudflare local IPv6 prefix")
                continue
            if net.prefixlen < DIRECT_MIN_PREFIX or not net.is_global or net.network_address.is_multicast:
                raise ValueError("Invalid Cloudflare local IPv4 prefix")
            blocks.add(net.supernet(new_prefix=24) if net.prefixlen > 24 else net)
    except csv.Error as error:
        raise ValueError("Malformed Cloudflare local address CSV") from error
    # Subtract whole published blocks, including any contained in a larger local block.
    extra = list(ipaddress.collapse_addresses(blocks))
    for existing in base:
        remainder = []
        for net in extra:
            if net.subnet_of(existing):
                continue
            if existing.subnet_of(net):
                remainder.extend(net.address_exclude(existing))
            else:
                remainder.append(net)
        extra = remainder
    if sum(net.num_addresses for net in extra) > DIRECT_MAX_ADDRESSES:
        raise ValueError("Cloudflare direct address budget exceeded")
    return networks([str(net) for net in extra], 4, minimum_prefix=DIRECT_MIN_PREFIX)


def published_prefixes(source, versions=(4, 6), *, token=None, read_feed=download):
    if source == "bunny-cdn":
        feeds = {4: BUNNY_IPV4, 6: BUNNY_IPV6}
        values = {version: read_feed(feeds[version]).split() for version in versions}
    elif source in ("cloudflare-hyperdrive", "cloudflare-direct"):
        payload = json.loads(read_feed(CLOUDFLARE_IPS))
        if payload["success"] is not True:
            raise ValueError("Cloudflare did not return its IPv4 and IPv6 lists")
        if source == "cloudflare-direct":
            if 4 not in versions:
                raise ValueError("Cloudflare direct needs IPv4")
            return {"ipv4": direct_ipv4(read_feed(CLOUDFLARE_LOCAL), payload["result"]["ipv4_cidrs"])}
        values = {4: payload["result"]["ipv4_cidrs"], 6: payload["result"]["ipv6_cidrs"]}
    elif source == "gcore-cdn":
        data = json.loads(read_feed(GCORE_IPS))
        values = {4: data["addresses"], 6: data["addresses_v6"]}
    else:
        if source != "azion-origin-shield" or not token:
            raise ValueError("Choose a documented source and supply the required credentials")
        values = azion_items(token, read_feed)
    return {
        f"ipv{version}": networks(
            values[version], version,
            minimum_prefix=BUNNY_IPV4_MIN_PREFIX if source == "bunny-cdn" and version == 4 else None,
        )
        for version in versions
    }


def write_result(path, content):
    if path is None:
        print(content, end="")
        return
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(content)
            output.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", choices=SOURCES)
    parser.add_argument("--family", choices=("ipv4", "ipv6", "both"), default="both")
    parser.add_argument("--format", choices=("json", "azure-mysql-tfvars"), default="json")
    parser.add_argument("--azion-token-file", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.format == "azure-mysql-tfvars" and (args.source not in AZURE_KEYS or args.family == "ipv6"):
        parser.error("Azure MySQL tfvars require the Bunny CDN or Cloudflare direct IPv4 feed")
    try:
        token = read_token(args.azion_token_file) if args.source == "azion-origin-shield" else None
        if args.format == "azure-mysql-tfvars":
            result = {AZURE_KEYS[args.source]: published_prefixes(args.source, (4,))["ipv4"]}
        else:
            versions = (4, 6) if args.family == "both" else (int(args.family[-1]),)
            result = {"source": args.source, **published_prefixes(args.source, versions, token=token)}
        write_result(args.output, json.dumps(result, indent=2) + "\n")
    except (URLError, OSError, ValueError, TypeError, AttributeError, KeyError) as error:
        parser.exit(1, f"{args.source}: {error}\n")


if __name__ == "__main__":
    main()
