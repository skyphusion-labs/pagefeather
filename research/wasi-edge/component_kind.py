"""Label a finished WASI component for the FastEdge deployment operator."""

from pathlib import Path
import re
import sys


def section(kind, build):
    if kind not in ("normal", "rehearsal", "assets") or not re.fullmatch(r"[0-9a-f]{12}", build):
        raise ValueError("Invalid component kind or build ID")
    # A final WebAssembly custom section. Both lengths fit in a single LEB128 byte.
    name = b"pagefeather.fastedge.v1"
    payload = bytes([len(name)]) + name + f"{kind}:{build}".encode("ascii")
    return bytes([0, len(payload)]) + payload


if __name__ == "__main__":
    path, kind, build = sys.argv[1:]
    with Path(path).open("ab") as stream:
        stream.write(section(kind, build))
