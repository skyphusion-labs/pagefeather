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

# init_ok: the shared checked init. It reports through the CALLER'S ok(), passes or fails, and returns the result.
if mod is not None:
    seen = []
    pk = mod.init_ok(lambda name, cond, detail="": seen.append((name, cond, detail)), "init A", fake([(0, "fine")])[0])
    ok("init_ok: a passing init reports ok(name, True) and returns the result", pk.returncode == 0 and len(seen) == 1 and seen[0][0] == "init A" and seen[0][1] is True, seen)
    seen.clear()
    run, calls = fake([(1, CONFIG)])
    pk = mod.init_ok(lambda name, cond, detail="": seen.append((name, cond, detail)), "init B", run)
    ok("init_ok: a failing init reports ok(name, False, its text) and returns the failed result", pk.returncode == 1 and len(seen) == 1 and seen[0][1] is False and "Unsupported argument" in seen[0][2], seen)
    seen.clear()
    run, calls = fake([(1, TRANSIENT), (0, "ok")])
    pk = mod.init_ok(lambda name, cond, detail="": seen.append((name, cond, detail)), "init C", run, sleep=lambda s: None, log=lambda m: None)
    ok("init_ok: a transient failure then success reports True after the retry", pk.returncode == 0 and len(calls) == 2 and seen[0][1] is True, (len(calls), seen))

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

# #3093: the child env of a test's terraform init must carry TF_CLI_CONFIG_FILE (the CI warm step writes the provider mirror there),
# or the init downloads from github.com on a cache hit. ONE helper, base_env(), builds the env; each of the five tests sets BASE_ENV from it.
def env_of(setting):
    """base_env() with TF_CLI_CONFIG_FILE set to `setting` (None: unset), the real environment restored after."""
    old = os.environ.get("TF_CLI_CONFIG_FILE")
    try:
        if setting is None:
            os.environ.pop("TF_CLI_CONFIG_FILE", None)
        else:
            os.environ["TF_CLI_CONFIG_FILE"] = setting
        return mod.base_env()
    finally:
        if old is None:
            os.environ.pop("TF_CLI_CONFIG_FILE", None)
        else:
            os.environ["TF_CLI_CONFIG_FILE"] = old


ok("tf_init_retry.base_env exists", hasattr(mod, "base_env"))
if hasattr(mod, "base_env"):
    e = env_of("/x/mirror.tfrc")
    ok("base_env passes TF_CLI_CONFIG_FILE to the child env when it is set", e.get("TF_CLI_CONFIG_FILE") == "/x/mirror.tfrc", e)
    ok("base_env keeps PATH, HOME and TMPDIR", all(k in e for k in ("PATH", "HOME", "TMPDIR")), e)
    e = env_of(None)
    ok("base_env has no TF_CLI_CONFIG_FILE when it is unset (the control: the key is not invented)", "TF_CLI_CONFIG_FILE" not in e, e)
    e = env_of("")
    ok("base_env drops an EMPTY TF_CLI_CONFIG_FILE", "TF_CLI_CONFIG_FILE" not in e, e)
for name in PY_TESTS:
    text = open(os.path.join(HERE, name)).read()
    m = re.search(r"^BASE_ENV = (.*)$", text, re.M)
    ok("%s: BASE_ENV is built by base_env() (the one place that decides which variables reach terraform)" % name, m is not None and m.group(1).strip() == "base_env()", m and m.group(1))
    ok("%s: it imports base_env" % name, re.search(r"^from tf_init_retry import .*\bbase_env\b", text, re.M) is not None)

# Wiring. A line that runs a real init must go through the helper on the same line.
for name in PY_TESTS:
    path = os.path.join(HERE, name)
    text = open(path).read()
    lines = text.splitlines()
    init_lines = [l for l in lines if re.search(r"""["']init["']""", l) and not l.lstrip().startswith("#")]
    ok("%s: it runs init (the control: the scan sees at least one init line)" % name, len(init_lines) >= 1, len(init_lines))
    # #3092 round 4: a test never calls init_retry itself. Every init goes through init_ok(ok, name, run), which runs init_retry and FAILS
    # THE TEST through the file's own ok() when init did not succeed, so no per-file check of the result can be weakened or forgotten.
    direct = [l.strip() for l in lines if "init_retry(" in l and not l.lstrip().startswith("#")]
    ok("%s: it never calls init_retry( itself (the result of a bare call is dropped)" % name, not direct, direct)
    notok = [l.strip() for l in init_lines if "init_ok(" not in l]
    ok("%s: every init line goes through init_ok( (%d init lines)" % (name, len(init_lines)), not notok, notok)
    ok("%s: it imports init_ok" % name, re.search(r"^from tf_init_retry import .*\binit_ok\b", text, re.M) is not None)
    nolimit = [l.strip() for l in init_lines if "timeout=INIT_TIMEOUT_S" not in l]
    ok("%s: every init try has the per-try limit (timeout=INIT_TIMEOUT_S)" % name, not nolimit, nolimit)

for name in SH_TESTS:
    text = open(os.path.join(HERE, name)).read()
    init_lines = [l for l in text.splitlines() if re.search(r"terraform init\b", l) and not l.lstrip().startswith("#")]
    bare = [l.strip() for l in init_lines if "retry_bounded" not in l]
    ok("%s: it sources deploy/lib/retry.sh" % name, "lib/retry.sh" in text)
    ok("%s: it runs init (the control)" % name, len(init_lines) >= 1, len(init_lines))
    ok("%s: no init runs outside retry_bounded" % name, not bare, bare)
    # #3092 round 5: one terraform init has no time limit of its own, so a stall eats the job before try 2. Each try runs under
    # `timeout` (or gtimeout) through retry_limit_words (deploy/lib/retry.sh): the init line carries $TF_LIM and the file sets it.
    nolim = [l.strip() for l in init_lines if "$TF_LIM" not in l]
    ok("%s: every init try has the per-try limit ($TF_LIM on the init line)" % name, not nolim, nolim)
    ok("%s: TF_LIM comes from retry_limit_words, and a refusal stops the test" % name, re.search(r'^\s*TF_LIM=\$\(retry_limit_words [^\n]*\) \|\|', text, re.M) is not None)

print("%d failed" % fails)
sys.exit(1 if fails else 0)
