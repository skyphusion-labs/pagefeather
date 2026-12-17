#!/usr/bin/env python3
"""Render the disposable Aurora router with current Hyperdrive IPv4 ranges."""

import argparse
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE.parents[1] / "deploy" / "lib"))

from edge_egress import published_prefixes, write_result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    try:
        template = json.loads((HERE / "router.json").read_text())
        ingress = template["Resources"]["IngressGroup"]["Properties"]["SecurityGroupIngress"]
        prefixes = published_prefixes("cloudflare-hyperdrive", (4,))["ipv4"]
        ingress.extend(
            {"IpProtocol": "tcp", "FromPort": 3306, "ToPort": 3306, "CidrIp": prefix}
            for prefix in prefixes
        )
        write_result(args.output, json.dumps(template, indent=2) + "\n")
    except (OSError, ValueError, TypeError, AttributeError, KeyError) as error:
        parser.exit(1, f"Hyperdrive router: {error}\n")


if __name__ == "__main__":
    main()
