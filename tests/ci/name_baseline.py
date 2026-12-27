#!/usr/bin/env python3
"""The pinned test-name baseline of the conformance suites (#4658, #3662, epic #4733): its strict reader, its CI guard and the comparison.

Data: tests/ci/name_baseline.json. It holds the unstable-test rule, the pinned rounds, the suite pins, the WordPress version and, for each suite arm, the names that
failed in those rounds. Each name has one class:

  by-design   Pagefeather turns the feature off. Needs a doc line that states the limit, and an issue.
  known       Fails in every pinned arm. Needs an issue.
  unstable    Fails in some pinned arms, in two pinned rounds or more. Needs its evidence (failed in N of M arms) and an issue.

`kinds` names the site kinds where the name failed. A name that fails on another kind is NEW there. A name is the ESCAPED form of
failure_rows.encode_name, the form of docs/results/failures/<tag>.md.

compare() is pure: the baseline, one arm and its failed names in, the lists out. A missing report is never a pass.

The pinned rounds are not chosen by hand (#4810). They are every full round at the pinned suite commits, and check_rounds() finds them:
a run file of docs/results/failures/ is a full round when it has a section for each of wp, wc and wc-api on both MySQL kinds (FULL_KINDS) and
one of those sections or more is READ (is_full). Its mode is not read. It is at the pinned suite commits when pins.env at its `main` commit
has the SUITE_PINS of the tree. While no full round has them (just after a pin move), the pins of the newest full round count instead, so the
list is still judged and is not a choice; the check prints which case it is. A full round at the pins that count and not listed is
ROUND_MISSING; a listed round that is not one of them is ROUND_NOT_FULL. The one diff that adds a run file cannot list it (check_alone),
so there the list may be right for the base commit, and the round is owed: named, not refused. The only network use is a fetch of the
`main` commit of a full round that a shallow checkout does not hold.

The guard does not read the upstream suites. So a name is "in the suite" when a pinned round reported it, and `suite_shas` and
`wordpress_version` must equal tests/conformance/pins.env: a pin move turns the guard red until the baseline is reviewed for the new suite.

A change to the entries (`suites`) is a PR of its own (ernst TM-RP1226 SHOULD 1): check_alone() is red when such a diff also changes a
file outside this data file and docs/, or a file under docs/results/, so a change cannot bring its own forgiveness or its own evidence. The one
exception is the generated conformance block of README.md, whose counts come from the baseline (#4731), while docs/results.md stays as it
is: see _table_only().

For a by-design entry the guard only proves that the cited text exists in one line of the cited file. It does not judge the text: the reviewer
of the PR must judge whether that line states the limit.

CLI:  python3 -I tests/ci/name_baseline.py --check <repo root> [<base sha>]  exit 0 ok, 2 refused; without a base no round is owed
      python3 -I tests/ci/name_baseline.py --alone <repo root> <base sha>   exit 0 ok, 2 refused; an empty sha passes only outside a PR and the merge queue
"""
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import failure_rows as FR  # noqa: E402  (the one name rule and the one reader of the round files)

BASELINE_NAME = "name_baseline.json"
REPEATS = 5
CLASSES = ("by-design", "known", "unstable")
# The suites where a new name blocks whatever the repeats say. For the others (the WooCommerce browser suite) one failed repeat blocks.
NEW_ALWAYS_BLOCKS = ("wp", "wc-api")
# The upstream pins: the key in `suite_shas` and its name in pins.env; then the pin of each suite arm.
PINS = {"wordpress": "WP_DEVELOP_SHA", "woocommerce": "WC_SHA"}
PIN_OF = {"wp": "wordpress", "wc": "woocommerce", "wc-api": "woocommerce"}
# A full round (#4810): each suite arm of the kinds that run all suites (tests/conformance/round/kinds.py; a test compares).
FULL_KINDS = ("p-approach-a", "w-kind-a")
# A round counts only when its commit has these keys of pins.env as the tree has them.
SUITE_PINS = ("WP_VERSION", "WP_DEVELOP_SHA", "WC_SHA")
MAX_BYTES = 1024 * 1024
_SHA = re.compile(r"[0-9a-f]{40}", re.ASCII)
_DOC_FILE = re.compile(r"(?:README\.md|docs/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.md)", re.ASCII)
# The block that readme_conformance.py writes. Its counts come from the baseline, so it is no doc line for an entry (#4731).
_GENERATED = re.compile(r"<!-- conformance:begin .*?(?:<!-- conformance:end -->|\Z)", re.S)


