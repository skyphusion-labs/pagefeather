## A site remove that refuses before its first delete, live run (#4654)

A driver added one site with the CLI on a real Cloudflare account. It ran `site remove --delete-data` with a token that could not read the Pages projects, and then ran the same command with a token that could. This is the live proof of the fix for #4602 and #4626 ([#4627](https://github.com/skyphusion-labs/pagefeather/pull/4627)).

**Result: 105 checks passed and 0 failed.** The command refused before its first delete, and the same command then exited 0.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| Run A | Workers Free | 2026-12-25, 09:30:42 to 09:35:56 | 4.107.0, for the two Pages deployments only | `node driver.mjs --live` with the packed package, three token files and a prefix | **105 checks passed, 0 failed.** |

The driver is not in the repository. The [change request](https://github.com/skyphusion-labs/pagefeather/issues/4654) holds the commands and the steps.

The account was Workers Free. Cloudflare refused the upload of the plan probe, so no probe Worker was made and the CLI sent no delete for it. The change request said that the probe is made and deleted. That was wrong for this plan. The CLI line that announces the probe still ends with "deleted at once".

### The refusals

The token had Workers Scripts Write and Workers R2 Storage Write. It did not have Pages Read. The command was run five times with `--delete-data --confirm <name> --report <file>`:

| When | Command | Exit | First line |
| --- | --- | --- | --- |
| No Pages project on the account | `worker preview remove` | 2 | `error: worker remove pfrm-df0efa-site: Nothing was deleted.` |
| The same | `worker preview remove --json` | 2 | The same, inside the JSON answer |
| The same | `site remove` | 2 | `error: site remove pfrm-df0efa-site: Nothing was deleted.` |
| The same | `site remove --json` | 2 | The same, inside the JSON answer |
| After a static Pages project was deployed | `site remove` | 2 | `error: site remove pfrm-df0efa-site: Nothing was deleted.` |

Each JSON answer had `ok` false, `code` 2 and the error kind `refused`. Each message named the read that failed:

`the Pages projects list could not be read (HTTP 403, Cloudflare code 10000). If the token lacks the permission, give it "Pages Read" and run again.`

Each message also printed two `wrangler` commands to remove the site by hand, and each command named the account. In each of the five runs:

- The CLI sent only GET requests.
- No report file was written.
- Six readings from the account did not change: the Worker settings, the current version id, the Worker id, the creation date of the bucket, the content of the media object, and HTTP 200 from the front page.

### The same command with Pages Read

The token now had Pages Read too.

- First, `worker preview remove --json` exited 0. It named the Worker and the bucket with the action `delete`, and it sent only GET requests.
- The same `site remove` command, with the same arguments, exited 0. It said that it deleted the Worker and the R2 bucket, and that both read back as gone. The bucket held one media object.
- The Worker settings then gave 404, code 10007. The bucket gave 404, code 10006.
- The report named the account, the site, the kind `wp` and the bucket, with `retained` false.
- `worker remove-status` exited 0: the Worker was absent and the bucket was absent.
- The Pages project was still there.

### The history of a static Pages project

The command keeps a resource unless it can show that each deployment of a Pages project is static. This run is the first live reading of the answer that this proof reads. The project had two deployments made with `wrangler pages deploy`, with no Functions.

| Field | Live answer |
| --- | --- |
| Status | 200 |
| `result_info` | `page` 1, `per_page` 25, `count` 2, `total_count` 2, `total_pages` 1, no cursor |
| `uses_functions` | `false` on both rows |
| Latest and canonical deployment of the project | Both in the list |
| With `per_page=1` | Pages 1 and 2 each gave 200, `count` 1, `total_count` 2, `total_pages` 2, and a different deployment |

The fields of one row were `aliases`, `build_config`, `build_image_major_version`, `compatibility_date`, `compatibility_flags`, `created_on`, `deployment_trigger`, `env_vars`, `environment`, `id`, `is_skipped`, `latest_stage`, `modified_on`, `production_branch`, `project_id`, `project_name`, `short_id`, `stages`, `url`, `usage_model` and `uses_functions`.

The `per_page=1` reading was made by the driver. The CLI reads 25 rows to a page.

### Cleanup and tokens

- The CLI had already removed the Worker and the bucket. The cleanup deleted the Pages project and read it back as 404.
- At the second reading the account lists equalled the lists from before the run: 0 scripts, Workers, R2 buckets, KV namespaces, D1 databases and Pages projects, and no Workers for Platforms.
- The cleanup exited 0.
- The lead read the account, then revoked the three tokens. Each gave HTTP 401.
- The token files and the run folder, which held the site token and the admin password, were then removed and read back as gone.
- A search of the two logs of the driver for the token, site token and password values found nothing.

### Commit, package and versions

| Item | Value |
| --- | --- |
| CLI and package | main `b292e792e354643f8414fb26b6a55b91f62566b5` |
| Package | `pagefeather-0.7.2.tgz`, a test package built from that main and not published, SHA-256 `3960a1084298e1a96cd4b82e4f31cc31ac5a2e188c58cdfe6915470460ef88d7` |
| Bundle pin | Release `v0.7.2`. The run tests the CLI of main, not a 0.8.0 bundle. |
| Pin, `sha256` | `ad37422e46b7e5b76a3a2d3ab836fba6b774195f5843a46adb7961c6268d35ef` |
| Pin, `sha256Wp` | `688e80849d1b74d5c0a0e0b8e37aef4368d9840e549f6655e5f6830fa57f0f36` |
| Pin, `sha256Wasmer` | `2f272c5450b4e63f1e7fa38a62474f0d37f1a0218ab4ecf63bdfe828baeec16e` |
| Versions | Node 26.15.1, macOS 27.3, Wrangler 4.107.0 |

### Not covered

- A Pages project with Functions.
- A history of more than one page at the page size of the CLI (25 rows).
- A site with a KV namespace or a MySQL database.
- Workers Paid.
- A resource that another Worker or Pages project uses.
- Another read that fails: only the Pages projects list was refused.
- `site remove --keep-data`.
- macOS only, one account, one run of each case, one small media object. A rare fault can stay hidden.
