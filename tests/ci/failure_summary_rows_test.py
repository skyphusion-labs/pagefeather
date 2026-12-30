#!/usr/bin/env python3
"""The strict parser of the failure summary files (#4176): the exact form, and one planted defect for each refusal."""
import contextlib
import io
import os
import re
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import failure_rows as FR  # noqa: E402
import failure_summary_rows as SR  # noqa: E402
import failure_text as FT  # noqa: E402

SHA = "a" * 40
NAME = "media.test.js > uploads a JPEG"
GOOD = (
    "# Failure summaries of round cqab12: date 2026-12-26, main " + SHA + ", mode round\n"
    "## p-approach-a wp: READ, 1 written, 0 over, 2 masked (lines left out for size are counted)\n"
    "- `" + NAME + "`: timeout, line 12, column 3, 10000 ms, run 0, 1 other\n"
    "  - error: `TimeoutError: page.goto: Timeout 10000 ms exceeded.`\n"
    "  - request: GET `/wp-admin/upload.php` 200 35 ms\n"
    "## w-b-dosql wc: NO_SUMMARY, 0 written, 0 over, 0 masked\n"
)


def names_run(**kw):
    run = {"tag": "cqab12", "date": "2026-12-26", "sha": SHA, "mode": "round", "sections": {("p-approach-a", "wp"): {"state": "READ", "names": [NAME], "unreadable": 0, "recording": "off"}}}
    return dict(run, **kw)


