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

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "ci"))
sys.dont_write_bytecode = True
import failure_rows as F  # noqa: E402
import latency_rows as L  # noqa: E402
import kinds as K  # noqa: E402
import nightly as N  # noqa: E402
import plan as P  # noqa: E402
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


def failures(sha, mode="canary", kinds=N.KINDS, unread=()):
    """A failing-test run file, written by the real writer. `unread` holds the (kind, arm) that gave no report."""
    secs = {(k, a): {"state": "NO_REPORT" if (k, a) in unread else "READ", "names": [], "unreadable": 0}
            for k in kinds for a in arms(k) if a in K.SUITE_ARMS}
    return F.render_file({"tag": "cqaaaa", "date": "2026-12-26", "sha": sha, "mode": mode, "sections": secs}).decode()


class Fake:
    """A GitHub with no booked window, no open run and no nightly yet. `set` replaces one answer; every POST is kept."""

    def __init__(self):
        self.posts = []
        self.answers = {
            "/labels/window-booked": (200, {"name": "window-booked"}),
            "/issues/4039": (200, {"number": 4039, "labels": []}),
            "/actions/workflows/conformance-start.yml/runs": (200, {"workflow_runs": [{"status": "completed"}]}),
            "/actions/workflows/conformance-collect.yml/runs": (200, {"workflow_runs": [{"status": "completed"}]}),
            "/actions/workflows/conformance-nightly.yml/runs": (200, {"workflow_runs": []}),
            "/pulls": (200, []),
            "/issues": (200, []),
        }

    def set(self, path, status, body):
        self.answers[path] = (status, body)

    def __call__(self, method, path, body=None):
        full = path[len(R):]
        path = full.split("?")[0]
        if method == "POST":
            self.posts.append((path, body))
            return 201, {"number": 9}
        if full in self.answers:   # an answer for one exact query wins
            return self.answers[full]
        return self.answers.get(path, (404, None))


def decide(api, event="schedule", now=NOW, armed=True, ref="refs/heads/main", root=None):
    with tempfile.TemporaryDirectory() as empty:
        return N.decide(api, event, ref, SHA, now, root or empty, armed=armed)


def run(rid, sha=OLD, event="schedule", conclusion="success", status="completed", created="2026-12-26T22:18:00Z"):
    return {"id": rid, "head_sha": sha, "event": event, "status": status, "conclusion": conclusion, "created_at": created, "head_branch": "main"}


def job(dispatched, code=None, decide_step=True):
    steps = [{"name": N.DECIDE_STEP, "conclusion": "success"}] if decide_step else []
    steps += [{"name": N.SKIP_STEP % c, "conclusion": "success" if c == code else "skipped"} for c in N.SKIP_CODES]
    steps.append({"name": N.DISPATCH_STEP, "conclusion": "success" if dispatched else "skipped"})
    return {"steps": steps}


def jobs(api, rid, dispatched, code=None):
    api.set("/actions/runs/%d/jobs?filter=all&per_page=100" % rid, 200, {"jobs": [job(dispatched, code)]})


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
check("an unarmed scheduled run outside the hours says so (the delivery hours can be seen before the arm)", decide(Fake(), armed=False, now=at("2026-12-28 04:00")) == (False, "OUT_OF_HOURS"))
check("another ref never starts", decide(Fake(), ref="refs/heads/other") == (False, "NOT_MAIN"))
check("an event of another kind never starts", decide(Fake(), event="push") == (False, "NOT_MAIN"))
for when, want in (("2026-12-27 21:59", False), ("2026-12-27 22:00", True), ("2026-12-27 23:30", True), ("2026-12-27 23:31", False), ("2026-12-28 04:00", False)):
    check("a scheduled run at %s UTC %s" % (when, "starts" if want else "is late"), decide(Fake(), now=at(when)) == ((True, "START") if want else (False, "OUT_OF_HOURS")))
check("a hand dispatch has no hour", decide(Fake(), event="workflow_dispatch", now=at("2026-12-27 15:00")) == (True, "START"))

