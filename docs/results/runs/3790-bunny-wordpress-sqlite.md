## WordPress 7.2 browser tests on Bunny Database (#3790)

This was a standalone WordPress run from a source checkout. It did not
verify the published package or run WooCommerce or Gutenberg.

The Linux runner used Pagefeather `21907d31cb87`, WordPress Develop
`790d8bafc313b3d151e7bb8f0e87749a56c2038e`, Playwright 1.65.1 and
Chromium 159.0.8154.6. It ran one local Chromium worker with no retries.
The site required the probe header. Both the marker and admin login passed.
The suite used the five exclusions in `tests/conformance/exclude/wp.txt`
at that revision. There was no stock comparison.

Build with `CONFORMANCE=on ENGINE=d1 WOO=0 THEMES=twentytwentyone THEME_SUITE="$PWD/tests/conformance/themes-wp.txt" bash runtime/build.sh`.
Use the installer and runner in `research/bunny-edge/` with private input
files as in `research/bunny-edge/HANDOFF.md`. The table omits file paths
for credentials. The two test rows used the same deployment.
The control ran separately and does not add to the 118 tests.
The per-test records are in `docs/results-raw/3790-bunny-wordpress/`.
Each record gives the spec, test title, outcome, duration in milliseconds
and a symptom label from the first error, if any.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| Bunny SQLite initial import | Bunny Edge and Bunny Database (NY) | 2026-12-22 | n/a (Bunny CLI 0.25.0) | `deploy-example.py up --sqlite --wordpress-only --public-assets runtime/build/public` | Exit 3. Local SQLite 3.34.1 could not read STRICT tables. The remote schema was empty. |
| Bunny SQLite browser control | Bunny Edge and Bunny Database (NY) | 2026-12-22 | n/a (Bunny CLI 0.25.0) | `seed.py` with SQLite 3.55.0, `deploy-example.py up --resume`, then `wp-conformance.py --spec tests/e2e/specs/hello.test.js` | Imported 411 statements. The control passed in a 49 second run. |
| Bunny SQLite WordPress browser suite | Bunny Edge and Bunny Database (NY) | 2026-12-22 | n/a (Bunny CLI 0.25.0) | `python3 -B research/bunny-edge/wp-conformance.py` with the pinned checkout and a fresh output directory | Exit 1. Of 118 tests, 45 passed and 73 failed in 59.5 minutes. None skipped or flaky. |

After the import, we verified the schema object count, the counts
of posts, options and users, and both site URLs before recording the
database stage as ready and resuming the installer. We manually set
`install_database_ready` to `true` in the private `run.json` ledger under
the run lock after verification and before `up --resume` (#4013).

Of 51 media tests, 43 failed. In 35 of those failures, the test could
not find an attached file input. Of the other 67 tests, 30 failed.
All three cache control tests passed. The browser also logged HTTP 403 responses.
This run does not establish their cause. After the suite,
`deploy-example.py check --verify-admin` verified the admin account
and reported the HTTP service and database ready. The account owner
asked to keep the probe-protected site. This run did not test teardown.
