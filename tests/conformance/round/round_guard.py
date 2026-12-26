#!/usr/bin/env python3
"""A hand box must not start in the account of an open round (pagefeather#4771). Stdlib only.

One account holds one round or one hand run, never both: a round reads everything a second run makes as `left`, holds at CF_NOT_CLEAN and cannot close. tools/box/box.py calls `check` before
`create` and before `release`, the two steps that start a hand box. The lock is read by rotation_guard.verdict, the reader of the rotation runbook: ROUND_READ_TOKEN, a token with
Workers R2 Storage Read on the results account. A run that is not a conformance run reads nothing and needs no token.

A run is a CONFORMANCE run when one of these holds (`conformance`):
  - a creds file handed to box.py names the job account of the round in CLOUDFLARE_ACCOUNT_ID (BOX_CREDS_FILE at create, the file of `release`);
  - the job, prep or untrusted script is the box job (it holds `TEST_ACCOUNT_PREFIXES=`) or names the job account (its 8 character prefix).
A round's own boxes go through box.py too, while the round holds the lock. They are known by what only the broker sets together: a run name in the stem grammar of a round, and
BOX_RUN_MUST_CONTAIN equal to the tag of that name. A hand run never uses such a name: the sweep of a round removes boxes that have it.
This is a guard against forgetting, not a security boundary.
"""
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
import config  # noqa: E402
import parallel as par  # noqa: E402
import rotation_guard as RG  # noqa: E402

FLAG = "--despite-open-round"
BYPASS_LOG = "round-guard-bypass.log"
TAG_LEN = 6   # `cq` and four characters
BOX_JOB_LINE = "TEST_ACCOUNT_PREFIXES="   # the account wall of tests/conformance/box-job.sh; round_guard_test.py reads the real file
ACCOUNT_LINE = re.compile(r"""^\s*(?:export\s+)?CLOUDFLARE_ACCOUNT_ID\s*=\s*["']?([0-9a-f]{32})["']?\s*$""", re.M)
HTTP = RG._http   # test seam


def round_box(run, environ):
    return par.OWNED_STEM_RE.fullmatch(run) is not None and environ.get("BOX_RUN_MUST_CONTAIN") == run[:TAG_LEN]


def conformance(texts, creds):
    account = config.CONSTANTS["job_account"]
    if any(m == account for c in creds for m in ACCOUNT_LINE.findall(c or "")):
        return True
    return any(BOX_JOB_LINE in (t or "") or account[:8] in (t or "") for t in texts)


def _say(line):
    print(line, file=sys.stderr)


def check(run, argv, state_dir, texts=(), creds=(), environ=None, say=_say):
    """None to go on, else the exit code of box.py: 2 a bad FLAG, 3 a round is open, 4 the lock cannot be read."""
    environ = os.environ if environ is None else environ
    if round_box(run, environ) or not conformance(texts, creds):
        return None
    c = config.CONSTANTS
    v = RG.verdict(c["results_account"], c["results_bucket"], environ.get("ROUND_READ_TOKEN", ""), HTTP)
    if v == "FREE":
        say("ROUND_GUARD free: no round lock")
        return None
    word = "OPEN" if v == "LOCK_HELD" else "UNREADABLE"
    if FLAG in argv:
        i = argv.index(FLAG) + 1
        reason = argv[i].strip() if i < len(argv) else ""
        if not reason or reason.startswith("--"):
            say('ROUND_GUARD %s needs a reason: %s "<why>": refused' % (FLAG, FLAG))
            return 2
        reason = "".join(ch if 32 <= ord(ch) < 127 else "?" for ch in reason)[:200]
        line = "%s run=%s ROUND_GUARD_BYPASSED_%s: %s" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), run, word, reason)
        say(line)
        with open(os.path.join(state_dir, BYPASS_LOG), "a") as fh:
            fh.write(line + "\n")
        return None
    if v == "LOCK_HELD":
        say("ROUND_GUARD_REFUSED_OPEN: a conformance round holds the lock. One account holds one round or one hand run. Wait for the round to close.")
        return 3
    say("ROUND_GUARD_REFUSED_UNREADABLE: the round lock could not be read (set ROUND_READ_TOKEN, see docs/runbooks/conformance.md). An unreadable lock is never a free lock.")
    return 4
