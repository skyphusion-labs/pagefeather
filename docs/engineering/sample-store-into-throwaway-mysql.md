# Load the sample store into a throwaway MySQL from the laptop

This page is for you if you must put the sample store into a fresh MySQL server and the laptop cannot reach the server on port 3306. It is a recipe from the 2026-12-06 Azure control run (#1837, #1848). That run took about four rounds of trial and error. The measured row is in [results.md](../results.md) (search for "Sample store route differed").

**Limit.** This path is for a throwaway server and a throwaway password. It was measured once, on one Azure MySQL server. The box is a Vultr box, so it needs a Vultr key. Do not use it for a database that holds a real store.

If your network does reach port 3306, you do not need this page. Set `A_LOAD_VIA=mysql` and run the loader; see "The bulk load on kind a goes through the `mysql` client" in the [import guide](../../deploy/import/README.md).

**Azure MySQL as the box-job database (pagefeather#2309).** The recipe fits the shared Azure MySQL server. Use the per-site user and database that the lead made for the arm, never the admin login. Azure requires TLS, so run the `mysql` client with `--ssl-mode=VERIFY_IDENTITY` and a CA bundle file (`--ssl-ca=<file>`). Azure documents DigiCert Global Root G2 and the Microsoft RSA Root CA 2017 as the roots for its MySQL flexible servers; use the combined bundle from the Azure page "Configure SSL/TLS" for Azure Database for MySQL, because the roots changed over time. This page does not hold the file, and it was not measured against a live Azure server in this change. In the loader, set `MYSQL_SSL_CA` to that file (see the import guide). Run the box job with `MYSQL_PROVIDER=azure`; see [conformance.md](../runbooks/conformance.md) section 7.

## 1. Check port 3306 first

Run a TCP test from the laptop to the server on 3306. Run the same test to `portquiz.net` on 3306 and on 3307. On 2026-12-06 all three timed out and 443 passed. If 3306 passes for you, stop here and use the note above.

## 2. Why the site route cannot do it

`/_sqlimport` answers 409 to `replace=1`, and to any body that holds a `DROP` statement, on approach A and on kind a (#1478). A plain `mysqldump` has a `DROP TABLE IF EXISTS` before every `CREATE`, so it cannot go through the site. Both refusals come before any statement runs. The reason is in the [import guide](../../deploy/import/README.md).

## 3. The recipe

1. **Make the statements on the laptop.** Run `deploy/import.sh` with `VARIANT=a` and `DRY_RUN=1`. `DRY_RUN=1` stops before the import. The script still reads the target site's `/_sqlimport?info=1`, so give it the site `URL` and its operator token (`SPIKE_TOKEN`), as in the header of the script. It writes the statements to `$WORK/mysql.jsonl`, one JSON object with an `sql` field on each line. Set `WORK` yourself so you know the path. It prints the statement count, the row count, the number of address values it changed and the number of pending order emails it would cancel. The 2026-12-06 run read 136 statements, 93,495 rows, 4 address values and 900 emails.
2. **Make the client stream.** The `mysql` client reads SQL, not JSON lines. Write the stream the way `a_mysql_session` in `deploy/import/mysql.sh` does: first the DDL dry run (each `CREATE TABLE` under a scratch name, dropped at once), then each `sql` value followed by `;`. Start it with `SET SESSION sql_mode='...'` if the site has a mode. Run the client with `--default-character-set=utf8mb4 --binary-mode`, and with TLS checking on (`VERIFY_IDENTITY`; see the import guide for the CA file).
3. **Put the stream at a presigned GET.** Upload the file to your R2 results bucket. Make a GET URL for it with `tools/box/presign.py`. The URL holds a signature, not a credential, so the box job may carry it.
4. **Write a box job.** The job fetches the stream, runs the `mysql` client with the login from `/root/creds.env`, and writes its read-back (product, order and user counts) to `/root/out/`. Start the job with `set -euo pipefail`. Do not print the password.
5. **Make the box.** Set `BOX_OUTPUTS` to the names of the files the job writes. Run `python3 -I tools/box/box.py create <run> <job-script> --creds`. The box has no inbound port and its user-data carries no secret.
6. **Release the one password.** Put the throwaway server's password in a creds file. Run `python3 -I tools/box/box.py release <run> <creds-file>`. It puts the file at one presigned GET, waits for the box to read it, deletes it, and passes only on a 404 read-back. The password does not stay anywhere else.
7. **Fetch and destroy.** Run `python3 -I tools/box/box.py status <run>` until the box reads `done`. Run `fetch <run> <out-dir>` with the same `BOX_OUTPUTS` set, then `destroy <run>`. Remove `box/<run>/` from the bucket.
8. **Finish from the laptop.** The steps that use HTTPS need no port 3306: the versions schema (removed before the load and installed after it), the admin password, the login check, the Store API count, and `/_sqlimport?counts=1` as a read-only row count. The loader `tests/fixtures/load-sample-store.sh` does the same checks. The measured run ran them from the laptop "as in the loader" ([results.md](../results.md)).

The measured read-back was 2,609 published products, 900 orders and 1 user.

## 4. `load.py` needs a product you can buy

`tests/load/load.py` with `SETUP=0` stops with "no purchasable products without a stock limit". The sample store has none. Run it once with `SETUP=1`. That makes 5 "Load Mug" products, turns on cash on delivery and turns coming soon off. The published product count is then 2,614 (2,609 plus 5). Record that count, because it is not the pin. Run it once only. A conformance job whose ARMS name `wc` and `latency` does this itself, once, on the store site, before the latency arm (`latency_store_prep` in `tests/conformance/box-job.sh`, pagefeather#3555): the same `SETUP=1` run with `LEVELS=1 SECONDS=2 BUYERS=0 CLEANUP=0`, then a readback that `products()` finds at least one product. A failure there is a store failure (exit 26) and the latency arm does not run. A job without `wc` in ARMS measures plain pages and runs no prep. `SETUP=1 LEVELS=1 SECONDS=8 BUYERS=1 CLEANUP=1` was the call on 2026-12-06; `CLEANUP=1` removes the test order and leaves the mugs.

## 5. Notes on the box tools

- **`box.py fetch` needs `BOX_OUTPUTS`.** It refuses without a valid one. It writes each `out/<name>` file as `out_<name>` in the output directory, and `box.log` as `box.log`.
- **A seat's Cloudflare token cannot include API Tokens Write.** Cloudflare answers error 1001 for that permission on a token made from another token (see `deploy/wfp/r2_temp.py`). A bucket R2 key for the box is a bucket-scoped token: its S3 access key id is the token id, and the secret is the SHA-256 of the token value ([deploy reference](../../deploy/README.md), the R2 key row). Do not write the values in a log or an issue.
- **A run name is used once.** `create` refuses a name that already has an `ids.json`.
- **No value in a document.** Do not put a password, a server host name or an account id in an issue, a log or a note about the run.
