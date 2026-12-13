# Sprint az1212 (#2300) child G (#2309): the confirming pair, Azure against PlanetScale

Gate item 2 of #2300: the same approach A wp and serial arms on Azure Database for MySQL (versions cache on) and on PlanetScale (versions cache off), at one sha, with per-request perf lines.

## The runs

- Code: `ed4f122c` (main after #2313). `tests/conformance/box-job.sh` at that sha, `SITE_KIND=approach-a`, `ARMS="serial wp"`, `WP_STORE=preloaded`, `PLACEMENT=aws:us-east-1`. No seqlock, L2, prefetch or clock-tick override.
- Account: paid test account 32ce15b8. Window on #1751 c7647695990 and c7649408506. Box: Vultr `vhp-8c-16gb-amd`, `lax`, one per run, destroyed and read back.
- Azure arm: runs `z1` and `z2`, site `az1212aa`, `MYSQL_PROVIDER=azure`. Server `pf-mysql-test` (eastus, B1ms, CR #2314), database `az1212aa`, user with the reviewed grant set (#2300 c7646061321).
- PlanetScale arm: runs `p1` and `p2`, site `az1212pa`, `MYSQL_PROVIDER=planetscale`. Database `az1212pa` (skyphusion-testing, us-east, PS-10, Cloudflare-billed), direct host `us-east.connect.psdb.cloud`.
- The lead reloaded the sample store (52 tables, 2,609 products, 900 orders, 1 user, read back) before each run.
- `z1` ran at the same time as `p1`, and `z2` at the same time as `p2`. The sites, databases and boxes are separate. The two arms share the account and Browser Run.

## Result

`n` is the count of approach A perf lines with at least one statement, from Workers Logs, filtered by service, in the arm window that the job logged.

| Run | Arm | n | Statements per request, p50 | Mean | DB ms per statement | wp suite |
| --- | --- | --- | --- | --- | --- | --- |
| z1 Azure | serial | 72 | 54 | 58.6 | 12.68 | |
| z2 Azure | serial | 71 | 54 | 57.4 | 9.97 | |
| p1 PlanetScale | serial | 72 | 98 | 95.4 | 14.38 | |
| p2 PlanetScale | serial | 72 | 98 | 95.1 | 13.43 | |
| z1 Azure | wp | 358 | 22 | 31.1 | 10.33 | 21 of 22, 295 s |
| z2 Azure | wp | 360 | 22 | 31.0 | 9.58 | 22 of 22, 251 s |
| p1 PlanetScale | wp | 360 | 49 | 62.0 | 11.17 | 21 of 22, 350 s |
| p2 PlanetScale | wp | 361 | 49 | 62.1 | 9.73 | 22 of 22, 306 s |

**Verdict.** On Azure, a request sends half the statements it sends on PlanetScale: wp arm mean 31.0 against 62.1 (p50 22 against 49), serial arm mean 58.0 against 95.3. The DB time per statement is about the same on both hosts (9.6 to 14.4 ms). So the difference is the count of statements, which is the versions cache (it needs triggers; PlanetScale has none). This is the result that #2300 expected from cf1209. The wp suite took 251 to 295 s on Azure against 306 to 350 s on PlanetScale.

The one wp failure in z1 and p1 is the same test on both hosts: "allows an existing post to be deleted using the Trash button" waits for "No posts found." The preloaded store has other posts. cf1209 saw 17 to 22 of 22 on the same preloaded store. It is not a database result.

## Files

| File | What it is |
| --- | --- |
| `perf-<run>.jsonl.gz` | The approach A perf lines of the run, projected onto an allowlist of our own perf keys by `project.py` (no request record, no path query string, no host or token). |
| `conditions-<run>.txt` | The job's conditions file (the long "files changed" line removed). |
| `serial-<run>.csv.txt` | The serial arm CSV. |
| `wp-<run>.json` | The wp suite counts and the titles of failed tests. |
| `stats.py`, `table.sh` | Rebuild the table: `bash table.sh` in this folder. |

## Limits

- Two runs per arm, one placement (`aws:us-east-1`), one size each (B1ms against PS-10). The Azure server is in eastus and PlanetScale in us-east (AWS us-east-1); both are next to the Worker.
- The arms ran in pairs at the same time (above).
- The Azure database user name has an underscore (`az1212aa_site`). Child C (#2305) sets a name rule with no underscore for product sites.
