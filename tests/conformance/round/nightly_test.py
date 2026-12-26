#!/usr/bin/env python3
"""The nightly round and its watcher (#4658 part 2; TM-RP1226 N19 to N22, modified SM-24). python3 -I tests/conformance/round/nightly_test.py

No network and no credential: GitHub is a fake api(method, path, body). A fake proves the decision path only; the live checks are in docs/runbooks/conformance.md.
Each structure rule is also run against a MUTATED copy of the file to prove the rule can fail.
"""
import base64
import calendar
import contextlib
import io
import os
import re
import subprocess
import sys
import tempfile
import textwrap
import time
import urllib.error
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "ci"))
sys.dont_write_bytecode = True
import failure_rows as F  # noqa: E402
import latency_rows as L  # noqa: E402
import kinds as K  # noqa: E402
import nightly as N  # noqa: E402
import plan as P  # noqa: E402
import results as RS  # noqa: E402
import start as T  # noqa: E402

WFDIR = os.path.join(HERE, "..", "..", "..", ".github", "workflows")
FAILS = []
SHA, OLD = "a" * 40, "b" * 40
R = "/repos/%s" % N.REPO


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


def at(text):
    return calendar.timegm(time.strptime(text, "%Y-%m-%d %H:%M"))


NOW = at("2026-12-27 22:20")


def arms(kind):
    return K.BY_NAME[kind].arms.split()


def latency(sha, state="MEASURED", mode="canary", kinds=N.KINDS, bad_row=None):
    """A latency run file, written by the real writer. `bad_row` is one (kind, route, clients) that is not measured."""
    cells = {}
    for k in kinds:
        for r in L.ROUTES:
            for c in L.CLIENTS:
                st = "ARM_NOT_RUN" if bad_row == (k, r, c) else state
                cells[(k, r, c)] = {"state": st, "p50": 1, "p95": 1, "requests": 30, "e4xx": 0, "e5xx": 0, "timeouts": 0}
    return L.render_file({"tag": "cqaaaa", "date": "2026-12-26", "sha": sha, "mode": mode, "step_s": 60, "cells": cells}).decode()


def failures(sha, mode="canary", kinds=N.KINDS, unread=(), lost=()):
    """A failing-test run file, written by the real writer. `unread` holds the (kind, arm) that gave no report; `lost` the ones that are READ with 3 failed
    tests whose names could not be read."""
    secs = {(k, a): {"state": "NO_REPORT" if (k, a) in unread else "READ", "names": [], "unreadable": 3 if (k, a) in lost else 0, "recording": "off"}
            for k in kinds for a in arms(k) if a in K.SUITE_ARMS}
    return F.render_file({"tag": "cqaaaa", "date": "2026-12-26", "sha": sha, "mode": mode, "sections": secs}).decode()


BOTNAME = "github-actions[bot]"


def stamp(t):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))


class Fake:
    """A GitHub with no booked window, no open run and no nightly yet. The run lists are served like the API: newest first, by page, with the actor, event and
    created filters. `set` replaces one answer; every POST is kept, and every call is counted."""

    def __init__(self):
        self.posts, self.calls = [], []
        self.runs = {"conformance-start.yml": [], "conformance-collect.yml": [], "conformance-nightly.yml": []}
        self.answers = {
            "/labels/window-booked": (200, {"name": "window-booked"}),
            "/issues/4039": (200, {"number": 4039, "labels": []}),
            "/pulls": (200, []),
        }
        self.issues = []

    def set(self, path, status, body):
        self.answers[path] = (status, body)

    def add(self, wf, **run):
        self.runs[wf].append(run)
        self.runs[wf].sort(key=lambda r: r.get("created_at", ""), reverse=True)

    def __call__(self, method, path, body=None):
        full = path[len(R):]
        path, _, query = full.partition("?")
        self.calls.append(full)
        if method == "POST":
            self.posts.append((path, body))
            return 201, {"number": 9}
        if full in self.answers:   # an answer for one exact query wins
            return self.answers[full]
        if path in self.answers:
            return self.answers[path]
        q = dict(urllib.parse.parse_qsl(query))
        if path == "/issues":
            return 200, [i for i in self.issues if i.get("state", "open") == q["state"]]
        m = re.fullmatch(r"/actions/workflows/([a-z-]+\.yml)/runs", path)
        if m is None:
            return 404, None
        runs = self.runs[m.group(1)]
        if "actor" in q:
            runs = [r for r in runs if (r.get("actor") or {}).get("login") == q["actor"]]
        if "event" in q:
            runs = [r for r in runs if r.get("event") == q["event"]]
        if "created" in q:
            runs = [r for r in runs if r["created_at"] <= q["created"][2:]]
        size, page = int(q.get("per_page", 30)), int(q.get("page", 1))
        return 200, {"workflow_runs": runs[(page - 1) * size:page * size]}


def decide(api, event="schedule", now=NOW, armed=True, ref="refs/heads/main", root=None):
    with tempfile.TemporaryDirectory() as empty:
        return N.decide(api, event, ref, SHA, now, root or empty, armed=armed)


def run(rid, sha=OLD, event="schedule", conclusion="success", status="completed", created="2026-12-26T22:18:00Z"):
    return {"id": rid, "head_sha": sha, "event": event, "status": status, "conclusion": conclusion, "created_at": created, "head_branch": "main"}


def start_run(created, conclusion="success", status="completed", login=BOTNAME):
    return {"created_at": created, "conclusion": conclusion, "status": status, "event": "workflow_dispatch", "actor": {"login": login}}


def job(dispatched, code=None, decide_step=True):
    steps = [{"name": N.DECIDE_STEP, "conclusion": "success"}] if decide_step else []
    steps += [{"name": N.SKIP_STEP % c, "conclusion": "success" if c == code else "skipped"} for c in N.SKIP_CODES]
    steps.append({"name": N.DISPATCH_STEP, "conclusion": "success" if dispatched else "skipped"})
    return {"steps": steps}


def jobs(api, rid, dispatched, code=None):
    api.set("/actions/runs/%d/jobs?filter=all&per_page=100" % rid, 200, {"jobs": [job(dispatched, code)]})


def nightly(api, rid, created, dispatched=False, code=None, sha=OLD, **kw):
    """One nightly run with its job; a run that dispatched also has its START run, one minute later."""
    api.add("conformance-nightly.yml", **run(rid, sha, created=created, **kw))
    jobs(api, rid, dispatched, code)
    if dispatched:
        api.add("conformance-start.yml", **start_run(stamp(calendar.timegm(time.strptime(created, "%Y-%m-%dT%H:%M:%SZ")) + 60)))


def results_tree(tmp, sha, fail_kw=None, **kw):
    for d, text in (("latency", latency(sha, **kw)), ("failures", failures(sha, **(fail_kw or {k: v for k, v in kw.items() if k in ("mode", "kinds")})))):
        path = os.path.join(tmp, "docs", "results", d)
        os.makedirs(path, exist_ok=True)
        with open(os.path.join(path, "cqaaaa.md"), "w") as f:
            f.write(text)
    return tmp