class BaselineError(Exception):
    """A refusal. `code` is a fixed word, `where` says which entry or field, in fixed words and numbers."""

    def __init__(self, code, where=""):
        self.code = code
        self.where = where
        Exception.__init__(self, "name baseline refused: %s %s" % (code, where))


def _need(ok, code, where=""):
    if not ok:
        raise BaselineError(code, where)


def _count(v):
    return type(v) is int and v >= 0


def _validate(b):
    """The shape of the data, without the tree."""
    _need(isinstance(b, dict) and set(b) == {"rule", "pinned_rounds", "suite_shas", "wordpress_version", "suites"}, "SCHEMA")
    _need(isinstance(b["wordpress_version"], str), "SCHEMA", "wordpress_version")
    _need(isinstance(b["rule"], dict) and b["rule"].get("repeats") == REPEATS and isinstance(b["rule"].get("text"), list), "RULE")
    rounds = b["pinned_rounds"]
    _need(isinstance(rounds, list) and rounds and all(
        isinstance(r, dict) and set(r) == {"tag", "main"} and isinstance(r["tag"], str) and FR.TAG_RE.fullmatch(r["tag"])
        and isinstance(r["main"], str) and _SHA.fullmatch(r["main"]) for r in rounds), "SCHEMA", "pinned_rounds")
    _need(len({r["tag"] for r in rounds}) == len(rounds), "DUPLICATE", "pinned_rounds")
    _need(isinstance(b["suite_shas"], dict) and set(b["suite_shas"]) == set(PINS), "SCHEMA", "suite_shas")
    _need(isinstance(b["suites"], dict) and set(b["suites"]) == set(FR.ARMS), "SCHEMA", "suites")
    for suite, entries in b["suites"].items():
        _need(isinstance(entries, list), "SCHEMA", suite)
        seen = set()
        for i, e in enumerate(entries):
            where = "%s entry %d" % (suite, i)
            _need(isinstance(e, dict) and e.get("class") in CLASSES, "SCHEMA", where)
            _need("issue" in e, "NO_ISSUE", where)
            _need(type(e["issue"]) is int and e["issue"] > 0, "BAD_ISSUE", where)
            keys = {"name", "class", "kinds", "issue"}
            if e["class"] == "by-design":
                _need("doc" in e, "NO_DOC", where)
                doc = e["doc"]
                _need(isinstance(doc, dict) and set(doc) == {"file", "text"} and isinstance(doc["file"], str)
                      and _DOC_FILE.fullmatch(doc["file"]) and isinstance(doc["text"], str) and len(doc["text"].strip()) >= 20, "BAD_DOC", where)
                keys |= {"doc"}
            if e["class"] == "unstable":
                keys |= {"failed", "arms"}
                _need(_count(e.get("failed")) and _count(e.get("arms")), "EVIDENCE", where)
            _need(set(e) == keys, "SCHEMA", where)
            _need(FR.valid_name(e["name"]), "SCHEMA", where)
            _need(e["name"] not in seen, "DUPLICATE", where)
            seen.add(e["name"])
            kinds = e["kinds"]
            _need(isinstance(kinds, list) and kinds and all(k in FR.TIERS for k in kinds) and len(set(kinds)) == len(kinds), "KINDS", where)
    return b


def _unique_keys(pairs):
    out = dict(pairs)
    _need(len(out) == len(pairs), "DUPLICATE_KEY")
    return out


def loads(data):
    """Validate the bytes of the baseline file. Returns the data. Raises BaselineError."""
    try:
        _need(len(data) <= MAX_BYTES, "TOO_LARGE")
        b = json.loads(data.decode("ascii"), object_pairs_hook=_unique_keys)
    except (ValueError, RecursionError):
        raise BaselineError("UNREADABLE") from None
    return _validate(b)