class Form(unittest.TestCase):
    def test_round_trip(self):
        run = SR.parse_text(GOOD.encode())
        self.assertEqual(SR.render_file(run).decode(), GOOD)

    def test_the_repeat_lines_round_trip_and_each_defect_is_refused(self):
        lines = "  - repeat 1: timeout, line 12, error: `TimeoutError: page.goto: Timeout 10000 ms exceeded.`\n  - repeat 3: other, line -, error: `(none)`\n"
        data = GOOD.replace("  - request: GET", lines + "  - request: GET")
        run = SR.parse_text(data.encode())
        self.assertEqual(SR.render_file(run).decode(), data)
        self.assertEqual([(r["run"], r["class"], r["line"], r["text"]) for r in run["sections"][("p-approach-a", "wp")]["failures"][0]["repeats"]],
                         [(1, "timeout", 12, "TimeoutError: page.goto: Timeout 10000 ms exceeded."), (3, "other", None, "")])
        for why, old, new in (("run 0", "repeat 1:", "repeat 0:"), ("run 6", "repeat 3:", "repeat 6:"), ("order", "repeat 3:", "repeat 1:"), ("class", "repeat 1: timeout", "repeat 1: evil"),
                              ("line", "line 12, error", "line 0, error"), ("a host", "line -, error: `(none)`", "line -, error: `my.workers.dev`"), ("a mention", "line -, error: `(none)`", "line -, error: `@someone`")):
            self.assertIn(old, data, why)
            with self.assertRaises(SR.RowError, msg=why):
                SR.parse_text(data.replace(old, new, 1).encode())

    def test_the_message_lines_round_trip_and_each_defect_is_refused(self):
        hexed = "0123456789abcdef" * 4
        first = "  - message: sha256 " + hexed + ", 412 characters\n  - element: `1) div role=alert Added`\n  - element: `2) p role=alert Showing`\n"
        lines = "  - repeat 1: timeout, line 12, error: `x`\n    - message: no fingerprint (secret)\n    - element: `1) div`\n  - repeat 3: other, line -, error: `(none)`\n"
        data = GOOD.replace("  - request: GET", first + lines + "  - request: GET")
        run = SR.parse_text(data.encode())
        self.assertEqual(SR.render_file(run).decode(), data)
        got = run["sections"][("p-approach-a", "wp")]["failures"][0]
        self.assertEqual(got["full"], {"sha": hexed, "length": 412, "elements": ["1) div role=alert Added", "2) p role=alert Showing"]})
        self.assertEqual((got["repeats"][0]["full"], "full" in got["repeats"][1]), ({"sha": "secret", "length": None, "elements": ["1) div"]}, False))
        for why, old, new in (("a short sha", hexed, hexed[1:]), ("a word", "(secret)", "(other)"), ("length 0", "412 char", "0 char"), ("a mention", "`1) div`", "`@someone`"),
                              ("an element with no message", "    - message: no fingerprint (secret)\n", ""), ("a fifth element", "  - element: `1) div role=alert Added`\n", "  - element: `x`\n" * 4)):
            self.assertIn(old, data, why)
            with self.assertRaises(SR.RowError, msg=why):
                SR.parse_text(data.replace(old, new, 1).encode())

    def test_a_file_over_its_cap_drops_the_repeat_lines_before_a_section(self):
        many = [{"run": n, "class": "other", "line": 1, "text": ("y " * 60).strip()} for n in range(1, 6)]
        sec = {"state": "READ", "over": 0, "masked": 0, "failures": [{"name": "n%02d" % i, "class": "other", "line": 1, "column": 1, "ms": 1, "run": 0, "text": "x", "other": 0,
                                                                      "requests": [], "repeats": many} for i in range(60)]}
        secs = {(t, a): sec for t in FR.TIERS for a in FR.ARMS}
        data = SR.render_file({"tag": "cqab12", "date": "2026-12-26", "sha": SHA, "mode": "round", "sections": secs})
        self.assertLessEqual(len(data), SR.MAX_BYTES)
        self.assertEqual(set(s["state"] for s in SR.parse_text(data)["sections"].values()), {"READ"})
        counts = [sum(len(f["repeats"]) for f in s["failures"]) for s in SR.parse_text(data)["sections"].values()]
        self.assertEqual(sorted(set(counts)), [0, 300])   # a section keeps all its lines or none

    def test_an_older_header_without_the_words_about_the_masked_figure_is_read(self):   # #4821: the committed files
        old = GOOD.replace(" (lines left out for size are counted)", "")
        self.assertEqual(SR.parse_text(old.encode())["sections"][("p-approach-a", "wp")]["masked"], 2)

    def test_unknown_figures_and_an_empty_text(self):
        data = GOOD.replace("line 12, column 3, 10000 ms", "line -, column -, - ms").replace("TimeoutError: page.goto: Timeout 10000 ms exceeded.", "(none)")
        f = SR.parse_text(data.encode())["sections"][("p-approach-a", "wp")]["failures"][0]
        self.assertEqual((f["line"], f["column"], f["ms"], f["text"]), (None, None, None, ""))

    def test_a_text_that_is_no_string_is_refused_and_not_an_error(self):   # the cache of the text check takes no list or dict
        self.assertEqual([SR._text_ok(t) for t in (["a"], {"a": 1}, None, "a")], [False, False, False, True])

    def test_each_planted_defect_is_refused(self):
        defects = [
            ("NAME", NAME, "a@b"), ("class", ": timeout,", ": evil,"), ("line 0", "line 12", "line 0"), ("line over", "line 12", "line 1000000"),
            ("column over", "column 3", "column 10000"), ("time over", "10000 ms,", "3600001 ms,"), ("repeat over", "run 0", "run 6"),
            ("a host typed in", "page.goto:", "my.workers.dev"), ("an address typed in", "page.goto:", "203.0.113.57"), ("a mention", "page.goto:", "@someone"),
            ("a command", "page.goto:", "::error::"), ("a long text", "exceeded.", "exceeded." + " word" * 30), ("method", "GET `", "TRACE `"),
            ("a host after a dot", "page.goto:", ".my.workers.dev"), ("a host with a suffix", "page.goto:", "my.shop.workers.dev.html"), ("a host with a tail", "page.goto:", "example.com_x"),
            ("an address after a letter", "page.goto:", "x.203.0.113.57"), ("a host after a dot in a path", "upload.php`", ".my.shop.workers.dev`"),
            ("a query", "upload.php`", "upload.php?a=1`"), ("a host in a path", "upload.php`", "my.workers.dev`"), ("status", " 200 ", " 99 "),
            ("request time", "35 ms", "600001 ms"), ("a count", "1 written", "2 written"), ("a state with data", "READ, 1", "REFUSED, 1"),
            ("a state", "NO_SUMMARY", "LOST"), ("a leading zero", "run 0", "run 00"), ("order", "## w-b-dosql wc", "## p-approach-a wp"),
            ("a blank line", "## w-b", "\n## w-b"), ("another line", "## w-b", "text\n## w-b"), ("no error line", "  - error: `Ti", "  - note: `Ti"),
            ("a tab", "ms\n## w-b", "ms\t\n## w-b"), ("non ascii", "exceeded.", "exceeded\u00e9"), ("date", "2026-12-26", "2026-13-26"),
        ]
        for why, old, new in defects:
            self.assertIn(old, GOOD, why)
            with self.assertRaises(SR.RowError, msg=why):
                SR.parse_text(GOOD.replace(old, new, 1).encode("utf-8"))
        for data in (b"", GOOD[:-1].encode(), GOOD.split("\n")[0].encode() + b"\n", b"x" * (SR.MAX_BYTES + 1), GOOD):
            with self.assertRaises(SR.RowError):
                SR.parse_text(data)

    def test_the_parser_refuses_an_address_or_an_estate_host_even_with_the_masks_off(self):
        real = FT._HOST, FT._IPV4
        FT._HOST = FT._IPV4 = re.compile(r"(?!x)x")
        try:
            for old, new in (("page.goto:", ".my.workers.dev"), ("page.goto:", "v.203.0.113.57"), ("page.goto:", "db.psdb.cloud"), ("upload.php`", "my.pages.dev`")):
                with self.assertRaises(SR.RowError, msg=new):
                    SR.parse_text(GOOD.replace(old, new, 1).encode())
            SR.parse_text(GOOD.encode())
        finally:
            FT._HOST, FT._IPV4 = real

    def test_each_cell_has_a_grammar_of_its_own_with_the_masks_off(self):
        # ernst: the text and path cells were held only by the masks, so one mask defect removed both controls.
        base = SR.parse_text(GOOD.encode())["sections"][("p-approach-a", "wp")]
        failure = base["failures"][0]
        request = failure["requests"][0]
        real = FT.clean_text, FT.clean_path, FT.residue
        FT.clean_text, FT.clean_path, FT.residue = lambda s, forms=(): (s, 0), lambda s, forms=(): (s, 0), lambda s: False
        try:
            self.assertTrue(SR.section_ok(base))
            for text in ("a@b", "a#1", "a`b", "[a](b)", "<b>", "::error::", "a+b", "a|b", "a;b", "a?b", "a%20", "a&b", "$(x)", 'a"b', "a'b", "a*b", "a\nb"):
                self.assertFalse(SR.failure_ok(dict(failure, text=text)), text)
            for path in ("", "a", "/a b", "/a@b", "/a`b", "/a?b", "/a#b", "/a%2f", "/a//b", "/(y)", "/a:1", "/" + "a" * 65, "/a" * 13, "//", "/a\nb"):
                self.assertFalse(SR.request_ok(dict(request, path=path)), path)
            for path in ("/", "/a", "/a/", "/(x)/b.php", "/a" * 12):
                self.assertTrue(SR.request_ok(dict(request, path=path)), path)
            for old, new in (("page.goto:", "@someone"), ("upload.php`", "upload.php@`")):
                with self.assertRaises(SR.RowError, msg=new):
                    SR.parse_text(GOOD.replace(old, new, 1).encode())
        finally:
            FT.clean_text, FT.clean_path, FT.residue = real

    def test_one_large_box_does_not_remove_the_small_sections(self):
        req = {"method": "GET", "path": "/abcd" * 12, "status": 200, "ms": 1}

        def section(requests, pad=""):
            return {"state": "READ", "over": 0, "masked": 0, "failures": [{"name": "n%02d%s" % (i, pad), "class": "other", "line": 1, "column": 1, "ms": 1, "run": 0, "text": "x",
                                                                           "other": 0, "requests": [req] * requests, "repeats": []} for i in range(60)]}

        def render(secs):
            data = SR.render_file({"tag": "cqab12", "date": "2026-12-26", "sha": SHA, "mode": "round", "sections": secs})
            self.assertLessEqual(len(data), SR.MAX_BYTES)
            return SR.parse_text(data)["sections"]

        large = [(FR.TIERS[0], FR.ARMS[0]), (FR.TIERS[0], FR.ARMS[1])]
        small = [(t, a) for t in FR.TIERS[1:] for a in FR.ARMS]
        secs = {large[0]: section(50)}
        for k in range(50, 0, -1):   # the second large section takes all the room the first one leaves
            secs[large[1]] = section(k)
            if render(secs)[large[1]]["state"] == "READ":
                break
        secs.update({k: section(0, "x" * 100) for k in small})
        got = render(secs)
        self.assertEqual([got[k]["state"] for k in small], ["READ"] * len(small))
        self.assertIn("OVER_CAP", [got[k]["state"] for k in large])

    def test_the_lines_of_one_section_do_not_take_the_lines_of_another(self):   # #4835 point 2, and the figure of #4821
        def section(n, text, masked):
            rep = [{"run": i + 1, "class": "other", "line": 1, "text": text} for i in range(5)]
            return {"state": "READ", "over": 0, "masked": masked, "failures": [{"name": "n%02d%s" % (i, "x" * 60), "class": "other", "line": 1, "column": 1, "ms": 1, "run": 0, "text": "x",
                                                                               "other": 0, "requests": [], "repeats": rep} for i in range(n)]}

        small = (FR.TIERS[0], FR.ARMS[0])
        large = [(t, a) for t in FR.TIERS for a in FR.ARMS if (t, a) != small]
        secs = {k: section(60, ("word " * 20).strip(), 7) for k in large}
        secs[small] = section(1, "word", 0)
        data = SR.render_file({"tag": "cqab12", "date": "2026-12-26", "sha": SHA, "mode": "round", "sections": secs})
        self.assertLessEqual(len(data), SR.MAX_BYTES)
        got = SR.parse_text(data)["sections"]
        self.assertEqual([s["state"] for s in got.values()], ["READ"] * len(secs))
        self.assertEqual(len(got[small]["failures"][0]["repeats"]), 5)
        counts = [sum(len(f["repeats"]) for f in got[k]["failures"]) for k in large]
        self.assertIn(0, counts)   # the file is over its cap with every line
        self.assertEqual([got[k]["masked"] for k in large], [7] * len(large))
        self.assertIn(b", 7 masked (lines left out for size are counted)\n", data)
        self.assertIn(b", 0 masked\n", data)

    def test_the_file_keeps_its_cap(self):
        req = {"method": "GET", "path": "/abcd" * 12, "status": 200, "ms": 1}
        big = {"state": "READ", "failures": [{"name": "n%02d" % i, "class": "other", "line": 1, "column": 1, "ms": 1, "run": 0, "text": "x", "other": 0, "requests": [req] * 50, "repeats": []} for i in range(60)],
               "over": 0, "masked": 0}
        secs = {(t, a): big for t in FR.TIERS for a in FR.ARMS}
        data = SR.render_file({"tag": "cqab12", "date": "2026-12-26", "sha": SHA, "mode": "round", "sections": secs})
        self.assertLessEqual(len(data), SR.MAX_BYTES)
        states = [s["state"] for s in SR.parse_text(data)["sections"].values()]
        self.assertEqual(len(states), len(secs))
        self.assertEqual(states[0], "READ")
        self.assertEqual(states[-1], "OVER_CAP")

    def test_path_rule_of_the_results_pr(self):
        name = "cqab12" + ".md"
        self.assertIsNotNone(SR.SUMMARY_PATH_RE.fullmatch("/".join([SR.SUMMARY_DIR, name])))
        for parts in ((SR.SUMMARY_DIR, "..", name), (SR.SUMMARY_DIR, name + ".sh"), (FR.FAILURES_DIR, name)):
            self.assertIsNone(SR.SUMMARY_PATH_RE.fullmatch("/".join(parts)))