# ---- decide -----------------------------------------------------------------------------------------------------------
check("a free night starts", decide(Fake()) == (True, "START"))
check("shipped constant: the schedule is not armed yet", N.ARMED is False and decide(Fake(), armed=N.ARMED) == (False, "NOT_ARMED"))
check("a hand dispatch does not need the arm", decide(Fake(), event="workflow_dispatch", armed=False) == (True, "START"))
check("an unarmed scheduled run outside the hours says so (the delivery hours can be seen before the arm)", decide(Fake(), armed=False, now=at("2026-12-28 09:00")) == (False, "OUT_OF_HOURS"))
check("another ref never starts", decide(Fake(), ref="refs/heads/other") == (False, "NOT_MAIN"))
check("an event of another kind never starts", decide(Fake(), event="push") == (False, "NOT_MAIN"))
for when, want in (("2026-12-27 21:59", False), ("2026-12-27 22:00", True), ("2026-12-27 23:59", True), ("2026-12-28 00:01", True), ("2026-12-28 04:59", True),
                   ("2026-12-28 05:00", True), ("2026-12-28 05:01", False), ("2026-12-28 13:00", False)):
    check("a scheduled run at %s UTC %s" % (when, "starts" if want else "does nothing"), decide(Fake(), now=at(when)) == ((True, "START") if want else (False, "OUT_OF_HOURS")))
check("a night is named by the date on which its window opens", [N.night_of(at(w)) for w in ("2026-12-27 23:59", "2026-12-28 00:01", "2026-12-28 04:59", "2026-12-28 05:01")]
      == ["2026-12-27", "2026-12-27", "2026-12-27", None])
check("a hand dispatch has no hour", decide(Fake(), event="workflow_dispatch", now=at("2026-12-27 15:00")) == (True, "START"))

# a no-op hour is cheap: no API call at all
for label, kw in (("outside the window", {"now": at("2026-12-28 09:17")}), ("while the schedule is off", {"armed": False})):
    a = Fake()
    decide(a, **kw)
    check("an hour %s makes no API call" % label, a.calls == [] and a.posts == [])

# one start for each night
NIGHT1 = "2026-12-27T22:17:30Z"
for label, kw in (("still runs", {"status": "in_progress", "conclusion": None}), ("succeeded", {}), ("failed or was refused by the lock", {"conclusion": "failure"}),
                  ("was cancelled", {"conclusion": "cancelled"})):
    for when in ("2026-12-27 23:17", "2026-12-28 04:59"):
        a = Fake()
        a.add("conformance-start.yml", **start_run(NIGHT1, **kw))
        check("a second run at %s after a START that %s does not start" % (when, label), decide(a, now=at(when)) == (False, "STARTED_TONIGHT"))
a = Fake()
a.add("conformance-start.yml", **start_run(NIGHT1))
check("the next night starts again", decide(a, now=at("2026-12-28 22:17")) == (True, "START"))
check("a hand dispatch in the window does not make a second start", decide(a, event="workflow_dispatch", now=at("2026-12-28 01:00")) == (False, "STARTED_TONIGHT"))
a = Fake()
a.add("conformance-start.yml", **start_run("2026-12-27T21:00:00Z"))
a.add("conformance-start.yml", **start_run(NIGHT1, login="someone"))
check("a START of a person, or before the window, is not this night's start", decide(a, now=at("2026-12-27 23:17")) == (True, "START"))

# two runs at once: the concurrency group makes the second one wait. It then sees the START, or (the START list can lag) the dispatch step of the first one
a = Fake()
check("the first of two runs starts", decide(a, now=at("2026-12-27 22:20")) == (True, "START"))
a.add("conformance-nightly.yml", **run(8, SHA, created="2026-12-27T22:19:00Z"))
jobs(a, 8, True)
check("the second of two runs does not start, with the START run not yet listed", decide(a, now=at("2026-12-27 22:21")) == (False, "STARTED_TONIGHT"))
a.add("conformance-start.yml", **start_run("2026-12-27T22:20:30Z"))
check("the second of two runs does not start, with the START run listed", decide(a, now=at("2026-12-27 22:21")) == (False, "STARTED_TONIGHT"))

