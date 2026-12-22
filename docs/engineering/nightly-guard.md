# Review a nightly workflow change (#2836)

Run `python3 -I tests/ci/ci_split_test.py`. At 4ae2849e the CI triggers
are pull requests, merge groups, one daily schedule (05:17 UTC) and manual
dispatch. The guard checks the shape of the cron line. It allows a time change.
It rejects extra triggers, filters and bytes outside printable ASCII and LF.

The guard pins the full bytes of `ci-nightly-check.yml`. Review changes before
updating `NIGHTLY_SHA256` in `tests/ci/ci_split.py`. The watcher searches open
issues by the bot author `app/github-actions` and checks the exact title.
It assigns a new issue to `skyphusion-mackaye`. The tests change each identity
and require the pin to fail. They do not check live account permissions.
Keep commit range and concurrency changes with #2645.
