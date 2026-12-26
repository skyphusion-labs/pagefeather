#!/usr/bin/env python3
"""Read the live cf-direct firewall rules back after an apply, and compare them with the plan and the range list (#4717).

  terraform output -json firewall_direct_rules > planned.json
  python3 -I firewall_check.py --subscription <id> --resource-group <rg> --server <name> --planned planned.json \
      --feed direct.tfvars.json

Exit 0: the server holds exactly the planned rules, and they admit exactly the addresses of the range list.
Exit 1: they differ. A rule that is left over is a failure. Exit 2: could not measure.
"""

import argparse
from ipaddress import IPv4Address, IPv4Network
import json
from pathlib import Path
import re
import subprocess
import sys

PREFIX = "cf-direct-"
QUAD = r"[0-9]{1,3}(?:_[0-9]{1,3}){3}"
NAME = re.compile(rf"cf-direct-{QUAD}(?:-[0-9]{{2}}|-to-{QUAD})")


def merged(spans):
    """The address set as sorted, separate intervals. Its own code: it shares nothing with join.tf."""
    out = []
    for first, last in sorted(spans):
        if out and first <= out[-1][1] + 1:
            out[-1][1] = max(out[-1][1], last)
        else:
            out.append([first, last])
    return out


def span(start, end):
    first, last = int(IPv4Address(start)), int(IPv4Address(end))
    if first > last:
        raise ValueError("a rule ends before it starts")
    return first, last


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    for name in ("subscription", "resource-group", "server", "planned", "feed"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    try:
        planned = {name: span(r["start"], r["end"]) for name, r in json.loads(Path(args.planned).read_text()).items()}
        blocks = [IPv4Network(c) for c in json.loads(Path(args.feed).read_text())["cloudflare_direct_ipv4_cidrs"]]
        if not planned or not blocks:
            raise ValueError("the planned rules and the range list must not be empty")
        done = subprocess.run(
            ["az", "mysql", "flexible-server", "firewall-rule", "list", "--subscription", args.subscription,
             "--resource-group", args.resource_group, "--name", args.server, "--output", "json"],
            capture_output=True, text=True, timeout=300)
        if done.returncode != 0:
            raise ValueError(f"az ended with status {done.returncode}")
        rows = json.loads(done.stdout)
        if not isinstance(rows, list):
            raise ValueError("az did not print a list")
        live = {r["name"]: span(r["startIpAddress"], r["endIpAddress"]) for r in rows if r["name"].startswith(PREFIX)}
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.TimeoutExpired) as error:
        print(f"firewall_check: could not measure: {type(error).__name__}: {error}")
        return 2
    problems = [f"left over on the server: {n}" for n in sorted(set(live) - set(planned))]
    problems += [f"not on the server: {n}" for n in sorted(set(planned) - set(live))]
    problems += [f"another range than planned: {n}" for n in sorted(set(live) & set(planned)) if live[n] != planned[n]]
    problems += [f"not a rule name of this module: {n!r}" for n in sorted(live) if not NAME.fullmatch(n)]
    feed = merged((int(b[0]), int(b[-1])) for b in blocks)
    for label, rules in (("planned", planned), ("live", live)):
        if merged(rules.values()) != feed:
            problems.append(f"the admitted addresses differ: the {label} rules and the range list")
    for problem in problems:
        print("firewall_check: " + problem)
    if problems:
        return 1
    print(f"firewall_check: ok, {len(live)} rule(s) on the server, as planned, and the same addresses as the range list")
    return 0


if __name__ == "__main__":
    sys.exit(main())
