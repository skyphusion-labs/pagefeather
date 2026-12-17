#!/usr/bin/env python3
"""Store WooCommerce PHP entries uncompressed and verify the repacked archive."""

import argparse
from copy import copy
import hashlib
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile

WOO_HASH = "5317434cb381b5fdc7c1dd6ee258324f08c390976aaf8d1199f2a0e9a3ab8586"


def repack(original, output):
    stored = set(Path(__file__).with_name("woo-stored-php.txt").read_text().splitlines())
    with original.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != WOO_HASH:
            raise ValueError("Use the pinned WooCommerce 11.2.1 archive")
        stream.seek(0)
        with ZipFile(stream) as source, output.open("x+b") as target:
            try:
                if not stored <= set(source.namelist()) or any(not name.endswith(".php") for name in stored):
                    raise ValueError("The measured PHP entry list does not match the pinned archive")
                with ZipFile(target, "w") as repacked:
                    for entry in source.infolist():
                        compression = ZIP_STORED if entry.filename in stored else entry.compress_type
                        repacked.writestr(copy(entry), source.read(entry), compress_type=compression)
                with ZipFile(target) as repacked:
                    if source.namelist() != repacked.namelist():
                        raise ValueError("The repacked archive has different entries")
                    count = 0
                    for name in source.namelist():
                        if source.read(name) != repacked.read(name):
                            raise ValueError(f"The repacked entry differs: {name}")
                        expected = ZIP_STORED if name in stored else source.getinfo(name).compress_type
                        if repacked.getinfo(name).compress_type != expected:
                            raise ValueError(f"The compression mode differs: {name}")
                        if name.endswith(".php") and expected == ZIP_STORED:
                            count += 1
            except BaseException:
                output.unlink()
                raise
    print(f"Verified archive contents. Stored {count} PHP entries without compression.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("original", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    repack(args.original, args.output)
