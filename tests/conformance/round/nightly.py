#!/usr/bin/env python3
"""The small round that starts each night on main, and its watcher (#4658 part 2; TM-RP1226 N19 to N22, modified SM-24).

  nightly.py decide   in conformance-nightly.yml, each hour: says go=yes or go=no on GITHUB_OUTPUT. It starts nothing itself; the workflow holds the one dispatch line.
  nightly.py watch    in conformance-nightly-watch.yml: opens or comments ONE issue per title, and names each night with no start or no result one time.

A night is the window 22:00 to 05:00 UTC, named by the UTC date on which it opens (#4765). A night has one start: the first START run that the built-in token
made in the window. A START that failed or was refused is still that night's start.

It reads GitHub only, with the built-in token. It fails closed: a read that fails, or an answer of another shape, is Unreadable, a red run and never "free".
These checks keep the night quiet. The real control against two rounds is START's exclusive lock, and that stays the only thing START trusts.
Stdlib only; runs under `python3 -I`.
"""
import base64
import calendar
import glob
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..", "..", "..")
sys.path.insert(0, HERE)                                   # python3 -I does not add the folder of the script
sys.path.insert(0, os.path.join(HERE, "..", "..", "ci"))   # the readers of the two run files

import failure_rows as F  # noqa: E402
import kinds as K  # noqa: E402
import latency_rows as L  # noqa: E402

REPO = "skyphusion-labs/pagefeather"
# The schedule is OFF until a reviewed change of this one line: the outside alert on a round past its deadline (modified SM-24) must be seen to fire first,
# and the verdict by test name (PR 4742) must be on main. A hand dispatch of the workflow still works: a person is there.
ARMED = False
MODE = "canary"
KINDS = ("p-approach-a", "w-b-dosql")     # one MySQL kind on deploy.sh and one built-in database kind on Workers for Platforms; the workflow line repeats them and a test compares
# The start window in UTC seconds of the day (the lead's decision on #4765). It crosses midnight. A run that GitHub delivers outside it does nothing.
EARLIEST_START_S = 22 * 3600
LATEST_START_S = 5 * 3600
NIGHT_S = 86400 - EARLIEST_START_S + LATEST_START_S      # the window is 7 h long
# The normal end of a round started at 05:00 must be before 13:00 UTC (#4765). No nightly round is measured yet, so the normal length is a measured canary plus
# the time limits of the repeat runs:
# CANARY_MEASURED_S: canary cq61u7 (main d273d4ba, 4 kinds, both nightly kinds in it), from the creation of START run 50700533279 (2026-12-21T00:23:37Z) to the
# creation of its results PR 3698 (03:44:15Z). The other canary on record, cq5a23, took 11789 s. Neither ran repeats.
CANARY_MEASURED_S = 12038
# The repeat runs of one suite arm (#4732; box-job.sh): 6540 s at most (kinds.REPEAT_ARM_S). That holds REPEAT_KILL_S twice, 600 s that pass only when a run
# ignores its time limit. The normal length leaves those out: a hung box ends the lock later, which #4765 accepts.
REPEAT_ARM_MAX_S = 6540
REPEAT_KILL_S = 600
REPEAT_LIMIT_S = REPEAT_ARM_MAX_S - 2 * REPEAT_KILL_S
NORMAL_END_LIMIT_S = 13 * 3600
WINDOW_ISSUE = 4039
WINDOW_LABEL = "window-booked"            # only a login with triage or write access can set a label; comment text is never read
NIGHTLY_WF = "conformance-nightly.yml"
ROUND_WFS = ("conformance-start.yml", "conformance-collect.yml")
# The step names are read back from the jobs of PAST runs. A rename of DECIDE_STEP makes every older green run unreadable (red, no start) until a full result newer
# than the rename exists, so a rename needs a plan for that.
DECIDE_STEP = "Decide whether to start tonight"
DISPATCH_STEP = "Dispatch START on main"
# One step of the workflow for each skip code, so the jobs API shows why a night was skipped.
# RERUN is last: a run with two attempts is read as the code of its first decision.
SKIP_CODES = ("NOT_MAIN", "OUT_OF_HOURS", "NOT_ARMED", "STARTED_TONIGHT", "WINDOW_BOOKED", "ROUND_BUSY", "MAIN_NOT_MOVED", "RERUN")
SKIP_STEP = "skip: %s"
APP_LOGIN = "pf-conformance-results[bot]"
# What a results PR writes. A main that differs only here did not move.
RESULT_FILES = ("docs/results.md", "README.md")
RESULT_DIRS = ("docs/results/latency/", "docs/results/failures/")   # the two files of a full result (_has_result)
WRITTEN_DIRS = RESULT_DIRS + ("docs/results/failure-summaries/", "docs/results/where/")
FILE_CAP = 300                            # the compare API lists 300 files at most
# The longest normal length: the suite arms of p-approach-a run one after the other on one box; the boxes run at the same time (a test reads the plan).
NORMAL_S = CANARY_MEASURED_S + 3 * REPEAT_LIMIT_S
RUN_MAX_AGE_S = 26 * 3600
STUCK_S = 2 * 3600          # a nightly job has 10 minutes; one not ended after 2 h is stuck
START_GRACE_S = 900         # a START dispatched at 05:00 is created a little later
NIGHT_CLOSE_S = 3600        # a night is judged from 06:00 UTC
NIGHTS_LOOK = 3             # a missed watch is seen by the next one
# The longest planned lock, with the repeat runs of #4732: a younger round can still be running (a test compares it with the plan).
RESULT_DUE_S = 67320
LAST_STARTS = 10            # how far back the last measured start is looked for; past it, a round is started
PAGES = 10
ASSIGNEE = "skyphusion-mackaye"
BOT = "github-actions[bot]"


