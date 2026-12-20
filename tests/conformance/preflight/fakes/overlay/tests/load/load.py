#!/usr/bin/env python3
# preflight fake of tests/load/load.py (pagefeather#3555): no network, no load. It models the two things the job asks of it:
# a run with SETUP=1 makes the products (a marker file), and products() lists them (none before the marker). A run with
# SETUP=0 and no product ends the way the real tool does, so a job that skips the prep goes red in the dry run.
import os, sys

MARK = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".fake-products")


def products():
    return [{"permalink": "/product/load-mug/", "label": "product"}] if os.path.exists(MARK) else []


if __name__ == "__main__":
    if os.environ.get("SETUP", "1") != "0":
        open(MARK, "w").write("5\n")
    if not products():
        sys.exit("no purchasable products without a stock limit (SETUP=1, the default, makes 5)")
