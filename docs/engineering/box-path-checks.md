# Check a box CI path change (#2839)

Run `python3 -I tests/ci/cibox_run_test.py`. At d6083803 the list has
47 entries. The test now pins 21 required paths, including the latency
and failure row readers and the sample store environment. It removes
each required path in turn and checks the diagnostic. Every listed
path must exist in the checkout. Only directories have a final slash.

In `tools/box/tests/box-test.py`, the mutation summary shows the reason
from `verdict_of`. A timeout is TIMEOUT even with a failure line.
Exit zero is GREEN. A nonzero exit counts as RED only with a named
failure or a traceback after a passing check. An early crash or a
silent failure is NOREASON. Only RED counts toward the required total.
An unknown or ambiguous route runs the full suite. See #2675 for
environment settings and subsystem scope.
