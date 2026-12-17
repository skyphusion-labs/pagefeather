#!/usr/bin/env python3
"""Build a staging seed from the pinned Pagefeather and WooCommerce archives."""

import argparse
import json
from pathlib import Path
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from staging import HERE, read_json, secure_json


def unpack(source, destination):
    with zipfile.ZipFile(source) as archive:
        for entry in archive.infolist():
            path = Path(entry.filename)
            if path.is_absolute() or ".." in path.parts or stat.S_ISLNK(entry.external_attr >> 16):
                raise ValueError("The staging archive contains an unsafe path")
        archive.extractall(destination)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("directory", type=Path)
    p.add_argument("wordpress_archive", type=Path)
    p.add_argument("--woocommerce", type=Path)
    p.add_argument("--mysql", type=Path)
    args = p.parse_args()
    directory = args.directory.resolve()
    spec = read_json(directory / "site.json")
    if (spec["backend"] == "mysql") != bool(args.mysql) or bool(spec["woocommerce"]) != bool(args.woocommerce):
        raise ValueError("The staging specification does not match the seed inputs")
    live = directory / "staging.json"
    if live.exists() and read_json(live).get("domain"):
        raise RuntimeError("This site is already live. Preserve its database and use a release.")
    credentials = directory / "seed-config.json"
    if credentials.exists():
        login = read_json(credentials)
    else:
        login = {"url": f"https://{spec['name']}.{spec['workers_subdomain']}.workers.dev",
                 "password": secrets.token_urlsafe(32)}
        secure_json(credentials, login)
    config = {**login, "woocommerce": bool(args.woocommerce)}
    with tempfile.TemporaryDirectory(prefix="pf-azion-seed-") as scratch:
        root = Path(scratch)
        unpack(args.wordpress_archive, root)
        wordpress = root / "wordpress"
        if args.mysql:
            config["mysql"] = read_json(args.mysql)
            if config["mysql"]["database"] != spec["database"]:
                raise ValueError("The seed credential points to a different database")
            path = wordpress / "wp-config.php"
            supply = path.read_text()
            for key in ("DB_USER", "DB_PASSWORD", "DB_HOST"):
                line = f"define( '{key}', '' );"
                if supply.count(line) != 1:
                    raise RuntimeError("Unexpected MySQL archive configuration")
                supply = supply.replace(line, f"if ( ! defined( '{key}' ) ) {{ {line} }}")
            path.write_text(supply)
        else:
            config["sqlite"] = str(root / "seed.sqlite")
        if args.woocommerce:
            unpack(args.woocommerce, wordpress / "wp-content/plugins")
        native = root / "seed.json"
        secure_json(native, config)
        phases = ("install", "activate", "fixture") if args.woocommerce else ("install",)
        for phase in phases:
            subprocess.run(["php", str(HERE / "seed-staging.php"), str(wordpress), str(native), phase], check=True)
        if not args.mysql:
            seed = Path(config["sqlite"])
            with sqlite3.connect(f"file:{seed}?mode=ro", uri=True) as db:
                if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
                    raise RuntimeError("The native SQLite seed failed integrity verification")
            candidate = directory / (".seed-" + secrets.token_hex(8) + ".sqlite")
            with candidate.open("xb") as output:
                candidate.chmod(0o600)
                output.write(seed.read_bytes())
            candidate.replace(directory / "seed.sqlite")
    print("Verified native staging seed.")


if __name__ == "__main__":
    main()
