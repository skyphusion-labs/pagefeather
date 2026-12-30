"""#4779: with no round configured, the broker refuses to create or release a box. It has no default sprint."""
import json, unittest

from _h import b, par


class NoRound(unittest.TestCase):
    """The state of a fresh import. Other tests configure lanes in this process, so each case clears the lane globals."""

    def setUp(self):
        saved = {k: getattr(b, k) for k in b._LANE_GLOBALS}
        self.addCleanup(lambda: [setattr(b, k, v) for k, v in saved.items()])
        for k in ("LANES", "LANE", "PREFIX"):
            setattr(b, k, None)

    def test_create_and_release_refuse_and_say_why(self):
        for name, call in (("create", lambda: b.create_box("cq7k2mp-b01", b"x")), ("release", lambda: b.release_creds("cq7k2mp-b01"))):
            with self.subTest(name), self.assertRaisesRegex(b.Refused, "no round is configured"):
                call()

    def test_there_is_no_default_sprint(self):
        import subprocess, sys, _h
        out = subprocess.run([sys.executable, "-I", "-c", "import sys, json; sys.path.insert(0, sys.argv[1]); import broker; print(json.dumps(broker.SPRINT))", _h.OUT],
                             capture_output=True, text=True, check=True).stdout
        self.assertIsNone(json.loads(out))

    def test_the_retired_stem_is_no_box_stem(self):
        for name in ("mr1214p-b01", "mr1214w-b07"):
            self.assertIsNone(par.STEM_RE.fullmatch(name), name)

    def test_the_baseline_check_still_knows_the_retired_shape(self):
        # A leftover of the retired sprint on an account is not a resident: START must still refuse it.
        with self.assertRaises(b.Refused):
            par.check_baseline_clean(["wp-mr1214p-b01"], [])


if __name__ == "__main__":
    unittest.main()
