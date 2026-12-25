## Management API and CLI on main, live run with remove (#4595)

A driver added six sites through the served API of a local service that ran the packed CLI against a real Cloudflare account. It then used the operator commands `inspect`, `finish`, `settle`, `remove` and `hand-over`, and the CLI commands for status, update, backup and remove.

**Result: 113 checks passed and check 114 failed. The run is a fail at that check.** It stopped there and it was not run again as a whole.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| Run A | Workers Free | 2026-12-25, 01:58:07 to 02:41:31 | n/a, API | `deno run -A driver.mjs --live` with the packed package, the two token files, a prefix and a control bucket | **113 checks passed and check 114 failed.** The run is a fail at check 114. |

The driver is not in the repository. The [change request](https://github.com/skyphusion-labs/pagefeather/issues/4595) holds the commands, the steps and the amendment.

### Parts

| Part | Result on the real provider |
| --- | --- |
| 1, 2 Add over the API with a second person as approver | `completed`. The front page and the login page gave HTTP 200. The status over the API was `present`. |
| 3 Service killed after the script upload | `unknown`. `settle` was refused before `finish`: the site did not confirm the saved login. Then `finish` and `settle completed`. |
| 3b Service killed after the install | `unknown`. `inspect` gave the install as not finished. Then `finish` and `settle completed`. |
| 4 Wrong static files (#4537) | `finish` exit 3. It named the static files and `site update`. After the update, `finish` and `settle completed` passed. |
| 5a Empty reservation | `settle nothing_left` was refused while the reservation was there. `remove --yes` removed it. Settled `failed`. |
| 5b Deployed Worker | `remove --yes` was refused, and the Worker and the bucket stayed. `remove --delete-site --yes` removed both. The four other sites stayed. |
| 6 CLI: `status`, `update`, `backup`, `check --backup` | Passed. The backup was `verified`. |
| 6 CLI: `site remove --delete-data` (check 114) | **Failed.** Exit 3: the Worker was deleted and the bucket stayed. |

`hand-over` passed for each of the six adds.

### The failed check

The write token did not have Pages Read. This was an error of the change request: its token list did not name that permission. The command cannot rule out that another script uses the bucket, so it keeps the bucket. This is the [documented behavior](../../guide/start-here.md). The line of the command was:

`another script could not be read, so sharing is not ruled out: the Pages projects list could not be read (HTTP 403, Cloudflare code 10000). If the token lacks the permission, give it "Pages Read" and run again.`

The lead approved an [amendment](https://github.com/skyphusion-labs/pagefeather/issues/4595): add Pages Read to the write token, then run the same `site remove` one time. At 02:43:32 it exited 2: `no Worker named pfm080-b80f2e-main on this account. Nothing was changed.` The advice "run again" cannot work after the Worker is gone (#4602). The bucket then held two objects: the media object and a backup snapshot.

A later run on a new site showed a `site remove --delete-data` that refuses first and then exits 0: [record of #4654](4654-site-remove-refusal.md).

### Not shown by this run

- A `site remove --delete-data` that exits 0.
- The end checks after check 114.
- Restore.

### Commit, package and versions

| Item | Value |
| --- | --- |
| Service code, CLI and package | main `06cab9fa60567770bfabd0372e2857e843a8ee7d` |
| Package | `pagefeather-0.7.2.tgz`, a test package built from that main and not published, SHA-256 `dc4a836bccc555f2f20c6ca624a55603f6f235c05a296aa495c3d7bcf4cc72f1` |
| Bundle pin | Release `v0.7.2`. The run tests the CLI and the service of main, not a 0.8.0 bundle. |
| Pin, `sha256` | `ad37422e46b7e5b76a3a2d3ab836fba6b774195f5843a46adb7961c6268d35ef` |
| Pin, `sha256Wp` | `688e80849d1b74d5c0a0e0b8e37aef4368d9840e549f6655e5f6830fa57f0f36` |
| Pin, `sha256Wasmer` | `2f272c5450b4e63f1e7fa38a62474f0d37f1a0218ab4ecf63bdfe828baeec16e` |
| Versions | Node 26.15.1 (the path that the run used). Deno 2.9.9 and macOS 27.3, read on the same machine after the run. |

### Resources

All names start with `pfm080-b80f2e`. The control bucket `pfm080-b80f2e-control` was made at 2026-12-25T01:58:07.418Z.

| Worker | Worker id | R2 bucket | Bucket created (UTC) |
| --- | --- | --- | --- |
| `-main` | `419d222b62024153a3c6cfdc3375dbfb` | `pf-sa-pfm080-b80f2e-main-media-5ca73097735282726fbf` | 2026-12-25T01:58:29.169Z |
| `-kill` | `f18dc248abdd4733b37c297bc2f10e01` | `pf-sa-pfm080-b80f2e-kill-media-46ba59ac59830aad6172` | 2026-12-25T02:01:02.878Z |
| `-login` | `1a852761adc04cc78d267deb8f3b359d` | `pf-sa-pfm080-b80f2e-login-media-f3a68e9985dcfabf4d62` | 2026-12-25T02:03:53.789Z |
| `-static` | `2efcb5bf764144f689d3d81b0f1084fb` | `pf-sa-pfm080-b80f2e-static-media-ae7a9a70f9aef82a8477` | 2026-12-25T02:06:35.121Z |
| `-resv` (reservation) | `c23dcebb427e4e73a62dc68d230d4b8e` | `pf-sa-pfm080-b80f2e-resv-media-49d7fc46c459360b4c73` | 2026-12-25T02:11:44.899Z |
| `-dep` | `b7ef053fff2b413ab3a73d1ea605931c` | `pf-sa-pfm080-b80f2e-dep-media-252c43754aa3148113b9` | 2026-12-25T02:26:12.153Z |

Each add also recorded the name of a probe Worker (`pf-plancheck-` and a nonce). No probe was there at cleanup. The account had no KV namespace and no D1 database at the end.

### Readings for the static files (#4537)

The driver made a bad bundle: one byte of `dashicons.min.css` was changed. The first 12 characters of the SHA-256 of the good sample were `91d67be17623`, and of the bad sample `10ced2e5e75f`.

| When | Served style sheet |
| --- | --- |
| A good add (`-main`) | good |
| `-static`, after the failed `finish` | bad |
| `-static`, after `site update` | good |

### Readings after a delete (#4560)

The read was the Worker settings of the name. These are records, not checks.

| Name | Before the delete | After the delete, at 0, 30, 60, 120, 300 and 600 s |
| --- | --- | --- |
| `-resv`, an empty reservation | 404, code 10222 | 404, code 10007 at each time |
| `-dep`, a deployed Worker | 200 | 404, code 10007 at each time |

A name that was never used gave 404, code 10007.

### Cleanup and tokens

- The cleanup exited 0: 12 names (six Workers and six probes) and six recorded buckets read as gone at the second reading. Then the control bucket was deleted and read back as 404.
- The lists of the account before and after are equal: 0 scripts, Workers, R2 buckets, KV namespaces and D1 databases.
- [The lead read the account](https://github.com/skyphusion-labs/pagefeather/issues/4595) at 02:48 UTC with the read token of the run: 0 scripts, buckets, KV namespaces and D1 databases, and 404 (10007) for each of the six Workers. The lead then revoked both tokens. Each gave HTTP 401.
- When this record was written, the run folder and the two files of the revoked tokens were still on the machine. Step 7 of the change request was not done.

### Limits

- macOS only. Linux and systemd are not covered.
- One account. One run of each case. A rare fault can stay hidden.
- The package is a test package from main with the `v0.7.2` pin.
- The kills came from seeded faults in the CLI process, not from outside.
- One small media object. Large and many objects are not covered.
- No object cache and no MySQL.