# the START list survives paging: this night's start of the built-in token is behind 150 newer entries of the same list
a = Fake()
a.add("conformance-start.yml", **start_run(NIGHT1))
for i in range(150):
    a.add("conformance-start.yml", **start_run("2026-12-27T23:%02d:%02dZ" % (i // 60, i % 60), login="someone"))
a.set("/actions/workflows/conformance-start.yml/runs?actor=github-actions%5Bbot%5D&per_page=100&page=1", 200, {"workflow_runs": a.runs["conformance-start.yml"][:100]})
a.set("/actions/workflows/conformance-start.yml/runs?actor=github-actions%5Bbot%5D&per_page=100&page=2", 200, {"workflow_runs": a.runs["conformance-start.yml"][100:]})
check("a START on the second page of the run list is found", decide(a, now=at("2026-12-28 00:01")) == (False, "STARTED_TONIGHT"))
a = Fake()
a.set("/actions/workflows/conformance-start.yml/runs", 200, {"workflow_runs": [start_run(NIGHT1, login="someone")] * 100})


def tried(api, now=NOW):
    try:
        return decide(api, now=now)
    except N.Unreadable:
        return "unreadable"


check("a START list that never ends is unreadable, never a start", tried(a) == "unreadable")
for label, body in (("no created_at", {"actor": {"login": BOTNAME}}), ("no actor", {"created_at": NIGHT1})):
    a = Fake()
    a.set("/actions/workflows/conformance-start.yml/runs", 200, {"workflow_runs": [body]})
    check("a START list entry with %s is unreadable, never a start" % label, tried(a, at("2026-12-27 23:00")) == "unreadable")
for status, body in ((500, None), (500, {"workflow_runs": []}), (404, None), (200, "text"), (200, {}), (200, {"workflow_runs": ["x"]})):
    a = Fake()
    a.set("/actions/workflows/conformance-start.yml/runs", status, body)
    check("a START list answering %s %r is never a start" % (status, body), tried(a) == "unreadable")

a = Fake()
a.set("/issues/4039", 200, {"number": 4039, "labels": [{"name": "window-booked"}]})
check("a booked window skips", decide(a) == (False, "WINDOW_BOOKED"))
check("a booked window skips a hand dispatch too", decide(a, event="workflow_dispatch") == (False, "WINDOW_BOOKED"))
for wf in ("start", "collect"):
    for status in ("queued", "in_progress", "waiting", "pending", "requested"):
        a = Fake()
        a.add("conformance-%s.yml" % wf, **start_run("2026-12-27T15:00:00Z", status=status, conclusion=None, login="someone"))
        check("a %s %s run skips" % (status, wf), decide(a) == (False, "ROUND_BUSY"))

# fail closed: each read, broken, is an Unreadable and never a start
ERR = {"message": "Server Error"}   # the real shape of a GitHub error: a non-200 status with a JSON object


def answers(api):
    try:
        return decide(api)
    except N.Unreadable:
        return "unreadable"


def one_night(sha=OLD, dispatched=True):
    a = Fake()
    nightly(a, 5, "2026-12-26T22:18:00Z", dispatched, sha=sha)
    return a


for path in ("/labels/window-booked", "/issues/4039", "/actions/workflows/conformance-start.yml/runs",
             "/actions/workflows/conformance-collect.yml/runs", "/actions/workflows/conformance-nightly.yml/runs", "/pulls"):
    for status, body in ((500, None), (500, ERR), (404, None), (200, "text"), (200, {})):
        a = one_night()   # the pull list is read only when a nightly START is looked up
        a.set(path, status, body)
        check("%s answering %s %r never starts" % (path, status, body), answers(a) == "unreadable")


def answers_at(api, root):
    try:
        return decide(api, root=root)
    except N.Unreadable:
        return "unreadable"


APP_PR = {"user": {"login": N.APP_LOGIN}, "head": {"ref": "conformance-results/cqaaaa", "repo": {"full_name": N.REPO}}}


def content(text):
    return {"content": base64.b64encode(text.encode()).decode()}


def on_pr(a, sha, **kw):
    a.set("/contents/%scqaaaa.md" % N.RESULT_DIRS[0], 200, content(latency(sha, **kw)))
    a.set("/contents/%scqaaaa.md" % N.RESULT_DIRS[1], 200, content(failures(sha)))


# each body has the right shape, so only the status check refuses it
a = one_night()
a.set("/actions/runs/5/jobs?filter=all&per_page=100", 500, {"jobs": [job(True)]})
check("the job list answering 500 never starts", answers(a) == "unreadable")
a = one_night()
a.set("/pulls", 200, [APP_PR])
on_pr(a, OLD)
a.set("/compare/%s...%s" % (OLD, SHA), 500, {"status": "ahead", "files": []})
check("the compare answering 500 never starts", answers(a) == "unreadable")
a = one_night()
a.set("/pulls", 200, [APP_PR])
on_pr(a, OLD)
a.set("/contents/%scqaaaa.md" % N.RESULT_DIRS[0], 500, content(latency(OLD)))
a.set("/compare/%s...%s" % (OLD, SHA), 200, {"status": "ahead", "files": []})   # without it the compare would refuse, not the file
check("a result file answering 500 never starts", answers(a) == "unreadable")

# a re-run of a night replaces no earlier attempt: every attempt is read
a = one_night(SHA, dispatched=False)
a.add("conformance-start.yml", **start_run("2026-12-26T22:19:00Z"))
a.set("/actions/runs/5/jobs", 200, {"jobs": [job(False, "ROUND_BUSY")]})   # what the API gives without filter=all
a.set("/actions/runs/5/jobs?filter=all&per_page=100", 200, {"jobs": [job(True), job(False, "ROUND_BUSY")]})
a.set("/pulls", 200, [APP_PR])
on_pr(a, SHA)
check("a dispatch of an earlier attempt still counts", decide(a) == (False, "MAIN_NOT_MOVED"))
a = one_night()
a.set("/actions/runs/5/jobs?filter=all&per_page=100", 200, {"jobs": [{"steps": []}]})
check("a green nightly run with no decide step is unreadable, not a skip", answers(a) == "unreadable")
a = Fake()
a.add("conformance-nightly.yml", **run(5, conclusion="cancelled", created="2026-12-27T22:17:00Z"))
a.set("/actions/runs/5/jobs?filter=all&per_page=100", 200, {"jobs": []})
check("a cancelled nightly run with no job does not wedge the next hours", decide(a) == (True, "START"))

# more than one page of open pull requests
others = [{"user": {"login": "someone"}, "head": {"ref": "x", "repo": {"full_name": N.REPO}}}] * 100
a = one_night(SHA)
a.set("/pulls?state=open&per_page=100&page=1", 200, others)
a.set("/pulls?state=open&per_page=100&page=2", 200, [APP_PR])
on_pr(a, SHA)
check("a results PR on the second page of open PRs counts", decide(a) == (False, "MAIN_NOT_MOVED"))
a = one_night(SHA)
a.set("/pulls", 200, others)
check("a pull list that never ends is unreadable", answers(a) == "unreadable")

# main did not move
a = one_night(SHA)
with tempfile.TemporaryDirectory() as tmp:
    root = results_tree(tmp, SHA)
    check("the same commit with a measured result skips", decide(a, root=root) == (False, "MAIN_NOT_MOVED"))
    check("and skips each hour of the night", [decide(a, root=root, now=at(w)) for w in ("2026-12-27 23:59", "2026-12-28 00:01", "2026-12-28 04:59")] == [(False, "MAIN_NOT_MOVED")] * 3)
    check("the same commit with no result starts again", decide(a) == (True, "START"))
with tempfile.TemporaryDirectory() as tmp:
    check("a result with no measured row is not a measurement", decide(a, root=results_tree(tmp, SHA, state="ARM_NOT_RUN")) == (True, "START"))
with tempfile.TemporaryDirectory() as tmp:
    check("a full round result is not a nightly result", decide(a, root=results_tree(tmp, SHA, mode="round")) == (True, "START"))
# a night is measured only when every planned arm and row of BOTH kinds gave a result
PARTIAL = [("one suite arm with no report", {"fail_kw": {"unread": ((N.KINDS[0], "wc"),)}}),
           ("one suite arm with failed tests whose names could not be read", {"fail_kw": {"lost": ((N.KINDS[0], "wc"),)}}),
           ("one latency row not measured", {"bad_row": (N.KINDS[1], "cached", 100)}),
           ("only one of the two kinds", {"kinds": N.KINDS[:1]})]
for label, kw in PARTIAL:
    with tempfile.TemporaryDirectory() as tmp:
        check("%s: the commit is measured again" % label, decide(a, root=results_tree(tmp, SHA, **kw)) == (True, "START"))
with tempfile.TemporaryDirectory() as tmp:
    check("a full result of another commit is not this commit's result", answers_at(a, results_tree(tmp, OLD)) == (True, "START"))
# many quiet hours do not push the last measured start out of sight
for i in range(300):
    nightly(a, 1000 + i, "2026-12-27T%02d:%02d:00Z" % (i // 60, i % 60), code="MAIN_NOT_MOVED", sha=SHA)
with tempfile.TemporaryDirectory() as tmp:
    a.calls = []
    check("300 quiet hours after a measured start: still not moved", decide(a, root=results_tree(tmp, SHA)) == (False, "MAIN_NOT_MOVED"))
    check("and a quiet hour stays cheap (%d calls)" % len(a.calls), len(a.calls) < 25)
a = Fake()
nightly(a, 5, "2026-12-25T22:18:00Z", True, sha=OLD)
nightly(a, 6, "2026-12-26T22:18:00Z", False, sha=SHA)


def compare(*files, status="ahead"):
    a.set("/compare/%s...%s" % (OLD, SHA), 200, {"status": status, "files": [{"filename": f} for f in files]})


with tempfile.TemporaryDirectory() as tmp:
    root = results_tree(tmp, OLD)
    compare("docs/results.md", "README.md", *[d + "cqaaaa.md" for d in N.RESULT_DIRS])
    check("only result files since the last measured nightly: skip", decide(a, root=root) == (False, "MAIN_NOT_MOVED"))
    compare("docs/results.md", "runtime/index/boot.mjs")
    check("a product file since the last measured nightly: start", decide(a, root=root) == (True, "START"))
    for status in ("behind", "diverged"):
        compare("docs/results.md", status=status)
        check("a main that is %s the last measured commit counts as a move" % status, decide(a, root=root) == (True, "START"))
    a.set("/compare/%s...%s" % (OLD, SHA), 200, {"status": "ahead", "files": [{"filename": N.RESULT_DIRS[0] + "x.md", "status": "renamed", "previous_filename": "runtime/index/boot.mjs"}]})
    check("a product file renamed into a result folder counts as a move", decide(a, root=root) == (True, "START"))
    # mythos-2: every path a results PR may write is a result file here. The paths come from results.py, so a new one turns this red.
    with open(RS.__file__) as f:
        names = sorted(set(re.findall(r"\b((?:[A-Za-z_]+\.)?[A-Z_]*_PATH_RE)\b", f.read())))
    written = list(RS.ALLOWED_PATHS)
    for name in names:
        regex = RS
        for part in name.split("."):
            regex = getattr(regex, part)
        example = regex.pattern.replace("cq[a-z0-9]{4}", "cqaaaa").replace("\\.", ".")
        check("an example path of results.py %s can be built" % name, regex.fullmatch(example) is not None)
        written.append(example)
    check("results.py has the latency and failing-test patterns (%s)" % " ".join(names), {"LATENCY_PATH_RE", "FAILURES_PATH_RE"} <= set(names))
    for path in written:
        compare(path)
        check("a results PR path does not count as a move: %s" % path, decide(a, root=root) == (False, "MAIN_NOT_MOVED"))
    compare("docs/guide/limits.md")
    check("a doc that no round writes counts as a move", decide(a, root=root) == (True, "START"))
    compare(*["%sx%d.md" % (N.RESULT_DIRS[0], i) for i in range(300)])
    check("a file list at the API cap counts as a move", decide(a, root=root) == (True, "START"))

# the result can sit on an open results PR of the App, and only of the App in this repo
a = one_night(SHA)
pr = APP_PR
a.set("/pulls", 200, [pr])
on_pr(a, SHA)
check("a result on an open results PR counts", decide(a) == (False, "MAIN_NOT_MOVED"))
on_pr(a, SHA, bad_row=(N.KINDS[0], "browse", 1))
check("a part result on an open results PR does not count", decide(a) == (True, "START"))
on_pr(a, SHA)
a.set("/pulls", 200, [dict(pr, user={"login": "someone"})])
check("a results branch of another author does not count", decide(a) == (True, "START"))
a.set("/pulls", 200, [dict(pr, head={"ref": "conformance-results/cqaaaa", "repo": {"full_name": "someone/pagefeather"}})])
check("a results branch of a fork does not count", decide(a) == (True, "START"))

# mythos-3: a re-run of a scheduled run keeps its event and its old commit
a = Fake()
try:
    got = N.decide(a, "schedule", "refs/heads/main", SHA, NOW, "", armed=True, attempt="2")
except TypeError:
    got = "no attempt argument"
check("a re-run of a scheduled run never starts, with no API call", got == (False, "RERUN") and a.calls == [])
with tempfile.TemporaryDirectory() as tmp:
    out = os.path.join(tmp, "out")
    env = {"GITHUB_OUTPUT": out, "GITHUB_EVENT_NAME": "schedule", "GITHUB_REF": "refs/heads/main", "GITHUB_SHA": SHA}
    for attempt, want in (("2", "go=no\ncode=RERUN\n"), ("", "go=no\ncode=RERUN\n"), ("1", "go=yes\ncode=START\n")):
        open(out, "w").close()
        N.main(["decide"], dict(env, GITHUB_RUN_ATTEMPT=attempt), Fake(), now=NOW, root=tmp, armed=True)
        check("main() reads the run attempt %r" % attempt, open(out).read() == want)
    open(out, "w").close()
    N.main(["decide"], dict(env, GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_RUN_ATTEMPT="2"), Fake(), now=NOW, root=tmp, armed=True)
    check("a hand run is not held by its attempt number", open(out).read() == "go=yes\ncode=START\n")

# the bot filter holds even when the API answers with a run of another login
a = Fake()
a.set("/actions/workflows/conformance-start.yml/runs", 200, {"workflow_runs": [start_run(NIGHT1, login="someone")]})
check("a START of a person that the actor filter lets through is not this night's start", decide(a, now=at("2026-12-27 23:17")) == (True, "START"))
# the run that decides is in the list of nightly runs itself: a run that has not ended is not read
a = Fake()
a.add("conformance-nightly.yml", **run(9, SHA, status="in_progress", conclusion=None, created="2026-12-27T22:19:00Z"))
check("a nightly run that has not ended is not read for its jobs", answers(a) == (True, "START"))
# the last measured start is looked for past a newer start that left no result
a = Fake()
nightly(a, 5, "2026-12-25T22:18:00Z", True, sha=SHA)
nightly(a, 6, "2026-12-26T22:18:00Z", True, sha=OLD)
a.set("/compare/%s...%s" % (OLD, SHA), 200, {"status": "ahead", "files": [{"filename": "runtime/x"}]})
with tempfile.TemporaryDirectory() as tmp:
    check("a start with no result does not hide the measured one before it", decide(a, root=results_tree(tmp, SHA)) == (False, "MAIN_NOT_MOVED"))


# the real HTTP client: a GET is retried once on a 5xx, a POST is sent once (N22)
class Answer(io.BytesIO):
    status = 200


def http(method, *codes):
    """(status, calls) of one N.github() request against an opener that answers `codes` in turn."""
    left, calls = list(codes), []

    def opener(req, timeout):
        calls.append(req.get_method())
        code = left.pop(0)
        if code != 200:
            raise urllib.error.HTTPError(req.full_url, code, "", {}, None)
        return Answer(b"{}")

    real = N.urllib.request.urlopen, N.time.sleep
    N.urllib.request.urlopen, N.time.sleep = opener, lambda s: None
    try:
        return N.github("t")(method, "/x")[0], len(calls)
    finally:
        N.urllib.request.urlopen, N.time.sleep = real


check("a GET with a 5xx is retried once", http("GET", 502, 200) == (200, 2))
check("a GET with a second 5xx gives up", http("GET", 502, 502, 200) == (502, 2))
check("a GET with a 4xx is not retried", http("GET", 404, 200) == (404, 1))
check("a POST is sent once", http("POST", 502, 200) == (502, 1))

# main(): a refusal is a red run with go=no, a skip is green with go=no
with tempfile.TemporaryDirectory() as tmp:
    env = {"GITHUB_OUTPUT": os.path.join(tmp, "out"), "GITHUB_STEP_SUMMARY": os.path.join(tmp, "sum"), "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main", "GITHUB_SHA": SHA}
    broken = Fake()
    broken.set("/issues/4039", 500, None)
    check("an unreadable state exits 1", N.main(["decide"], env, broken) == 1)
    check("and says go=no", open(env["GITHUB_OUTPUT"]).read() == "go=no\ncode=UNREADABLE\n")
    check("and the summary names it", "UNREADABLE" in open(env["GITHUB_STEP_SUMMARY"]).read())
    open(env["GITHUB_OUTPUT"], "w").close()
    booked = Fake()
    booked.set("/issues/4039", 200, {"number": 4039, "labels": [{"name": "window-booked"}]})
    check("a skip exits 0 with go=no and names why", N.main(["decide"], env, booked) == 0 and open(env["GITHUB_OUTPUT"]).read() == "go=no\ncode=WINDOW_BOOKED\n" and "WINDOW_BOOKED" in open(env["GITHUB_STEP_SUMMARY"]).read())
    open(env["GITHUB_OUTPUT"], "w").close()
    free = Fake()
    check("a free hand run says go=yes and posts nothing itself", N.main(["decide"], env, free) == 0 and open(env["GITHUB_OUTPUT"]).read() == "go=yes\ncode=START\n" and free.posts == [])


# ---- watch ------------------------------------------------------------------------------------------------------------
WATCH_NOW = at("2026-12-27 13:47")      # the nights of the 24th, 25th and 26th have ended
D24, D25, D26 = "2026-12-24", "2026-12-25", "2026-12-26"


def watch(a, event="schedule", armed=True, root=None, now=WATCH_NOW):
    with tempfile.TemporaryDirectory() as empty:
        return N.watch(a, event, now, root or empty, armed=armed)


def codes(alerts):
    return [c for c, _ in alerts]


def week(skip=()):
    """Three quiet nights, an older run (the workflow existed) and an hour of today. `skip` is the nights a test fills itself."""
    a = Fake()
    nightly(a, 1, "2026-12-20T22:18:00Z", code="MAIN_NOT_MOVED")
    nightly(a, 2, "2026-12-27T12:20:00Z", code="OUT_OF_HOURS")
    for i, day in enumerate((D24, D25, D26)):
        if day not in skip:
            nightly(a, 10 + i, day + "T22:18:00Z", code="MAIN_NOT_MOVED")
    return a


check("not armed: the scheduled watch is silent", watch(Fake(), armed=False) == [])
check("not armed: a hand run of the watch still looks (the fire test)", codes(watch(Fake(), event="workflow_dispatch", armed=False)) == ["NO_NIGHTLY_RUN"])
check("no nightly run at all: no night before the first run is called lost", watch(Fake()) == [("NO_NIGHTLY_RUN", {})])
check("quiet nights are correct nights", watch(week()) == [])
check("a no-op hour of today is no alert and no result", watch(week(), now=at("2026-12-27 13:47")) == [])
a = week()
a.runs["conformance-nightly.yml"] = [r for r in a.runs["conformance-nightly.yml"] if r["id"] != 2 and r["created_at"] < "2026-12-25"]
got = watch(a)
check("a scheduler that stopped: the alert, and each night with no run is named", codes(got) == ["NO_NIGHTLY_RUN", "NO_START"]
      and got[1][1] == {"[night %s]" % D26: "NO_RUN", "[night %s]" % D25: "NO_RUN"})
for label, kw in (("a red", {"conclusion": "failure"}), ("a stuck", {"status": "in_progress", "conclusion": None})):
    a = week()
    nightly(a, 30, "2026-12-27T02:17:00Z", **kw)
    nightly(a, 31, "2026-12-27T03:17:00Z", code="STARTED_TONIGHT")
    check("%s hour is seen although a later hour is green" % label, "NIGHTLY_RUN_RED" in codes(watch(a)))
a = week()
nightly(a, 30, "2026-12-25T12:17:00Z", conclusion="failure")
check("a red hour older than 26 h, inside the nights looked at, is still named by its run", watch(a) == [("NIGHTLY_RUN_RED", {"[run 30]": ""})])
a.issues = [{"number": 7, "title": "conformance nightly: NIGHTLY_RUN_RED", "body": "x [run 30]", "state": "closed"}]
with tempfile.TemporaryDirectory() as empty:
    check("and is told one time", N.main(["watch"], {"GITHUB_EVENT_NAME": "workflow_dispatch"}, a, now=WATCH_NOW, root=empty) == 1 and a.posts == [])
a = week()
nightly(a, 30, "2026-12-27T13:40:00Z", status="in_progress", conclusion=None)
check("an hour that runs now is not red", watch(a) == [])

# a night with no start
a = week(skip=(D25,))
nightly(a, 40, D25 + "T23:17:00Z", code="ROUND_BUSY")
nightly(a, 41, "2026-12-26T01:17:00Z", code="WINDOW_BOOKED")
nightly(a, 42, "2026-12-26T02:17:00Z", code="ROUND_BUSY")
nightly(a, 43, "2026-12-26T09:17:00Z", code="OUT_OF_HOURS")
check("a night with no start is named with its codes; an hour after 05:00 is not of it", watch(a) == [("NO_START", {"[night %s]" % D25: "ROUND_BUSY, WINDOW_BOOKED"})])
for code in [c for c in N.SKIP_CODES if c != "MAIN_NOT_MOVED"]:
    a = week(skip=(D26,))
    nightly(a, 40, D26 + "T22:17:00Z", code=code)
    check("one %s night is named" % code, watch(a) == [("NO_START", {"[night %s]" % D26: code})])
a = week(skip=(D26,))
nightly(a, 40, D26 + "T22:17:00Z", code="ROUND_BUSY")
nightly(a, 41, "2026-12-27T00:17:00Z", code="MAIN_NOT_MOVED")
check("a night where main did not move is not named, also after a busy hour", watch(a) == [])
for label, later in (("a booked window", {"code": "WINDOW_BOOKED"}), ("a busy round", {"code": "ROUND_BUSY"}), ("a red hour", {"conclusion": "failure"})):
    a = week(skip=(D26,))
    nightly(a, 40, D26 + "T22:17:00Z", code="MAIN_NOT_MOVED")
    nightly(a, 41, "2026-12-27T04:17:00Z", sha=SHA, **later)
    got = dict(watch(a))
    check("a quiet hour and then %s: the night has no start and is named" % label, "[night %s]" % D26 in got.get("NO_START", {}))
a = week(skip=(D26,))
nightly(a, 40, D26 + "T22:17:00Z", code="MAIN_NOT_MOVED")
nightly(a, 41, "2026-12-27T05:05:00Z", code="OUT_OF_HOURS")
check("a run delivered just after 05:00 does not make a quiet night a lost one", watch(a) == [])
check("a night that has not ended is not judged", not any("[night %s]" % D26 in notes for _, notes in watch(week(skip=(D26,)), now=at("2026-12-27 05:30"))))
check("and is judged from 06:00", watch(week(skip=(D26,)), now=at("2026-12-27 06:00")) == [("NO_START", {"[night %s]" % D26: "NO_RUN"})])
a = week(skip=(D25,))
a.add("conformance-start.yml", **start_run("2026-12-25T22:00:00Z", login="someone"))
check("a START of a person does not stand in for the nightly's", codes(watch(a)) == ["NO_START"])

# a night with a start and no result
for label, kw in (("succeeded", {}), ("failed or was refused", {"conclusion": "failure"})):
    a = week(skip=(D25,))
    nightly(a, 50, D25 + "T23:17:00Z", True, sha=SHA)
    a.runs["conformance-start.yml"][0].update(kw)
    check("a night whose START %s and left no result is named" % label, watch(a) == [("NO_RESULT", {"[night %s]" % D25: ""})])
    with tempfile.TemporaryDirectory() as tmp:
        check("the same night with its result is not", watch(a, root=results_tree(tmp, SHA)) == [])
    with tempfile.TemporaryDirectory() as tmp:
        check("a part result is NO_RESULT", codes(watch(a, root=results_tree(tmp, SHA, bad_row=(N.KINDS[0], "browse", 1)))) == ["NO_RESULT"])
    with tempfile.TemporaryDirectory() as tmp:
        check("a full result of another commit does not quiet the watch", codes(watch(a, root=results_tree(tmp, OLD))) == ["NO_RESULT"])
a = week(skip=(D25,))
nightly(a, 50, "2026-12-26T04:59:00Z", True, sha=SHA)     # its START is created at 05:00
check("a start just before 05:00 belongs to the night of the day before", watch(a) == [("NO_RESULT", {"[night %s]" % D25: ""})])
a = week(skip=(D25,))
a.add("conformance-start.yml", **start_run("2026-12-26T05:10:00Z"))
check("a START created at 05:10 is still the start of the night before", codes(watch(a)) == ["NO_RESULT"])
a = week(skip=(D25,))
nightly(a, 50, D25 + "T22:17:00Z", True, sha=SHA)
nightly(a, 51, "2026-12-26T01:17:00Z", True, sha=OLD)
with tempfile.TemporaryDirectory() as tmp:
    check("of two STARTs of one night the first one is judged", watch(a, root=results_tree(tmp, SHA)) == [])
a = week(skip=(D25,))
nightly(a, 50, D25 + "T22:17:00Z", True, sha=SHA)
a.add("conformance-nightly.yml", **run(51, OLD, created="2026-12-25T22:17:30Z"))
jobs(a, 51, False, "STARTED_TONIGHT")
with tempfile.TemporaryDirectory() as tmp:
    check("the commit of a START is the one of the run that dispatched, not of the newest run", watch(a, root=results_tree(tmp, SHA)) == [])
a = week(skip=(D26,))
nightly(a, 50, D26 + "T22:18:00Z", True, sha=SHA)
check("a round whose lock can still be held is not judged yet", watch(a) == [])
check("and is judged the next day", watch(a, now=WATCH_NOW + 86400)[-1] == ("NO_RESULT", {"[night %s]" % D26: ""}))
a = week()
nightly(a, 50, "2026-12-23T23:17:00Z", True, sha=SHA)
check("a night older than the look back is not judged again", watch(a) == [])

# the run list of the watch survives paging
a = week(skip=(D24,))
nightly(a, 60, D24 + "T22:17:00Z", code="ROUND_BUSY")
for i in range(250):
    a.add("conformance-nightly.yml", **run(2000 + i, created="2026-12-27T%02d:%02d:00Z" % (6 + i // 60, i % 60)))
    jobs(a, 2000 + i, False, "OUT_OF_HOURS")
check("a night behind 250 newer runs is still read", watch(a) == [("NO_START", {"[night %s]" % D24: "ROUND_BUSY"})])
a = week()
a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [run(1, created="2026-12-27T12:00:00Z")] * 100})
try:
    watch(a)
    check("a run list that never ends is unreadable", False)
except N.Unreadable:
    check("a run list that never ends is unreadable", True)


# each night is told ONE time: the next watch of the same night adds no comment (the run stays red)
TITLE = "conformance nightly: NO_START"
BOT = {"login": BOTNAME}
MARK25, MARK26 = "[night %s]" % D25, "[night %s]" % D26


def told(body=None, comments=(200, []), state="open", lost=(D25,), closed_answer=None):
    a = week(skip=lost)
    for i, day in enumerate(lost):
        nightly(a, 40 + i, day + "T22:17:00Z", code="ROUND_BUSY")
    if body is not None:
        a.issues = [{"number": 7, "title": TITLE, "body": body, "state": state}]
        a.set("/issues/7/comments", *comments)
    if closed_answer:
        a.set("/issues?state=closed&creator=github-actions%5Bbot%5D&sort=updated&per_page=100", *closed_answer)
    out = io.StringIO()
    with contextlib.redirect_stdout(out), tempfile.TemporaryDirectory() as empty:   # no committed result file of this checkout can count
        rc = N.main(["watch"], {"GITHUB_EVENT_NAME": "workflow_dispatch"}, a, now=WATCH_NOW, root=empty)
    return rc, [(p, b["body"]) for p, b in a.posts], a


rc, posts, a = told()
check("the first alert opens one issue, assigned, that names the night and its codes", rc == 1 and [p for p, _ in posts] == ["/issues"] and a.posts[0][1]["title"] == TITLE
      and a.posts[0][1]["assignees"] == ["skyphusion-mackaye"] and MARK25 + " skip codes: ROUND_BUSY" in posts[0][1])
check("a night named in the issue body is not told again", told("x " + MARK25)[:2] == (1, []))
check("a night named in a comment of the bot is not told again", told("x", (200, [{"user": BOT, "body": MARK25}]))[:2] == (1, []))
check("a night named on an issue that a person closed is not told again", told("x " + MARK25, state="closed")[:2] == (1, []))
check("closed issues that cannot be read do not silence it", [p for p, _ in told("x " + MARK25, state="closed", closed_answer=(500, None))[1]] == ["/issues"])
for label, comments in (("a comment of another login does not silence it", (200, [{"user": {"login": "someone"}, "body": MARK25}])),
                        ("comments that cannot be read do not silence it", (500, ERR))):
    rc, posts, _ = told("x", comments)
    check(label, rc == 1 and [p for p, _ in posts] == ["/issues/7/comments"])
a = week()
a.set("/issues/7/comments?per_page=100&page=1", 200, [{"user": BOT, "body": "y"}] * 100)
a.set("/issues/7/comments?per_page=100&page=2", 200, [{"user": BOT, "body": MARK25}])
check("a night named on the second page of comments is found", any(MARK25 in t for t in N._texts(a, {"number": 7, "body": ""})))
rc, posts, _ = told("x " + MARK25, lost=(D25, D26))
check("a second lost night is told, and only that one", rc == 1 and len(posts) == 1 and MARK26 in posts[0][1] and MARK25 not in posts[0][1])

a = Fake()
a.issues = [{"number": 7, "title": "conformance nightly: NO_NIGHTLY_RUN", "state": "open"}]
check("an open issue of the same title gets a comment, not a twin", N.main(["watch"], {"GITHUB_EVENT_NAME": "workflow_dispatch"}, a, now=WATCH_NOW) == 1 and [p for p, _ in a.posts] == ["/issues/7/comments"])
for path, status, body in (("/actions/workflows/conformance-nightly.yml/runs", 500, None), ("/actions/workflows/conformance-start.yml/runs", 500, None)):
    a = week()
    a.set(path, status, body)
    check("a watch that cannot read %s is red and posts nothing" % path, N.main(["watch"], {"GITHUB_EVENT_NAME": "schedule"}, a, now=WATCH_NOW, armed=True) == 1 and a.posts == [])


# ---- the constants and the header numbers ------------------------------------------------------------------------------
def read(name):
    with open(os.path.join(WFDIR, name)) as f:
        return f.read()


nightly_wf, watch_wf, start_wf = read("conformance-nightly.yml"), read("conformance-nightly-watch.yml"), read("conformance-start.yml")
check("two kinds, both real", len(N.KINDS) == 2 == len(set(N.KINDS)) and set(N.KINDS) <= set(K.KIND_NAMES))
check("one built-in database kind and one MySQL kind", sorted(K.BY_NAME[k].server is None for k in N.KINDS) == [False, True])
night = P.make_plan("cqaaaa", SHA, N.MODE, ",".join(N.KINDS))["plan"]["jobs"]
boxes = len(night) * (1 + K.RERUNS_PER_BOX)
box_s = sum(K.budget(j["inputs"]) for j in night) * (1 + K.RERUNS_PER_BOX)
lock_s = max(j["token_ttl_s"] for j in night) + T.DEADLINE_SLACK_S
# The header holds the numbers with and without the repeat runs of #4732; kinds.py holds only one of the two, by which PR is merged.
has_repeats = hasattr(K, "REPEAT_ARM_S")
suite = [sum(x in K.SUITE_ARMS for x in j["inputs"]["ARMS"].split()) for j in night]
extra_box_s = sum(suite) * N.REPEAT_ARM_MAX_S * (1 + K.RERUNS_PER_BOX)
extra_lock_s = max(suite) * N.REPEAT_ARM_MAX_S
base_box_s, base_lock_s = box_s - (extra_box_s if has_repeats else 0), lock_s - (extra_lock_s if has_repeats else 0)
check("the header states the worst case boxes and box seconds", "Worst case of one night: %d boxes and %d box seconds" % (boxes, base_box_s) in nightly_wf)
check("the header states them with the repeat runs", "With the repeat runs of #4732: %d boxes and %d box seconds" % (boxes, base_box_s + extra_box_s) in nightly_wf)
check("the header states the longest planned lock time, with and without the repeat runs", "Longest planned lock: %d s" % base_lock_s in nightly_wf
      and "with the repeat runs %d s" % (base_lock_s + extra_lock_s) in nightly_wf)
check("a result is judged only after the longest planned lock, repeat runs included", N.RESULT_DUE_S == base_lock_s + extra_lock_s)
check("the repeat time of one arm is the one of kinds.py, when kinds.py has it", not has_repeats or K.REPEAT_ARM_S == N.REPEAT_ARM_MAX_S)
with open(os.path.join(HERE, "..", "box-job.sh")) as f:
    kill = re.search(r"\bREPEAT_KILL_S=([0-9]+)", f.read())
check("the kill time left out of the normal length is the one of box-job.sh, when it has it", (kill is None) == (not has_repeats) and (kill is None or int(kill.group(1)) == N.REPEAT_KILL_S))
check("the normal length is a canary plus the repeat time limits of the box with the most suite arms", N.NORMAL_S == N.CANARY_MEASURED_S + max(suite) * N.REPEAT_LIMIT_S)
check("the normal end of a start at 05:00 is before 13:00 UTC", N.LATEST_START_S + N.NORMAL_S < N.NORMAL_END_LIMIT_S == 13 * 3600)
end = N.LATEST_START_S + N.NORMAL_S
before = "%02d:%02d UTC" % divmod(-(-end // 60), 60)       # rounded UP: a minute that is not yet over is not "by"
for name in ("conformance-nightly.yml", "conformance-nightly-watch.yml"):
    check("%s states the normal end of the latest start as before %s" % (name, before), "before " + before in read(name))
check("the header states the normal length", "Normal end (#4765): %d s after a start" % N.NORMAL_S in nightly_wf)
check("the window is 22:00 to 05:00 UTC", (N.EARLIEST_START_S, N.LATEST_START_S) == (22 * 3600, 5 * 3600))
check("the header states the measured delivery delay of the scheduler", "5.5 to 10.7 h" in nightly_wf)
m = re.search(r'cron: "([0-9]+) \* \* \* \*"', nightly_wf)
check("the cron runs each hour, not at minute 0", m is not None and 0 < int(m.group(1)) < 60)
w = re.search(r'cron: "([0-9]+) ([0-9]+) \* \* \*"', watch_wf)
check("the watch runs after the normal end of the latest start", w and int(w.group(2)) * 3600 + int(w.group(1)) * 60 > N.LATEST_START_S + N.NORMAL_S)


# ---- structure of the nightly workflow (N19, N20, N22) -----------------------------------------------------------------
def code_of(text):
    return "\n".join(re.sub(r"\s+#.*$", "", l) for l in text.splitlines() if not l.lstrip().startswith("#"))


def shared_problems(body, expressions):
    """The rules of both files: each holds a write token (SM-06 triggers, SM-07 pinned checkout only, SM-08 no text from an event in an expression)."""
    bad = []
    on = re.search(r"^on:\n((?:  .*\n|\n)+)", body + "\n", re.M)
    if not on or set(re.findall(r"^  ([a-z_]+):", on.group(1), re.M)) != {"schedule", "workflow_dispatch"}:
        bad.append("triggers")
    for u in re.findall(r"uses:\s*(\S+)", body):
        if not re.fullmatch(r"actions/checkout@[0-9a-f]{40}", u):
            bad.append("action")
    for e in re.findall(r"\$\{\{\s*(.*?)\s*\}\}", body):
        if e not in expressions:
            bad.append("expression")
    return bad


def problems(text):
    body = code_of(text)
    bad = shared_problems(body, ["github.token", "github.repository", "steps.decide.outputs.go == 'yes'"] + ["steps.decide.outputs.code == '%s'" % c for c in N.SKIP_CODES])
    if len(re.findall(r"cron:", body)) != 1:
        bad.append("one-cron-line")
    if re.search(r"^  workflow_dispatch:\n    ", body, re.M):
        bad.append("no-inputs")
    if not re.search(r"^permissions: \{\}$", body, re.M):
        bad.append("top-permissions")
    if not re.search(r"^concurrency:\n  group: conformance-nightly\n  cancel-in-progress: false$", body, re.M):
        bad.append("one-run-at-a-time")
    if not re.search(r"^    permissions:\n      actions: write\n      contents: read\n      issues: read\n      pull-requests: read\n    [a-z]", body, re.M) or len(re.findall(r": write\b", body)) != 1:
        bad.append("only-write-is-actions")
    if re.search(r"secrets\.|secrets:|environment:|\bvars\.|private[-_]key|app[-_]id|PAT\b", body):
        bad.append("secret-environment-vars-or-app")
    for c in N.SKIP_CODES:
        step = """      - name: "%s"\n        if: ${{ steps.decide.outputs.code == '%s' }}\n        run: "true"\n""" % (N.SKIP_STEP % c, c)
        if step not in body + "\n":
            bad.append("skip-step")
    if "- name: %s\n" % N.DECIDE_STEP not in body:
        bad.append("decide-step")
    if len(re.findall(r"(?<![\w.-])gh\s+[a-z]", body)) != 1 or re.search(r"\b(curl|wget)\b", body):
        bad.append("one-gh-call")
    if re.findall(r"ref=[^ ]+", body) != ["ref=main"]:
        bad.append("ref-main")
    want = ("""gh api --silent --method POST "repos/$GH_REPO/actions/workflows/conformance-start.yml/dispatches" -f ref=main """
            """-f "inputs[sha]=$GITHUB_SHA" -f 'inputs[mode]=%s' -f 'inputs[kinds]=%s' >/dev/null 2>&1""" % (N.MODE, ",".join(N.KINDS)))
    if body.count("dispatches") != 1 or want not in body:
        bad.append("dispatch-line")
    if '[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]' not in body:
        bad.append("sha-check")
    if len(re.findall(r"^\s+(?:if ! )?dispatch(?:; then)?$", body, re.M)) != 2 or re.search(r"\b(for|while|until)\b.*\bdo\b", body):
        bad.append("one-retry-no-loop")
    if "- name: %s\n        if: ${{ steps.decide.outputs.go == 'yes' }}" % N.DISPATCH_STEP not in body:
        bad.append("dispatch-only-on-go")
    return sorted(set(bad))


def watch_problems(text):
    body = code_of(text)
    bad = shared_problems(body, ["github.token"])
    if not re.search(r"^permissions: \{\}$", body, re.M):
        bad.append("top-permissions")
    if re.findall(r"^      ([a-z-]+): (read|write)$", body, re.M) != [("actions", "read"), ("contents", "read"), ("issues", "write"), ("pull-requests", "read")]:
        bad.append("permissions")
    if re.search(r"secrets\.|environment:|\bvars\.|dispatches", body):
        bad.append("secret-or-dispatch")
    return bad


for name, fn, text, mutants in (
    ("nightly", problems, nightly_wf, (
        ("triggers", "  workflow_dispatch:\n", "  workflow_dispatch:\n  issue_comment:\n"),
        ("one-cron-line", '    - cron: "17 * * * *"\n', '    - cron: "17 * * * *"\n    - cron: "47 * * * *"\n'),
        ("one-run-at-a-time", "  cancel-in-progress: false\n", "  cancel-in-progress: true\n"),
        ("one-run-at-a-time", "  group: conformance-nightly\n", "  group: conformance-nightly-${{ github.run_id }}\n"),
        ("no-inputs", "  workflow_dispatch:\n", "  workflow_dispatch:\n    inputs:\n      kinds:\n        type: string\n"),
        ("top-permissions", "\npermissions: {}\n", "\npermissions: write-all\n"),
        ("only-write-is-actions", "      contents: read\n", "      contents: write\n"),
        ("only-write-is-actions", "      issues: read\n", "      issues: write\n"),
        ("secret-environment-vars-or-app", "GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ secrets.PAT }}"),
        ("secret-environment-vars-or-app", "    steps:\n", "    environment: conformance\n    steps:\n"),
        ("secret-environment-vars-or-app", "GH_REPO: ${{ github.repository }}", "GH_REPO: ${{ vars.REPO }}"),
        ("action", "    steps:\n", "    steps:\n      - uses: actions/create-github-app-token@v1\n"),
        ("expression", "GH_REPO: ${{ github.repository }}", "GH_REPO: ${{ github.event.issue.title }}"),
        ("ref-main", "-f ref=main", '-f "ref=$GITHUB_REF"'),
        ("dispatch-line", "'inputs[kinds]=p-approach-a,w-b-dosql'", "'inputs[kinds]=p-approach-a,w-b-dosql,w-kind-a'"),
        ("dispatch-line", "'inputs[mode]=canary'", '"inputs[mode]=${{ inputs.mode }}"'),
        ("sha-check", '[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]', "true"),
        ("one-retry-no-loop", "            dispatch\n          fi", "            while true; do dispatch; done\n          fi"),
        ("dispatch-only-on-go", "if: ${{ steps.decide.outputs.go == 'yes' }}", "if: ${{ always() }}"),
        ("skip-step", "if: ${{ steps.decide.outputs.code == 'ROUND_BUSY' }}", "if: ${{ steps.decide.outputs.code == 'MAIN_NOT_MOVED' }}"),
        ("decide-step", "- name: Decide whether to start tonight", "- name: Decide"),
        ("one-gh-call", "            dispatch\n          fi", "            dispatch\n            gh workflow run conformance-start.yml --ref main\n          fi"),
        ("one-gh-call", "            dispatch\n          fi", "            dispatch\n            curl -X POST https://api.github.com\n          fi"),
    )),
    ("watch", watch_problems, watch_wf, (
        ("top-permissions", "\npermissions: {}\n", "\npermissions: write-all\n"),
        ("triggers", "  workflow_dispatch:\n", "  workflow_dispatch:\n  issue_comment:\n"),
        ("action", "    steps:\n", "    steps:\n      - uses: someone/thing@v1\n"),
        ("action", "actions/checkout@11d5960a326750d5838078e36cf38b85af677262", "actions/checkout@v4"),
        ("expression", "run: python3 -I tests/conformance/round/nightly.py watch", 'run: echo "${{ github.event.comment.body }}"'),
        ("permissions", "      actions: read\n", "      actions: write\n"),
        ("secret-or-dispatch", "GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ secrets.PAT }}"),
    )),
):
    got = fn(text)
    check("the shipped %s workflow breaks no rule%s" % (name, ": " + ", ".join(got) if got else ""), not got)
    for rule, old, new in mutants:
        check("%s mutation %s: the needle exists" % (name, rule), old in text)
        check("%s mutation %s: the rule goes red" % (name, rule), rule in fn(text.replace(old, new)))


# ---- START opens ONE refusal issue per title (SHOULD 4) -----------------------------------------------------------------
GH = r'''
gh() {
    local verb="$1 $2" flag
    for flag in "$@"; do
        case "$flag" in
            (--state|--author|--search|--json|--jq|--title|--body-file) ;;
            (--*) echo "unknown flag $flag" >&2; return 98 ;;
        esac
    done
    case "$verb" in
        ("issue list") [ -z "${SEARCH_FAILS:-}" ] || return 1
            case "$*" in
                ('issue list --state open --author app/github-actions --search "conformance START refused: ROUND_OPEN" in:title --json number,title --jq '*) ;;
                (*) return 97 ;;
            esac
            jq -r "${!#}" issues.json ;;
        ("issue create") echo '[{"number":17,"title":"conformance START refused: ROUND_OPEN"}]' > issues.json; echo create >> actions ;;
        ("issue comment") echo "comment $3" >> actions ;;
        (*) return 99 ;;
    esac
}
'''
script = textwrap.dedent(start_wf.split("\n  notify:\n", 1)[1].split("        run: |\n", 1)[1].split("\n  kick-collect:\n", 1)[0])
with tempfile.TemporaryDirectory() as tmp:
    open(os.path.join(tmp, "issues.json"), "w").write("[]")
    env = {"PATH": os.environ["PATH"], "RUNNER_TEMP": tmp, "REFUSAL_CODE": "ROUND_OPEN", "REFUSAL_STEP": "lock", "REFUSAL_DETAIL": "", "RUN_URL": "u"}
    codes = [subprocess.run(["bash", "-euo", "pipefail", "-c", GH + script], cwd=tmp, env=env, capture_output=True).returncode for _ in range(2)]
    actions = open(os.path.join(tmp, "actions")).read().split("\n")[:-1] if os.path.exists(os.path.join(tmp, "actions")) else []
    check("START refused twice: one issue and one comment (%s %s)" % (codes, actions), codes == [0, 0] and actions == ["create", "comment 17"])
    os.remove(os.path.join(tmp, "actions"))
    code = subprocess.run(["bash", "-euo", "pipefail", "-c", GH + script], cwd=tmp, env=dict(env, SEARCH_FAILS="1"), capture_output=True).returncode
    actions = open(os.path.join(tmp, "actions")).read().split("\n")[:-1] if os.path.exists(os.path.join(tmp, "actions")) else []
    check("a failed issue search still opens the refusal issue (%s %s)" % (code, actions), code == 0 and actions == ["create"])

print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)