def load(path):
    """Read and validate the baseline file. Returns the data. Raises BaselineError."""
    try:
        with open(path, "rb") as f:
            data = f.read(MAX_BYTES + 1)
    except OSError:
        raise BaselineError("UNREADABLE") from None
    return loads(data)


def _parse_pins(text):
    out = {}
    for line in text.split("\n"):
        k, eq, v = line.partition("=")
        if eq and not k.startswith("#"):
            out[k] = v.strip()
    return out


def _pins(root):
    with open(os.path.join(root, "tests", "conformance", "pins.env"), encoding="utf-8") as f:
        return _parse_pins(f.read())


def _pinned_arms(root, rounds):
    """{suite: [(tag, kind, set of names)]} for each arm of a pinned round that has a report."""
    arms = {a: [] for a in FR.ARMS}
    for r in rounds:
        try:
            with open(os.path.join(root, *FR.FAILURES_DIR.split("/"), r["tag"] + ".md"), "rb") as f:
                run = FR.parse_text(f.read(FR.MAX_BYTES + 1))
        except (OSError, FR.RowError):
            raise BaselineError("PINNED_ROUND", r["tag"]) from None
        _need(run["tag"] == r["tag"] and run["sha"] == r["main"], "PINNED_ROUND", r["tag"])
        for (kind, suite), sec in run["sections"].items():
            if sec["state"] == FR.READ:
                arms[suite].append((r["tag"], kind, set(sec["names"])))
    return arms


def check(root):
    """The CI guard: the data against the tree. Returns the baseline. Raises BaselineError."""
    b = load(os.path.join(root, "tests", "ci", BASELINE_NAME))
    pins = _pins(root)
    for suite in FR.ARMS:
        _need(b["suite_shas"][PIN_OF[suite]] == pins.get(PINS[PIN_OF[suite]]), "SUITE_MOVED", suite)
    _need(b["wordpress_version"] == pins.get("WP_VERSION"), "SUITE_MOVED", "WP_VERSION")
    arms = _pinned_arms(root, b["pinned_rounds"])
    for suite, entries in b["suites"].items():
        for i, e in enumerate(entries):
            where = "%s entry %d" % (suite, i)
            hits = [(tag, kind) for tag, kind, names in arms[suite] if e["name"] in names]
            _need(hits, "NOT_IN_SUITE", where)
            if e["class"] == "unstable":
                _need(e["failed"] == len(hits) and e["arms"] == len(arms[suite]) and len(hits) < len(arms[suite]), "EVIDENCE", where)
                _need(len({tag for tag, _ in hits}) >= 2, "ONE_ROUND", where)
            if e["class"] == "known":
                _need(len(hits) == len(arms[suite]), "NOT_CONSTANT", where)
            _need(sorted(e["kinds"]) == sorted({kind for _, kind in hits}), "KINDS", where)
            if e["class"] == "by-design":
                try:
                    with open(os.path.join(root, *e["doc"]["file"].split("/")), encoding="utf-8") as f:
                        lines = _GENERATED.sub("", f.read()).split("\n")
                except (OSError, ValueError):
                    raise BaselineError("DOC_LINE_MISSING", where) from None
                _need(any(e["doc"]["text"] in line for line in lines), "DOC_LINE_MISSING", where)
    return b


def _git(root, *args):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    return subprocess.run(["git", "-C", root] + list(args), capture_output=True, timeout=120, env=env)


def _have_commit(root, sha):
    """Fetch the commit when the checkout does not hold it (CI clones shallow). The caller reads it and refuses when that fails."""
    if _git(root, "cat-file", "-e", sha + "^{commit}").returncode != 0:
        for _ in range(4):   # github.com drops a connection now and then (#3084)
            if _git(root, "fetch", "-q", "--no-tags", "--depth=1", "origin", sha).returncode == 0:
                break


