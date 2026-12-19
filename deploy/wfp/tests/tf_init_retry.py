"""A bounded retry for the `terraform init` that a WfP reference test runs against the registry (#3084).

Imported by the tests (they run with python3 -I, so each puts its own directory on sys.path first):
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from tf_init_retry import init_retry
    p = init_retry(lambda: subprocess.run([TF, "init", ...], ...))

What it does, and what it never does:
 - It retries ONE kind of failure: the provider registry or the network did not answer (a provider download from github.com
   that timed out, a reset, a 5xx). The test is an allowlist: a door text AND a network cause, and a deny list wins over both
   (a lock file or checksum mismatch, a config error, a core version, a state or access error). Any other failure returns at once.
 - It never hides a failure. After the last try it returns the LAST attempt's result, and the caller's own check (rc == 0) fails.
 - The command is the caller's own. Every try runs the same argv with the same checks.
 - One try is limited to PF_TF_INIT_TIMEOUT_S (default 180, 30 to 900) seconds; a timeout is retried like a network error.
 - Bounds: PF_TF_INIT_TRIES (default 4, 1 to 6) tries; PF_TF_INIT_DELAY_S (default 5, 0 to 20) is the base wait; the wait after try N
   is base * N. A value that is not a plain integer falls back to the default; one out of range is clamped to the bound.
 - It is the same rule as deploy/lib/tf-init.sh (the deploy helper). It is a Python copy because these tests run init in a COPY
   of a root with no lock file, which tf-init.sh does not allow (it always adds -lockfile=readonly).
A test of this file is deploy/wfp/tests/tf-init-retry-test.py.
"""
import os
import re
import subprocess
import sys
import time

DENY = re.compile(
    r"backend configuration changed|backend initialization required|error acquiring the state lock|state lock|"
    r"match any of the checksums|inconsistent dependency lock file|dependency lock file|shared cache|invalidaccesskeyid|"
    r"signaturedoesnotmatch|accessdenied|access denied|forbidden|unauthorized|(^|[^0-9])(401|403)([^0-9]|$)|"
    r"unsupported terraform core version|error refreshing state|error loading state|failed to get existing workspaces|"
    r"no available releases match", re.I)
DOOR = re.compile(
    r"could not query provider registry|could not connect to registry|failed to request discovery document|"
    r"failed to install provider|error while installing|failed to query available provider packages", re.I)
CAUSE = re.compile(
    r"context deadline exceeded|client\.timeout|timeout|timed out|connection reset|connection refused|no such host|"
    r"unexpected eof|(^|[^a-z])eof([^a-z]|$)|tls handshake|temporary failure|the request failed after|dial tcp|"
    r"(^|[^0-9])50[0-9]([^0-9]|$)|service unavailable|bad gateway|gateway timeout|too many requests|"
    r"network is unreachable|broken pipe", re.I)


def transient(text):
    """True only for a registry or network failure that a retry can cure."""
    t = re.sub(r"\s+", " ", re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text or "").replace("\u2502", " "))
    return not DENY.search(t) and bool(DOOR.search(t)) and bool(CAUSE.search(t))


def base_env():
    """The base child env of a test's `terraform init` (#3093): PATH, HOME and TMPDIR, plus TF_CLI_CONFIG_FILE when it is set and not empty.
    The CI warm step (deploy/tests/tf-warm-cache.sh) writes the provider mirror there; without it init downloads from github.com on a
    cache hit. This is the ONE place that decides which variables reach terraform; each test sets BASE_ENV = base_env().
    (TF_PLUGIN_CACHE_DIR is not passed: ci.yml does not set it, and each test sets its own.)"""
    e = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "/tmp"), "TMPDIR": os.environ.get("TMPDIR", "/tmp")}
    if os.environ.get("TF_CLI_CONFIG_FILE"):
        e["TF_CLI_CONFIG_FILE"] = os.environ["TF_CLI_CONFIG_FILE"]
    return e


def bound_int(name, default, lo, hi):
    """The integer in the environment variable NAME, clamped to lo..hi; the default when it is unset or not a plain integer."""
    v = os.environ.get(name, "")
    if not re.fullmatch(r"[0-9]{1,3}", v):
        return default
    return max(lo, min(hi, int(v)))


INIT_TIMEOUT_S = bound_int("PF_TF_INIT_TIMEOUT_S", 180, 30, 900)
# The limit of ONE try, in seconds. Each test passes it as `timeout=INIT_TIMEOUT_S` to the subprocess call inside the lambda; a try that
# runs longer is killed, raises subprocess.TimeoutExpired, and init_retry counts it as a retryable failure (one stalled download no longer
# eats the job before the second try). Worst case of one init: 4 tries x 180 s + 30 s of waits = 12.5 min.


def init_retry(run, tries=None, delay=None, sleep=time.sleep, log=None):
    """Call run() (it returns a subprocess.CompletedProcess of one `terraform init`) until it passes, a failure is not
    transient, or the tries run out. Returns the last CompletedProcess."""
    tries = bound_int("PF_TF_INIT_TRIES", 4, 1, 6) if tries is None else tries
    delay = bound_int("PF_TF_INIT_DELAY_S", 5, 0, 20) if delay is None else delay
    log = log or (lambda m: print(m, file=sys.stderr))
    i = 1
    while True:
        timed_out = False
        try:
            p = run()
        except subprocess.TimeoutExpired as e:
            timed_out = True
            out = e.stdout.decode("utf-8", "replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
            p = subprocess.CompletedProcess(e.cmd, 124, out, "terraform init timed out after %s s (the per-try limit)" % e.timeout)
        if p.returncode == 0:
            return p
        if not timed_out and not transient((p.stdout or "") + (p.stderr or "")):
            return p
        if i >= tries:
            log("tf_init_retry: terraform init failed after %d tries (registry or network error); giving up" % i)
            return p
        wait = delay * i
        log("tf_init_retry: try %d of %d failed (registry or network error); next in %d s" % (i, tries, wait))
        sleep(wait)
        i += 1


def init_ok(ok, name, run, **kw):
    """init_retry(run), then report it through the CALLER'S ok(name, cond, detail): a failed init FAILS THE TEST there, so a test
    cannot drop or weaken the check of an init (#3092). Returns the last CompletedProcess. Tests call this and never init_retry."""
    p = init_retry(run, **kw)
    ok(name, p.returncode == 0, (p.stdout or "") + (p.stderr or ""))
    return p
