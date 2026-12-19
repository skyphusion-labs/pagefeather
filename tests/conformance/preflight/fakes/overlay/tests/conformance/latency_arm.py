#!/usr/bin/env python3
# preflight fake of latency_arm.py: no network, no load. Writes the one file the job ships, in the shape the real arm writes it (six cells).
import sys
out = sys.argv[sys.argv.index("--out") + 1]
with open(out, "w") as f:
    for route in ("browse", "cached", "uncached"):
        for clients in (1, 100):
            f.write("cell %s %d 12 30 400 0 0 0\n" % (route, clients))
