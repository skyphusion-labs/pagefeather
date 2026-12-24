## Published 0.7.2 CLI matrix (#3740)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3740 | Free, Paid, Workers for Platforms and provider previews | 2026-12-23 | n/a, CLI | `python3 -I tests/live/cli_matrix.py run` with `--version 0.7.2` | 55 of 63 attempts matched the expected result. 8 failed. |

The driver invoked the published npm tarball with npx on macOS. Version 0.7.2 resolved to release commit `0322432935947736fa641fe888d69d9107776026` via the tag. The registry omitted gitHead. The 297,467 byte archive matched npm integrity and SHA-256 `5afb3b5528f7e6b61cc464b37e4f671a8f33bfa6e5ac3fbe5c0536415a0615af`.

Each row is one completed attempt. A pass includes a refusal when the case required it. The eleven local empty-state rows ran without provider credentials. The checks below cover the CLI. See #3790 for independent upstream browser results.

Free used a non-conformance test account. The ten Paid rows used a disposable site on the production Cloudflare account. Workers for Platforms used read-only production access. Both accounts reserved for #4039 stayed untouched. The [Cloudflare checkpoint](https://github.com/skyphusion-labs/pagefeather/issues/3740#issuecomment-7977828886) records the attempt counts and cleanup.

The raw files were temporary and contain private paths. This table preserves all completed attempts. The [Bunny readbacks](https://github.com/skyphusion-labs/pagefeather/issues/4193#issuecomment-7981906945) cover the matrix site separately from the browser sites.

### What happened

- Free and Paid SQLite add, status, check, update, backup, keep refusal and delete passed. The original sites were readable after the refusal. Both account snapshots matched after cleanup. Temporary access was revoked.
- Free restore to a new site passed. The first token lacked Pages Read. Removing the restored copy exited 3 after deleting its Worker. With the corrected scope the retry exited 2 because the Worker was gone. The remaining empty bucket returned 404 after separate cleanup.
- The six Workers for Platforms cases exercised missing-zone refusals. No zone changes were made.
- Bunny add failed while bundling in a clean clone. The prepared clone passed add, check and remove. Six resource reads returned 404. The detached Shield record showed WAF disabled and zero installer login rules.
- Azion setup and add first failed in separate unprepared clones. Both passed after #4166 prepared the dependencies. The first check passed login and homepage, then failed on the archive digest during publish. The second failed at login. The retry with a fixed-length ZIP passed login, homepage, publish, durable readback, cache, cron and mail capture. The cause of the earlier failures remains open (#4165).
- Published Azion remove exited 1 on the count-only namespace inventory (#4187). The teardown in #4188 used 4f9118f8 and passed. Four Azion IDs returned 404. All three site Workers and three namespaces were gone. The archive Worker was removed separately. The successful cleanup stays outside the published results.

The initial driver was `3e56778d`. The Azion setup retry used `d7b8e5de`. The add retry, status and first check used `c7928ac0`. Later retries used `cfd5464e`. The Azion remove attempt used its merge `cfa9a6a6`. Each used the same released source and archive.

### Not run

- Worker job start and stop were excluded by the matrix guard.
- FastEdge and Wasmer deployment paths need additional grammar coverage (#4160). Their empty-state rows establish only local behavior.
- This run did not provision MySQL or enable external job services. The PlanetScale commands were dry runs.

### Attempts

The driver rendered the completed rows in start order. Local paths, private file arguments, temporary hostnames and confirmation names are placeholders.

| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Overrides | Vantage | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| auth | cloudflare | free | `pagefeather auth cloudflare status --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| list | cloudflare | free | `pagefeather site list --edge cloudflare --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| pf-list | cloudflare | free | `pagefeather preflight worker list --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| pf-add | cloudflare | free | `pagefeather preflight worker add ls1220-s3f23a --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| db-dry | cloudflare | free | `pagefeather db create planetscale --name ls1220-s3f23a --dry-run --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| ob-dry | cloudflare | free | `pagefeather onboard planetscale --name ls1220-s3f23a --dry-run --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| db-noname | cloudflare | free | `pagefeather db create planetscale --dry-run --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| ob-noname | cloudflare | free | `pagefeather onboard planetscale --dry-run --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| edge-nostate | cloudflare | free | `pagefeather edge teardown --edge azion --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| site-pf | cloudflare | free | `pagefeather site add ls1220-s3f23a --edge cloudflare --db sqlite --preflight --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| local-bunny-empty-list | bunny | local-only | `pagefeather site list --edge bunny --json` | 0 | 0 | true | none | none | local empty state | pass |
| local-bunny-list-flag | bunny | local-only | `pagefeather site list --edge bunny --read-only --json` | 2 | 2 | true | none | none | local empty state | pass |
| local-bunny-status | bunny | local-only | `pagefeather site status ls1220-localbunny --edge bunny --json` | 2 | 2 | true | none | none | local empty state | pass |
| local-wasmer-empty-list | wasmer | local-only | `pagefeather site list --edge wasmer --json` | 0 | 0 | true | none | none | local empty state | pass |
| local-wasmer-list-flag | wasmer | local-only | `pagefeather site list --edge wasmer --read-only --json` | 2 | 2 | true | none | none | local empty state | pass |
| local-wasmer-status | wasmer | local-only | `pagefeather site status ls1220-localwasmer --edge wasmer --json` | 2 | 2 | true | none | none | local empty state | pass |
| local-wasmer-jobs-check | wasmer | local-only | `pagefeather site jobs check ls1220-localwasmer --edge wasmer --json` | 2 | 2 | true | none | none | local empty state | pass |
| local-fastedge-empty-list | fastedge | local-only | `pagefeather site list --edge fastedge --json` | 0 | 0 | true | none | none | local empty state | pass |
| local-fastedge-list-flag | fastedge | local-only | `pagefeather site list --edge fastedge --read-only --json` | 2 | 2 | true | none | none | local empty state | pass |
| local-fastedge-status | fastedge | local-only | `pagefeather site status ls1220-localfastedge --edge fastedge --json` | 2 | 2 | true | none | none | local empty state | pass |
| local-fastedge-jobs-check | fastedge | local-only | `pagefeather site jobs check ls1220-localfastedge --edge fastedge --json` | 2 | 2 | true | none | none | local empty state | pass |
| free-add | cloudflare | free | `pagefeather site add ls1220-s3f23a --db sqlite --edge cloudflare --json` | 0 | 0 | true | pass | none | macOS release lead | pass |
| bu-add | bunny | preview | `pagefeather bunny add $RUN/ls1220-s3b23a --bunny-key-file $PRIVATE_FILE --source $RUN/src --kind sqlite --assets $RUN/buassets --public-assets $RUN/bupublic --json` | 0 | 1 | true | none | none | macOS release lead | fail |
| free-list | cloudflare | free | `pagefeather site list --edge cloudflare --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| free-status | cloudflare | free | `pagefeather site status ls1220-s3f23a --edge cloudflare --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| free-check | cloudflare | free | `pagefeather site check ls1220-s3f23a --edge cloudflare --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| free-jobs-check | cloudflare | free | `pagefeather site jobs check ls1220-s3f23a --edge cloudflare --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| free-update | cloudflare | free | `pagefeather site update ls1220-s3f23a --edge cloudflare --json` | 0 | 0 | true | pass | none | macOS release lead | pass |
| free-backup | cloudflare | free | `pagefeather site backup ls1220-s3f23a --edge cloudflare --out $RUN/backupfree --writes-paused --token-file $PRIVATE_FILE --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| free-keep | cloudflare | free | `pagefeather site remove ls1220-s3f23a --keep-data --edge cloudflare --json` | 2 | 2 | true | pass | none | macOS release lead | pass |
| free-restore-same | cloudflare | free | `pagefeather site restore ls1220-s3f23a --edge cloudflare --from $RUN/backupfree --keep-source --token-file $PRIVATE_FILE --json` | 2 | 2 | true | pass | none | macOS release lead | pass |
| free-restore-new | cloudflare | free | `pagefeather site restore ls1220-s3f23ar --edge cloudflare --from $RUN/backupfree --keep-source --token-file $PRIVATE_FILE --json` | 0 | 0 | true | pass | none | macOS release lead | pass |
| az-setup | azion | free | `pagefeather azion setup $RUN/ls1220-s3z23a --source $RUN/src --wordpress-archive $RUN/azassets/assets/wordpress.zip --site-url $ARCHIVE_URL --json` | 0 | 1 | true | none | none | macOS release lead | fail |
| paid-auth | cloudflare | paid | `pagefeather auth cloudflare status --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| paid-absent | cloudflare | paid | `pagefeather site status ls1220-s3p23a --edge cloudflare --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| paid-pre | cloudflare | paid | `pagefeather site add ls1220-s3p23a --edge cloudflare --db sqlite --preflight --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| wfp-list-nozone | cloudflare-wfp | paid | `pagefeather site list --edge cloudflare-wfp --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| wfp-status | cloudflare-wfp | paid | `pagefeather site status ls1220-s3w23a --edge cloudflare-wfp --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| wfp-check | cloudflare-wfp | paid | `pagefeather site check ls1220-s3w23a --edge cloudflare-wfp --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| wfp-hostname | cloudflare-wfp | paid | `pagefeather site hostname ls1220-s3w23a status --edge cloudflare-wfp --read-only --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| wfp-nozone | cloudflare-wfp | paid | `pagefeather site add ls1220-s3w23a --edge cloudflare-wfp --preflight --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| wfp-nokind | cloudflare-wfp | paid | `pagefeather preflight wfp site add ls1220-s3w23a --json` | 2 | 2 | true | none | none | macOS release lead | pass |
| free-restore-delete | cloudflare | free | `pagefeather site remove ls1220-s3f23ar --delete-data --confirm ls1220-s3f23ar --edge cloudflare --json` | 0 | 3 | true | none | none | macOS release lead | fail |
| free-delete | cloudflare | free | `pagefeather site remove ls1220-s3f23a --delete-data --confirm ls1220-s3f23a --edge cloudflare --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| paid-add | cloudflare | paid | `pagefeather site add ls1220-s3p23a --edge cloudflare --db sqlite --token-file $PRIVATE_FILE --admin-file $PRIVATE_FILE --json` | 0 | 0 | true | pass | none | macOS release lead | pass |
| free-restore-delete | cloudflare | free | `pagefeather site remove ls1220-s3f23ar --delete-data --confirm ls1220-s3f23ar --edge cloudflare --json` | 0 | 2 | true | none | none | macOS release lead | fail |
| az-setup | azion | free | `pagefeather azion setup $RUN/ls1220-s3z23b --source $RUN/src --wordpress-archive $RUN/azassets/assets/wordpress.zip --site-url $ARCHIVE_URL --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| az-add | azion | free | `pagefeather azion add $RUN/ls1220-s3z23b --source $RUN/src --azion-token-file $PRIVATE_FILE --cloudflare-token-file $PRIVATE_FILE --json` | 0 | 1 | true | none | none | macOS release lead | fail |
| paid-status | cloudflare | paid | `pagefeather site status ls1220-s3p23a --edge cloudflare --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| paid-check | cloudflare | paid | `pagefeather site check ls1220-s3p23a --edge cloudflare --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| paid-update | cloudflare | paid | `pagefeather site update ls1220-s3p23a --edge cloudflare --json` | 0 | 0 | true | pass | none | macOS release lead | pass |
| paid-backup | cloudflare | paid | `pagefeather site backup ls1220-s3p23a --edge cloudflare --out local-state --writes-paused --token-file $PRIVATE_FILE --json` | 0 | 0 | true | pass | none | macOS release lead | pass |
| paid-keep | cloudflare | paid | `pagefeather site remove ls1220-s3p23a --edge cloudflare --keep-data --json` | 2 | 2 | true | pass | none | macOS release lead | pass |
| paid-delete | cloudflare | paid | `pagefeather site remove ls1220-s3p23a --edge cloudflare --delete-data --confirm ls1220-s3p23a --report local-state --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| az-add | azion | free | `pagefeather azion add $RUN/ls1220-s3z23b --source $RUN/src --azion-token-file $PRIVATE_FILE --cloudflare-token-file $PRIVATE_FILE --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| az-status | azion | free | `pagefeather azion status $RUN/ls1220-s3z23b --source $RUN/src --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| az-check | azion | free | `pagefeather azion check $RUN/ls1220-s3z23b --source $RUN/src --json` | 0 | 1 | true | none | none | macOS release lead | fail |
| az-check | azion | free | `pagefeather azion check $RUN/ls1220-s3z23b --source $RUN/src --json` | 0 | 1 | true | none | none | macOS release lead | fail |
| az-check | azion | free | `pagefeather azion check $RUN/ls1220-s3z23b --source $RUN/src --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| bu-add | bunny | preview | `pagefeather bunny add $RUN/ls1220-s3b23b --bunny-key-file $PRIVATE_FILE --source $RUN/src --kind sqlite --assets $RUN/buassets --public-assets $RUN/bupublic --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| bu-check | bunny | preview | `pagefeather bunny check $RUN/ls1220-s3b23b --bunny-key-file $PRIVATE_FILE --source $RUN/src --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| bu-remove | bunny | preview | `pagefeather bunny remove $RUN/ls1220-s3b23b --bunny-key-file $PRIVATE_FILE --source $RUN/src --delete-data --confirm $RECORDED_NAME --json` | 0 | 0 | true | none | none | macOS release lead | pass |
| az-remove | azion | free | `pagefeather azion remove $RUN/ls1220-s3z23b --source $RUN/src --delete-data --confirm $RECORDED_NAME --azion-token-file $PRIVATE_FILE --cloudflare-token-file $PRIVATE_FILE --json` | 0 | 1 | true | none | none | macOS release lead | fail |