class Unreadable(Exception):
    """A state that could not be read. Its one argument is a fixed word, never text from an answer."""


def github(token):
    """api(method, path, body) -> (status, json or None). One retry of a READ that got no answer or a 5xx (N22); a POST is sent once."""
    def api(method, path, body=None):
        req = urllib.request.Request("https://api.github.com" + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"})
        for last in ((False, True) if method == "GET" else (True,)):
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    return r.status, json.loads(r.read().decode())
            except urllib.error.HTTPError as e:
                if last or e.code < 500:
                    return e.code, None
            except (OSError, ValueError):
                if last:
                    return 0, None
            time.sleep(5)
    return api


def _get(api, path, kind, word):
    status, data = api("GET", "/repos/%s%s" % (REPO, path), None)
    if status != 200 or not isinstance(data, kind):
        raise Unreadable(word)
    return data


def _list(api, path, key, word):
    data = _get(api, path, dict, word).get(key)
    if not isinstance(data, list) or not all(isinstance(x, dict) for x in data):
        raise Unreadable(word)
    return data


def _booked(api):
    # The label must exist: a label that was deleted cannot be set, and "cannot be booked" must not read as "free".
    if _get(api, "/labels/" + WINDOW_LABEL, dict, "label").get("name") != WINDOW_LABEL:
        raise Unreadable("label")
    issue = _get(api, "/issues/%d" % WINDOW_ISSUE, dict, "window")
    labels = issue.get("labels")
    if issue.get("number") != WINDOW_ISSUE or not isinstance(labels, list) or not all(isinstance(x, dict) for x in labels):
        raise Unreadable("window")
    return any(x.get("name") == WINDOW_LABEL for x in labels)


def _busy(api):
    """Any run of START or COLLECT that has not ended: queued, in_progress, waiting, pending, requested. The 30 newest runs of each."""
    for wf in ROUND_WFS:
        if any(r.get("status") != "completed" for r in _list(api, "/actions/workflows/%s/runs?per_page=30" % wf, "workflow_runs", "rounds")):
            return True
    return False


def _created(run, word):
    try:
        return calendar.timegm(time.strptime(run["created_at"], "%Y-%m-%dT%H:%M:%SZ"))
    except (KeyError, TypeError, ValueError):
        raise Unreadable(word) from None


def _runs_since(api, wf, query, since, word):
    """(the runs of `wf` created at or after `since`, newest first; True when an older run exists). Every page is read until one holds an older run or is short."""
    runs = []
    for page in range(1, PAGES + 1):
        got = _list(api, "/actions/workflows/%s/runs?%s&per_page=100&page=%d" % (wf, query, page), "workflow_runs", word)
        newer = [r for r in got if _created(r, word) >= since]
        runs += newer
        if len(newer) < len(got):
            return runs, True
        if len(got) < 100:
            return runs, False
    raise Unreadable(word)


def _nightly_starts(runs, word):
    """The START runs that the built-in token made: the nightly is the one workflow that dispatches START with it."""
    if not all(isinstance(r.get("actor"), dict) for r in runs):
        raise Unreadable(word)
    return [r for r in runs if r["actor"].get("login") == BOT]


BOT_QUERY = "actor=" + urllib.parse.quote(BOT)


def night_of(t, grace=0):
    """The night of the moment `t`: the UTC date on which its window opens, or None outside the window."""
    second = t % 86400
    if second >= EARLIEST_START_S:
        return time.strftime("%Y-%m-%d", time.gmtime(t))
    if second <= LATEST_START_S + grace:
        return time.strftime("%Y-%m-%d", time.gmtime(t - 86400))
    return None


def night_open(night):
    return calendar.timegm(time.strptime(night, "%Y-%m-%d")) + EARLIEST_START_S


def _started(api, night):
    """True when this night has its start: a START run of the built-in token, or (the START list can lag) a nightly run of tonight whose dispatch step passed."""
    since = night_open(night)
    if _nightly_starts(_runs_since(api, ROUND_WFS[0], BOT_QUERY, since, "started")[0], "started"):
        return True
    runs = _runs_since(api, NIGHTLY_WF, "branch=main", since, "nightly")[0]
    return any(_night(api, r)[0] for r in runs if r.get("status") == "completed")


def _sha_of_start(api, start):
    """The commit of one nightly START: GITHUB_SHA of the newest nightly run, at or before it, whose dispatch step passed. None when there is no such run."""
    query = "created=" + urllib.parse.quote("<=" + time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(_created(start, "started"))))
    for run in _list(api, "/actions/workflows/%s/runs?branch=main&%s&per_page=10" % (NIGHTLY_WF, query), "workflow_runs", "nightly"):
        sha = run.get("head_sha")
        if _night(api, run)[0]:
            return sha if isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha) else None
    return None


