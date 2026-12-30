#!/usr/bin/env python3
"""#5024, ERNST-DCO-5024: every commit of a pull request carries a Signed-off-by line (the DCO, see CONTRIBUTING.md).

It reads the commits of the pull request at its head through the REST API (all pages). The API lists at most 250;
a pull request with more is red. An answer that is missing or does not fit is red too: "could not measure".

A commit passes when a Signed-off-by line has the email of its author (compare without case). A commit with two or
more parents (a merge) is skipped only when GitHub made it (committer account web-flow) and verified its signature,
as the "update branch" button does. In a pull request from a fork it is skipped only when its author account is a
person (type User): not for a bot, and not with no account. A merge made by hand needs the line of its author. On
merge_group there is nothing to read: the pull request was checked at its head.

Bots: GitHub maps a commit to an account by the EMAIL in it, and anyone can type an email. So an unsigned commit with
a bot's noreply email shows that bot as its author (measured, pagefeather#5024): the account alone proves nothing. A
listed bot is exempt only when GitHub also made the commit (committer account web-flow) AND verified its signature.
A typed bot email therefore gets no exemption. Any other commit with a listed bot as author (for example one that a
person rebased) passes only with a Signed-off-by line of the COMMITTER's email: the person who wrote the commit again
makes the statement. A committer's line never counts for a person's commit. The exemption trusts the bot account; it
cannot show who chose the content that the bot committed.

The exemption, and the committer line for a bot author, apply only when the head repository of the pull request is the
repository of the run. Accounts such as github-actions[bot] are the same in every repository, so a workflow in a fork
may be able to write a commit that GitHub signs for that bot (not measured; the rule does not depend on it). In a pull
request from a fork, or from a deleted fork, a commit with a bot author (any bot, listed or not) is always red: a
workflow can write a Signed-off-by line with the bot's email, and no person made that statement. A person commits the
change under their own name.

Commit subjects are untrusted: clean() makes each one a single harmless line before it is printed.

Run: python3 -I tests/ci/dco_check.py   (reads GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REPOSITORY,
GITHUB_API_URL and GH_TOKEN). Exit 0: every commit passes. 1: a commit does not. 2: could not measure.
"""
import json
import os
import re
import sys
import unicodedata
import urllib.request

BOTS = ("dependabot[bot]", "github-actions[bot]", "pf-conformance-results[bot]")
API_MAX = 250       # GET /pulls/{n}/commits lists no more than this
PER_PAGE = 100
SIGNED = re.compile(r"^signed-off-by:[ \t]*[^<>\n]*[^<>\s][ \t]*<([^<>\s]+)>[ \t]*$", re.I | re.M)

NO_LINE = "no `Signed-off-by` line"
NO_MATCH = "the line does not match the commit author"
BOT_REWRITTEN = "this bot commit was rewritten by a person; that person signs it: git rebase --signoff <base>"
FORK_BOT = ("a commit with a bot author cannot pass in a pull request from a fork; commit the change under your own name "
            "(for the newest commit: `git commit --amend --reset-author -s`)")
HAND_MERGE = ("a merge commit not made by GitHub needs the line of its author. If it is your newest commit: `git commit --amend -s`. "
              "If not: `git rebase --signoff <base>` removes the merge and applies your commits again, so you may have to solve conflicts again")

HELP = """With this line you state that you have the right to send this change (Developer Certificate of Origin, https://developercertificate.org/).

To fix one commit: `git commit --amend -s`, then `git push --force-with-lease`.
To fix a series: `git rebase --signoff <base>`, then `git push --force-with-lease`.

The name and the email in the line must be the same as the commit author. See "Sign your work" in CONTRIBUTING.md."""


class Unmeasured(Exception):
    """The API or the event did not give what is needed. The text holds no untrusted words."""


def clean(text):
    """One printable line with no workflow command: no control or format characters, no `::`, no `##[`."""
    line = str(text).split("\n", 1)[0]
    line = "".join(" " if unicodedata.category(c)[0] in "CZ" else c for c in line)
    line = re.sub(r":(?=:)", ": ", line).replace("##[", "## [")
    return line.strip()[:100]


