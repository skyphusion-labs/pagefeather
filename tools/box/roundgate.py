#!/usr/bin/env python3
"""A hand box must not start in the account of an open round (pagefeather#4771). Stdlib only.

One account holds one round or one hand run, never both: a round reads everything a second run makes as `left`, holds at CF_NOT_CLEAN and cannot close. box.py calls `check` before
`create` and before `release`, the two steps that start a hand box.

The DECISION "is this a conformance run" needs only this file, so box.py works for any other purpose in a copy of tools/box alone. Only a conformance run reads the round lock, with
rotation_guard.verdict of tests/conformance/round (the reader of the rotation runbook): ROUND_READ_TOKEN, a token with Workers R2 Storage Read on the results account. A tree that has no
such reader cannot read the lock, so a conformance run is refused there.

A run is a CONFORMANCE run when one of these holds (`conformance`):
  - a creds file handed to box.py names the job account of the round, under any key (BOX_CREDS_FILE at create, the file of `release`);
  - the job, prep or untrusted script is the box job (it holds `TEST_ACCOUNT_PREFIXES=`) or names the job account (its 8 character prefix).
A round's own boxes go through box.py too, while the round holds the lock. They are known by what only the broker sets together: a run name in the stem grammar of a round, and
BOX_RUN_MUST_CONTAIN equal to the tag of that name. A hand run never uses such a name: the sweep of a round removes boxes that have it.
This is a guard against forgetting, not a security boundary.
"""
import os
import re
import sys
import time

JOB_ACCOUNT = "32ce15b8adb82f5a85b67d6c46b28177"   # the job_account of tests/conformance/broker/config.py; round-gate-test.py holds the two equal
ROUND_STEM = re.compile(r"cq[a-z0-9]{4}[pw]-b[0-9]{2}")   # parallel.OWNED_STEM_RE; round-gate-test.py holds the two equal
TAG_LEN = 6   # `cq` and four characters
BOX_JOB_LINE = "TEST_ACCOUNT_PREFIXES="   # the account wall of tests/conformance/box-job.sh; round-gate-test.py reads the real file
FLAGS = {"OPEN": "--despite-open-round", "UNREADABLE": "--despite-unreadable-lock"}   # one per refusal: "I have no token" is not "a round is open"
BYPASS_LOG = "round-guard-bypass.log"
HTTP = None   # test seam; None is the reader's own


def round_box(run, environ):
    return ROUND_STEM.fullmatch(run) is not None and environ.get("BOX_RUN_MUST_CONTAIN") == run[:TAG_LEN]


def conformance(texts, creds):
    if any(JOB_ACCOUNT in (c or "") for c in creds):
        return True
    return any(BOX_JOB_LINE in (t or "") or JOB_ACCOUNT[:8] in (t or "") for t in texts)


def _say(line):
    print(line, file=sys.stderr)


def _lock(environ):
    """FREE, LOCK_HELD or UNREADABLE. Whatever stops the reader is UNREADABLE, never FREE."""
    conf = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "tests", "conformance")
    try:
        for name in ("round", "broker"):
            path = os.path.join(conf, name)
            if path not in sys.path:
                sys.path.append(path)
        import config
        import rotation_guard
        c = config.CONSTANTS
        return rotation_guard.verdict(c["results_account"], c["results_bucket"], environ.get("ROUND_READ_TOKEN", ""), HTTP or rotation_guard._http)
    except Exception:   # fail closed; no detail, it could carry an account id
        return "UNREADABLE"


def check(run, argv, state_dir, texts=(), creds=(), release=False, environ=None, say=_say):
    """None to go on, else the exit code of box.py: 2 a bad flag, 3 a round is open, 4 the lock cannot be read."""
    environ = os.environ if environ is None else environ
    if round_box(run, environ) or not conformance(texts, creds):
        return None
    reasons = {}
    for word, flag in FLAGS.items():   # judged before the lock read: a bad flag is refused on every day, not only when a round is open
        if flag in argv:
            i = argv.index(flag) + 1
            reason = argv[i].strip() if i < len(argv) else ""
            if not reason or reason.startswith("--"):
                say('ROUND_GUARD %s needs a reason: %s "<why>": refused' % (flag, flag))
                return 2
            reasons[word] = reason
    v = _lock(environ)
    if v == "FREE":
        say("ROUND_GUARD free: no round lock")
        return None
    word = "OPEN" if v == "LOCK_HELD" else "UNREADABLE"
    if word in reasons:
        reason = "".join(ch if 32 <= ord(ch) < 127 else "?" for ch in reasons[word])[:200]
        line = "%s run=%s ROUND_GUARD_BYPASSED_%s: %s" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), run, word, reason)
        say(line)
        with open(os.path.join(state_dir, BYPASS_LOG), "a") as fh:
            fh.write(line + "\n")
        return None
    if v == "LOCK_HELD":
        line = "ROUND_GUARD_REFUSED_OPEN: a conformance round holds the lock. One account holds one round or one hand run. "
        if release:
            line += "The box of this run is up and bills: run `box.py destroy %s`. " % run
        say(line + "Remove what this hand run already made in the job account (stack, tokens, databases): the round cannot close while they are there. Then wait for the round to close.")
        return 3
    line = "ROUND_GUARD_REFUSED_UNREADABLE: the round lock could not be read (set ROUND_READ_TOKEN, see docs/runbooks/conformance.md). An unreadable lock is never a free lock."
    if release:
        line += " The box of this run is up and waits for its creds for 1 hour at most: release again with the token set, or run `box.py destroy %s`." % run
    say(line)
    return 4
