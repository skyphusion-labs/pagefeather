#!/usr/bin/env python3
"""The tests of dco_check.py (#5024). Offline: a fake API, and one local HTTP server for the real process.

Run: python3 -I tests/ci/dco_check_test.py
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "dco_check.py")
_spec = importlib.util.spec_from_file_location("dco_check", SCRIPT)
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)
fails = []


def check(name, ok, detail=""):
    print(("ok   " if ok else "FAIL ") + name)
    if not ok:
        fails.append(name)
        print("     %s" % str(detail)[:600])


ANN, BEN = "ann@example.org", "ben@example.org"
BOT = "370074172+pf-conformance-results[bot]@users.noreply.github.com"


def sob(email):
    return "\n\nSigned-off-by: Some Name <%s>" % email


def commit(n, message, email=ANN, committer_email=None, login="ann", kind="User", committer="ann", verified=False, parents=1):
    return {"sha": "%040x" % n, "parents": [{}] * parents,
            "author": None if login is None else {"login": login, "type": kind},
            "committer": {"login": committer},
            "commit": {"message": message, "author": {"email": email}, "committer": {"email": committer_email or email},
                       "verification": {"verified": verified}}}


def bot(n, message="docs: results", committer="web-flow", verified=True, committer_email="noreply@github.com", name="pf-conformance-results[bot]"):
    return commit(n, message, email=BOT, committer_email=committer_email, login=name, kind="Bot", committer=committer, verified=verified)


def fake(commits, count=None, fail_on=None, source={"full_name": "o/r"}):
    def get(path):
        get.calls.append(path)
        if fail_on and fail_on in path:
            raise D.Unmeasured("an API call failed (HTTPError 502)")
        if "/commits?" not in path:
            return {"commits": len(commits) if count is None else count, "head": {"sha": commits[-1]["sha"], "repo": source}}
        page = int(path.rsplit("page=", 1)[1])
        return commits[:250][(page - 1) * 100:page * 100]
    get.calls = []
    return get


def judge(commits, get=None, head=None, event="pull_request"):
    out = []
    ev = {"pull_request": {"number": 7, "head": {"sha": head or commits[-1]["sha"]}}}
    code = D.run(event, ev, "o/r", get or fake(commits), out.append)
    return code, "\n".join(out)


def case(name, commits, want, *needles, **kw):
    code, out = judge(commits, **kw)
    check(name, code == want and all(n in out for n in needles), (code, out))
    return out


case("a signed commit passes", [commit(1, "fix" + sob(ANN))], 0, "all 1 commits")
case("a missing line is red", [commit(1, "fix the cache key")], 1, "1 of 1 commits", "`00000000` fix the cache key: no `Signed-off-by` line",
     "git commit --amend -s", "git rebase --signoff <base>", "developercertificate.org")
case("a line with another email is red", [commit(1, "add a test" + sob(BEN))], 1, "add a test: the line does not match the commit author")
case("the email compares without case", [commit(1, "fix" + sob("Ann@Example.ORG"))], 0)
case("a CRLF message passes", [commit(1, "fix\r\n\r\nSigned-off-by: A <%s>\r\n" % ANN)], 0)
case("an indented or quoted line does not count", [commit(1, "fix\n\n> Signed-off-by: A <%s>\n  Signed-off-by: A <%s>" % (ANN, ANN))], 1)
case("a line with no name does not count", [commit(1, "fix\n\nSigned-off-by: <%s>" % ANN)], 1)
case("a second author signs their own commit", [commit(1, "one" + sob(ANN)), commit(2, "two" + sob(BEN), email=BEN, login="ben")], 0)
case("a second author without their own line is red; the line of the first is not enough",
     [commit(1, "one" + sob(ANN)), commit(2, "two" + sob(ANN), email=BEN, login="ben")], 1, "1 of 2", "two: the line does not match")
case("Co-authored-by needs no sign-off", [commit(1, "x\n\nCo-Authored-By: Claude <noreply@anthropic.com>" + sob(ANN))], 0)
case("an author with no GitHub account is judged by email", [commit(1, "x" + sob(ANN), login=None)], 0)
signed = commit(1, "one" + sob(ANN))
case("a merge that GitHub made and verified is skipped",
     [signed, commit(2, "Merge branch main", parents=2, committer="web-flow", verified=True)], 0)
case("a merge made by hand without a line is red", [signed, commit(2, "Merge branch main", parents=2)], 1, "1 of 2", D.HAND_MERGE)
case("a merge made by hand, verified but not web-flow, is red", [signed, commit(2, "Merge", parents=2, verified=True)], 1, D.HAND_MERGE)
case("a web-flow merge that is not verified is red", [signed, commit(2, "Merge", parents=2, committer="web-flow")], 1, D.HAND_MERGE)
case("a merge made by hand with the line of its author passes", [signed, commit(2, "Merge branch main" + sob(ANN), parents=2)], 0)
case("a commit with one parent and a merge subject is read", [commit(1, "Merge branch main")], 1)
for name in D.BOTS:
    case("listed bot %s, web-flow and verified, is exempt" % name, [bot(1, name=name)], 0)
case("a bot outside the list is not exempt", [bot(1, name="other[bot]")], 1, "no `Signed-off-by` line")
case("a user account with a listed name is not exempt", [commit(1, "x", login="dependabot[bot]", committer="web-flow", verified=True)], 1)
case("spoofed bot: an unsigned commit that types the bot email is red",
     [bot(1, committer="pf-conformance-results[bot]", verified=False, committer_email=BOT)], 1, D.BOT_REWRITTEN)
case("spoofed bot: a verified committer that is not web-flow", [bot(1, committer="mallory", committer_email="m@example.org")], 1, D.BOT_REWRITTEN)
case("spoofed bot: web-flow, but not verified", [bot(1, verified=False)], 1, D.BOT_REWRITTEN)
case("a rebased bot commit passes with the line of its committer",
     [bot(1, message="docs: results" + sob(BEN), committer="ben", verified=False, committer_email=BEN)], 0)
case("a rebased bot commit with the line of a third person is red",
     [bot(1, message="docs: results" + sob(ANN), committer="ben", verified=False, committer_email=BEN)], 1, D.BOT_REWRITTEN)
for what, source in (("a fork", {"full_name": "mallory/r"}), ("a deleted fork", None)):
    case("from %s, a listed bot commit that GitHub made and verified is red" % what, [bot(1)], 1, D.FORK_BOT, get=fake([bot(1)], source=source))
    typed = [bot(1, message="x" + sob(BEN), committer="ben", verified=False, committer_email=BEN)]
    case("from %s, the line of the committer does not pass a bot commit" % what, typed, 1, D.FORK_BOT, get=fake(typed, source=source))
    own_line = [bot(1, message="x" + sob(BOT))]
    case("from %s, a bot commit with the line of its author is red" % what, own_line, 1, D.FORK_BOT, "--reset-author", get=fake(own_line, source=source))
    unlisted = [bot(1, message="x" + sob(BOT), name="other[bot]")]
    case("from %s, an unlisted bot commit with the line of its author is red" % what, unlisted, 1, D.FORK_BOT, get=fake(unlisted, source=source))
case("from this repository (any case of the name), the bot commit is exempt", [bot(1)], 0, get=fake([bot(1)], source={"full_name": "O/R"}))
for name in ("github-actions[bot]", "other[bot]"):
    merged = [signed, commit(2, "Merge", email=BOT, login=name, kind="Bot", committer="web-flow", verified=True, parents=2)]
    case("from a fork, a verified web-flow merge by %s is not skipped" % name, merged, 1, "1 of 2", get=fake(merged, source={"full_name": "mallory/r"}))
    case("from this repository, a verified web-flow merge by %s is skipped" % name, merged, 0)
by_person = [signed, commit(2, "Merge branch main", parents=2, committer="web-flow", verified=True)]
case("from a fork, the update-branch merge of a person is skipped", by_person, 0, get=fake(by_person, source={"full_name": "mallory/r"}))
no_account = [signed, commit(2, "Merge branch main", login=None, parents=2, committer="web-flow", verified=True)]
case("from a fork, a verified web-flow merge with no author account is not skipped", no_account, 1, "1 of 2", D.HAND_MERGE,
     get=fake(no_account, source={"full_name": "mallory/r"}))
case("from this repository, a verified web-flow merge with no author account is skipped", no_account, 0)
by_hand = case("the help for a merge made by hand", [signed, commit(2, "Merge branch main", parents=2)], 1,
               "`git commit --amend -s`", "`git rebase --signoff <base>` removes the merge")
check("the help does not name git merge --signoff, which is for a new merge", "git merge" not in by_hand, by_hand)
case("a person's commit from a fork passes with its line", [signed], 0, get=fake([signed], source={"full_name": "mallory/r"}))
case("a person's commit signed only by the committer is red",
     [commit(1, "x" + sob(BEN), committer_email=BEN, committer="ben")], 1, "does not match the commit author")

many = [commit(i, "c%d" % i + sob(ANN)) for i in range(1, 251)]
g = fake(many)
code, out = judge(many, get=g)
check("250 commits: three pages are read and all pass", code == 0 and "all 250" in out and len([c for c in g.calls if "/commits?" in c]) == 3, (code, out, g.calls))
case("an unsigned commit on the third page is red", many[:-1] + [commit(250, "last one")], 1, "1 of 250")
case("more than 250 commits is red with a clear text", many + [commit(251, "x" + sob(ANN))], 1, "251 commits", "at most 250", "split")

one = [commit(1, "x" + sob(ANN))]
case("an API failure on the pull request is could-not-measure", one, 2, "could not measure", get=fake(one, fail_on="/pulls/7"))
case("an API failure on the second page is could-not-measure", many, 2, "could not measure", get=fake(many, fail_on="page=2"))
case("a short list is could-not-measure", one, 2, "does not match", get=fake(one, count=2))
case("an empty list is could-not-measure", one, 2, get=lambda p: [] if "/commits?" in p else {"commits": 0, "head": {"sha": one[0]["sha"]}})
case("a head that moved is could-not-measure", one, 2, "moved", head="f" * 40)
case("a commit of an unknown form is could-not-measure", [{"sha": "%040x" % 1}], 2, "could not measure")
case("another event is could-not-measure", one, 2, event="push")


def never(path):
    raise AssertionError("merge_group read %s" % path)


case("merge_group passes with one line and reads nothing", one, 0, "checked at its head", event="merge_group", get=never)

HOSTILE = "::error::boom \x1b[31m\r##[set-output name=x]y :::add-mask::z \u2028next\u202e\x00end\nSigned-off-by: n <%s>" % BEN
out = case("a hostile subject is printed", [commit(1, HOSTILE)], 1)
row = [ln for ln in out.split("\n") if ln.startswith("- ")]
check("a hostile subject is one line with no workflow command, control or format character",
      len(row) == 1 and "::" not in out and "##[" not in out and not any(c in out for c in "\x1b\r\x00\u2028\u202e"), repr(out[:400]))


class Api(BaseHTTPRequestHandler):
    status = 200

    def log_message(self, *a):
        pass

    def do_GET(self):
        body = one if "/commits?" in self.path else {"commits": 1, "head": {"sha": one[0]["sha"], "repo": {"full_name": "o/r"}}}
        raw = json.dumps(body).encode()
        self.send_response(Api.status)
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


srv = ThreadingHTTPServer(("127.0.0.1", 0), Api)
threading.Thread(target=srv.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory() as tmp:
    path = os.path.join(tmp, "event.json")
    with open(path, "w") as f:
        json.dump({"pull_request": {"number": 7, "head": {"sha": one[0]["sha"]}}}, f)
    env = {"GITHUB_EVENT_NAME": "pull_request", "GITHUB_EVENT_PATH": path, "GITHUB_REPOSITORY": "o/r",
           "GITHUB_API_URL": "http://127.0.0.1:%d" % srv.server_address[1]}
    for status, want, word in ((200, 0, "all 1 commits"), (403, 2, "could not measure")):
        Api.status = status
        p = subprocess.run([sys.executable, "-I", SCRIPT], env=env, capture_output=True, text=True, timeout=60)
        check("the process, API answers %d: exit %d" % (status, want), p.returncode == want and word in p.stdout, (p.returncode, p.stdout, p.stderr))
srv.shutdown()

with open(os.path.join(HERE, "..", "..", ".github", "workflows", "dco.yml"), encoding="utf-8") as f:
    wf = "".join(ln for ln in f if not ln.lstrip().startswith("#"))
check("the workflow answers pull_request and merge_group, not pull_request_target",
      "\n  pull_request:" in wf and "\n  merge_group:" in wf and "pull_request_target" not in wf, wf)
check("the workflow has read permissions only and no secret",
      ": write" not in wf and "secrets." not in wf and "permissions:\n  contents: read\n  pull-requests: read\n" in wf, wf)
check("no run line of the workflow holds an expression", not any("run:" in ln and "${{" in ln for ln in wf.split("\n")) and "run: |" not in wf, wf)

print("%d failing" % len(fails))
sys.exit(1 if fails else 0)
