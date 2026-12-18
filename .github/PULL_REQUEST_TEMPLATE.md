<!--
Thank you for the pull request.
Read CONTRIBUTING.md before you open it.
One pull request is for one issue or one subject.
-->

## What and why

<!-- Say what changed. Then say why. Keep both short. -->

## Issue

<!-- Prefer `Closes #123` so merge closes the issue. Use `Refs #123` when this pull request is only part of the work. -->

Closes #

## How you checked it

- [ ] I ran the checks in CONTRIBUTING.md that match the files I changed
- [ ] If a measured cell changed, I recorded the deploy and the test in a new `docs/results/runs/<issue>-<slug>.md` (not in `docs/results.md`)
- [ ] CI is green, or I say below what is still running

## Checklist

- [ ] Every commit is signed (`git commit -s`, DCO)
- [ ] No em dash or en dash (use a comma, a semicolon, parentheses, or `--`)
- [ ] No secrets in the diff, the log, or the description
- [ ] Test deploys stay on a `workers.dev` address (a zone needs a CR issue)
