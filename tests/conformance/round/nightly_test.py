#!/usr/bin/env python3
"""The nightly round and its watcher (#4658 part 2; TM-RP1226 N19 to N22, modified SM-24). python3 -I tests/conformance/round/nightly_test.py

No network and no credential: GitHub is a fake api(method, path, body). A fake proves the decision path only; the live checks are in docs/runbooks/conformance.md.
Each structure rule is also run against a MUTATED copy of the file to prove the rule can fail.
"""
import base64
import calendar
import os
import re
import subprocess
import sys
import tempfile
import textwrap
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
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


def latency(sha, state="MEASURED", mode="canary"):
    return "# Latency run cqaaaa: date 2026-12-26, main %s, mode %s, 60 s per step\n| p-approach-a | browse | 1 | 1 | 1 | 1 | 0 | 0 | 0 | %s |\n" % (sha, mode, state)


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
        path = path[len(R):].split("?")[0]
        if method == "POST":
            self.posts.append((path, body))
            return 201, {"number": 9}
        return self.answers.get(path, (404, None))


def decide(api, event="schedule", now=NOW, armed=True, ref="refs/heads/main", root=None):
    with tempfile.TemporaryDirectory() as empty:
        return N.decide(api, event, ref, SHA, now, root or empty, armed=armed)


def run(rid, sha=OLD, event="schedule", conclusion="success", status="completed", created="2026-12-26T22:18:00Z"):
    return {"id": rid, "head_sha": sha, "event": event, "status": status, "conclusion": conclusion, "created_at": created, "head_branch": "main"}


def jobs(api, rid, dispatched):
    api.set("/actions/runs/%d/jobs" % rid, 200, {"jobs": [{"steps": [{"name": N.DISPATCH_STEP, "conclusion": "success" if dispatched else "skipped"}]}]})


def results_tree(tmp, sha, **kw):
    d = os.path.join(tmp, "docs", "results", "latency")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "cqaaaa.md"), "w") as f:
        f.write(latency(sha, **kw))
    return tmp


# ---- decide -----------------------------------------------------------------------------------------------------------
check("a free night starts", decide(Fake()) == (True, "START"))
check("shipped constant: the schedule is not armed yet", N.ARMED is False and decide(Fake(), armed=N.ARMED) == (False, "NOT_ARMED"))
check("a hand dispatch does not need the arm", decide(Fake(), event="workflow_dispatch", armed=False) == (True, "START"))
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
for path in ("/labels/window-booked", "/issues/4039", "/actions/workflows/conformance-start.yml/runs",
             "/actions/workflows/conformance-collect.yml/runs", "/actions/workflows/conformance-nightly.yml/runs", "/pulls"):
    for status, body in ((500, None), (404, None), (200, "text"), (200, {})):
        a = Fake()
        if path == "/pulls":   # read only when a nightly that started is looked up
            a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [run(5)]})
            jobs(a, 5, True)
        a.set(path, status, body)
        try:
            got = decide(a)
        except N.Unreadable:
            got = "unreadable"
        check("%s answering %s %r never starts" % (path, status, body), got == "unreadable")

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
pr = {"user": {"login": N.APP_LOGIN}, "head": {"ref": "conformance-results/cqaaaa", "repo": {"full_name": N.REPO}}}
a.set("/pulls", 200, [pr])
a.set("/contents/%scqaaaa.md" % N.RESULT_DIRS[0], 200, {"content": base64.b64encode(latency(SHA).encode()).decode()})
check("a result on an open results PR counts", decide(a) == (False, "MAIN_NOT_MOVED"))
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
    check("and says go=no", open(env["GITHUB_OUTPUT"]).read() == "go=no\n")
    check("and the summary names it", "UNREADABLE" in open(env["GITHUB_STEP_SUMMARY"]).read())
    open(env["GITHUB_OUTPUT"], "w").close()
    booked = Fake()
    booked.set("/issues/4039", 200, {"number": 4039, "labels": [{"name": "window-booked"}]})
    check("a skip exits 0 with go=no and names why", N.main(["decide"], env, booked) == 0 and open(env["GITHUB_OUTPUT"]).read() == "go=no\n" and "WINDOW_BOOKED" in open(env["GITHUB_STEP_SUMMARY"]).read())
    open(env["GITHUB_OUTPUT"], "w").close()
    free = Fake()
    check("a free hand run says go=yes and posts nothing itself", N.main(["decide"], env, free) == 0 and open(env["GITHUB_OUTPUT"]).read() == "go=yes\n" and free.posts == [])


# ---- watch ------------------------------------------------------------------------------------------------------------
WATCH_NOW = at("2026-12-27 13:47")


def watch(a, event="schedule", armed=True, root=None):
    with tempfile.TemporaryDirectory() as empty:
        return N.watch(a, event, WATCH_NOW, root or empty, armed=armed)


def nights(*entries):
    a = Fake()
    a.set("/actions/workflows/conformance-nightly.yml/runs", 200, {"workflow_runs": [e[0] for e in entries]})
    for r, dispatched in entries:
        jobs(a, r["id"], dispatched)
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
skipped = lambda i: (run(i), False)
check("one skipped night is not an alert", watch(nights(skipped(3), (run(2, SHA), True))) is None)
check("two skipped nights are not an alert", watch(nights(skipped(3), skipped(2), (run(1, SHA), True))) is None)
check("three skipped nights in a row are an alert", watch(nights(skipped(3), skipped(2), skipped(1))) == "SKIPPED_3_NIGHTS")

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
        if e not in ("github.token", "github.repository", "steps.decide.outputs.go == 'yes'"):
            bad.append("expression")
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
    case "$1 $2" in
        ("issue list") jq -r "${!#}" issues.json ;;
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

print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)