a = Fake()
a.set("/issues/4039", 200, {"number": 4039, "labels": [{"name": "window-booked"}]})
check("a booked window skips", decide(a) == (False, "WINDOW_BOOKED"))
check("a booked window skips a hand dispatch too", decide(a, event="workflow_dispatch") == (False, "WINDOW_BOOKED"))
for wf in ("start", "collect"):
    for status in ("queued", "in_progress", "waiting", "pending", "requested"):
        a = Fake()
        a.set("/actions/workflows/conformance-%s.yml/runs" % wf, 200, {"workflow_runs": [{"status": "completed"}, {"status": status}]})
        check("a %s %s run skips" % (status, wf), decide(a) == (False, "ROUND_BUSY"))

# fail closed: each read, broken, is an Unreadable and never a start
ERR = {"message": "Server Error"}   # the real shape of a GitHub error: a non-200 status with a JSON object


def answers(api):
    try:
        return decide(api)
    except N.Unreadable:
        return "unreadable"


for path in ("/labels/window-booked", "/issues/4039", "/actions/workflows/conformance-start.yml/runs",
             "/actions/workflows/conformance-collect.yml/runs", "/actions/workflows/conformance-nightly.yml/runs", "/pulls"):
    for status, body in ((500, None), (500, ERR), (404, None), (200, "text"), (200, {})):
        a = Fake()
        if path == "/pulls":   # read only when a nightly that started is looked up
            a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [run(5)]})
            jobs(a, 5, True)
        a.set(path, status, body)
        check("%s answering %s %r never starts" % (path, status, body), answers(a) == "unreadable")


def answers_at(api, root):
    try:
        return decide(api, root=root)
    except N.Unreadable:
        return "unreadable"


def one_night(sha=OLD, dispatched=True):
    a = Fake()
    a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [run(5, sha)]})
    jobs(a, 5, dispatched)
    return a


APP_PR = {"user": {"login": N.APP_LOGIN}, "head": {"ref": "conformance-results/cqaaaa", "repo": {"full_name": N.REPO}}}


def content(text):
    return {"content": base64.b64encode(text.encode()).decode()}


def on_pr(a, sha, **kw):
    a.set("/contents/%scqaaaa.md" % N.RESULT_DIRS[0], 200, content(latency(sha, **kw)))
    a.set("/contents/%scqaaaa.md" % N.RESULT_DIRS[1], 200, content(failures(sha)))


# each body has the right shape, so only the status check refuses it
a = one_night()
a.set("/actions/runs/5/jobs", 500, {"jobs": [job(True)]})
a.answers.pop("/actions/runs/5/jobs?filter=all&per_page=100")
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
a.set("/actions/runs/5/jobs", 200, {"jobs": [job(False, "ROUND_BUSY")]})   # what the API gives without filter=all
a.set("/actions/runs/5/jobs?filter=all&per_page=100", 200, {"jobs": [job(True), job(False, "ROUND_BUSY")]})
a.set("/pulls", 200, [APP_PR])
on_pr(a, SHA)
check("a dispatch of an earlier attempt still counts", decide(a) == (False, "MAIN_NOT_MOVED"))
a = one_night()
a.set("/actions/runs/5/jobs?filter=all&per_page=100", 200, {"jobs": [{"steps": []}]})
check("a green nightly run with no decide step is unreadable, not a skip", answers(a) == "unreadable")
a = Fake()
a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [run(5, conclusion="cancelled")]})
a.set("/actions/runs/5/jobs?filter=all&per_page=100", 200, {"jobs": []})
check("a cancelled nightly run with no job does not wedge the next nights", decide(a) == (True, "START"))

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
a = Fake()
a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [run(5, SHA)]})
jobs(a, 5, True)
with tempfile.TemporaryDirectory() as tmp:
    check("the same commit with a measured result skips", decide(a, root=results_tree(tmp, SHA)) == (False, "MAIN_NOT_MOVED"))
    check("the same commit with no result starts again", decide(a) == (True, "START"))
with tempfile.TemporaryDirectory() as tmp:
    check("a result with no measured row is not a measurement", decide(a, root=results_tree(tmp, SHA, state="ARM_NOT_RUN")) == (True, "START"))
with tempfile.TemporaryDirectory() as tmp:
    check("a full round result is not a nightly result", decide(a, root=results_tree(tmp, SHA, mode="round")) == (True, "START"))
