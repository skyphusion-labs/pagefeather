#!/usr/bin/env python3
# preflight fake of where_probe.py: no network. Appends one probe line in the shape the real probe writes it.
import sys
out = sys.argv[sys.argv.index("--out") + 1]
with open(out, "a") as f:
    f.write("where probe %s - - - -\n" % sys.argv[sys.argv.index("--phase") + 1])
