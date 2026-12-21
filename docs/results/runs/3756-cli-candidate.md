## Cloudflare SQLite candidate replay before 0.7.2 (#3756)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3756 Free A | Workers Free | 2026-12-21 | n/a, CLI | `site add`, `site status`, `site remove --keep-data`, status, delete and check absence | Add and status passed. Keeping the SQLite database was refused. The site stayed present. Cleanup passed. |
| #3756 Free A repeat | Workers Free | 2026-12-21 | n/a, CLI | Same commands on a fresh site with two independent HTTP clients | Public curl returned WordPress before and after the refusal. See the 403 below. |
| #3756 Free B | Workers Free | 2026-12-21 | n/a, CLI | `OBJECT_CACHE_L2=on` for add, then status, delete and check absence | L2 and OC_KV confirmed. Plain status exited 0 with no stderr. JSON status exited 0. |
| #3756 Paid | Workers Paid | 2026-12-21 | n/a, CLI | `site add`, `site backup --writes-paused`, `site restore --keep-source` and separate removals | Both returned WordPress over HTTP 200. Both removals exited 3 and left storage. |
| #3756 Paid retry | Workers Paid | 2026-12-21 | n/a, CLI | Add, back up, restore under a second name, remove both sites | The source returned WordPress. The first import to the second site returned HTTP 404. Both removals exited 0. |
| #3756 Paid L2 off | Workers Paid | 2026-12-21 | n/a, CLI | `OBJECT_CACHE_L2=off` with SQLite add, status and removal | No OC_KV binding. Removal exited 0. |
| #3756 Paid fresh restore | Workers Paid | 2026-12-21 | n/a, CLI | Restore the same backup to a new name, check status and remove | Restore and removal exited 0. The site returned WordPress. |

### What ran

The [reviewed driver](../../../tests/live/README.md) at `2c3f90286a3493e8985d83880bf2ab5804fecdcf` staged the candidate from `a01c9aa36077fa4386147d0f478c7baf801a4e72`. The archive SHA-256 was `4eec038b5fb175470512ff678c9171133b0ff126378b53d0ebe0b893f4c98344`. It reports 0.7.1 and uses the published 0.7.1 bundle pin. The driver ran the extracted CLI through Node. This does not measure a published 0.7.2 package.

The Free site runs used separate fresh Linux hosts in Vultr LAX with Node 22.24.0 and npm 10.9.9. One initial setup failed before receiving credentials. A bare local archive path produced a permission error. The next hosts used `npx --yes file:<archive>` with an empty cache for version and site add help before deployment. Paid and auth runs used macOS arm64 and Node 26.15.1. All sites used fresh names on workers.dev.

Each add selected `--edge cloudflare --db sqlite`. The restore used the new backup and a separate site name. Removal used `--delete-data --confirm <name>` after checking ownership. The result of `--keep-data` is an intentional exit 2 on SQLite. The original [published matrix](3469-ls1220-cli-matrix.md) expected 0. A valid environment token now passes auth status. The missing WfP zone is refused. The read-back column is the immediate text status exit. Each command returned a valid JSON envelope.

| Attempt | Exit | Read-back | Seconds |
| --- | --- | --- | --- |
| A-auth-status.1 | 0 | n/a | 0.588 |
| x-auth-status.1 | 0 | n/a | 0.384 |
| x-r-pf-wfp-nozone.1 | 2 | n/a | 0.076 |
| B-auth-status.1 | 0 | n/a | 0.396 |
| p1-add | 0 | 0 | 213.336 |
| p1-backup | 0 | n/a | 4.126 |
| p1-remove.1 | 3 | n/a | 44.013 |
| p1r-remove.1 | 3 | n/a | 57.103 |
| p1r-restore | 0 | 0 | 165.75 |
| A-site-add-f1.setup | 0 | 0 | 161.697 |
| A-status-f1.json | 0 | n/a | 2.128 |
| A-site-remove-f1-keep.1 | 2 | 0 | 1.202 |
| A-status-f1.after-keep | 0 | n/a | 1.668 |
| A-remove-f1.cleanup | 0 | n/a | 6.242 |
| A-status-f1.after-cleanup | 2 | n/a | 0.507 |
| B-site-add-f4-oc-kv.1 | 0 | 0 | 165.806 |
| B-status-f4.json | 0 | n/a | 2.674 |
| B-remove-f4.cleanup | 0 | n/a | 4.795 |
| B-status-f4.after-cleanup | 2 | n/a | 0.595 |
| repeat-A-site-add-f1.setup | 0 | 0 | 168.963 |
| repeat-A-status-f1.json | 0 | n/a | 1.479 |
| repeat-A-site-remove-f1-keep.1 | 2 | 0 | 0.969 |
| repeat-A-status-f1.after-keep | 0 | n/a | 1.775 |
| repeat-A-remove-f1.cleanup | 0 | n/a | 3.407 |
| repeat-A-status-f1.after-cleanup | 2 | n/a | 0.429 |