# a night is measured only when every planned arm and row of BOTH kinds gave a result
PARTIAL = [("one suite arm with no report", {"fail_kw": {"unread": ((N.KINDS[0], "wc"),)}}),
           ("one latency row not measured", {"bad_row": (N.KINDS[1], "cached", 100)}),
           ("only one of the two kinds", {"kinds": N.KINDS[:1]})]
for label, kw in PARTIAL:
    with tempfile.TemporaryDirectory() as tmp:
        check("%s: the commit is measured again" % label, decide(a, root=results_tree(tmp, SHA, **kw)) == (True, "START"))
with tempfile.TemporaryDirectory() as tmp:
    check("a full result of another commit is not this commit's result", answers_at(a, results_tree(tmp, OLD)) == (True, "START"))
# many quiet nights do not push the last measured nightly out of sight
quiet = [run(100 + i, SHA) for i in range(40)]
a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": quiet + [run(5, SHA)]})
for r in quiet:
    jobs(a, r["id"], False, "MAIN_NOT_MOVED")
with tempfile.TemporaryDirectory() as tmp:
    check("40 skipped nights after a measured one: still not moved", decide(a, root=results_tree(tmp, SHA)) == (False, "MAIN_NOT_MOVED"))
a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [run(6, SHA), run(5, OLD)]})
jobs(a, 6, False)
jobs(a, 5, True)


def compare(*files, status="ahead"):
    a.set("/compare/%s...%s" % (OLD, SHA), 200, {"status": status, "files": [{"filename": f} for f in files]})


with tempfile.TemporaryDirectory() as tmp:
    root = results_tree(tmp, OLD)
    compare("docs/results.md", "README.md", *[d + "cqaaaa.md" for d in N.RESULT_DIRS])
    check("only result files since the last measured nightly: skip", decide(a, root=root) == (False, "MAIN_NOT_MOVED"))
    compare("docs/results.md", "runtime/index/boot.mjs")
    check("a product file since the last measured nightly: start", decide(a, root=root) == (True, "START"))
    compare("docs/guide/limits.md")
    check("a doc that no round writes counts as a move", decide(a, root=root) == (True, "START"))
    compare(*["%sx%d.md" % (N.RESULT_DIRS[0], i) for i in range(300)])
    check("a file list at the API cap counts as a move", decide(a, root=root) == (True, "START"))

# the result can sit on an open results PR of the App, and only of the App in this repo
a = Fake()
a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [run(5, SHA)]})
jobs(a, 5, True)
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
WATCH_NOW = at("2026-12-27 13:47")


def watch(a, event="schedule", armed=True, root=None):
    with tempfile.TemporaryDirectory() as empty:
        return N.watch(a, event, WATCH_NOW, root or empty, armed=armed)


def nights(*entries):
    a = Fake()
    a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [e[0] for e in entries]})
    for e in entries:
        jobs(a, e[0]["id"], e[1], e[2] if len(e) > 2 else None)
    return a


check("not armed: the scheduled watch is silent", watch(Fake(), armed=False) is None)
check("not armed: a hand run of the watch still looks (the fire test)", watch(Fake(), event="workflow_dispatch", armed=False) == "NO_NIGHTLY_RUN")
check("no nightly run at all", watch(Fake()) == "NO_NIGHTLY_RUN")
check("a nightly run older than 26 h", watch(nights((run(1, created="2026-12-25T22:18:00Z"), True))) == "NO_NIGHTLY_RUN")
check("a red nightly run", watch(nights((run(1, conclusion="failure"), False))) == "NIGHTLY_RUN_RED")
check("a nightly run that did not end", watch(nights((run(1, status="in_progress", conclusion=None), False))) == "NIGHTLY_RUN_RED")
check("a hand dispatched nightly does not stand in for the scheduled one", watch(nights((run(1, event="workflow_dispatch"), True))) == "NO_NIGHTLY_RUN")
a = nights((run(1, SHA), True))
check("a round that was started and has no result", watch(a) == "NO_RESULT")
with tempfile.TemporaryDirectory() as tmp:
    check("a round that was started and has its result", watch(a, root=results_tree(tmp, SHA)) is None)
skipped = lambda i, code="WINDOW_BOOKED": (run(i), False, code)
with tempfile.TemporaryDirectory() as tmp:
    root = results_tree(tmp, SHA)
    check("one skipped night is not an alert", watch(nights(skipped(3), (run(2, SHA), True)), root=root) is None)
    check("two skipped nights are not an alert", watch(nights(skipped(3), skipped(2), (run(1, SHA), True)), root=root) is None)
