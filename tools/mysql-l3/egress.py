#!/usr/bin/env python3
"""#4368: the endpoint's firewall list, from the two files deploy/lib/edge_egress.py wrote just now.

egress.py <standard.json> <direct.json> <out folder>
Writes egress-ranges.txt (one line for each firewall rule) and egress-record.json (time, sha256 of that file, number
of ranges and rules) for the run record. The record holds no range.
"""
import datetime
import hashlib
import ipaddress
import json
import os
import sys

# The most source ranges one VPC firewall rule takes.
RULE_LIMIT = 5000


def main(standard, direct, out):
    lists = []
    for path in (standard, direct):
        with open(path) as stream:
            lists.append(json.load(stream)["ipv4"])
    if not all(lists):
        sys.exit("egress.py: a Cloudflare range list is empty")
    nets = [ipaddress.IPv4Network(value) for one in lists for value in one]
    # A range this broad is not from those lists, and it must never reach the rule.
    if any(net.prefixlen < 12 or not net.is_global for net in nets):
        sys.exit("egress.py: a range is too broad or not public")
    text = "".join(",".join(map(str, nets[i:i + RULE_LIMIT])) + "\n" for i in range(0, len(nets), RULE_LIMIT))
    record = {
        "time": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "sha256": hashlib.sha256(text.encode()).hexdigest(),
        "ranges": len(nets),
        "rules": text.count("\n"),
    }
    os.umask(0o077)
    for name, content in (("egress-ranges.txt", text), ("egress-record.json", json.dumps(record) + "\n")):
        with open(os.path.join(out, name), "w") as stream:
            stream.write(content)
    print(f"egress.py: {record['ranges']} Cloudflare IPv4 ranges in {record['rules']} rule(s)", file=sys.stderr)


if __name__ == "__main__":
    main(*sys.argv[1:])
