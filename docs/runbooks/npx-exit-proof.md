# Runbook: the npx exit proof

**Status: written 2026-12-09 for sprint np1209 (epic #2002, issue #2007).** This page is the clean-room proof that a PUBLISHED version of `pagefeather` installs a WordPress site on a fresh Vultr box that has no clone of the repository. It is the operator's list. The box tool and the job files are described in [tools/box/README.md](../../tools/box/README.md#the-np1209-npx-job-toolsboxjobsnp1209-npx-epic-2002-2051); read that section first. The release steps that make the version are in [npm-release.md](npm-release.md).

**The claim.** `npx pagefeather@<version>` runs onboard, setup, site add, site remove and teardown in an empty folder, with no clone, and leaves the account as it found it.

**What this page does not claim.** One run proves one version, on one zone, on one day. It does not prove another plan, another zone, or a zone that already has sites. The job proves a kind a site with a PlanetScale database only (the npm path does not make a b-dosql site; see [onboarding.md](../guide/onboarding.md#the-npm-package-no-clone)).

## The pass bar

The run passes only when ALL of these hold:

1. Every step of the job passes, in one run.
2. `teardown` ends with the line `teardown done: every piece was deleted and read back gone.` **on the box**, in that one run.
3. There are no laptop reruns of any step, and no hand deletes of any resource. A name that has to be deleted by hand is a failed run, and the delete is a finding.
4. The read-back to baseline (below) shows every list equal to the baseline.
5. Every token the run used is deleted, and each deletion is read back.

A run that fails any of these is a failed run. It stays in the record. The next run is a new run name.

## The job and the run order

The job is `tools/box/jobs/np1209-npx/` (`prep.sh`, `untrusted.sh`, `job.sh`). The steps are in the box README. **Read the job at the head you run.** The version under test is a constant in the job files (`PKG_VERSION` and the pinned integrity). At `origin/main` on 2026-12-09 (`0a46c7e2`) the job files pin `0.4.1`, and they delete the Hyperdrive config and the PlanetScale database by hand after `site remove --delete-data`. Version 0.4.2 deletes both itself (#2054). A job that still deletes them by hand does not prove that. Check that the job matches the version before you create the box. On 2026-12-10 the job files were bumped to pin `0.4.3` (PR #2102; `origin/main` was `bfad0d07` and pinned `0.4.2` before it): 0.4.3 polls setup's create read-backs (#2093), which run 3 on 0.4.2 lacked. Read `PKG_VERSION` at the head you run.

The order is fixed. Read each step back before the next one.

| Step | Command (box.py) | Read back before you go on |
| --- | --- | --- |
| create | `box.py create <run> job.sh --creds-late --creds2 --prep prep.sh --untrusted untrusted.sh` | `status` reads `started`; the Vultr instance and its firewall group are listed |
| release | `box.py release <run> <creds1 file>`, ONLY after `status` reads `build-done` | exit 0; the creds object reads HEAD 404 |
| release2 | `box.py release2 <run> <creds2 file>`, ONLY when `status` reads `wants-creds2` | exit 0; the creds2 object reads HEAD 404 |
| fetch | `box.py fetch <run> <out dir>` | `out.tgz` is there (and `STOP.txt` if the job stopped) |
| destroy | `box.py destroy <run>` | exit 0 only when the instance and the firewall group both read gone |

Use `BOX_STARTED_WAIT_S=300` on create to wait for startup and try teardown on timeout. If you create without this wait and `status` does not show `started` after five minutes, run `box.py destroy <run>`. Check that the instance and firewall IDs are gone. Failure to upload a startup marker does not stop billing.

Set `BOX_OUTPUTS="out.tgz STOP.txt?"` and `BOX_PUBLIC_KEYS="CLOUDFLARE_ACCOUNT_ID WFP_SAAS_ZONE_ID PSCALE_ORG"` before `create`. Replace `__SITE__` and `__ZONE__` in `job.sh` first, and read them back with `grep` (the box README has the command). The site name starts with `np1209`; the fixed name is `np1209x`. The results go to R2 under `box/<run>/`. The R2 key for that bucket stays on the laptop. Delete `box/<run>/` after the fetch, and read the bucket listing back.

A run name is never reused. `create` refuses one that has an `ids.json`.

## The ledger

A run touches a shared account. The ledger keeps it safe.

- **Declare before you create.** Before the first `create`, write every name the run will make into the ledger: the box run name, the site and database name, the Hyperdrive config name, each token name, the R2 objects under `box/<run>/`, and the shared pieces `setup` makes (`wp-wfp`, `wp-wfp-sites`, `wp-wfp-outbound`, `wp-dispatch`, the floor rulesets, the `100::` fallback record, the fallback origin, the `*/*` route). A name that is not in the ledger is not made, and not deleted.
- **One line per name:** the kind, the exact name or id, the time it was declared (UTC), and, when it is gone, the time and the read that showed it gone.
- **Delete only what the ledger names.** At teardown, and in every cleanup after it, remove a name only when the ledger holds it, by its exact name or id. Never delete by a pattern, by a prefix, or by "everything that looks like ours". Never delete a name the ledger does not hold, even when it looks like debris. Name it to the owner instead.
- **Fill in the ledger as you read back.** A line without a read-back of "gone" is not closed.

The ledger also answers the question after the run: what did this run make, and is each piece gone?

## The tokens

Make each token as late as you can, with the shortest life that works. Name each one in the ledger first.

| Token | Scope | Life | Made when |
| --- | --- | --- | --- |
| **Cloudflare run token** | The 13 permission groups in the table in the [box README](../../tools/box/README.md) under "Cloudflare API token permissions for this run": Workers Scripts Edit, Workers KV Storage Edit, Workers R2 Storage Edit, Hyperdrive Edit, SSL and Certificates Write (account scope), Hyperdrive PlanetScale Setup, Queues Edit, Vectorize Edit (account); Zone Read, DNS Edit, Workers Routes Edit, SSL and Certificates Edit, Zone WAF Edit (zone). Account groups on the one account. Zone groups on the one SaaS zone. | Short expiry, a few hours | Just before `release` |
| **PlanetScale create token** | The organization access `create_databases` ONLY. Never `delete_databases`. | `--ttl` short (the onboarding page example uses 86400) | Before `release` |
| **PlanetScale remove token** | DATABASE-level access on the one database `np1209x`: `read_database`, `read_branch` and the delete access. No organization `delete_databases`: it covers every database of the organization. | `--ttl 3600` or less | ONLY when `status` reads `wants-creds2` |
| **R2 key for results** | One S3 key for the results bucket. Kept on the laptop; the box gets only presigned URLs. | Short | Before `create` |

Mint the R2 results key before `create`. The command writes a test object, checks it, deletes it and checks that it is gone before it creates a box. If a new key returns HTTP 403, check its bucket access, wait briefly and retry.

Limits, stated:

- The Cloudflare account groups reach EVERY Worker, KV namespace, R2 bucket, Hyperdrive config, queue and index of the account, another sprint's included. Cloudflare has no narrower scope. This is why the token is short-lived and why the ledger rule matters.
- The create token can delete the one database it made (the box README states it). The true claim is no access to any OTHER database at any time.
- **Measured (runs 1 and 5, 2026-12-09 and 2026-12-10):** a token that holds ONLY the database-level access `delete_database`, `read_branch` and `read_database` on the one database deletes it. In run 5 the PRODUCT made the delete call (`site remove --delete-data`), with the password-list read under `read_branch`. The organization access `delete_databases` is not needed.

## The shared account

Other sprints use the same Cloudflare account, the same SaaS zone family and the same PlanetScale organization. A mistake here deletes their work.

- **Announce a window.** Before `create`, tell the other sprint's owner the START time. After the read-back to baseline, tell them the END. A shared piece is not yours to touch outside the window.
- **The job's pre-check STOPs.** It reads the account with the run token before any write. A WfP namespace, a fallback origin on the zone, or a `100::` DNS record means the shared pieces are not ours. The job then stops with exit 19 and `STOP.txt`, and runs no `setup` and no `teardown --yes`. A read that fails is a STOP too. A STOP is a good result: it kept another sprint's pieces. Do not remove the thing it found. Ask its owner, or wait.
- **The zone is one made for this.** It has no Worker route, no proxied DNS record, no custom hostname, and Cloudflare for SaaS is on. `setup` refuses a zone in use.
- **Never delete a name the ledger does not hold.** If the baseline shows a piece that the run did not make, it stays. If a read-back shows a piece that is not in the ledger, it is not yours. Report it. Do not delete it.

## The read-back to baseline

Take the baseline BEFORE `create`, with the run token, with reads only. Take the same reads after `destroy`. Every list must be equal. Equal means the same names and ids, not only the same count. Print the count of each list next to its name, so an empty list is not read as a good one (a list that failed to read is "could not measure", not "empty").

Cloudflare, account level (`/accounts/{id}/...`):

- WfP dispatch namespaces: `workers/dispatch/namespaces`
- Workers scripts: `workers/scripts`
- KV namespaces: `storage/kv/namespaces`
- Hyperdrive configs: `hyperdrive/configs`
- R2 buckets: `r2/buckets`
- Queues: `queues`
- Vectorize indexes: `vectorize/v2/indexes`

Cloudflare, zone level (`/zones/{zone}/...`):

- Worker routes: `workers/routes`
- DNS records: `dns_records` (all of them, not only `100::`)
- Custom hostnames: `custom_hostnames`
- The fallback origin: `custom_hostnames/fallback_origin`
- Rulesets: `rulesets` (the custom firewall and the rate limit entrypoints are the two setup makes)

PlanetScale (`pscale`, as reads, with the lead's own login; the create token cannot list databases until it has made one):

- Databases of the organization (`pscale database list --org <org>`).
- Service tokens of the organization (`pscale service-token list --org <org>`).

The job's own last step reads a subset of these (namespaces, KV, scripts, Hyperdrive, routes, `100::` records, custom hostnames, R2). This page asks for the full list, from the laptop, after `destroy`. The list lags: the box README, `PF_TEARDOWN_READBACK_S` and run 1 below say how long. When a list differs from the baseline, wait and read it again before you call it left behind. Name the wait in the record.

Reads can lag, and an eventual read can say "present" after a delete. A second read a minute later is a read, not a rerun of a step.

## Token cleanup, with read-backs

After `destroy` and the baseline read, delete every token the run made. Delete in this order, and read each back:

1. The PlanetScale remove token (it should be gone by TTL; delete it anyway). Read: `pscale service-token list --org <org>` does not show its id.
2. The PlanetScale create token. Same read.
3. The Cloudflare run token. Delete it under `/accounts/{id}/tokens/{token_id}`. Read: the same call answers not found, and `GET /accounts/{id}/tokens/verify` with that token is refused.
4. The R2 key for results, and the `box/<run>/` objects. Read: the bucket list under `box/<run>/` is empty.
5. The creds files on the laptop (they are mode 600 files). Remove them by exact path.

A token that is not read back gone is still live. Say so in the record.

## What teardown needs to be given

`setup` and `teardown` take their settings from the environment: `CLOUDFLARE_API_TOKEN`, `WFP_SAAS_ZONE_ID` and `WFP_SAAS_FALLBACK`, plus `--zone-name`. `site remove` needs `WFP_KV_ID` and `WFP_NAMESPACE` (the job reads the KV id from the `setup done. WFP_KV_ID=` line). The read-back budget is `PF_READBACK_S` (the old name `PF_TEARDOWN_READBACK_S` still works), for `setup` and `teardown`, 180 s by default, from 10 to 900. After run 1 (below), the default is the value to use. Do not shorten it for a run.

## Run 1 (before the record): what is known

These facts are from the lead's account of run 1. They are not re-measured here.

- Run 1 used version 0.4.1. Steps 01 to 12 passed.
- Teardown stopped on **read-back lag**: first the fallback origin, then the two rule sets. That led to #2065 (teardown polls each read-back).
- The lag upper bounds were about 80 s for the fallback origin and about 25 s for each set of rules. They are upper bounds, because nothing was read in between.

Version 0.4.2 polls each read-back (180 s by default) and removes setup's own empty marked ruleset (#2066 is the merge; the code is in `deploy/provision/setup.mjs`). Whether it passes the bar above is what run 2 tests.

## Run record

**Filled in by the lead, 2026-12-10.** Sprint np1209, epic #2002. Each run is a new run name. A failed run stays in the record.

### The passing run: `np1209x-run5`

| Item | Value |
| --- | --- |
| Run name | `np1209x-run5` (Vultr instance `cab340d8`, firewall `2caf57e5`, plan vc2-2c-2gb, region lax, stock Ubuntu LTS) |
| Version under test, and its integrity | `pagefeather@0.4.3`, `sha512-5a9Xud68RY51/tvBz+qRXaVtDOfdn9BsjmwTWI3knaEJoejdreANIlWXGGHxWZhzBD/DogXgWdiFrsxSDMYAlg==` (SLSA v1 provenance; the pin in the tarball equals the sha256 of the Release's `a.SHA256SUMS`, `26e6d7ff...f9fe`) |
| Window START and END (UTC), and who was told | START 2026-12-10 02:22Z, told to cf1209. cf1209 closed during the window, so the window stayed np1209's through runs 2 to 5. END 2026-12-10 13:15Z, told to pq1210 with the read-back. |
| Job head (sha) | `c9e0f114` (main after #2102; the job pins 0.4.3) |
| Steps passed, and the first failed step | Steps 01 to 15 all rc 0: no-checkout, resolve, pscale, onboard, setup, site-add, wp-checks, pre-remove, need-creds2, site-remove, remove-said, hyperdrive-gone, ps-gone, teardown, readbacks. No failed step. |
| `teardown done` line on the box (yes or no) | Yes. One `teardown --yes`, exit 0: `teardown done: every piece was deleted and read back gone.` |
| Laptop reruns or hand deletes (none, or each one) | None. The PRODUCT's `site remove --delete-data` deleted the Hyperdrive config (`bb37156e`, read back 404) and the database `np1209x` (read back 404 after 200). |
| Baseline equal after `destroy` (each list) | Equal, list by list, to the 12:00Z baseline: WfP namespaces 0, Workers scripts 2 (both there before the run), KV 0, Hyperdrive 0, R2 buckets 2, D1 1, zones 2; on both zones Worker routes 0, DNS records 0, custom hostnames 0, zone-kind rulesets 0 (Cloudflare's own managed rulesets on the Pro zone are not counted), fallback origin 404. PlanetScale `skyphusion-testing`: databases 0. |
| Wait before the lists read equal | None. The first read after `destroy` was equal. |
| Tokens deleted and read back gone (each one) | Cloudflare run token `7ab92a4b` (DELETE 200, GET 404); PlanetScale create token `z7w5k2khasqw` and remove token `e8h28syq055r` (deleted; the organization lists only an unrelated pre-existing token); R2 results key `0a8755f6` (DELETE 200, GET 404) after its bucket was emptied and deleted; the two baseline read tokens deleted themselves (200, then 404). |
| Findings (`findings.txt`) | The docs name the pscale releases page but no file name or architecture (the run used `pscale_0.360.0_linux_amd64.deb`). `setup` and `teardown` need `WFP_SAAS_FALLBACK` in the environment. `site remove` needs `WFP_KV_ID` and `WFP_NAMESPACE`. FIXED: #2054 and #2066 (0.4.2), #2093 (0.4.3). |
| Result (pass or fail) | **PASS.** HTTP checks: home 200, `wp-login.php` 200, admin login 302, `/wp-admin/` 200 with Dashboard. |

### The failed runs

| Run | Version | What failed | What it led to |
| --- | --- | --- | --- |
| `np1209x-run1` | 0.4.1 | Steps 01 to 12 passed. The job deleted the Hyperdrive config and the database itself, because 0.4.1 did not. Step 13 `teardown` stopped on read-back lag; it took 3 laptop reruns and 2 hand deletes of empty rulesets. | #2053 (fixed in #2054) and #2065 (fixed in #2066), released as 0.4.2 |
| `np1209x-run2` | 0.4.2 | The job's own pre-check stopped (exit 19, before any change): it counted Cloudflare's 7 managed rulesets as foreign. | #2090 (fixed in #2092) |
| `np1209x-run3` | 0.4.2 | `setup` stopped at its first piece: the outbound Worker's tag read-back got 10007 right after the upload, although the tag was there. Leftovers (the outbound Worker, the Hyperdrive config, the database) were removed from the laptop by ledger name. | #2093 (fixed in #2094), released as 0.4.3 |
| `np1209x-run4` | 0.4.3 | The box wrote no marker in 40 minutes. Nothing was made. Probable cause, not proven: the R2 results key was minted 30 s before `create`. | #2109 |
