#!/usr/bin/env python3
"""Prepare disposable Azure MySQL Terraform config with local state."""

import argparse
from ipaddress import IPv4Address
import json
from pathlib import Path
import secrets
import shutil


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="New private Terraform directory")
    parser.add_argument("--operator-ip", type=IPv4Address, required=True)
    parser.add_argument("--region", default="eastus")
    args = parser.parse_args()

    source = Path(__file__).resolve().parents[2] / "deploy" / "azure-mysql"
    args.directory.mkdir(mode=0o700)
    for file in (*source.glob("*.tf"), source / ".terraform.lock.hcl"):
        shutil.copyfile(file, args.directory / file.name)
    # Use the same module while keeping experiment state off the shared backend.
    (args.directory / "local_override.tf").write_text('terraform {\n  backend "local" {}\n}\n')
    server_name = "pf-wasi-retest-" + secrets.token_hex(6)
    settings = {
        "environment": "sprint",
        "resource_group_name": "rg-" + server_name,
        "server_name": server_name,
        "location": args.region,
        "sku_name": "B_Standard_B1ms",
        "storage_gb": 20,
        "backup_retention_days": 1,
        "delete_lock": False,
        "additional_firewall_ipv4": [str(args.operator_ip)],
    }
    (args.directory / "disposable.auto.tfvars.json").write_text(json.dumps(settings, indent=2) + "\n")
    print(settings["resource_group_name"])


if __name__ == "__main__":
    main()
