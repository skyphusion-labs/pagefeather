"""Compress the pinned PHPX builtin database without changing its magic rules."""

import argparse
import hashlib
from pathlib import Path
import struct
import zlib


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("object_file", type=Path)
    parser.add_argument("output_header", type=Path)
    args = parser.parse_args()
    data = args.object_file.read_bytes()
    marker = struct.pack("<II", 0xF11E041C, 19)
    if data.count(marker) != 1:
        raise ValueError("The builtin magic database header is missing or ambiguous")
    start = data.index(marker)
    database = data[start:start + 10_355_712]
    if hashlib.sha256(database).hexdigest() != "d9545ebe36da3ad435a915022374bd8f0715050e526680ccdc1dfb4b96badb9f":
        raise ValueError("The builtin magic database does not match the PHPX 8.5.9 WASI SDK")
    compressed = zlib.compress(database, 9)
    with args.output_header.open("w") as output:
        output.write("#include <zlib.h>\n")
        output.write(f"#define PF_MAGIC_DATABASE_BYTES {len(database)}\n")
        output.write("static void *pf_magic_database;\n")
        output.write("static const unsigned char pf_magic_compressed[] = {\n")
        for start in range(0, len(compressed), 16):
            row = ", ".join(f"0x{byte:02x}" for byte in compressed[start:start + 16])
            output.write(f"    {row},\n")
        output.write("};\n")


if __name__ == "__main__":
    main()