def _pins_at(root, sha):
    """pins.env of the commit a round ran."""
    _have_commit(root, sha)
    got = _git(root, "show", sha + ":tests/conformance/pins.env")
    _need(got.returncode == 0, "ROUND_PINS", sha)
    return _parse_pins(got.stdout.decode("utf-8", "replace"))


def is_full(run):
    """True for a full round (failure_rows.parse_text): every suite arm of FULL_KINDS has a section and one of them or more has a report."""
    need = [(kind, arm) for kind in FULL_KINDS for arm in FR.ARMS]
    return all(k in run["sections"] for k in need) and any(run["sections"][k]["state"] == FR.READ for k in need)


def _suite_pins(pins):
    """The SUITE_PINS of a pins.env, as one value."""
    return tuple(pins.get(k, "") for k in SUITE_PINS)


def full_rounds(root):
    """{tag: (date, main, the suite pins of pins.env at main)} of every committed full round."""
    folder = os.path.join(root, *FR.FAILURES_DIR.split("/"))
    out = {}
    for name in sorted(os.listdir(folder)):
        tag = name[:-3] if name.endswith(".md") else ""
        if not FR.TAG_RE.fullmatch(tag):
            continue   # failure_rows.py --check-repo refuses any other entry
        try:
            with open(os.path.join(folder, name), "rb") as f:
                run = FR.parse_text(f.read(FR.MAX_BYTES + 1))
        except (OSError, FR.RowError):
            raise BaselineError("ROUND_FILE", tag) from None
        _need(run["tag"] == tag, "ROUND_FILE", tag)
        if is_full(run):
            out[tag] = (run["date"], run["sha"], _suite_pins(_pins_at(root, run["sha"])))
    return out


def _must_pin(rounds, tags, want):
    """The tags of `tags` that the list must hold: those at the pins `want`, or, when none is, those at the pins of the newest one."""
    if tags and not any(rounds[t][2] == want for t in tags):
        want = max((rounds[t][0], rounds[t][2]) for t in tags)[1]
    return {t for t in tags if rounds[t][2] == want}


def _new_tags(root, base_sha):
    """A function: is the run file of this tag absent at the base commit."""
    _need(isinstance(base_sha, str) and _SHA.fullmatch(base_sha), "BASE", "not a commit sha")
    _have_commit(root, base_sha)
    listed = _git(root, "ls-tree", "--name-only", base_sha, "--", FR.FAILURES_DIR + "/")
    _need(listed.returncode == 0, "BASE", "no tree")
    old = set(listed.stdout.decode("utf-8", "replace").split("\n"))
    return lambda tag: "%s/%s.md" % (FR.FAILURES_DIR, tag) not in old


def check_rounds(root, baseline, base_sha="", say=lambda line: None):
    """The pinned rounds against the committed run files. Returns the owed tags: full rounds that the diff base_sha..HEAD adds and the
    list must hold after it. `say` gets one line that says which pins judged the list. Raises BaselineError."""
    is_new = _new_tags(root, base_sha) if base_sha else lambda tag: False
    rounds = full_rounds(root)
    want = _suite_pins(_pins(root))
    added = {tag for tag in rounds if is_new(tag)}
    after = _must_pin(rounds, set(rounds), want)
    held = listed = {r["tag"] for r in baseline["pinned_rounds"]}
    # A diff that adds a run file cannot list it, so there the list may still be the one of the base commit.
    if listed != after and not (added and listed == _must_pin(rounds, set(rounds) - added, want)):
        extra = sorted(listed - after)
        _need(not extra, "ROUND_NOT_FULL", " ".join(extra))
        raise BaselineError("ROUND_MISSING", " ".join(sorted(after - listed - added or after - listed)))
    if any(rounds[tag][2] == want for tag in held):
        say("rounds: %d pinned, every full round at the pins of the tree" % len(held))
    else:
        say("rounds: no committed full round has the pins of the tree; %d pinned, judged at the pins of the newest full round" % len(held))
    return sorted(after - listed)


