#!/usr/bin/env python3
"""The small round that starts each night on main, and its watcher (#4658 part 2; TM-RP1226 N19 to N22, modified SM-24).

  nightly.py decide   in conformance-nightly.yml: says go=yes or go=no on GITHUB_OUTPUT. It starts nothing itself; the workflow holds the one dispatch line.
  nightly.py watch    in conformance-nightly-watch.yml: opens or comments ONE issue per title when a night gave no result.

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

REPO = "skyphusion-labs/pagefeather"
# The schedule is OFF until a reviewed change of this one line: the outside alert on a round past its deadline (modified SM-24) must be seen to fire first,
# and the verdict by test name (PR 4742) must be on main. A hand dispatch of the workflow still works: a person is there.
ARMED = False
MODE = "canary"
KINDS = ("p-approach-a", "w-b-dosql")     # one MySQL kind on deploy.sh and one built-in database kind on Workers for Platforms; the workflow line repeats them and a test compares
# UTC seconds of the day. A scheduled run that GitHub delivers outside these hours starts nothing: the longest lock would then run into US Eastern working hours.
EARLIEST_START_S = 22 * 3600
LATEST_START_S = 23 * 3600 + 30 * 60
WINDOW_ISSUE = 4039
WINDOW_LABEL = "window-booked"            # only a login with triage or write access can set a label; comment text is never read
NIGHTLY_WF = "conformance-nightly.yml"
ROUND_WFS = ("conformance-start.yml", "conformance-collect.yml")
DISPATCH_STEP = "Dispatch START on main"
APP_LOGIN = "pf-conformance-results[bot]"
# What a results PR writes. A main that differs only here did not move.
RESULT_FILES = ("docs/results.md", "README.md")
RESULT_DIRS = ("docs/results/latency/", "docs/results/failures/")
FILE_CAP = 300                            # the compare API lists 300 files at most
RUN_MAX_AGE_S = 26 * 3600
SKIP_NIGHTS = 3
ASSIGNEE = "skyphusion-mackaye"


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


def _nightly_runs(api):
    return _list(api, "/actions/workflows/%s/runs?branch=main&per_page=30" % NIGHTLY_WF, "workflow_runs", "nightly")


def _dispatched(api, run):
    if not isinstance(run.get("id"), int):
        raise Unreadable("nightly")
    jobs = _list(api, "/actions/runs/%d/jobs" % run["id"], "jobs", "jobs")
    return any(s.get("name") == DISPATCH_STEP and s.get("conclusion") == "success" for j in jobs for s in j.get("steps") or [])


def _measures(text, sha):
    """True when `text` is a latency or failing-test run file of a canary of `sha` that holds at least one measured thing."""
    head = r"# (?:Latency run|Failing tests of round) cq[a-z0-9]{4}: date [0-9-]{10}, main %s, mode %s(?:, [0-9]+ s per step)?" % (sha, MODE)
    return bool(re.fullmatch(head, text.split("\n", 1)[0]) and re.search(r"\| MEASURED \||^## [a-z0-9-]+ [a-z-]+: READ,", text, re.M))


def _has_result(api, sha, root):
    """A measured result of a canary of `sha`: a run file in this checkout of main, or on an open results PR of the results App in this repository (not a fork)."""
    for d in RESULT_DIRS:
        for path in glob.glob(os.path.join(root, d, "cq*.md")):
            with open(path, encoding="utf-8") as f:
                if _measures(f.read(), sha):
                    return True
    for pr in _get(api, "/pulls?state=open&per_page=100", list, "pulls"):
        head = pr.get("head") or {}
        ref = head.get("ref") or ""
        if (pr.get("user") or {}).get("login") != APP_LOGIN or (head.get("repo") or {}).get("full_name") != REPO:
            continue
        m = re.fullmatch(r"conformance-results/(cq[a-z0-9]{4})", ref)
        if m is None:
            continue
        for d in RESULT_DIRS:
            status, data = api("GET", "/repos/%s/contents/%s%s.md?ref=%s" % (REPO, d, m.group(1), ref), None)
            if status == 404:
                continue
            try:
                if status != 200:
                    raise ValueError
                text = base64.b64decode(data["content"]).decode("utf-8")
            except (ValueError, KeyError, TypeError):
                raise Unreadable("result") from None
            if _measures(text, sha):
                return True
    return False


def _last_measured(api, root):
    """The commit of the newest nightly run (of the 10 newest that ended) that started a round with a measured result, or None."""
    for run in [r for r in _nightly_runs(api) if r.get("status") == "completed"][:10]:
        sha = run.get("head_sha")
        if isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha) and _dispatched(api, run) and _has_result(api, sha, root):
            return sha
    return None


def _moved(api, last, sha):
    if last == sha:
        return False
    data = _get(api, "/compare/%s...%s" % (last, sha), dict, "compare")
    files = data.get("files")
    if data.get("status") != "ahead" or not isinstance(files, list) or len(files) >= FILE_CAP:
        return True     # main went another way, or the list is cut: that is a move
    names = [f.get("filename") or "" for f in files]
    return not all(n in RESULT_FILES or n.startswith(RESULT_DIRS) for n in names)


def decide(api, event, ref, sha, now, root, armed=ARMED):
    """(go, code). Raises Unreadable."""
    if ref != "refs/heads/main" or event not in ("schedule", "workflow_dispatch") or not re.fullmatch(r"[0-9a-f]{40}", sha):
        return False, "NOT_MAIN"
    if event == "schedule":
        if not armed:
            return False, "NOT_ARMED"
        if not EARLIEST_START_S <= now % 86400 <= LATEST_START_S:
            return False, "OUT_OF_HOURS"
    if _booked(api):
        return False, "WINDOW_BOOKED"
    if _busy(api):
        return False, "ROUND_BUSY"
    last = _last_measured(api, root)
    if last is not None and not _moved(api, last, sha):
        return False, "MAIN_NOT_MOVED"
    return True, "START"


def watch(api, event, now, root, armed=ARMED):
    """None, or the code of the alert. Raises Unreadable. A hand run looks even while the schedule is not armed."""
    if event == "schedule" and not armed:
        return None
    runs = [r for r in _nightly_runs(api) if r.get("event") == "schedule"]
    try:
        age = now - calendar.timegm(time.strptime(runs[0]["created_at"], "%Y-%m-%dT%H:%M:%SZ")) if runs else None
    except (KeyError, TypeError, ValueError):
        raise Unreadable("nightly") from None
    if age is None or age > RUN_MAX_AGE_S:
        return "NO_NIGHTLY_RUN"
    if runs[0].get("status") != "completed" or runs[0].get("conclusion") != "success":
        return "NIGHTLY_RUN_RED"
    if _dispatched(api, runs[0]):
        return None if _has_result(api, str(runs[0].get("head_sha")), root) else "NO_RESULT"
    if len(runs) >= SKIP_NIGHTS and not any(_dispatched(api, r) for r in runs[1:SKIP_NIGHTS]):
        return "SKIPPED_%d_NIGHTS" % SKIP_NIGHTS
    return None


def _alert(api, code, run_url):
    """One open issue per title: a later night adds a comment."""
    title = "conformance nightly: %s" % code
    body = "The nightly conformance round needs a look. Code: %s.\nRun: %s\nWhat each code means: docs/runbooks/conformance.md, \"The nightly round\".\n" % (code, run_url)
    found = _get(api, "/issues?state=open&creator=%s&per_page=100" % urllib.parse.quote("github-actions[bot]"), list, "issues")
    number = next((i.get("number") for i in found if i.get("title") == title), None)
    if number is None:
        status, _ = api("POST", "/repos/%s/issues" % REPO, {"title": title, "body": body, "assignees": [ASSIGNEE]})
    else:
        status, _ = api("POST", "/repos/%s/issues/%d/comments" % (REPO, number), {"body": body})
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
            go, code = decide(api, event, env.get("GITHUB_REF", ""), env.get("GITHUB_SHA", ""), now, root, armed=armed)
        except Unreadable as e:
            code, red = "UNREADABLE %s" % e, 1
        line = "nightly: %s (%s)" % ("start" if go else "skip", code)
        print(line)
        _write(env, "GITHUB_STEP_SUMMARY", line)
        _write(env, "GITHUB_OUTPUT", "go=%s" % ("yes" if go else "no"))
        return red
    if argv == ["watch"]:
        try:
            code = watch(api, event, now, root, armed=armed)
            if code is not None:
                _alert(api, code, "%s/%s/actions/runs/%s" % (env.get("GITHUB_SERVER_URL", ""), env.get("GITHUB_REPOSITORY", ""), env.get("GITHUB_RUN_ID", "")))
        except Unreadable as e:
            print("nightly watch: UNREADABLE %s" % e)
            return 1
        print("nightly watch: %s" % (code or ("ok" if armed or event != "schedule" else "not armed")))
        return 0 if code is None else 1
    print("usage: nightly.py decide | watch")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], os.environ))
