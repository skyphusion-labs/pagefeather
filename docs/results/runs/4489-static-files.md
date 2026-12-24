## Static files on new and updated sites, live proof (#4489, #4480)

A site made with the published 0.7.2 `site add` does not serve its CSS, JavaScript and image files. With the change of #4496, new sites and updated sites serve them. One of the three new sites failed its own site check right after `site add`. The site itself was good, and four repeats passed; see "The failed add".

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| U1, 0.7.2 site on Workers for Platforms, MySQL | Workers Paid | 2026-12-24, 15:00 | n/a, API | `cli.mjs update <site> --placement azure:eastus` | exit 0 in 140 s. Files: 0 of 298 good before, 298 of 298 after. Pages: 3 of 3 rounds pass |
| U2, a second such site, first run killed after 10 s | Workers Paid | 2026-12-24, 15:04 | n/a, API | the same command | killed as planned; the old build still answered and its settings were equal |
| U3, the same site, second run | Workers Paid | 2026-12-24, 15:05 | n/a, API | the same command | exit 0 in 146 s. Files 298 of 298. Pages 3 of 3 |
| U4, 0.7.2 site on the default edge, SQLite | Workers Paid | 2026-12-24, 15:11 | n/a, API | `site update <site>` | exit 0 in 174 s. Files: 0 of 298 good before, 298 of 298 after. Pages 3 of 3 |
| N1, new site, default edge, SQLite | Workers Paid | 2026-12-24, 15:17 | n/a, API | `site add <site> --edge cloudflare --db sqlite` | exit 0 in 182 s. Files 298 of 298. Pages 3 of 3 |
| N2, new site, default edge, MySQL | Workers Paid | 2026-12-24, 15:20 | n/a, API | `site add <site> --edge cloudflare --db mysql --attach <hyperdrive id> --placement azure:eastus` | **exit 1, site check FAILED.** Three minutes later: files 298 of 298, pages 3 of 3 |
| N3, new site, Workers for Platforms, MySQL | Workers Paid | 2026-12-24, 15:23 | n/a, API | `site add <site> --edge cloudflare-wfp --db mysql --attach <hyperdrive id> --placement azure:eastus` | exit 0 in 353 s. Files 298 of 298. Pages 3 of 3 |
| R1, site U1 with the runtime change (#4497) | Workers Paid | 2026-12-24, 15:30 | n/a, API | the command of U1 | exit 0 in 40 s. Files 298 of 298. Pages 3 of 3. Paths that are not PHP and not in the upload: 40 of 40 answered 404 |
| R2, site N1 with the runtime change (#4497) | Workers Paid | 2026-12-24, 15:36 | n/a, API | the command of U4 | exit 0 in 39 s. Files 298 of 298. Pages 3 of 3. The same paths: 40 of 40 answered 404 |
| N2, made again four times on an emptied database | Workers Paid | 2026-12-24, 15:42 to 15:55 | n/a, API | the command of N2 | exit 0, 4 of 4, in 164 to 173 s, each with its own site check passed. The last one: files 298 of 298, pages 3 of 3 |

"298" is the number of file links on four pages: the front page (5), the login page (22), the dashboard (110) and the block editor (161). They name 180 different files.

### Pass rules

- **Files:** open the four pages, and ask for each CSS, JavaScript, image and font file they link. Each answers 200 with the right type, and its SHA-256 is the one in the bundle.
- **Pages:** three rounds, 62 seconds or more apart: the expected build ID at the start and the end, a post with a known title as a guest and with the operator token, a login, the real dashboard, and 404 for a pack path.
- **Not public:** PHP files, dot files, the packs in seven spellings and other private paths are not served. This held on every site, before and after.
- **Settings:** bindings with their targets, secret names, compatibility settings and placement are equal before and after each update.

The file check was run first on the 0.7.2 sites, where it had to fail. It did.

### The failed add

N2 ended with exit 1. Right after the install, the front page and the login page answered 500 to the site check. The database check and three static files were good in the same check. About a minute later the same pages answered 200.

The same command was then run four times, each time after the site was removed and its own database was emptied. All four ended with exit 0. They ran with a trace of each answer. In one, an install try met a 500 with an empty body and no header of our Worker. In another, 404 answers came after the install had answered 200. So a new Worker can answer unevenly for some seconds, and the site check trusts the first 200. This is the likely cause of the failure of N2, not a proved one: N2 had no trace. The issue is #4501.

### Commits, package and versions

| Item | Value |
| --- | --- |
| Change under test, U and N rows | `fea3db0a6d3f6a1d9f1af03d5522cb7fe645544f` (#4496) |
| Its builds | `fea3db0a6d3f-a-eb640f58b-hot-wooprimed` (MySQL) and `fea3db0a6d3f-eb640f58b-wooprimed` (SQLite), built from a clean checkout |
| SHA-256 of the lists of all bundle files | `345a4b816e3e571701d21bee04e44e2d899ebeeadf9737d7ab4725e0c4d010d3` and `1846d0e5d9ab7e5d65ee852e54bff67dfa7c43f0f5e6f68373dae0c499e9bcd4` |
| SHA-256 of the static archives | `63d83c497aa98654e33f87b1f75f3d669c3d83f69ed5f16598a8d99d8aff05a8` and `3a7f57f3ad91b4e1771561c422213dac21d9b44be9191e2925beb5e578e44882` |
| Change under test, R rows | `052547db3fc8a2428866e40260751630a1ea12af` (#4497). Not yet reviewed when it was tested |
| Its builds | `052547db3fc8-a-eb640f58b-hot-wooprimed` (MySQL) and `052547db3fc8-eb640f58b-wooprimed` (SQLite) |
| SHA-256 of the lists of all bundle files | `a569d7863e894cc2c5f9b5713363b3656f357f999b52845e3dbd9754279696eb` and `ddbb106e02854511ab7561b7083fb5e8e8ccacc0d64ab8df5067cc0d668d7a2c` |
| SHA-256 of the static archives | `6b5864e77626cbe3e548f1ae6dc3362631cedcd9a4f8c6a7667359ba4c504484` and `630273eab4ba52d2919098054663cd65d264086051174267b823a5e82948d12c` |
| Old package | `pagefeather@0.7.2` from npm |
| Database | Azure Database for MySQL, East US, `B_Standard_B2s`, through Hyperdrive with query caching off |

### Limits

- The heads that merge are later than the tested commits. The later code changes are the narrower file list, which the R rows did test, and a check of the header names in the archive. The final code read both tested archives and gave the same 4,043 and 4,046 files.
- The command used up to 976 MB of memory for a MySQL site and up to 779 MB for a SQLite site (#4494).
- The bundles were local folders. The download of a release bundle with its static archive was not tested, because no release has this change.
- The commands ran from a checkout of the change, not from a packed CLI.
- Not tested: the management service, the provisioning Worker and the one-click manager (#4495), other plugins and themes, and a site under load.
- One of the six sites (N3) has a name that does not start with `pfthrow`, because it follows the two earlier sites in the same throwaway namespace (`pfthrow4470`), which are `pf4470a` and `pf4470b`. It was on the list of names to stop at and to remove.

### Cleanup

Done on 2026-12-24. All sites, databases, the shared pieces and the Azure group are removed, and both tokens are revoked. The read-back and its limits are in the end note on the [booking issue](https://github.com/skyphusion-labs/pagefeather/issues/4039).
