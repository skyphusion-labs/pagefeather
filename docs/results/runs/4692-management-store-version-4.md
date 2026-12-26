## Management store version 4, live run (#4692, #4708, #4712)

The lead moved the store of the management service from version 3 to 4 and back on real accounts, and tested `move-store` and `remove` after a stop at a bad moment. No data was lost in a case that the guide describes. One message names no next command (#4791).

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| Run A | Cloudflare (Workers Free, D1) and Bunny (Edge Scripting, Bunny Database) | 2026-12-26, 19:31 to 20:01 | n/a, API | a drill script of the lead: `upgrade`, `restore`, `move-store`, `remove` | **No data was lost in a case that the guide describes. One message names no next command (#4791).** |

| Item | Value |
| --- | --- |
| Date (UTC) | 2026-12-26, 19:31 to 20:01 |
| Code | `4fa41c5ee306ea3138ef31b9b58b5e651d7ae6e2`, the head of #4712 before main came in. Its `package.json` said 0.7.2. |
| Older package | the published 0.8.0 |
| Hosts | Cloudflare (Workers Free, D1) and Bunny (Edge Scripting, Bunny Database), each a test account |
| Versions | Deno 2.9.9, macOS 27.3 |
| Tool | a drill script of the lead. It is not in the repository. A proxy in the script stopped the command (SIGKILL) or dropped a reply at a named request. |

### Cases

"Checks" counts the lines that passed and failed in the log of the script.

| Case | Cloudflare | Bunny | What it did |
| --- | --- | --- | --- |
| s1 | 16, 0 | 16, 0 | Service and store of 0.8.0 with 1,500 extra token rows; `upgrade` without the flag and `install` refuse |
| s2 | 26, 0 | 26, 0 | `upgrade`, the copy, the older package refused; `restore --from file` stopped during the load, then the same command; the printed commands with 0.8.0 |
| s4 | 61, 0 | not there | `restore --from bookmark` on D1: no stop, stopped before and after the call, ended with the bookmark or the file; `upgrade` stopped after the bookmark and after the batch of the move |
| s5 | 12, 0 | 15, 0 | `restore --from file` stopped after each of three batches; on Bunny also `upgrade` stopped after the batch of the move |
| s6 | 12, 0 | 7, 0 | Copies, `remove --delete-store`, then `install` with the same record; on Cloudflare also a restore from the oldest bookmark |
| cut | 21, 0 | 21, 0 | `move-store`: the reply of the create call was lost, the id given with `--resolve-step`, cancel; a stop after the pause, cancel |
| back | 16, 0 | 16, 0 | `move-store` stopped after the pause, then `remove`, `install`, cancel |
| on | 15, 0 | 15, 0 | `move-store` stopped at its last question, then `remove`, `install`, `move-store` |
| older | 16, 0 | 16, 0 | 0.8.0 started the move; the new `remove` kept it; the printed 0.8.0 commands ended it |
| fail | 10, 0 | 10, 0 | The deletes of the databases failed; the printed command ended the remove |
| folder, folder2 | 19, 0 | 19, 0 | The folder of the record was renamed with its copies, then `restore` |
| half | 8, 2 | 8, 3 | `remove` stopped after the provider deleted the script or the pull zone, then `install` |
| halfon | 7, 1 | 7, 1 | The way out of that state: `remove`, `install`, the store kept, then a full delete |

### What the logs show for s2 to s6

- A second `upgrade` ended the stopped one (s4 on Cloudflare, s5 on Bunny).
- The service answered 503 at each stop of `restore --from file` (s2, s5), and at both stops around the bookmark call (s4).
- s2 is the stop during the load. The three stops of s5 are: after the batch that closes the store, after the batch that drops the tables, and after the writer row.
- Tables compared, all equal: on Cloudflare, 6 checks after a bookmark or file restore in s4 to s6 (s4 four, s5 one, s6 one), plus one in s2; on Bunny, one in s2 and one in s5.
- s6 on Cloudflare restored from the oldest bookmark of this run, 17 minutes old.

### The failed checks

- **half:** `install` refused with "is not there. It is not made again. Run "status"." The script expected it to work. The refusal is on purpose, but the message names no next command: #4791. The later failed checks of the case follow from the first one.
- **halfon:** `remove` and then `install` worked, and the service answered with the same store. The one failed check is an error of the script: it added the same person two times.
- The first run of **cut** on Bunny also failed, because the script looked for the lost database by its name, and the lists of Bunny are empty for that key. The script was changed to keep the id, and the case passed. The first run is not in the table.
- **One 503 after a deploy (Cloudflare, s2, 2026-12-26):** after the `upgrade` with 0.8.0 that follows the restore, the service answered 200, and then one of four requests got 503 `store_unavailable`. It used a revoked token, for which 403 was expected; the same request got 403 on Bunny. The script printed this and did not count it as a check, so the table shows no failure for it. An old copy of the service is the likely cause: that code refuses a store of version 3. This was not proven. No request got more access than it should.

### The identity of a site

A second run on the same day added two sites through the local service (SQLite store, Cloudflare Workers Free) with the same code.

- A normal add stored the account, the Worker name, the Worker id and the nonce. Each was equal to what the Cloudflare API showed, and `site list` said `confirmed`. A control with changed values said "no" each time. None of the values was in the 31 replies of the service.
- An add that was stopped after the upload and ended with `finish` and `settle` stored no identity and says `not confirmed` (#4786).

### Not tested

A bookmark older than 21 minutes (that age was reached in a first run on 2026-12-25), a call that lands late, stores of version 1 and 2, a large store, two operators at the same time, an identity in a D1 or Bunny store, and MySQL sites. The code of main after the merge of #4712 has the same management change, but was not run live again.

### An earlier run

A run on 2026-12-25 UTC at `183a244d`, with main `79bdfec9` as the older package, tested `upgrade`, `restore` and `remove --delete-store`. Its restores ended with each table as in the copy. The oldest bookmark was 21 minutes old, and each Time Travel call took 0.9 to 1.1 seconds. One check failed: right after a deploy on Cloudflare, one request got 503 while the requests around it were answered correctly. An old copy of the service is the likely cause, but that was not proven. The same kind of 503 was seen again on 2026-12-26, see above.

### Cleanup

- Each recorded id was read back: 15 D1 databases, 9 Workers, 16 Bunny databases, 10 Edge Scripts and 10 pull zones gave HTTP 404. The Cloudflare account listed no database and no script.
- The two sites of the second run, their buckets and their probes gave HTTP 404 two times.
- **Left:** one empty database, `pfm2-ucn7ygfl`, on the Bunny test account, from the first run of **cut**. Its id was not kept, so the script could not delete it.
- Each Cloudflare token of the run was revoked and read back as revoked.