def _night(api, run):
    """(dispatched, skip code or None) of one nightly run, over EVERY attempt: a re-run replaces no earlier dispatch."""
    if not isinstance(run.get("id"), int):
        raise Unreadable("nightly")
    jobs = _list(api, "/actions/runs/%d/jobs?filter=all&per_page=100" % run["id"], "jobs", "jobs")
    steps = [s for j in jobs for s in j.get("steps") or []]
    # A green run holds the decide step. Another shape is not a skip. A cancelled or red run may hold no step at all.
    if run.get("conclusion") == "success" and not any(s.get("name") == DECIDE_STEP for s in steps):
        raise Unreadable("jobs")
    done = {s.get("name") for s in steps if s.get("conclusion") == "success"}
    return DISPATCH_STEP in done, next((c for c in SKIP_CODES if SKIP_STEP % c in done), None)


def _measures(latency, failures, sha):
    """True when the two run files of one canary of `sha` hold a result for EVERY planned arm and latency row of BOTH nightly kinds."""
    try:
        lat, fail = L.parse_text(latency), F.parse_text(failures)
    except (L.RowError, F.RowError):
        return False
    if any(x["sha"] != sha or x["mode"] != MODE for x in (lat, fail)):
        return False
    for kind in KINDS:
        for arm in K.BY_NAME[kind].arms.split():
            if arm in K.SUITE_ARMS:
                section = fail["sections"].get((kind, arm)) or {}
                if section.get("state") != F.READ or section.get("unreadable") != 0:      # a failed test with no readable name: not measured (N3)
                    return False
            if arm == K.LATENCY_ARM and any((lat["cells"].get((kind, r, c)) or {}).get("state") != L.MEASURED for r in L.ROUTES for c in L.CLIENTS):
                return False
    return True


