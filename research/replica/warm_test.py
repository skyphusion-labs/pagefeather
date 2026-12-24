import io, json, unittest
import warm


def row(start, reader, obj, hits, seconds=1, error=None, fallback=False):
    return dict(start=start, seconds=seconds, reader=reader, object=obj, hits=hits, error=error, fallback=fallback)


# Passes for one reader. Each test below adds one fault to it.
GOOD = [row(0, 0, 'a', 0), row(3, 0, 'a', 24)]


class WarmTests(unittest.TestCase):
    def test_a_hit_on_an_object_seen_before_passes(self):
        result = warm.summarize([row(0, 0, 'a', 0), row(3, 0, 'a', 24)], 1)
        self.assertEqual((result['passed'], result['repeatHits'], result['longestIdle']), (True, 1, 2))

    def test_new_objects_and_first_hits_do_not_pass(self):
        for rows in ([row(0, 0, 'a', 0), row(20, 0, 'b', 0)],
                     [row(0, 0, 'a', 24)],
                     [row(0, 0, 'a', 0), row(2, 0, 'a', 0)],
                     [row(0, 0, 'a', 0), row(2, 0, 'a', 9, error='content')]):
            self.assertFalse(warm.summarize(rows, 1)['passed'], rows)

    def test_a_failed_read_does_not_pass(self):
        result = warm.summarize(GOOD + [row(6, 0, 'a', 24, error='status')], 1)
        self.assertEqual((result['passed'], result['failed'], result['repeatHits']), (False, 1, 1))

    def test_a_reader_never_used_does_not_pass(self):
        result = warm.summarize(GOOD, 2)
        self.assertEqual((result['passed'], result['readers'], result['of']), (False, 1, 2))

    def test_a_read_that_fell_back_to_the_primary_does_not_pass(self):
        result = warm.summarize(GOOD + [row(6, 0, 'a', 24, fallback=True)], 1)
        self.assertEqual((result['passed'], result['fallbacks'], result['failed']), (False, 1, 0))

    def test_reads_run_at_the_same_time_and_each_is_saved(self):
        import threading
        together = threading.Barrier(4, timeout=5)

        def fetch(slot, product):
            together.wait()
            return dict(status=200, reader=slot % 4, object='o', hits=1, fallback=False, error=None)

        out = io.StringIO()
        rows = warm.warm(fetch, list(range(100, 108)), 4, 3, out)
        saved = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual(sorted(r['n'] for r in saved), list(range(12)))
        self.assertEqual(saved, rows)
        for key in ('at', 'start', 'seconds', 'reader', 'object', 'hits', 'product'):
            self.assertIn(key, saved[0])

    def test_a_quota_reply_stops_the_reads(self):
        calls = []

        def fetch(slot, product):
            calls.append(slot)
            return dict(status=429, reader=None, object=None, hits=None, fallback=None, error='quota')

        rows = warm.warm(fetch, list(range(8)), 1, 4, io.StringIO())
        self.assertEqual(len(calls), 1)
        self.assertTrue(warm.summarize(rows, 1)['quota'])


if __name__ == '__main__':
    unittest.main()
