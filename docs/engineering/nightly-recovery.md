# Check nightly failure and recovery (#2837)

Run `python3 -I tests/ci/nightly_test.py` on Linux with Bash, jq and GNU date.
The test runs the shell block from `ci-nightly-check.yml` with a fixed clock
and a local replacement for `gh`. It uses the workflow's jq filters.
At 4ae2849e the three calls gave these results.

| Completed scheduled run on main | Exit | Issue action |
| --- | --- | --- |
| Failure | 1 | Create issue 17 |
| Same failure again | 1 | Comment on 17 |
| Success at age 60 seconds | 0 | None |

The issue number is local to the test. Green leaves an open issue for review.
The test cannot check API permissions or concurrent runs. See #2645.

A second case makes the issue search fail (#4763). The step then opens the issue
and exits 1. A second open issue with the same title is possible after a failed
search. When the query for the runs fails, the job is red and opens no issue.

## Live history

The bot opened [#2657](https://github.com/skyphusion-labs/pagefeather/issues/2657)
and added [one comment](https://github.com/skyphusion-labs/pagefeather/issues/2657#issuecomment-7751721975)
and [another](https://github.com/skyphusion-labs/pagefeather/issues/2657#issuecomment-7782230512).
These were missing-run alerts under the earlier query.
[The recovery record](https://github.com/skyphusion-labs/pagefeather/issues/2689)
identifies [the green scheduled run](https://github.com/skyphusion-labs/pagefeather/actions/runs/49839753433).
[The query fix](https://github.com/skyphusion-labs/pagefeather/issues/2806)
removed the API status filter. A [manual check](https://github.com/skyphusion-labs/pagefeather/actions/runs/49969340008)
then found that same run. A [later scheduled check](https://github.com/skyphusion-labs/pagefeather/actions/runs/50863847789)
also passed.
