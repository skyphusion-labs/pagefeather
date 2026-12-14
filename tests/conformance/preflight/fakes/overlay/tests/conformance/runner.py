#!/usr/bin/env python3
# preflight fake of runner.py: prepare writes the run dir, summarize writes a results file.
import argparse, json, os, sys
a = argparse.ArgumentParser()
a.add_argument("cmd")
a.add_argument("--suite"); a.add_argument("--base-url"); a.add_argument("--cache"); a.add_argument("--run-dir")
a.add_argument("--report"); a.add_argument("--out")
x, _ = a.parse_known_args()
if x.cmd == "prepare":
    os.makedirs(x.run_dir, exist_ok=True)
    print("prepare (preflight fake): %s on %s" % (x.suite, x.base_url))
elif x.cmd == "summarize":
    open(x.out, "w").write(json.dumps({"fake": True}))
