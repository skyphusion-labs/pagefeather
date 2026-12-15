#!/usr/bin/env python3
# preflight fake of serial-flow.py: writes the CSV the job ships.
import sys
out = sys.argv[sys.argv.index("--out") + 1]
open(out, "w").write("round,flow,ms\n1,fake,1\n")
