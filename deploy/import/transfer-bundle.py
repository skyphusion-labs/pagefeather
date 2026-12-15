#!/usr/bin/env python3
"""Pack a WordPress SQL dump and wp-content archive for Pagefeather import."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import tarfile
import tempfile

MANIFEST = "manifest.json"
PAYLOADS = ("database.sql", "wp-content.tar.gz")
BLOCK_SIZE = 1024 * 1024
MANIFEST_MAX = 8192


def digest(source, target=None):
    checksum = hashlib.sha256()
    size = 0
    for block in iter(lambda: source.read(BLOCK_SIZE), b""):
        checksum.update(block)
        size += len(block)
        if target is not None:
            target.write(block)
    return {"size": size, "sha256": checksum.hexdigest()}


def member(name, size):
    info = tarfile.TarInfo(name)
    info.size = size
    info.mode = 0o600
    return info


def pack(dump, content, output):
    inputs = dict(zip(PAYLOADS, (dump, content)))
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        staged = Path(temp)
        entries = {}
        for name, path in inputs.items():
            if not path.is_file():
                raise ValueError(f"{path} must be a regular file")
            with path.open("rb") as source, (staged / name).open("wb") as target:
                entries[name] = digest(source, target)
            if entries[name]["size"] == 0:
                raise ValueError(f"{path} is empty")
        manifest = json.dumps({"version": 1, "files": entries}, sort_keys=True).encode()
        bundle = staged / "transfer.tar.gz"
        with open(bundle, "xb", opener=private_file) as target, tarfile.open(fileobj=target, mode="w:gz") as archive:
            archive.addfile(member(MANIFEST, len(manifest)), io.BytesIO(manifest))
            for name in PAYLOADS:
                with (staged / name).open("rb") as source:
                    archive.addfile(member(name, entries[name]["size"]), source)
        os.link(bundle, output)


def private_file(path, flags):
    return os.open(path, flags, 0o600)


def file_member(archive, name):
    info = archive.next()
    if info is None or info.name != name or info.type != tarfile.REGTYPE or info.sparse is not None:
        raise ValueError(f"expected a regular {name} bundle member")
    return info


def unpack(bundle, output):
    output.mkdir(mode=0o700)
    try:
        with tarfile.open(bundle, "r|gz") as archive:
            info = file_member(archive, MANIFEST)
            if not 0 < info.size <= MANIFEST_MAX:
                raise ValueError("manifest size is invalid")
            with archive.extractfile(info) as source:
                manifest = json.load(source)
            if not isinstance(manifest, dict) or type(manifest.get("version")) is not int or manifest["version"] != 1:
                raise ValueError("unsupported bundle manifest version")
            entries = manifest.get("files")
            if not isinstance(entries, dict) or entries.keys() != set(PAYLOADS):
                raise ValueError("bundle manifest must list the database and wp-content")
            for name in PAYLOADS:
                info = file_member(archive, name)
                expected = entries[name]
                if not isinstance(expected, dict) or info.size <= 0 or info.size != expected.get("size"):
                    raise ValueError(f"{name} size does not match the manifest")
                with archive.extractfile(info) as source, open(output / name, "xb", opener=private_file) as target:
                    if digest(source, target) != expected:
                        raise ValueError(f"{name} checksum does not match the manifest")
            if archive.next() is not None:
                raise ValueError("unexpected member after wp-content")
    except BaseException:
        shutil.rmtree(output)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("pack")
    create.add_argument("--dump", required=True, type=Path)
    create.add_argument("--content", required=True, type=Path)
    create.add_argument("--out", required=True, type=Path)
    extract = commands.add_parser("unpack")
    extract.add_argument("bundle", type=Path)
    extract.add_argument("destination", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "pack":
            pack(args.dump, args.content, args.out)
        else:
            unpack(args.bundle, args.destination)
    except (OSError, ValueError, tarfile.TarError) as error:
        parser.exit(1, f"transfer bundle: {error}\n")


if __name__ == "__main__":
    main()
