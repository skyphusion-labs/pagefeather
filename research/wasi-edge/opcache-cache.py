"""Bind a primed Wasm file cache to the immutable PHP fixture and engine."""

import argparse
import hashlib
import json
from pathlib import Path
import re


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def files(root):
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError(f"Unexpected symbolic link in {root.name}: {path.relative_to(root)}")
        if path.is_file():
            yield path


def tree_digest(root, entries):
    pairs = [(p.relative_to(root).as_posix(), digest(p)) for p in entries]
    return hashlib.sha256(json.dumps(pairs, separators=(",", ":")).encode()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("seal", "verify"))
    parser.add_argument("sdk", type=Path)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("cache", type=Path)
    args = parser.parse_args()
    cached = list(files(args.cache))
    if not cached:
        raise ValueError("No OPcache files were produced")
    system_ids = set()
    for path in cached:
        system_id, *parts = path.relative_to(args.cache).parts
        if (not re.fullmatch(r"[0-9a-f]{32}", system_id) or len(parts) < 2
                or parts[0] != "pf-site" or not path.name.endswith(".bin")):
            raise ValueError(f"Unexpected OPcache file: {path.relative_to(args.cache)}")
        with path.open("rb") as cached_file:
            if cached_file.read(40) != b"OPCACHE\0" + system_id.encode("ascii"):
                raise ValueError(f"Unexpected OPcache header: {path.relative_to(args.cache)}")
        source = args.fixture.joinpath(*parts[1:]).with_suffix("")
        if not source.is_file():
            raise ValueError(f"Missing staged source: {source.relative_to(args.fixture)}")
        system_ids.add(system_id)
    if len(system_ids) != 1:
        raise ValueError("The file cache contains more than one PHP system ID")
    manifest = {
        "php_sdk": digest(args.sdk / "lib" / "libphp.a"),
        "opcache_patch": digest(Path(__file__).resolve().parent / "patches" / "opcache-file-only.patch"),
        "fixture": tree_digest(args.fixture, files(args.fixture)),
        "cache": tree_digest(args.cache, cached),
    }
    metadata = args.cache.with_name(args.cache.name + ".manifest.json")
    if args.action == "seal":
        with metadata.open("x") as output:
            json.dump(manifest, output, indent=2)
            output.write("\n")
    elif json.loads(metadata.read_text()) != manifest:
        raise ValueError("The OPcache files, PHP engine or staged source changed")
    print(f"Checked {len(cached)} OPcache files for the staged fixture")


if __name__ == "__main__":
    main()
