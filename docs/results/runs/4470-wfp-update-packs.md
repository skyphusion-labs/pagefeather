## Workers for Platforms site update with remote packs, live proof (#4470, #4480)

Two approach A sites were made with the published 0.7.2 package. `site update` with the change of #4470 put a new build on both, and all pass rules held. `site update` of 0.7.2 with the same bundle was refused by Cloudflare, and the site stayed on its old build.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| Step 1, site A and B | Workers Paid | 2026-12-24, 14:00 to 14:05 | n/a, API | `pagefeather@0.7.2 site add <site> --edge cloudflare-wfp --db mysql --attach <hyperdrive id> --placement azure:eastus` | exit 0, both |
| Step 2, site A and B | Workers Paid | 2026-12-24, 14:08 to 14:13 | n/a, API | none (baseline, three rounds) | 3 of 3 pass, both |
| Step 3, site A | Workers Paid | 2026-12-24, 14:14 | n/a, API | `cli.mjs update <site> --placement azure:eastus`, change of #4470 | exit 0; 3 of 3 pass |
| Step 4, site A | Workers Paid | 2026-12-24, 14:19 | n/a, API | the same command again | exit 0; 3 of 3 pass |
| Step 5, site B | Workers Paid | 2026-12-24, 14:16 | n/a, API | `pagefeather@0.7.2 site update <site> --edge cloudflare-wfp --placement azure:eastus`, same bundle | exit 1: `10305 Cannot use an assets binding without assets`. The site kept its old build and answered its pages |
| Step 6, site B | Workers Paid | 2026-12-24, 14:22 | n/a, API | the command of step 3 | exit 0; 3 of 3 pass |

**One round on site A failed before step 3 was judged.** It ran at 14:15:25, right after the update: its first `/_cron-build` read gave the old build and its last read gave the new one. All other rules passed. After that round, each judging waits until five reads in a row give the new build ID. The wait took 13 seconds on site A and 18 seconds on site B. The raw result of the round is on the [change request](https://github.com/skyphusion-labs/pagefeather/issues/4480).

### Pass rules

Each round, 62 seconds or more apart, asked for all of these:

- `/_cron-build` gives the expected Worker build ID at the start and the end of the round.
- An uncached post, with the operator token: 200 and the known title.
- The same post as a guest, cached and uncached: 200 and the known title.
- A login, then `/wp-admin/`: 200 and the real dashboard, not the login form.
- One pack path of the old build and one of the new build: 404 for a guest.
- One stylesheet and one image: the same status as before the update.

Bindings with their targets, secret names, compatibility settings, placement and the site map entry were read before and after each update. They were equal in all four comparisons.

**Two rules changed before the first update** ([comment](https://github.com/skyphusion-labs/pagefeather/issues/4480#issuecomment-8035590505)). A new 0.7.2 site on this edge does not serve its static files (#4489) and has no cron object, so the first form of those two rules could not pass.

### Commits, package and versions

| Item | Value |
| --- | --- |
| Change under test | `ec96394f408058de5f5f6d90eb8d218712015d5b` |
| Old build | `032243293594-a-e43d4cb15-hot-wooprimed`, release v0.7.2 |
| New build | `ec96394f4080-a-eb640f58b-hot-wooprimed`, built locally from the change with `BUNDLE_ENGINE=a deploy/release/build-bundle.sh`; 110 packs |
| Published package | `pagefeather@0.7.2` from npm, `sha512-vWLlo3XuzcSNhg4Ao8yv1CD1Fp3BnvaBssGkyBPX8t5E2lrooXndNE9Ig8lG7jrQxqT+hhfrKf9KggUd5qRNiA==` |
| Compatibility date | 2026-07-01 |
| Database | Azure Database for MySQL, East US, `B_Standard_B2s`, through Hyperdrive with query caching off |

### Limits

- **Static files do not work on these sites.** This run says nothing good about them: the stylesheet answered 500 and the image 404, before and after (#4489).
- The bundle was a local folder. The download of a release bundle was not tested, because no release has this change.
- The run used `deploy/provision/cli.mjs` of the change, not a packed CLI.
- Not tested: the b-dosql kind on this edge (#4473), an upload that Cloudflare refuses after the packs went up, and a site with real content or load.
- The 503 that the code reading predicted for 0.7.2 did not occur: Cloudflare refused the upload first.

### Cleanup

The cleanup was not done when this record was written: the two sites stay for the live test of #4489. The cleanup and its read-back go on the [change request](https://github.com/skyphusion-labs/pagefeather/issues/4480).
