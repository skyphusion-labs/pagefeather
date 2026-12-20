"""pagefeather#3064 (epic #2758): a short refusal code in a wide outage, one deadline per inventory, ASCII digits only in Retry-After. Offline; every id is fake."""
import importlib.util, io, os, unittest, urllib.error
from unittest.mock import patch
from _h import b, FakeCF, ok

_LS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "round", "logsafe.py")
_spec = importlib.util.spec_from_file_location("logsafe_3064", _LS)
LS = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(LS)

CHECKS = ("unreadable", "to_delete", "left", "missing", "modified", "dependent", "hyperdrive_guard")


def worst_report(unreadable):
    return {"unreadable": unreadable, "to_delete": {"kv": ["a"]}, "left": {"kv": ["a"]}, "missing": {"kv": ["a"]}, "modified": ["a"], "dependent": {"kv": ["a"]}, "r2_not_empty": ["a"], "r2_list_refused": ["a"],
            "hyperdrive_guard": {"before": {"bad": ["abcd1234"], "unreadable": False}}}


class WideOutageCode(unittest.TestCase):
    def test_worst_case_code_matches_detail_re(self):
        kinds = [k for k in b.LIST_PATHS if k != "acct_tokens"] + ["r2count bucket", "d1info uuid"]
        code = b.baseline_refusal_code(worst_report(kinds))
        self.assertRegex(code, r"^not-at-baseline unreadable-many ")
        self.assertTrue(LS.DETAIL_RE.fullmatch(code), code)

    def test_the_longest_words_at_the_limit_still_match(self):
        longest = sorted((k.replace("_", "-") for k in b.LIST_PATHS), key=len)[-b.UNREADABLE_MANY_AFTER:]
        code = b.baseline_refusal_code(worst_report(longest))
        self.assertNotIn("unreadable-many", code)
        self.assertTrue(LS.DETAIL_RE.fullmatch(code), code)

    def test_few_unreadable_lists_keep_their_words(self):
        self.assertEqual(b.baseline_refusal_code({"unreadable": ["do", "kv"]}), "not-at-baseline unreadable-do unreadable-kv")


class InventoryDeadline(unittest.TestCase):
    def setUp(self):
        self.saved = (b.SLEEP, b.CLOCK, b.cf)
        self.t = [0.0]
        self.sleeps = []
        b.CLOCK = lambda: self.t[0]
        b.SLEEP = lambda s: (self.sleeps.append(s), self.t.__setitem__(0, self.t[0] + s))

    def tearDown(self):
        b.SLEEP, b.CLOCK, b.cf = self.saved

    def hang(self, tok, method, path, body=None):
        self.t[0] += 60   # a read that hangs to its timeout
        self.calls = getattr(self, "calls", 0) + 1
        return 0, {}

    def test_after_the_deadline_a_read_gets_one_try_and_no_sleep(self):
        b.cf = self.hang
        c, d = b.cf_read("t", "/x", deadline=30)
        self.assertEqual((c, d, self.calls, self.sleeps), (0, {}, 1, []))   # the first try ended at 60, past 30: no sleep, no second try

    def test_before_the_deadline_the_retries_stay(self):
        b.cf = self.hang
        b.cf_read("t", "/x", deadline=10 ** 6)
        self.assertEqual((self.calls, self.sleeps), (3, [2, 6]))

    def test_the_deadline_never_turns_unreadable_into_empty(self):
        b.cf = self.hang
        api, lb = None, None
        inv = b.inventory("t")
        for kind, v in inv.items():
            if kind in ("r2count", "d1info"):
                continue
            self.assertNotEqual(v["code"], 200, kind)
            self.assertIsNone(v["items"], kind)
        self.assertTrue(b.INVENTORY_DEADLINE_S < 600)
        # the first read passes the deadline-free retries; the rest get one try each
        self.assertLessEqual(self.calls, 3 + (len(inv) - 3) + 3)

    def test_the_budget_of_a_black_hole_inventory_is_bounded(self):
        b.cf = self.hang
        b.inventory("t")
        self.assertLessEqual(self.t[0], b.INVENTORY_DEADLINE_S + 90 + 60 * len(b.LIST_PATHS))


class RetryAfterAscii(unittest.TestCase):
    def tearDown(self):
        b._RA.v = None   # the module keeps the last answer per thread: leave none for the next test

    def call(self, ra):
        e = urllib.error.HTTPError("https://x.invalid/", 429, "x", {"Retry-After": ra}, io.BytesIO(b"{}"))
        with patch.object(b.urllib.request, "urlopen", side_effect=e):
            r = b.http("GET", "https://x.invalid/", {})
        return r, b._RA.v

    def test_ascii_digits_are_read(self):
        self.assertEqual(self.call("7"), ((429, {}), 7))

    def test_a_superscript_digit_does_not_raise(self):
        for ra in ("\u00b2", "\u00b3", "\u00b9", "1\u00b2"):
            self.assertEqual(self.call(ra), ((429, {}), None), ra)


if __name__ == "__main__":
    unittest.main()