check("three skipped nights in a row are an alert", watch(nights(skipped(3), skipped(2), skipped(1))) == "SKIPPED_3_NIGHTS")
for code in [c for c in N.SKIP_CODES if c != "MAIN_NOT_MOVED"]:
    check("three %s nights are an alert" % code, watch(nights(skipped(3, code), skipped(2, code), skipped(1, code))) == "SKIPPED_3_NIGHTS")
check("three quiet-main nights are not an alert", watch(nights(*[skipped(i, "MAIN_NOT_MOVED") for i in (3, 2, 1)])) is None)
check("a quiet-main night ends the row of skips", watch(nights(skipped(3), skipped(2, "MAIN_NOT_MOVED"), skipped(1))) is None)
a = nights(skipped(3, "OUT_OF_HOURS"), skipped(2, "ROUND_BUSY"), skipped(1, "WINDOW_BOOKED"))
N.main(["watch"], {"GITHUB_EVENT_NAME": "workflow_dispatch"}, a, now=WATCH_NOW)
check("the skip issue names the code of each night, newest first", len(a.posts) == 1 and "OUT_OF_HOURS, ROUND_BUSY, WINDOW_BOOKED" in a.posts[0][1]["body"])

DAY2, DAY4 = "2026-12-25T22:18:00Z", "2026-12-23T22:18:00Z"
check("an older night with no result is still seen (a missed watch)", watch(nights(skipped(3), (run(2, SHA, created=DAY2), True))) == "NO_RESULT")
check("a night older than 3 days is not judged again", watch(nights(skipped(3), (run(2, SHA, created=DAY4), True))) is None)
check("a round whose lock can still be held is not judged yet", watch(nights((run(2, SHA, created="2026-12-27T12:00:00Z"), True))) is None)
with tempfile.TemporaryDirectory() as tmp:
    check("a part result is NO_RESULT", watch(nights((run(1, SHA), True)), root=results_tree(tmp, SHA, bad_row=(N.KINDS[0], "browse", 1))) == "NO_RESULT")

with tempfile.TemporaryDirectory() as tmp:
    check("a full result of another commit does not quiet the watch", watch(nights((run(1, SHA), True)), root=results_tree(tmp, OLD)) == "NO_RESULT")


# a night with no result is told ONE time: the next watch of the same night adds no comment (the run stays red)
TITLE = "conformance nightly: NO_RESULT"
BOT = {"login": "github-actions[bot]"}


def gap(body="", comments=(200, []), runs=(1,)):
    a = nights(*[(run(i, SHA), True) for i in runs])
    if body is not None:
        a.set("/issues", 200, [{"number": 7, "title": TITLE, "body": body}])
        a.set("/issues/7/comments", *comments)
    with contextlib.redirect_stdout(io.StringIO()), tempfile.TemporaryDirectory() as empty:   # no committed result file of this checkout can count
        rc = N.main(["watch"], {"GITHUB_EVENT_NAME": "workflow_dispatch"}, a, now=WATCH_NOW, root=empty)
    return rc, [(p, b["body"]) for p, b in a.posts]


rc, posts = gap(body=None)
check("the first NO_RESULT issue names the nightly run", rc == 1 and len(posts) == 1 and "[nightly run 1]" in posts[0][1])
check("a night named in the issue body is not told again", gap("x [nightly run 1]") == (1, []))
check("a night named in a comment of the bot is not told again", gap("x", (200, [{"user": BOT, "body": "[nightly run 1]"}])) == (1, []))
for label, comments in (("a comment of another login does not silence it", (200, [{"user": {"login": "someone"}, "body": "[nightly run 1]"}])),
                        ("comments that cannot be read do not silence it", (500, ERR))):
    rc, posts = gap("x", comments)
    check(label, rc == 1 and [p for p, _ in posts] == ["/issues/7/comments"])
rc, posts = gap("x [nightly run 1]", runs=(2, 1))
check("a second night with no result is told, and both are named", rc == 1 and len(posts) == 1 and "[nightly run 2]" in posts[0][1] and "[nightly run 1]" in posts[0][1])

