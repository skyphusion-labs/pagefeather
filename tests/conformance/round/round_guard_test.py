#!/usr/bin/env python3
"""Tests of the open-round guard of a hand box (pagefeather#4771): the real tools/box/box.py main, with the lock read replaced and nothing past the guard reaching a network.
Run: python3 -I tests/conformance/round/round_guard_test.py"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "tools", "box"))
sys.path.insert(0, os.path.join(ROOT, "tests", "conformance", "broker"))
import box  # noqa: E402
import broker  # noqa: E402
import config  # noqa: E402
import round_guard as G  # noqa: E402

JOB_ACCOUNT = config.CONSTANTS["job_account"]
OTHER = "0" * 32


def listing(*keys):
    body = json.dumps({"success": True, "result": [{"key": k} for k in keys]}).encode()
    return lambda url, token: (200, body)


OPEN, FREE = listing("run/LOCK"), listing()


def unreadable(url, token):
    return 500, b""


class Guard(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.d = t.name
        self.env = {"BOX_R2_ENDPOINT": "https://127.0.0.1:1", "BOX_R2_BUCKET": "b", "BOX_R2_KEY_ID": "k", "BOX_R2_SECRET": "s", "VULTR_API_KEY": "v",
                    "BOX_STATE_DIR": self.d, "ROUND_READ_TOKEN": "planted-read-token"}
        self.passed = []

    def file(self, name, text):
        p = os.path.join(self.d, name)
        with open(p, "w") as fh:
            fh.write(text)
        return p

    def creds(self, account=JOB_ACCOUNT):
        return self.file("creds.env", "CLOUDFLARE_API_TOKEN=planted\nCLOUDFLARE_ACCOUNT_ID=%s\n" % account)

    def run_box(self, http, argv, env=None):
        """(rc, output, reached): reached says the call went past the guard to the step it guards (create: the first R2 read; release: box.release)."""
        del self.passed[:]
        out = io.StringIO()

        def key_probe(*a, **k):
            self.passed.append("create")
            return "stopped by the test"

        def release(*a, **k):
            self.passed.append("release")
            return {"ok": True}

        with mock.patch.dict(os.environ, self.env if env is None else env, clear=True), mock.patch.object(G, "HTTP", http), \
                mock.patch.object(box, "key_active_error", key_probe), mock.patch.object(box, "release", release), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            rc = box.main(["box.py"] + argv)
        return rc, out.getvalue(), bool(self.passed)

    def create(self, http, job="#!/bin/bash\n", env=None, extra=(), run="hand1"):
        return self.run_box(http, ["create", run, self.file("job.sh", job), "--creds"] + list(extra), env=env)

    def release(self, http, account=JOB_ACCOUNT, extra=(), env=None, run="hand1"):
        self.file("ids.json", json.dumps({"creds_name": "creds.env", "late": False}))
        return self.run_box(http, ["release", run, self.creds(account)] + list(extra), env=env)

    def test_create_is_refused_while_a_round_is_open(self):
        rc, out, reached = self.create(OPEN, env=dict(self.env, BOX_CREDS_FILE=self.creds()))
        self.assertEqual((rc, reached, "ROUND_GUARD_REFUSED_OPEN" in out), (3, False, True), out)

    def test_create_is_refused_when_the_lock_cannot_be_read(self):
        env = dict(self.env, BOX_CREDS_FILE=self.creds())
        for name, http, e in (("a 500", unreadable, env), ("no token", FREE, {k: v for k, v in env.items() if k != "ROUND_READ_TOKEN"})):
            rc, out, reached = self.create(http, env=e)
            self.assertEqual((rc, reached, "ROUND_GUARD_REFUSED_UNREADABLE" in out), (4, False, True), name + ": " + out)

    def test_create_goes_on_with_no_lock_and_says_so(self):
        rc, out, reached = self.create(FREE, env=dict(self.env, BOX_CREDS_FILE=self.creds()))
        self.assertEqual((reached, "ROUND_GUARD free: no round lock" in out), (True, True), out)

    def test_release_is_refused_while_a_round_is_open_or_unreadable(self):
        for http, code, word in ((OPEN, 3, "OPEN"), (unreadable, 4, "UNREADABLE")):
            rc, out, reached = self.release(http)
            self.assertEqual((rc, reached, "ROUND_GUARD_REFUSED_%s" % word in out), (code, False, True), out)
        rc, out, reached = self.release(FREE)
        self.assertEqual((rc, reached), (0, True), out)

    def test_the_box_job_is_a_conformance_run_with_no_creds_file(self):
        with open(os.path.join(ROOT, "tests", "conformance", "box-job.sh")) as fh:
            job = fh.read()
        rc, out, reached = self.create(OPEN, job=job)
        self.assertEqual((rc, reached), (3, False), out[-400:])

    def test_a_job_that_names_the_job_account_is_a_conformance_run(self):
        rc, out, reached = self.create(OPEN, job="case $CLOUDFLARE_ACCOUNT_ID in %s*) ;; esac\n" % JOB_ACCOUNT[:8])
        self.assertEqual((rc, reached), (3, False), out)

    def test_another_purpose_reads_nothing_and_needs_no_token(self):
        def never(url, token):
            raise AssertionError("the lock was read for a run that is not a conformance run")

        env = {k: v for k, v in self.env.items() if k != "ROUND_READ_TOKEN"}
        rc, out, reached = self.create(never, env=dict(env, BOX_CREDS_FILE=self.creds(OTHER)))
        self.assertEqual((reached, "ROUND_GUARD" in out), (True, False), out)
        rc, out, reached = self.release(never, account=OTHER, env=env)
        self.assertEqual((rc, reached, "ROUND_GUARD" in out), (0, True, False), out)
        with open(os.path.join(ROOT, "tools", "box", "jobs", "cf1209-stock", "job.sh")) as fh:
            self.assertFalse(G.conformance([fh.read()], []), "the stock job holds no account: it does not occupy the round's account")

    def test_the_flag_goes_on_and_is_written_to_the_output(self):
        for http, word in ((OPEN, "OPEN"), (unreadable, "UNREADABLE")):
            rc, out, reached = self.release(http, extra=[G.FLAG, "the lead booked it"])
            self.assertEqual((rc, reached, "ROUND_GUARD_BYPASSED_%s: the lead booked it" % word in out), (0, True, True), out)
        with open(os.path.join(self.d, G.BYPASS_LOG)) as fh:
            self.assertEqual(fh.read().count("ROUND_GUARD_BYPASSED_"), 2)

    def test_the_flag_without_a_reason_is_refused(self):
        for extra in ([G.FLAG], [G.FLAG, " "], [G.FLAG, "--creds"]):
            rc, out, reached = self.release(OPEN, extra=extra)
            self.assertEqual((rc, reached), (2, False), out)

    def test_the_box_of_a_round_passes_with_the_environment_the_broker_sets(self):
        """The real broker.boxenv: START runs box.py create and release while it holds the lock."""
        stem = "cqab12p-b01"
        with mock.patch.object(broker, "S", self.d), mock.patch.object(broker, "SPRINT", "cqab12"), mock.patch.object(broker, "inp_text", lambda n: ""), \
                mock.patch.object(broker, "readtok", lambda n: "v"), mock.patch.object(broker, "check_results_target", lambda e, b: None):
            env = broker.boxenv(stem)
        env = dict(self.env, **env)
        del env["ROUND_READ_TOKEN"]
        env["BOX_STATE_DIR"] = self.d
        os.makedirs(os.path.dirname(env["BOX_CREDS_FILE"]))
        with open(env["BOX_CREDS_FILE"], "w") as fh:
            fh.write("CLOUDFLARE_ACCOUNT_ID=%s\n" % JOB_ACCOUNT)
        rc, out, reached = self.create(OPEN, env=env, run=stem)
        self.assertEqual((reached, "ROUND_GUARD" in out), (True, False), out)
        rc, out, reached = self.release(OPEN, env=env, run=stem)
        self.assertEqual((rc, reached), (0, True), out)

    def test_a_round_name_alone_or_another_tag_is_a_hand_run(self):
        self.assertFalse(G.round_box("cqab12p-b01", {}))
        self.assertFalse(G.round_box("cqab12p-b01", {"BOX_RUN_MUST_CONTAIN": "cqzz99"}))
        self.assertFalse(G.round_box("hand1", {"BOX_RUN_MUST_CONTAIN": "hand1"}))


if __name__ == "__main__":
    unittest.main(verbosity=1)
