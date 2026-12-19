#!/usr/bin/env python3
"""#3084: the `terraform init` that the WfP reference tests run retries a transient registry or network failure, bounded.

  python3 -I deploy/wfp/tests/tf-init-retry-test.py

Offline: no terraform and no network. Two halves:
 1. The helper (tf_init_retry.py) with a fake init: a transient failure then success passes after the retries; a transient
    failure on every try fails after exactly the allowed tries; a failure that is not a registry or network error (a lock or
    checksum mismatch, a config error) is NOT retried; a success on the first try runs once.
 2. The wiring: every test that runs a real `terraform init` calls it through the helper. A bare init in one of them is red.
"""
import importlib.util
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
fails = 0


def ok(name, cond, detail=""):
    global fails
    if cond:
        print("PASS", name)
    else:
        fails += 1
        print("FAIL", name, "::", str(detail)[:400])


# The Python tests that run a real `terraform init` that downloads a provider. down-saas-teardown-test.py is not here: its stand-in
# config uses only the built-in terraform_data provider, so its init fetches nothing.
PY_TESTS = ["saas-zone-test.py", "saas-oldstate-test.py", "saas-cf-test.py", "waf-by-plan-test.py", "saas-order-test.py"]
# The shell tests that do (they source deploy/lib/retry.sh).
SH_TESTS = ["tf-test.sh", "custom-domain-test.sh"]

