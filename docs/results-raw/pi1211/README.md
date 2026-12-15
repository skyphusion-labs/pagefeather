# Sprint pi1211 (#2199): the Paid stranger rows of #1861, raw data

These are the raw files behind the pi1211 rows on #1861. A tester with no prior repository context followed README.md and docs/guide only, on a stock Vultr box (vc2-2c-2gb, Ubuntu 24.04.5), against the Paid test account 32ce15b8. A lead broker made each box, gave it a per-box Cloudflare token (and a PlanetScale token for the MySQL rows), took the results back, and deleted every token and resource after each box (read back 401/404).

| Row | Folders | Main | Result | #1861 comment |
| --- | --- | --- | --- | --- |
| plain (b-dosql) | `results/plain1` | 3d8fb89b7dad | PASS | 7617141870 |
| woo (b-dosql + WooCommerce) | `results/woo1`, `results/woo2` | 3d8fb89b7dad | done, see row | 7618217358 |
| import (`deploy/import.sh`) | `results/import1` to `import3` | 3d8fb89b7dad | import1 FAILED (doc defect), import2 PASS, import3 diagnostic | 7618207661 |
| wfp (WfP, `site import`) | `results/wfp1` | fcefa1f60302 | done, MySQL-dump import PASS | 7618732103 |
| mysql (approach A, PlanetScale) | `results/mysql1` | fcefa1f60302 | PASS | 7619680130 |
| wfpa (WfP kind a) | `results/wfpa1` | none | NOT RUN: Vultr HTTP 500 at create | 7621150456 |
| npx (npm package) | `results/npx1` | none | NOT RUN: the box never read its creds | 7621472148 |
| mysqlimp (import, approach A) | `results/mysqlimp1`, `mysqlimp2` | fcefa1f60302 | NOT COMPLETED: lead fault (#2221), then pdo_sqlite (#2212) | 7621901926 |

**Layout.** `rows/` holds the seat's row write-ups as posted (source of each #1861 comment). `results/<attempt>/` holds `job.sh` (the job the box ran), `BROKER.txt` (the broker's record of the box), `box.log` and the box's `results/` tree. `broker/pi1211-broker.log` is the broker log. Every file is gzip, so the dash gate does not read upstream text. A file that was not `.log`, `.json` or `.txt` got a `.txt` suffix before the scan (the scan allowlist takes only those three).

**Left out.** 39 files: every `.hdr` (curl response headers) and `.html` (wp-admin pages) of the box results. They hold login cookies and nonces of sites that are now deleted, and they add no measurement that the logs do not have. `excluded.sha256` lists each path with the sha256 of the original.

**Redaction.** Before the scan, `tests/conformance/redact.py --values-file <values> --enforce` ran over every file (332 matches in 59 of 136 files: auth headers, cookie values, nonces, secret-named keys). Then a second pass replaced the workers.dev subdomain with `<sub>`, the PlanetScale org with `<org>`, and every full Cloudflare token id of the sprint (17 ids: the box tokens, the lead tokens and the baseline tokens) with its first 8 characters. Other 32-character hex strings are the account id, git shas, md5 sums, engine cache hashes and ids of deleted KV and Hyperdrive objects.

**Scan.** The values file came from `tests/conformance/scan.py gather` over the box R2 credentials and the standing lead credentials that the broker used (13 values with their sha256). Two scanners ran on the unzipped files, each after a planted control:

- `scan.py check --values-file <values>`: control ok, 136 files, 0 with a finding. A copy of the broker log with one gathered value planted gave exit 1.
- The broker's own scan (`broker3.py --scan`, one file per call, needles from its static secrets plus 11 pattern families): 136 files, 0 non-zero. The same planted copy gave exit 1.

This README was grepped for every gathered value and for the subdomain and org names: 0 hits.

**Limit.** The lead sweep token (`lead-sweep-pi1211`) was revoked and its file deleted before this scan, so its value was not a needle. It is revoked: DELETE 200, item GET 404, and the token itself answers 401 on verify. The per-box token values were never stored on the laptop after each box; each was deleted and read back 401 when its box ended (see the broker log).