class Repo(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.dir = os.path.join(self.root, *SR.SUMMARY_DIR.split("/"))
        self.names = os.path.join(self.root, *FR.FAILURES_DIR.split("/"))

    def put(self, directory, name, data):
        os.makedirs(directory, exist_ok=True)
        with open(os.path.join(directory, name), "wb") as f:
            f.write(data)

    def check(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            return SR.main(["x", "--check-repo", self.root]), out.getvalue()

    def test_absent_and_good(self):
        self.assertEqual(self.check()[0], 0)
        self.put(self.names, "cqab12.md", FR.render_file(names_run()))
        self.put(self.dir, "cqab12.md", GOOD.encode())
        self.assertEqual(self.check(), (0, "failure_summary_rows: 1 summary file(s) ok\n"))

    def test_a_summary_cannot_name_a_test_that_did_not_fail(self):
        self.put(self.dir, "cqab12.md", GOOD.encode())
        self.assertIn("NOT_FOUND", self.check()[1])
        other = {("p-approach-a", "wp"): {"state": "READ", "names": ["another"], "unreadable": 0, "recording": "off"}}
        more = {("p-approach-a", "wp"): {"state": "READ", "names": [NAME], "unreadable": 3, "recording": "off"}}
        for run, code in ((names_run(sections=other), "NAME_NOT_LISTED"), (names_run(sections=more), "COUNT_MISMATCH"), (names_run(date="2026-12-25"), "HEADER_MISMATCH")):
            self.put(self.names, "cqab12.md", FR.render_file(run))
            rc, out = self.check()
            self.assertEqual(rc, 2)
            self.assertIn(code, out)

    def test_a_planted_file_is_red_and_its_bytes_are_not_printed(self):
        self.put(self.names, "cqab12.md", FR.render_file(names_run()))
        self.put(self.dir, "cqab12.md", GOOD.replace("page.goto:", "my.workers.dev").encode())
        rc, out = self.check()
        self.assertEqual(rc, 2)
        self.assertNotIn("workers.dev", out)
        os.remove(os.path.join(self.dir, "cqab12.md"))
        self.put(self.dir, "notes.txt", b"x\n")
        self.assertIn("BAD_NAME_FILE", self.check()[1])
        os.remove(os.path.join(self.dir, "notes.txt"))
        os.symlink(os.path.join(self.names, "cqab12.md"), os.path.join(self.dir, "cqab12.md"))
        self.assertIn("SYMLINK", self.check()[1])


if __name__ == "__main__":
    unittest.main()