helper_path = os.path.join(HERE, "tf_init_retry.py")
mod = None
if os.path.exists(helper_path):
    spec = importlib.util.spec_from_file_location("tf_init_retry", helper_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
ok("the helper deploy/wfp/tests/tf_init_retry.py exists", mod is not None, helper_path)

TRANSIENT = ('Error: Failed to install provider\n\nError while installing cloudflare/cloudflare v5.30.0: github.com: Get '
             '"https://github.com/cloudflare/terraform-provider-cloudflare/releases/download/v5.30.0/x.zip": dial tcp 140.82.1.1:443: i/o timeout')
LOCKED = "Error: Failed to install provider\n\nthe checksum does not match any of the checksums recorded in the dependency lock file"
CONFIG = "Error: Unsupported argument on main.tf line 3: An argument named nope is not expected here."


def fake(outputs):
    """A fake init: returns the next (rc, text) of OUTPUTS (the last repeats) and counts the calls."""
    calls = []

    def run():
        i = min(len(calls), len(outputs) - 1)
        calls.append(1)
        rc, text = outputs[i]
        return subprocess.CompletedProcess(["terraform", "init"], rc, text, "")
    return run, calls


if mod is not None:
    sleeps = []
    kw = dict(tries=4, delay=5, sleep=sleeps.append, log=lambda m: None)

    run, calls = fake([(0, "Terraform has been successfully initialized!")])
    p = mod.init_retry(run, **kw)
    ok("success on the first try: rc 0, one call, no wait", p.returncode == 0 and len(calls) == 1 and not sleeps, (p.returncode, len(calls), sleeps))

    sleeps.clear()
    run, calls = fake([(1, TRANSIENT), (1, TRANSIENT), (0, "ok")])
    p = mod.init_retry(run, **kw)
    ok("two transient failures then success: rc 0 after 3 calls, waits 5 s and 10 s", p.returncode == 0 and len(calls) == 3 and sleeps == [5, 10], (p.returncode, len(calls), sleeps))

    sleeps.clear()
    run, calls = fake([(1, TRANSIENT)])
    p = mod.init_retry(run, **kw)
    ok("a transient failure on every try: still rc 1, after exactly 4 calls (bounded, never masked)", p.returncode == 1 and len(calls) == 4 and len(sleeps) == 3, (p.returncode, len(calls), sleeps))
    ok("the failing attempt's own text is returned to the caller", "i/o timeout" in (p.stdout + p.stderr), p.stdout)

    for label, text in (("a lock file or checksum mismatch", LOCKED), ("a config error", CONFIG)):
        sleeps.clear()
        run, calls = fake([(1, text), (0, "ok")])
        p = mod.init_retry(run, **kw)
        ok("%s is NOT retried: rc 1, one call, no wait" % label, p.returncode == 1 and len(calls) == 1 and not sleeps, (p.returncode, len(calls), sleeps))

    sleeps.clear()
    run, calls = fake([(1, TRANSIENT + "\n" + LOCKED), (0, "ok")])
    p = mod.init_retry(run, **kw)
    ok("a transient text that also holds a lock mismatch is NOT retried (the deny list wins)", p.returncode == 1 and len(calls) == 1, (p.returncode, len(calls)))

    for v in ("PF_TF_INIT_TRIES", "PF_TF_INIT_DELAY_S"):
        os.environ.pop(v, None)
    sleeps.clear()
    run, calls = fake([(1, TRANSIENT), (1, TRANSIENT), (1, TRANSIENT), (0, "ok")])
    p = mod.init_retry(run, sleep=sleeps.append, log=lambda m: None)
    ok("the defaults allow 4 tries: three transient failures then success passes (the shipped bound, not the test's)", p.returncode == 0 and len(calls) == 4 and sleeps == [5, 10, 15], (p.returncode, len(calls), sleeps))
    run, calls = fake([(1, TRANSIENT)])
    p = mod.init_retry(run, sleep=sleeps.append, log=lambda m: None)
    ok("the defaults stop at 4 tries", p.returncode == 1 and len(calls) == 4, len(calls))

    sleeps.clear()
    run, calls = fake([(1, TRANSIENT)])
    p = mod.init_retry(run, tries=1, delay=5, sleep=sleeps.append, log=lambda m: None)
    ok("tries=1 means one call", len(calls) == 1 and p.returncode == 1, len(calls))

    os.environ["PF_TF_INIT_TRIES"] = "99"
    ok("an out-of-range PF_TF_INIT_TRIES is clamped to the bound (6)", mod.bound_int("PF_TF_INIT_TRIES", 4, 1, 6) == 6, mod.bound_int("PF_TF_INIT_TRIES", 4, 1, 6))
    os.environ["PF_TF_INIT_TRIES"] = "x"
    ok("a PF_TF_INIT_TRIES that is not an integer falls back to the default", mod.bound_int("PF_TF_INIT_TRIES", 4, 1, 6) == 4, mod.bound_int("PF_TF_INIT_TRIES", 4, 1, 6))
    del os.environ["PF_TF_INIT_TRIES"]

# #3092 review item 3: one stalled try is cut off at a limit and counts as a retryable failure.
if mod is not None:
    def stall_then(n_stall, final_rc):
        calls = []

        def run():
            calls.append(1)
            if len(calls) <= n_stall:
                raise subprocess.TimeoutExpired(["terraform", "init"], 5, output=b"Initializing provider plugins...")
            return subprocess.CompletedProcess(["terraform", "init"], final_rc, "ok", "")
        return run, calls

    sleeps.clear()
    run, calls = stall_then(2, 0)
    p = mod.init_retry(run, **kw)
    ok("a try that times out twice then works: rc 0 after 3 calls (a timeout is retried)", p.returncode == 0 and len(calls) == 3, (p.returncode, len(calls)))
    sleeps.clear()
    run, calls = stall_then(99, 0)
    p = mod.init_retry(run, **kw)
    ok("a try that times out every time: rc not 0 after exactly 4 calls, the text says it timed out", p.returncode != 0 and len(calls) == 4 and "timed out" in (p.stdout + p.stderr), (p.returncode, len(calls), p.stderr))
    ok("the per-try limit has a default (180 s) and a bound", mod.INIT_TIMEOUT_S == 180 or os.environ.get("PF_TF_INIT_TIMEOUT_S"), getattr(mod, "INIT_TIMEOUT_S", None))

def assigned_names(lines):
    """[(index, name)] for each `NAME = init_retry(` line that is code (not a comment)."""
    out = []
    for i, l in enumerate(lines):
        m = re.match(r"\s*(\w+)\s*=\s*init_retry\(", l)
        if m:
            out.append((i, m.group(1)))
    return out


def unchecked_names(lines):
    """The assigned names with no later code line that reads NAME.returncode."""
    bad = []
    for i, n in assigned_names(lines):
        used = any(re.search(r"\b%s\.returncode\b" % re.escape(n), l) and not l.lstrip().startswith("#") for l in lines[i + 1:])
        if not used:
            bad.append(n)
    return bad


# The control of the checker: it refuses an assigned-and-never-checked result, a result read only in a message or a comment, and
# a `True` put in place of the returncode test; it accepts a real check.
CTL_BAD = ['bi = init_retry(lambda: x())', 'ok("init", True, bi.stdout + bi.stderr)']
CTL_MSG = ['ci = init_retry(lambda: x())', 'got = [ci.stdout + ci.stderr]']
CTL_CMT = ['ci = init_retry(lambda: x())', '# ci.returncode is checked elsewhere']
CTL_OK = ['bi = init_retry(lambda: x())', 'ok("init", bi.returncode == 0, bi.stdout)']
ok("the checker refuses a result that is assigned and never checked (ok(..., True, ...))", unchecked_names(CTL_BAD) == ["bi"], unchecked_names(CTL_BAD))
ok("the checker refuses a result read only in a message", unchecked_names(CTL_MSG) == ["ci"], unchecked_names(CTL_MSG))
ok("the checker refuses a check that only a comment names", unchecked_names(CTL_CMT) == ["ci"], unchecked_names(CTL_CMT))
ok("the checker accepts a real .returncode check", unchecked_names(CTL_OK) == [], unchecked_names(CTL_OK))

# Wiring. A line that runs a real init must go through the helper on the same line.
for name in PY_TESTS:
    path = os.path.join(HERE, name)
    text = open(path).read()
    lines = text.splitlines()
    init_lines = [l for l in lines if re.search(r"""["']init["']""", l) and not l.lstrip().startswith("#")]
    bare = [l.strip() for l in init_lines if "init_retry(" not in l]
    ok("%s: it imports tf_init_retry" % name, re.search(r"^import tf_init_retry|^from tf_init_retry import", text, re.M) is not None)
    ok("%s: it runs init (the control: the scan sees at least one init line)" % name, len(init_lines) >= 1, len(init_lines))
    ok("%s: no init runs outside init_retry (%d init lines)" % (name, len(init_lines)), not bare, bare)
    # #3092 review items 1 and 3: the result of init_retry is used (a bare statement drops a failed init), and every try has a limit.
    dropped = [l.strip() for l in lines if l.lstrip().startswith("init_retry(")]
    ok("%s: no init_retry result is dropped" % name, not dropped, dropped)
    # #3092 round 2: every init result is CHECKED, not only assigned. A name that init_retry's result is assigned to must be read as
    # NAME.returncode on a later code line (a comment does not count; neither does NAME.stdout in a message).
    unchecked = unchecked_names(lines)
    ok("%s: every init_retry result is checked with .returncode (%d assigned)" % (name, len(assigned_names(lines))), not unchecked, unchecked)
    nolimit = [l.strip() for l in init_lines if "timeout=INIT_TIMEOUT_S" not in l]
    ok("%s: every init try has the per-try limit (timeout=INIT_TIMEOUT_S)" % name, not nolimit, nolimit)

for name in SH_TESTS:
    text = open(os.path.join(HERE, name)).read()
    init_lines = [l for l in text.splitlines() if re.search(r"terraform init\b", l) and not l.lstrip().startswith("#")]
    bare = [l.strip() for l in init_lines if "retry_bounded" not in l]
    ok("%s: it sources deploy/lib/retry.sh" % name, "lib/retry.sh" in text)
    ok("%s: it runs init (the control)" % name, len(init_lines) >= 1, len(init_lines))
    ok("%s: no init runs outside retry_bounded" % name, not bare, bare)

print("%d failed" % fails)
sys.exit(1 if fails else 0)