def _open_pulls(api):
    pulls = []
    for page in range(1, PAGES + 1):
        got = _get(api, "/pulls?state=open&per_page=100&page=%d" % page, list, "pulls")
        pulls += got
        if len(got) < 100:
            return pulls
    raise Unreadable("pulls")


def _pr_file(api, path, ref):
    """The bytes of one file of a results branch, or None when the branch does not hold it."""
    status, data = api("GET", "/repos/%s/contents/%s?ref=%s" % (REPO, path, ref), None)
    if status == 404:
        return None
    try:
        if status != 200:
            raise ValueError
        return base64.b64decode(data["content"])
    except (ValueError, KeyError, TypeError):
        raise Unreadable("result") from None


def _has_result(api, sha, root):
    """A full result of a canary of `sha`: two run files in this checkout of main, or on an open results PR of the results App in this repository (not a fork)."""
    latency_dir, failures_dir = RESULT_DIRS
    for path in glob.glob(os.path.join(root, latency_dir, "cq*.md")):
        other = os.path.join(root, failures_dir, os.path.basename(path))
        if os.path.exists(other):
            with open(path, "rb") as a, open(other, "rb") as b:
                if _measures(a.read(), b.read(), sha):
                    return True
    for pr in _open_pulls(api):
        head = pr.get("head") or {}
        ref = head.get("ref") or ""
        if (pr.get("user") or {}).get("login") != APP_LOGIN or (head.get("repo") or {}).get("full_name") != REPO:
            continue
        m = re.fullmatch(r"conformance-results/(cq[a-z0-9]{4})", ref)
        if m is None:
            continue
        latency, failures = (_pr_file(api, "%s%s.md" % (d, m.group(1)), ref) for d in RESULT_DIRS)
        if latency is not None and failures is not None and _measures(latency, failures, sha):
            return True
    return False


def _last_measured(api, root):
    """The commit of the newest nightly START (of the LAST_STARTS newest) with a full result, or None. Few calls: this runs each hour while main is quiet."""
    path = "/actions/workflows/%s/runs?%s&per_page=100" % (ROUND_WFS[0], BOT_QUERY)
    for start in _nightly_starts(_list(api, path, "workflow_runs", "started"), "started")[:LAST_STARTS]:
        sha = _sha_of_start(api, start)
        if sha is not None and _has_result(api, sha, root):
            return sha
    return None


def _moved(api, last, sha):
    if last == sha:
        return False
    data = _get(api, "/compare/%s...%s" % (last, sha), dict, "compare")
    files = data.get("files")
    if data.get("status") != "ahead" or not isinstance(files, list) or len(files) >= FILE_CAP:
        return True     # main went another way, or the list is cut: that is a move
    # a rename is listed under its new name only, so the old name counts too
    names = [f.get("filename") or "" for f in files] + [f["previous_filename"] for f in files if f.get("previous_filename")]
    return not all(n in RESULT_FILES or n.startswith(WRITTEN_DIRS) for n in names)


