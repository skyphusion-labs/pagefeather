<!--
Thank you for the pull request.
Read CONTRIBUTING.md before you open it.
One pull request is for one issue or one subject.
-->

## What and why

<!-- Say what changed. Then say why. Keep both short. -->

## Rehearsal

<!--
Needed when this pull request changes tests/conformance/**, tools/box/** or deploy/azure-mysql/** (docs and test-only changes are
exempt). Otherwise delete this section. The `rehearsal-gate` check reads it; the rule is in AGENTS.md ("Rehearsal").
Run the changed code once against the real dependency (real WordPress, real Azure MySQL, real Cloudflare API, on conformance-owned
or throwaway resources), outside a full round. Paste the command, its exit code and the read-back. If you cannot, replace the
three parts below with one line: rehearsal: none -- <reason, at least ten characters>
-->

rehearsal-target: <what real dependency>

```
<the command, its exit code, the read-back>
```

## Issue

<!-- Prefer `Closes #123` so merge closes the issue. Use `Refs #123` when this pull request is only part of the work. -->

Closes #

## How you checked it

- [ ] I ran the checks in CONTRIBUTING.md that match the files I changed
- [ ] If a measured cell changed, I recorded the deploy and the test in a new `docs/results/runs/<issue>-<slug>.md` (not in `docs/results.md`)
- [ ] CI is green, or I say below what is still running

## Checklist

- [ ] Every commit has the `Signed-off-by` line of its author (`git commit -s`, DCO); listed bots do not sign
- [ ] No em dash or en dash (use a comma, a semicolon, parentheses, or `--`)
- [ ] No secrets in the diff, the log, or the description
- [ ] Test deploys stay on a `workers.dev` address (a zone needs a CR issue)