a = Fake()
check("an alert opens one issue, assigned, and exits 1", N.main(["watch"], {"GITHUB_EVENT_NAME": "workflow_dispatch"}, a, now=WATCH_NOW) == 1
      and len(a.posts) == 1 and a.posts[0][0] == "/issues" and a.posts[0][1]["title"] == "conformance nightly: NO_NIGHTLY_RUN" and a.posts[0][1]["assignees"] == ["skyphusion-mackaye"])
a = Fake()
a.set("/issues", 200, [{"number": 7, "title": "conformance nightly: NO_NIGHTLY_RUN"}])
check("an open issue of the same title gets a comment, not a twin", N.main(["watch"], {"GITHUB_EVENT_NAME": "workflow_dispatch"}, a, now=WATCH_NOW) == 1 and [p for p, _ in a.posts] == ["/issues/7/comments"])
a = Fake()
a.set("/actions/workflows/conformance-nightly.yml/runs", 500, None)
check("a watch that cannot read is red and posts nothing", N.main(["watch"], {"GITHUB_EVENT_NAME": "schedule"}, a, now=WATCH_NOW, armed=True) == 1 and a.posts == [])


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
check("the header states the worst case boxes and box seconds", "Worst case of one night: %d boxes and %d box seconds" % (boxes, box_s) in nightly_wf)
check("the header states the longest planned lock time", "Longest planned lock: %d s" % lock_s in nightly_wf)
latest = N.LATEST_START_S
check("the latest scheduled start frees the lock by 13:00 UTC (09:00 US Eastern in summer)", latest + lock_s - 86400 <= 13 * 3600)
check("a result is judged only after the longest planned lock", N.RESULT_DUE_S >= lock_s)
check("the header states the measured delivery delay of the scheduler", "5.5 to 10.7 h" in nightly_wf)
m = re.search(r'cron: "([0-9]+) ([0-9]+) \* \* \*"', nightly_wf)
check("the cron is inside the start hours", m and N.EARLIEST_START_S <= int(m.group(2)) * 3600 + int(m.group(1)) * 60 <= latest)
w = re.search(r'cron: "([0-9]+) ([0-9]+) \* \* \*"', watch_wf)
check("the watch runs after the longest lock has ended", w and int(w.group(2)) * 3600 + int(w.group(1)) * 60 > latest + lock_s - 86400)


# ---- structure of the nightly workflow (N19, N20, N22) -----------------------------------------------------------------
def code_of(text):
    return "\n".join(re.sub(r"\s+#.*$", "", l) for l in text.splitlines() if not l.lstrip().startswith("#"))


def problems(text):
    bad, body = [], code_of(text)
    on = re.search(r"^on:\n((?:  .*\n|\n)+)", body + "\n", re.M)
    if not on or set(re.findall(r"^  ([a-z_]+):", on.group(1), re.M)) != {"schedule", "workflow_dispatch"}:
        bad.append("triggers")
    if len(re.findall(r"cron:", body)) != 1:
        bad.append("one-cron-line")
    if re.search(r"^  workflow_dispatch:\n    ", body, re.M):
        bad.append("no-inputs")
    if not re.search(r"^permissions: \{\}$", body, re.M):
        bad.append("top-permissions")
    if not re.search(r"^    permissions:\n      actions: write\n      contents: read\n      issues: read\n      pull-requests: read\n    [a-z]", body, re.M) or len(re.findall(r": write\b", body)) != 1:
        bad.append("only-write-is-actions")
    if re.search(r"secrets\.|secrets:|environment:|\bvars\.|private[-_]key|app[-_]id|PAT\b", body):
        bad.append("secret-environment-vars-or-app")
    for u in re.findall(r"uses:\s*(\S+)", body):
        if not re.fullmatch(r"actions/checkout@[0-9a-f]{40}", u):
            bad.append("action")
    for e in re.findall(r"\$\{\{\s*(.*?)\s*\}\}", body):
        if e not in ["github.token", "github.repository", "steps.decide.outputs.go == 'yes'"] + ["steps.decide.outputs.code == '%s'" % c for c in N.SKIP_CODES]:
            bad.append("expression")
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
    bad, body = [], code_of(text)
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
        ("one-cron-line", '    - cron: "17 22 * * *"\n', '    - cron: "17 22 * * *"\n    - cron: "17 2 * * *"\n'),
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