def _outside_block(data):
    """The bytes of README.md outside the conformance block, or None without the two markers. surrogateescape keeps each byte as it is."""
    import readme_conformance as RC   # here: it imports this module
    text = data.decode("utf-8", "surrogateescape")
    m = RC.BEGIN.search(text)
    end = text.find(RC.END, m.end()) if m else -1
    return None if end < 0 else text[:m.end()] + text[end:]


def _table_only(root, base_sha):
    """True when README.md differs from the base only inside the generated conformance block, keeps its file mode, and the generator passes --check on it (#4731).
    The counts of that block come from the baseline, so an entry change must commit the new block. The block is an output: the generator
    writes it, so it can bring no forgiveness of its own. --check reads the files of the tree, so the inputs there must be those of HEAD.
    Any read that fails is False."""
    old = _git(root, "show", base_sha + ":README.md")
    new = _git(root, "show", "HEAD:README.md")
    tree = _git(root, "status", "--porcelain", "--", "README.md", "docs", "tests/ci/" + BASELINE_NAME)
    if old.returncode != 0 or new.returncode != 0 or tree.returncode != 0 or tree.stdout:
        return False
    modes = [_git(root, "ls-tree", rev, "--", "README.md") for rev in (base_sha, "HEAD")]
    if any(m.returncode != 0 or not m.stdout for m in modes) or modes[0].stdout.split()[0] != modes[1].stdout.split()[0]:
        return False
    before, after = _outside_block(old.stdout), _outside_block(new.stdout)
    if before is None or before != after:
        return False
    run = subprocess.run([sys.executable, "-I", os.path.join(HERE, "readme_conformance.py"), "--check", "--baseline", os.path.join(root, "tests", "ci", BASELINE_NAME),
                          os.path.join(root, "README.md"), os.path.join(root, "docs", "results.md")], capture_output=True, timeout=120)
    return run.returncode == 0


def check_alone(root, base_sha):
    """The diff base_sha..HEAD of `root`. Returns why it passes; raises BaselineError. A read that fails is a refusal."""
    path = "tests/ci/" + BASELINE_NAME
    _need(isinstance(base_sha, str) and _SHA.fullmatch(base_sha), "BASE", "not a commit sha")
    _have_commit(root, base_sha)
    diff = _git(root, "diff", "--name-only", "-z", "--no-renames", base_sha, "HEAD")
    _need(diff.returncode == 0, "BASE", "no diff")
    changed = [p.decode("utf-8", "replace") for p in diff.stdout.split(b"\0") if p]
    if path not in changed:
        return "the baseline did not change"
    listed = _git(root, "ls-tree", "--name-only", base_sha, "--", path)
    _need(listed.returncode == 0, "BASE", "no tree")
    if not listed.stdout.strip():
        return "the baseline is new"
    old = _git(root, "show", "%s:%s" % (base_sha, path))
    try:
        _need(old.returncode == 0, "BASE", "no old file")
        entries = json.loads(old.stdout.decode("ascii"))["suites"]
    except (ValueError, KeyError, TypeError, RecursionError):
        raise BaselineError("BASE", "old file unreadable") from None
    if load(os.path.join(root, *path.split("/")))["suites"] == entries:
        return "no entry changed"
    # docs/results/ holds the evidence that check() proves an entry from, so it never changes together with an entry (ernst, review of PR 4742, S1).
    other = [p for p in changed if p != path and (not p.startswith("docs/") or p.startswith("docs/results/"))]
    # A change of docs/results.md moves the block too, so then the block is not from the baseline alone.
    if "README.md" in other and "docs/results.md" not in changed and _table_only(root, base_sha):
        other.remove("README.md")
    _need(not other, "NOT_ALONE", "%d other files change beside the entries" % len(other))
    return "the entries change in a PR of their own"


def _repeats_of(repeats, name):
    """(runs, failed) of one name. No entry is (0, 0): the repeats did not run."""
    got = repeats.get(name, (0, 0))
    _need(isinstance(got, (tuple, list)) and len(got) == 2 and _count(got[0]) and _count(got[1]) and got[1] <= got[0], "BAD_REPEATS")
    return got[0], got[1]


