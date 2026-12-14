#!/usr/bin/env python3
"""Read a successful KV GET body and print one string field from the site map."""
import json
import sys

field = sys.argv[1] if len(sys.argv) > 1 else "build"
try:
    entry = json.load(sys.stdin)
except ValueError:
    sys.exit("site map entry is not valid JSON")
if not isinstance(entry, dict):
    sys.exit("site map entry is not a JSON object")
value = entry.get(field, "")
if not isinstance(value, str):
    sys.exit("site map entry field is not a string")
print(value)