### Paid replay after the Pages inventory fix

On 2026-12-21, the [merged driver](https://github.com/skyphusion-labs/pagefeather/commit/dd1ad291746d5a7ac25273b55cb39c6610b2a882) ran a second candidate from `7b7e4b73da2bf0ee9a62a31fa2ab8117cb85091d`. Its archive SHA-256 was `6f73b835132499636682bd5a1db1c3a5b9740d2061e69753cdc7dcac4dbb6eb9`. Only the standalone CLI module differed among the 64 archive entries. The runtime still used the 0.7.1 assets. This replay does not test the MySQL installer in [#3801](https://github.com/skyphusion-labs/pagefeather/pull/3801).

Six of the seven planned commands passed. All seven returned valid JSON envelopes. After a successful empty-target check, the first SQLite import returned HTTP 404 ([#3807](https://github.com/skyphusion-labs/pagefeather/issues/3807)). The CLI stopped. We confirmed that the partial site's workers.dev route was disabled. The CLI removed that site and its source. We did not repeat the import on the partial site.

A separate restore from the same backup to a new site passed. The cause of the earlier 404 remains unknown. The source, L2-off site and new restore returned HTTP 200 with WordPress markup on workers.dev. The source and both restore targets had R2 and OC_KV bindings. The L2-off site had R2 only among those two. After the CLI removals, the Worker, service, Durable Object, bucket and KV inventories matched the initial inventory. We revoked the run credentials. The first two partial removals remain recorded above.

| Attempt | Exit | Read-back | Seconds |
| --- | --- | --- | --- |
| p1-add.2 | 0 | 0 | 174.393 |
| p1-backup.2 | 0 | n/a | 4.081 |
| p1r-restore.2 | 1 | n/a | 167.292 |
| p1r-remove.2 | 0 | n/a | 48.539 |
| p1-remove.2 | 0 | n/a | 51.965 |
| p2-add.2 | 0 | 0 | 182.145 |
| p2-remove.2 | 0 | n/a | 51.559 |
| p1s-restore.3 | 0 | 0 | 165.345 |
| p1s-remove.3 | 0 | n/a | 60.947 |

### Limits

The first Free site returned HTTP 403 to an independent Python urllib client before and after the retention refusal. On the repeat, before and after the refusal, and on the KV site the Python response identified Cloudflare error 1010. Public curl returned 200 with WordPress markup. These observations are client specific ([#3796](https://github.com/skyphusion-labs/pagefeather/issues/3796)). This run did not establish why the historical status failed in [#3624](https://github.com/skyphusion-labs/pagefeather/issues/3624).

In the first candidate run, both Paid removals returned partial results instead of the expected exit 0. The CLI could not rule out older Pages deployments sharing storage. Independent inventory showed no run Workers or Durable Objects left. Two R2 buckets and two KV namespaces remained ([#3799](https://github.com/skyphusion-labs/pagefeather/issues/3799)). We stopped before the Paid L2-off add. We did not check that the restored content matched the source byte for byte.

On a separate cleanup pass, the read-only sharing check from [#3802](https://github.com/skyphusion-labs/pagefeather/pull/3802) at `7b7e4b73` found no sharing. All 85 Pages deployments reported no Functions. We verified the retained resources against the run records and removed the backup marker, both buckets and both namespaces. All four returned HTTP 404. The final Paid inventory had no run Workers, Durable Objects, buckets or KV namespaces. This cleanup does not change the two failed CLI results.

All three Free deployments returned to zero Workers, buckets and KV namespaces. We revoked the run tokens and removed the temporary Linux hosts.

These checks cover the named paths only. They do not qualify MySQL, WfP writes, the other providers or the nine missing Bunny attempts. The full upstream suites are tracked separately in [#3790](https://github.com/skyphusion-labs/pagefeather/issues/3790).