def decide(api, event, ref, sha, now, root, armed=ARMED, attempt="1"):
    """(go, code). Raises Unreadable. An hour outside the window, and each hour while the schedule is off, makes no API call."""
    if ref != "refs/heads/main" or event not in ("schedule", "workflow_dispatch") or not re.fullmatch(r"[0-9a-f]{40}", sha):
        return False, "NOT_MAIN"
    # a re-run keeps the event and the commit of its first attempt, so it could spend tonight's start on an old main
    if event == "schedule" and attempt != "1":
        return False, "RERUN"
    night = night_of(now)
    if event == "schedule":
        # hours first: while the schedule is not armed, NOT_ARMED then shows that the delivery was inside the hours
        if night is None:
            return False, "OUT_OF_HOURS"
        if not armed:
            return False, "NOT_ARMED"
    if night is not None and _started(api, night):
        return False, "STARTED_TONIGHT"
    if _booked(api):
        return False, "WINDOW_BOOKED"
    if _busy(api):
        return False, "ROUND_BUSY"
    last = _last_measured(api, root)
    if last is not None and not _moved(api, last, sha):
        return False, "MAIN_NOT_MOVED"
    return True, "START"


def watch(api, event, now, root, armed=ARMED):
    """The alerts, each (code, {mark: note}); empty when all is well. Raises Unreadable. A hand run looks even while the schedule is not armed."""
    if event == "schedule" and not armed:
        return []
    closed = []
    day = now - EARLIEST_START_S
    while len(closed) < NIGHTS_LOOK:
        night = time.strftime("%Y-%m-%d", time.gmtime(day))
        if night_open(night) + NIGHT_S + NIGHT_CLOSE_S <= now:
            closed.append(night)
        day -= 86400
    since = min(night_open(closed[-1]), now - RUN_MAX_AGE_S)
    runs, older = _runs_since(api, NIGHTLY_WF, "branch=main&event=schedule", since, "nightly")
    runs = [r for r in runs if r.get("event") == "schedule"]
    alerts = []
    if not runs or now - _created(runs[0], "nightly") > RUN_MAX_AGE_S:
        alerts.append(("NO_NIGHTLY_RUN", {}))
    # every hour since the oldest night looked at, not only the newest: a later green hour hides no red one, and a late watch misses none. Each red run is
    # named one time. A cancelled run is left to the night check.
    red = {}
    for run in runs:
        done = run.get("status") == "completed"
        if run.get("conclusion") not in ("success", "cancelled", "skipped") if done else now - _created(run, "nightly") > STUCK_S:
            red["[run %s]" % run.get("id")] = ""
    if red:
        alerts.append(("NIGHTLY_RUN_RED", red))
    starts = _nightly_starts(_runs_since(api, ROUND_WFS[0], BOT_QUERY, night_open(closed[-1]), "started")[0], "started")
    no_start, no_result = {}, {}
    for night in closed:
        mark = "[night %s]" % night
        of_night = [s for s in starts if night_of(_created(s, "started"), START_GRACE_S) == night]
        if of_night:
            start = of_night[-1]      # the first one
            if now - _created(start, "started") >= RESULT_DUE_S:
                sha = _sha_of_start(api, start)
                if sha is None or not _has_result(api, sha, root):
                    no_result[mark] = ""
            continue
        # a night before the first scheduled run of this workflow is no lost night
        if not older and not any(_created(r, "nightly") < night_open(night) + NIGHT_S for r in runs):
            continue
        codes = []
        for run in runs:
            if night_of(_created(run, "nightly"), START_GRACE_S) == night:
                codes.append(_night(api, run)[1] or "NO_CODE")
        # A quiet main is a correct night with no start, but only when the NEWEST run of the night says so (main can move after a quiet hour; `codes` is newest
        # first). A run that GitHub delivered just after 05:00 says nothing about main.
        if [c for c in codes if c != "OUT_OF_HOURS"][:1] != ["MAIN_NOT_MOVED"]:
            no_start[mark] = ", ".join(sorted(set(codes))) or "NO_RUN"
    if no_start:
        alerts.append(("NO_START", no_start))
    if no_result:
        alerts.append(("NO_RESULT", no_result))
    return alerts


