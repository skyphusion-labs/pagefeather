# Runbook: where test sites go

A test site, a harness run and a fixture load never touch the production account. This page says where they go, what stops a mistake, and how to add a harness.

## Where

| What | Account | Notes |
| --- | --- | --- |
| Customer and reference sites (ggc.sh, wispress.dev, the reference sites) | production, id starts `fabcb25d`; dispatch namespace `wp-wfp`; site map `wp-wfp-sites`, id starts `6b50a17e` | Nothing else goes here. No test site, no harness run, no fixture load. |
| A test that needs Workers for Platforms (a site add, the conformance box, the plugin box, a cross-site or isolation run) | the paid test account, id starts `32ce15b8` | Use a namespace and stack names of your own, with the sprint tag in them. Never `wp-wfp`, `wp-wfp-sites`, `wp-wfp-outbound` or `wp-dispatch` (the box job refuses them, #2069). |
| A test that needs no Workers for Platforms (the npx install on a Free account, a check that a path stops on Free) | the free test account, id starts `b7fc7545` | It has no Workers for Platforms entitlement (error 10121). A row for a path the docs say does not run on Free records which answer stopped it. |

The state for a test stack is the test account's own. `WFP_STATE=r2` on a test account reads that account's state bucket, not the production one.

## What stops a mistake

`tests/prod-guard.sh` is the one guard (#2067). It refuses on **either** id: the production account, or the production site map. It reads the values the writes will use: the account after `need_account` (it can derive the account from the token) and the site map from the same state, in the same environment. An id that cannot be read is a refusal. The two ids are in the code of the guard. No variable, flag or file turns it off. The production deploy (`up.sh`, `down.sh`, `site`) is not a harness and does not run through it.

No harness sources `deploy/wfp/reference.env`; it sets the production account. `tests/harness-guard-coverage-test.py` greps every shell file for it.

To add a harness:

1. `. "$ROOT/tests/prod-guard.sh"` (a job with no clone on its box carries the block between `# BEGIN pg-core` and `# END pg-core` instead; `tests/prod-guard-test.sh` compares it byte for byte).
2. Call `pg_guard_wfp || exit 23` before the first write, in the environment of the writes. Call it again in every subshell that changes the environment and calls `deploy/wfp`.
3. A harness that makes the shared stack itself uses `pg_guard_wfp --creating` for the first call (a state that holds nothing yet may pass; an unreadable state or a production id never does), and `pg_guard_wfp` after.
4. A harness with no `lib.sh` and only ids: `pg_check_account "$id"` and `pg_check_sitemap "$id"`.
5. Run `python3 -I tests/harness-guard-coverage-test.py`. It finds every shell script that writes and fails when one lacks the guard, or calls it after its first write.

## What the guard does not cover

- It is found by grep. A writer that builds its command from parts, or is not a shell script (the node provisioner, a Python tool), is not seen.
- Stand-in tests (`*-test.sh`) are not harnesses: they run against a fake API.
- Some tests put parts on the account by default and are outside the words of #2067: `tests/wfp`, `tests/a`, `tests/a2`, `tests/do`, `tests/fixtures/terraform`. Their account id is a default in the Terraform or the script. A new issue covers them.
- #2067 item 4 (list the keys of the production site map and sort each into production or test) is a read on the production account. It was not done by the harness work.
