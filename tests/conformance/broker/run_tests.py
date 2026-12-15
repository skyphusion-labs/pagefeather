#!/usr/bin/env python3
"""The one entry point for the broker's offline unit suite (CI and precheck). Run: python3 -I tests/conformance/broker/run_tests.py
-I keeps the caller's cwd and PYTHONPATH out of sys.path, so this file puts the two directories it needs there itself.
Prints the test count, and exits 1 on a failure, an error, a skipped test (a skip is a check that cannot go red) or a count below MIN_TESTS (a suite that quietly lost its files)."""
import os, sys, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "tests"))
MIN_TESTS = 245   # a floor that a lost test file trips (252 ran on 2026-12-14, after the ernst #2559 fixes); raise it when the suite grows

if __name__ == "__main__":
    suite = unittest.defaultTestLoader.discover(os.path.join(HERE, "tests"), pattern="test_*.py", top_level_dir=os.path.join(HERE, "tests"))
    res = unittest.TextTestRunner(verbosity=1).run(suite)
    n = res.testsRun
    print("BROKER TESTS: ran %d, failures %d, errors %d, skipped %d" % (n, len(res.failures), len(res.errors), len(res.skipped)))
    if not res.wasSuccessful() or res.skipped or n < MIN_TESTS:
        print("BROKER TESTS FAILED (or fewer than %d tests ran, or a test was skipped)" % MIN_TESTS)
        sys.exit(1)
    print("BROKER TESTS OK")