def compare(baseline, kind, suite, state, failed=(), unreadable=0, repeats=None):
    """One arm against the baseline. Pure.

    baseline    load() or check() result
    kind        a tier of failure_rows.TIERS; suite: one of failure_rows.ARMS
    state       the arm state (failure_rows.STATES), or None for an arm with no verdict. Anything but READ is "not measured".
    failed      the escaped names of the failed tests of this arm, once each
    unreadable  failed tests whose name is not written; any makes the arm fail
    repeats     {name: (runs, failed runs)} of the repeat runs, or None

    Returns {"measured", "passed", "new", "unstable", "known", "by_design", "now_passing", "blocking", "needs_repeats", "unreadable"}.
    The lists are sorted names. now_passing: known and by-design names of this kind that a READ report does not list as failed.
    needs_repeats: the new and unstable names with fewer than 5 repeat runs. The caller must give every expected arm to compare():
    this function cannot see an arm that nobody passes to it, and it does not check that the report ran the whole suite.
    """
    _need(kind in FR.TIERS, "BAD_KIND")
    _need(suite in FR.ARMS, "BAD_SUITE")
    _need(_count(unreadable), "BAD_INPUT", "unreadable")
    out = {"measured": state == FR.READ, "passed": False, "new": [], "unstable": [], "known": [], "by_design": [], "now_passing": [],
           "blocking": [], "needs_repeats": [], "unreadable": unreadable}
    if not out["measured"]:
        return out
    _need(isinstance(failed, (list, tuple)) and all(FR.valid_name(n) for n in failed) and len(set(failed)) == len(failed), "BAD_INPUT", "failed")
    repeats = repeats or {}
    mine = {e["name"]: e["class"] for e in baseline["suites"][suite] if kind in e["kinds"]}
    for name in sorted(failed):
        cls = mine.get(name, "new")
        out[cls.replace("-", "_")].append(name)
        if cls in ("known", "by-design"):
            continue
        runs, bad = _repeats_of(repeats, name)
        short = runs < REPEATS
        if short:
            out["needs_repeats"].append(name)
        if cls == "unstable":
            blocks = short or bad == runs
        else:
            blocks = suite in NEW_ALWAYS_BLOCKS or short or bad > 0
        if blocks:
            out["blocking"].append(name)
    out["now_passing"] = sorted(n for n, c in mine.items() if c != "unstable" and n not in set(failed))
    out["passed"] = not out["blocking"] and unreadable == 0
    return out


def main(argv):
    if len(argv) == 4 and argv[1] == "--alone":
        if not argv[3] and os.environ.get("GITHUB_EVENT_NAME") not in ("pull_request", "merge_group"):
            print("name_baseline: alone: no base commit on this event, not judged")
            return 0
        try:
            print("name_baseline: alone: %s" % check_alone(argv[2], argv[3]))
        except BaselineError as e:
            print("name_baseline: refused: %s %s" % (e.code, e.where), file=sys.stderr)
            return 2
        except (OSError, subprocess.SubprocessError):
            print("name_baseline: refused: BASE", file=sys.stderr)
            return 2
        return 0
    if len(argv) not in (3, 4) or argv[1] != "--check":
        print("name_baseline: usage: --check <repo root> [<base sha>] | --alone <repo root> <base sha>", file=sys.stderr)
        return 2
    said = []
    try:
        b = check(argv[2])
        owed = check_rounds(argv[2], b, argv[3] if len(argv) == 4 else "", said.append)
    except BaselineError as e:
        print("name_baseline: refused: %s %s" % (e.code, e.where), file=sys.stderr)
        return 2
    except (OSError, subprocess.SubprocessError):
        print("name_baseline: refused: UNREADABLE", file=sys.stderr)
        return 2
    for suite in FR.ARMS:
        classes = [e["class"] for e in b["suites"][suite]]
        print("name_baseline: %s: %s" % (suite, ", ".join("%d %s" % (classes.count(c), c) for c in CLASSES)))
    for line in said:
        print("name_baseline: " + line)
    if owed:
        print("name_baseline: owed: %s (new in this diff). Pin it in a PR of its own next: every later diff is refused until then." % " ".join(owed))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
