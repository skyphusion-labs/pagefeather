## Workers for Platforms site update with the published 0.8.0 package (#3844, after #4480)

`npx pagefeather@0.8.0 site update` updated a live approach A site that `pagefeather@0.7.2` had made. All pass rules held, twice. The static files, which the 0.7.2 site did not serve, were served after the update. The package downloaded its own release bundle; no local bundle and no checkout were used by any `pagefeather` command.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| P1, database and Hyperdrive, two | Workers Paid | 2026-12-26, 06:43 | n/a, API | `pagefeather@0.7.2 onboard azure --name <site> --placement azure:eastus2` | exit 0, both |
| P2, site U | Workers Paid | 2026-12-26, 06:44 | n/a, API | `pagefeather@0.7.2 site add <site> --edge cloudflare-wfp --db mysql --attach <hyperdrive id> --placement azure:eastus2` | exit 0 in 97 s; its site check passed |
| P3, site U, baseline on 0.7.2 | Workers Paid | 2026-12-26, 06:48 to 06:50 | n/a, API | none, three rounds | pages 3 of 3 pass; files 0 of 132 good (stylesheet 500, script and image 404, #4489) |
| U1, site U | Workers Paid | 2026-12-26, 06:50 to 06:53 | n/a, API | `npx pagefeather@0.8.0 site update <site> --edge cloudflare-wfp`, empty caches | exit 0 in 163 s; 3 of 3 pass; files 132 of 132 |
| U2, site U | Workers Paid | 2026-12-26, 06:56 | n/a, API | the same command, cached bundle | exit 0 in 14 s; 3 of 3 pass; files 132 of 132 |
| N1, new site N | Workers Paid | 2026-12-26, 06:59 to 07:02 | n/a, API | `pagefeather@0.8.0 site add <site> --edge cloudflare-wfp --db mysql --attach <hyperdrive id> --placement azure:eastus2` | exit 0 in 190 s; its site check passed; 3 of 3 pass; files 132 of 132 |
| R1, R2, remove both sites | Workers Paid | 2026-12-26, 07:06 | n/a, API | `pagefeather@0.8.0 site remove <site> --edge cloudflare-wfp --delete-data --confirm <site>` | **exit 3, both.** Every part was removed; the command could not check for a search index, see Cleanup |

No step was repeated to get a better result.

### Pass rules

Three rounds, 62 seconds or more apart, on the baseline and after each update.

| Rule | Baseline (0.7.2) | After U1 and after U2 | Site N |
| --- | --- | --- | --- |
| `/_cron-build`, start and end of each round | old build | new build | new build |
| Cron object answer | `no A_CRON cron object` | the same | the same |
| Post with the operator token: 200, known title, `x-d1-failures` | 200, yes, 0 | 200, yes, 0 | 200, yes, 0 |
| The post as a guest, cached | 200; `HIT`, `HIT`, `UPDATING` | 200; `HIT`, `HIT`, `UPDATING` | 200; `HIT`, `HIT`, `HIT` |
| The post as a guest, uncached | 200, `MISS` | 200, `MISS` | 200, `MISS` |
| Login, then `/wp-admin/` | 200, dashboard | 200, dashboard | 200, dashboard |
| Login of the seeded Author | works | works | works |
| Pack path of the old and of the new build, as a guest | 404, 404 | 404, 404 | 404, 404 |
| Seeded media file | 200, same bytes | 200, same bytes | 200, same bytes |
| Stylesheet, script, image | 500, 404, 404 | 200, right type, SHA-256 equal to the v0.8.0 static archive | the same |
| Every file linked from `/`, the login page and the dashboard | 0 of 132 | 132 of 132 | 132 of 132 |

On site U, between the baseline and each update:

- Posts (6 rows: ID, type, status, author, hash of title and content; automatic drafts and revisions left out), users (2, with a hash of the password field), their roles and `db_version` (64486) were equal. They were read with a MySQL client right after each update.
- Bindings with their targets, secret names, compatibility date and flags, placement and the site map entry were equal.
- The update ran with no `--placement`. It used the region that the 0.7.2 command recorded.

The first five reads in a row with the new build ID took 6 seconds after U1.

### Commits, package and versions

| Item | Value |
| --- | --- |
| Package under test | `pagefeather@0.8.0` from npm, `sha512-fCDL6cH1/Sz3kkSHY2CUP2ckPO8a5e2iujLeQWrOOPmTEGN8J9wD9yLAE2fe3mS/wsQoeNKpRLw2EaguIKA4MQ==`, tarball SHA-256 `5d7a09095fea49673a10c4d0ad19d30129c6c28dc9ccd057066638aaa9c5639c` |
| Old package | `pagefeather@0.7.2` from npm |
| Old build | `032243293594-a-e43d4cb15-hot-wooprimed` |
| New build | `71214cd8cd38-a-eb640f58b-hot-wooprimed`, release v0.8.0; 110 packs, 4043 static files |
| Shared Workers | dispatcher and outbound Worker of v0.7.2, filled templates; they do not differ in v0.8.0 |
| WordPress | 7.2 in both releases |
| Node, npm | 26.15.1, 11.21.3, macOS |
| Database | Azure Database for MySQL 8.0.21, East US 2, `B_Standard_B1ms`, through Hyperdrive with query caching off |

### Seen in this run

- Peak memory (maximum resident size) was 1,130,545,152 bytes for U1, 894,926,848 for U2 and 1,084,850,176 for the new site. Before this run, [Limits](../../guide/limits.md) gave 976,044,032 bytes as the highest measured value for a MySQL site. The change that adds this record updates that page.
- `site remove` of a MySQL site says that the site database lives in the Durable Object of the site script and is deleted with it. For this kind the database is on the MySQL server, and the command keeps it.
- The same command names `deploy/wr` to finish the search index. The npm package does not contain it.
- The two `site remove` messages are filed as [#4726](https://github.com/skyphusion-labs/pagefeather/issues/4726).

### Limits

- Not tested: the b-dosql and SQLite kinds, the default Cloudflare edge, PlanetScale, a killed update, a rollback, load, and a site with real content.
- The shared pieces were made by hand, not with `edge setup`.
- The file check covers the files that three pages link, not all 4043.

### Cleanup

Done on 2026-12-26, by the ids recorded at creation.

- Both sites: DNS record, script, object cache, email queues, media bucket and site map entry removed by the command.
- **Search index:** the command reported `LEFT BEHIND` for both sites, because the run token has no Vectorize right. No Vectorize binding was on either site. The run token could not read the index list. The account's Vectorize index list was read at 07:08 UTC with a separate read token: it held 0 indexes, so nothing was left behind.
- Both Hyperdrive configs, the route, the dispatcher, the outbound Worker, the dispatch namespace (empty before the delete) and the site map KV namespace: deleted, each read back with 404. The last site stopped using the database by 07:06:42 UTC.
- The account and zone lists are equal to the ones taken before the run: scripts, dispatch and Durable Object namespaces, KV, R2, queues, Hyperdrive, mTLS certificates, custom domains, DNS records, routes, custom hostnames and fallback origin. The run reused a CA certificate that was there and uploaded none.
- One difference: the zone ruleset list has one more Cloudflare managed ruleset (`http_response_firewall_custom`, a test name of Cloudflare, updated at 07:06:46 UTC). The run made no ruleset and its token cannot.
- The run tokens are revoked. Each was read back with 404.
- The delete of the database server started at 07:07 UTC, after the last site stopped using it. Its read-back is in the end note on [#4039](https://github.com/skyphusion-labs/pagefeather/issues/4039).
