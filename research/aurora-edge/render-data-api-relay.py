#!/usr/bin/env python3
"""Render the disposable FastEdge relay with its bundled Lambda handler."""

import argparse
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE.parents[1] / "deploy" / "lib"))

from edge_egress import write_result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    try:
        template = json.loads((HERE / "fastedge-data-api.json").read_text())
        bundle = args.bundle.read_text(encoding="utf-8")
        if not bundle.strip():
            raise ValueError("Supply a nonempty CommonJS handler bundle")
        template["Resources"]["ProbeFunction"]["Properties"]["Code"]["ZipFile"] = bundle
        body = json.dumps(template, separators=(",", ":")) + "\n"
        if len(body.encode("utf-8")) > 51_200:
            raise ValueError("The rendered template exceeds the CloudFormation inline size limit")
        write_result(args.output, body)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Data API relay: {error}\n")


if __name__ == "__main__":
    main()