def judge(commit, own_repo):
    """None when the commit passes, else the reason. A commit of another form raises Unmeasured.

    own_repo: the head repository of the pull request is the repository of the run."""
    try:
        merge = len(commit["parents"]) >= 2
        data = commit["commit"]
        github_made = (commit.get("committer") or {}).get("login") == "web-flow" and (data.get("verification") or {}).get("verified") is True
        author = commit.get("author") or {}
        if merge and github_made and (own_repo or author.get("type") == "User"):
            return None
        if not own_repo and author.get("type") == "Bot":
            return FORK_BOT
        lines = [e.casefold() for e in SIGNED.findall(data["message"].replace("\r\n", "\n"))]
        if own_repo and author.get("type") == "Bot" and author.get("login") in BOTS:
            if github_made:
                return None
            return None if data["committer"]["email"].casefold() in lines else BOT_REWRITTEN
        if data["author"]["email"].casefold() in lines:
            return None
        if merge:
            return HAND_MERGE
        return NO_MATCH if lines else NO_LINE
    except (KeyError, TypeError, AttributeError):
        raise Unmeasured("a commit in the API answer is not of the known form")


def commits_of(get, repo, number, head):
    """(count, commits, own_repo) of the pull request at head; commits is None past the API limit. get(path) returns parsed JSON."""
    pull = get("/repos/%s/pulls/%d" % (repo, number))
    try:
        count, now = int(pull["commits"]), pull["head"]["sha"]
        source = pull["head"].get("repo")  # null when the fork was deleted: counts as a fork
        own = str((source or {}).get("full_name", "")).lower() == repo.lower()
    except (KeyError, TypeError, ValueError, AttributeError):
        raise Unmeasured("the pull request answer is not of the known form")
    if now != head:
        raise Unmeasured("the head of the pull request moved; the run of the new head judges it")
    if count > API_MAX:
        return count, None, own
    out = []
    for page in range(1, API_MAX // PER_PAGE + 2):
        rows = get("/repos/%s/pulls/%d/commits?per_page=%d&page=%d" % (repo, number, PER_PAGE, page))
        if not isinstance(rows, list):
            raise Unmeasured("the commit list answer is not a list")
        out += rows
        if len(rows) < PER_PAGE:
            break
    shas = [c.get("sha") if isinstance(c, dict) else None for c in out]
    if not out or len(out) != count or len(set(shas)) != count or head not in shas:
        raise Unmeasured("the commit list does not match the pull request (%d listed, %d expected)" % (len(out), count))
    return count, out, own


def run(event_name, event, repo, get, say=print):
    if event_name == "merge_group":
        say("DCO check: merge group, nothing to read: each pull request was checked at its head.")
        return 0
    try:
        if event_name != "pull_request":
            raise Unmeasured("the event is not pull_request or merge_group")
        try:
            number, head = event["pull_request"]["number"], event["pull_request"]["head"]["sha"]
        except (KeyError, TypeError):
            raise Unmeasured("the event holds no pull request number and head")
        if not (isinstance(number, int) and re.fullmatch(r"[0-9a-f]{40}", str(head)) and re.fullmatch(r"[\w.-]+/[\w.-]+", repo)):
            raise Unmeasured("the repository, number or head of the event is not of the known form")
        count, commits, own = commits_of(get, repo, number, head)
        if commits is None:
            say("DCO check: this pull request has %d commits. The API lists at most %d, so not every commit can be read."
                % (count, API_MAX))
            say("Squash commits, or split the pull request.")
            return 1
        bad = []
        for c in commits:
            why = judge(c, own)
            if why:
                bad.append((str(c["sha"])[:8], clean(c["commit"]["message"]), why))
    except Unmeasured as e:
        say("DCO check: could not measure: %s." % e)
        return 2
    if not bad:
        say("DCO check: all %d commits in this pull request pass." % len(commits))
        return 0
    say("DCO check: %d of %d commits in this pull request have no valid `Signed-off-by` line.\n" % (len(bad), len(commits)))
    for sha, subject, why in bad:
        say("- `%s` %s: %s" % (clean(sha), subject, why))
    say("\n" + HELP)
    return 1


def api_getter(base, token):
    def get(path):
        headers = {"Accept": "application/vnd.github+json", "User-Agent": "pagefeather-dco-check"}
        if token:
            headers["Authorization"] = "Bearer " + token
        try:
            with urllib.request.urlopen(urllib.request.Request(base + path, headers=headers), timeout=30) as r:
                return json.load(r)
        except Exception as e:  # any failure of the call or of the JSON: not measured, never a pass
            raise Unmeasured("an API call failed (%s %s)" % (type(e).__name__, getattr(e, "code", "")))
    return get


def main(env):
    try:
        with open(env["GITHUB_EVENT_PATH"], encoding="utf-8") as f:
            event = json.load(f)
    except (KeyError, OSError, ValueError):
        event = None
    get = api_getter(env.get("GITHUB_API_URL", "https://api.github.com"), env.get("GH_TOKEN", ""))
    return run(env.get("GITHUB_EVENT_NAME", ""), event, env.get("GITHUB_REPOSITORY", ""), get)


if __name__ == "__main__":
    sys.exit(main(os.environ))
