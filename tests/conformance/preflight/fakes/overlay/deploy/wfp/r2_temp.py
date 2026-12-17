#!/usr/bin/env python3
# preflight fake of deploy/wfp/r2_temp.py mint <bucket> <ttl> <out file>: writes the three credential lines, no network.
import sys
if sys.argv[1:2] != ["mint"] or len(sys.argv) < 5:
    sys.exit(2)
open(sys.argv[4], "w").write("R2_KEY_ID=pfpreflight\nR2_SECRET=pfpreflight\nR2_SESSION_TOKEN=pfpreflight\n")
