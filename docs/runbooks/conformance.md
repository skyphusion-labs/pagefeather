# Runbook: the conformance run on every tier

This runbook tells you how to run the official WordPress and WooCommerce test suites against every tier in the README conformance table, and how to publish the result. Follow it step by step. Do not rediscover a step: if a step is wrong, fix this file in the same PR as the run.

First written for sprint cf1209 (epic #2068, 2026-12-09). The v0.3.0 baseline it replaces is #1558 (stock) and #1682 (Pagefeather).

Status: DRAFT. Sprint cf1209 writes it as the run goes. The PR that adds the cf1209 results finishes it.

## 1. The tiers and the arms

A **tier** is one way to run a site. An **arm** is one test suite on one tier.

| Tier | What it is | Job | `SITE_KIND` | `PF_TIER` |
| --- | --- | --- | --- | --- |
| stock | Stock wp-env in Docker at the same pins. No Pagefeather. The reference. | `tools/box/jobs/cf1209-stock/job.sh` | n/a | see section 6 |
| WfP b-dosql | `deploy/wfp/site add`, the built-in database | `tests/conformance/box-job.sh` | `b-dosql` | `WfP` |
| WfP kind a | `deploy/wfp/site add --kind a`, MySQL through Hyperdrive | `tests/conformance/box-job.sh` | `a` | `Hyperdrive` |
| approach A | `deploy/deploy.sh VARIANT=a MYSQL=external`, a standalone Worker | `tests/conformance/box-job.sh` | `approach-a` | `Hyperdrive` |

The arms are `wp` (wordpress-develop e2e), `wc` (WooCommerce e2e) and `wc-api` (WooCommerce API tests). The pins are in `tests/conformance/pins.env`. The exclude lists are in `tests/conformance/exclude/`. Expected test totals: `wp` 22, `wc` 229, `wc-api` 214 on stock and the Hyperdrive tiers and 244 on b-dosql (BL1681-ANSWER).

## 2. Accounts: where each tier may run

- Test sites run ONLY on the paid test account `32ce15b8` (WfP and Hyperdrive) or the free test account `b7fc7545` (R2 for results).
- NEVER the production account `fabcb25d`. NEVER the production site map `wp-wfp-sites` (KV `6b50a17e`, it serves ggc.sh). #2067 records a test site that landed there.
- The box job refuses any account that is not on its test list, and the production site map, before any API call (#2069, #2072).
- Do not use the Pro test zone `pftest-75dlo.site` while #2048 holds it.

Before the first write, read the account back with a short read token (section 4) and record the result in the ledger: namespaces, scripts, KV, Hyperdrive, R2, D1, tokens.

## 3. The ledger and the names

- Keep a ledger file for the sprint. Declare every name BEFORE you create it. Teardown deletes only declared names, each by exact name, each with a read-back.
- Use the sprint tag in every name (`cf1209da`, `cf1209-wfp`, ...).
- The WfP stack on a shared test account needs its own names. Set `NAMESPACE`, `WFP_OUTBOUND`, `WFP_SITEMAP_TITLE` and `WFP_STATE_BUCKET` (#2072). Never use `wp-wfp`, `wp-wfp-sites`, `wp-dispatch` or `wp-wfp-outbound`: another sprint's teardown deletes those by exact name on the same account.
- A sprint that shares the account (for example the npx exit proof) may refuse to start while any WfP namespace exists. Agree a window with it, and create your stack outside its window.

## 4. Tokens: mint, use, delete, read back

- Mint each token for one job, with the least groups and a short expiry. Record the id, name, groups and expiry in the ledger. Never print the value.
- Account tokens on `32ce15b8`: mint with the account mint token (`POST /accounts/<id>/tokens`).
- User tokens for `b7fc7545` (R2 results bucket and its S3 key): mint with the user mint token (`POST /user/tokens`, resource `com.cloudflare.api.account.<id>`). The S3 key id is the token id; the secret is the SHA-256 of the value.
- Delete: `DELETE .../tokens/<id>` must answer 200, then `GET .../tokens/<id>` must answer 404. Record both codes. Remove the local file.

## 5. The box

- `tools/box/box.py create <run> <job>`, `status`, `fetch <run> <dir>`, `destroy <run>` (`tools/box/README.md`). A run name is never reused.
- Set `BOX_OUTPUTS` in the SAME shell for `fetch` as for `create` (`out.tgz STOP.txt?`). Without it, `fetch` gets only `box.log`.
- A status watcher must match whole lines: `done True` or `FAILED True`. The status output always holds the words `done` and `FAILED`, so a substring match fires at once.
- Bound every wait. A watcher exits on its own and notifies the lead.
- `destroy` must read back `instance_left False` and `firewall_left False`.

## 6. The stock tier

- No credentials. The box only PUTs results to presigned URLs.
- Run the suites as the non-root user `pf`, never as root. As root, WP-CLI refuses to run ("YIKES! ... running this as root") and wp-env cannot write the checkout (run 1, below).
- (TO FINISH) the uid 1000 rule for wordpress-develop's containers, the `PF_TIER` handling that gives #1558's 214 wc-api tests, and the container logs the job saves on a wp-arm failure.

## 7. The Pagefeather tiers

(TO FINISH) stack bring-up on the test account, PlanetScale databases per site, the run token and its release, the three box runs.

## 8. Merge-queue watcher

- Read queue state with GraphQL: `repository(owner:"skyphusion-labs",name:"pagefeather"){pullRequest(number:N){state isInMergeQueue mergeQueueEntry{state position}}}`.
- Read why a PR left the queue from `timelineItems(itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{reason}}}`.
- `gh pr view --json isInMergeQueue` does not exist and errors. Never mask a poll's exit code.

## 9. Teardown

(TO FINISH) sites, stack, PlanetScale databases, R2 bucket, tokens, boxes; each with its read-back.

## 10. From results to the docs

(TO FINISH) `docs/results-raw/<sprint>/`, the `docs/results.md` rows, the classification, the README table block between `conformance:begin` and `conformance:end`, and `docs/guide/limits.md`.

## Known failures and their causes

| Run | Date | What failed | Cause | Fix |
| --- | --- | --- | --- | --- |
| cf1209-stock-run1 | 2026-12-09 | All three stock arms: no report (exit 22 in 12 min) | The job ran the suites as root. WP-CLI refuses root (wc, wc-api). In wp, MySQL was healthy (compose said so); WP-CLI in the cli container could not write `wp-config.php` in the root-owned checkout, and install.js then printed its "database did not accept connections within 120 seconds" retry message. That line is not a MySQL timing. | Run as `pf` (#2073 round 2) |
| cf1209-stock-run2 | 2026-12-09 | wp: `Could not create new 'wp-config.php' file` again, as `pf`. wc-api: 244 tests, not 214. wc ran: 224 of 229, the same as #1558. | wp: (TO CONFIRM) the containers run as uid 1000 and `pf` was not uid 1000. wc-api: `PF_TIER` was cleared, so the `[Hyperdrive]` exclude row did not apply. | #2073 round 3 |
| v0.3.0 baseline (#1682) | 2026-12-04 | not a failure: the WfP rows ran on the production account | `box-job.sh` sourced `deploy/wfp/reference.env` | #2069 (#2072) |