def _texts(api, issue):
    """The body and the comments of the built-in token. A comment of any other login is not read as one (anyone can comment on a public issue), and a page of
    comments that cannot be read is no proof."""
    texts = [issue.get("body") or ""]
    for page in range(1, PAGES + 1):
        status, data = api("GET", "/repos/%s/issues/%d/comments?per_page=100&page=%d" % (REPO, issue["number"], page), None)
        if status != 200 or not isinstance(data, list):
            break
        texts += [c.get("body") or "" for c in data if isinstance(c, dict) and (c.get("user") or {}).get("login") == BOT]
        if len(data) < 100:
            break
    return texts


def _alert(api, code, run_url, notes):
    """One issue per title: a later alert adds a comment. A night or a red run is named one time, also when a person closed the issue that names it."""
    title = "conformance nightly: %s" % code
    creator = urllib.parse.quote(BOT)
    found = _get(api, "/issues?state=open&creator=%s&per_page=100" % creator, list, "issues")
    issue = next((i for i in found if i.get("title") == title), None)
    marks = list(notes)
    if marks:
        status, shut = api("GET", "/repos/%s/issues?state=closed&creator=%s&sort=updated&per_page=100" % (REPO, creator), None)
        same = ([issue] if issue else []) + [i for i in (shut if status == 200 and isinstance(shut, list) else []) if i.get("title") == title]
        told = [t for i in same for t in _texts(api, i)]
        marks = [m for m in marks if not any(m in t for t in told)]
        if not marks:
            print("nightly watch: %s: each one is named already" % code)
            return
    body = "The nightly conformance round needs a look. Code: %s.\nRun: %s\nWhat each code means: docs/runbooks/conformance.md, \"The nightly round\".\n" % (code, run_url)
    for mark in marks:
        body += "%s%s\n" % (mark, " skip codes: %s" % notes[mark] if notes[mark] else "")
    if issue is None:
        status, _ = api("POST", "/repos/%s/issues" % REPO, {"title": title, "body": body, "assignees": [ASSIGNEE]})
    else:
        status, _ = api("POST", "/repos/%s/issues/%d/comments" % (REPO, issue["number"]), {"body": body})
    if status != 201:
        raise Unreadable("issue")


def _write(env, key, line):
    if env.get(key):
        with open(env[key], "a") as f:
            f.write(line + "\n")


def main(argv, env, api=None, now=None, root=ROOT, armed=ARMED):
    now = int(time.time()) if now is None else now
    api = api or github(env.get("GH_TOKEN", ""))
    event = env.get("GITHUB_EVENT_NAME", "")
    if argv == ["decide"]:
        go, red = False, 0
        try:
            go, code = decide(api, event, env.get("GITHUB_REF", ""), env.get("GITHUB_SHA", ""), now, root, armed=armed,
                              attempt=env.get("GITHUB_RUN_ATTEMPT", ""))
        except Unreadable as e:
            code, red = "UNREADABLE %s" % e, 1
        line = "nightly: %s (%s)" % ("start" if go else "skip", code)
        print(line)
        _write(env, "GITHUB_STEP_SUMMARY", line)
        _write(env, "GITHUB_OUTPUT", "go=%s\ncode=%s" % ("yes" if go else "no", code.split()[0]))
        return red
    if argv == ["watch"]:
        try:
            alerts = watch(api, event, now, root, armed=armed)
            url = "%s/%s/actions/runs/%s" % (env.get("GITHUB_SERVER_URL", ""), env.get("GITHUB_REPOSITORY", ""), env.get("GITHUB_RUN_ID", ""))
            for code, notes in alerts:
                _alert(api, code, url, notes)
        except Unreadable as e:
            print("nightly watch: UNREADABLE %s" % e)
            return 1
        print("nightly watch: %s" % (" ".join(c for c, _ in alerts) or ("ok" if armed or event != "schedule" else "not armed")))
        return 1 if alerts else 0
    print("usage: nightly.py decide | watch")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], os.environ))
