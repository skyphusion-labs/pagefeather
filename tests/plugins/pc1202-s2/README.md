# pc1202 stage s2: the box job (three phases)

**S2-ONE (#1649 comment 7384819342; #1673).** s2d showed that the 60 plugins installed together run the isolate out of memory, even with none active. So: **one box per tier**, and **every bundle is the base (WooCommerce, active) plus ONE plugin plus the known-bad fixture**; the fixture is that bundle's own control. A box builds up to 20 bundles (a batch `N-M` of the lines of `pc-top.txt`); pc1202t1 measured 148 to 237 s per bundle on the 8 vCPU box, so 20 take 50 to 80 min against the 2 h limit of phase 2. The trusted job deploys the bundles in turn on the tier's ONE site (kind b: `site add` for the first, `site update` for the rest; kind a: `site update` for all), runs the harness for that one plugin, and goes on. A deploy that fails and rolls itself back is DATA for that plugin (a row: verdict `breaks`, cause `memory` or `deploy`, read from the site's own Worker log, see `tests/plugins/pc_deploy_row.py`); a refused update, a rollback that did not re-deploy, a failed first `site add` or a wrong control STOPS the job. RV7-ONE: a failed deploy is data only when the log names the VERIFY step (the build did not go live, or the front page did not answer 200) and none of the other faults after the upload (redaction read-back, site map entry, the old build not returning, a restore FAILED, a REFUSED rollback, a key not put back); kind a and kind b rollback texts both count. The HTTP_ALLOW_HOSTS binding must be absent, or exactly the engine default list (both tiers write it explicitly: s2e-b and s2e-a STOPs), read from `runtime/http-allow.mjs` (`DEFAULT_HTTP_ALLOW_HOSTS`) of root's own clone. After the rollback root reads the site back (the live build id is the one that was live before the update, the front page answers 200) or the job STOPS (44). The controls also demand a healthy base (step `after` ok) in the fixture window, so a sick base stops the run (exit 3) instead of filing breaks rows; build ids must differ between bundles; at the end the rows are counted, one per plugin of the box (STOP 45). `build/cache` stays out of the tarballs. `ALLOW_PLAIN_BUILD=1` is ALLOWED (RV7-ONE, section 1) with `BUILD=0` only, on `pc1202a` and `pc1202b` only, and the job asserts it (`plain_guard`, STOP 43): the second `site update` of a site is otherwise refused by `update_inputs_check` (RV5 C2); reading the content from the staged id is backlog on #1673.

Sprint pc1202 (#1649). The job is split so that third-party code never runs with a credential on the box (`tools/box/README.md`, `create --creds-late`).

| Phase | File | Runs as | Creds on box | What it does |
| --- | --- | --- | --- | --- |
| 1 prep | `pc1202-s2-prep.sh` | root | no | tools from pinned sources, a root-owned clone at PF_SHA, packages and engine, the sample store (pin checked) |
| 2 untrusted | `pc1202-s2-untrusted.sh` | `pfjob`, 2 h limit | no | its own clone at PF_SHA, then for each plugin of the batch: plugin fetch (sha256 pin), unzip, the build of the tier, opcache prime, the control fixture, `build-<tier>-<slug>.tgz` (without `build/cache`) |
| 3 job | `pc1202-s2-job.sh` | root | yes (after build-done) | checks every tarball as data, then per plugin: extracts it into the root clone, deploys with `BUILD=0`, bindings read-back, the tier's store once, identity, the harness for that one plugin (`--controls pc-known-bad --base-active woocommerce`), a row for a failed-and-rolled-back deploy; finalize |

Operator steps (no secrets):

1. Replace `__PF_SHA__` (prep and untrusted), `__TIER__` (prep and untrusted: `a` or `b`), `__BATCH__` (untrusted: `1-20`, `21-40` or `41-60`), `__FIXTURE_URL__` (prep, a 1 h presigned GET of the sample store) and, in the prep, `__A_PLACEMENT__` (tier a: the database region as `<cloud>:<region>`, `aws:us-east-1` for PlanetScale us-east; tier b: `none`), `__A_HOST_LABEL__` (tier a: the database host in words for `conditions.txt`, `PlanetScale us-east PS-10`; tier b: `none`) and `__A_OCV__` (tier a: the `OBJECT_CACHE_VERSIONS` the site records, `0` on PlanetScale because Vitess has no triggers, `1` where the versions table and its 3 triggers exist; tier b: `none`). The prep checks the three, the job checks them again from the root-owned files `/root/a-placement`, `/root/a-host-label` and `/root/a-ocv` (exit 21). Replace with a script that asserts each value is byte-equal and no `__X__` is left; read the files back.
2. One run per tier and batch, with its own run name: `BOX_OUTPUTS="out.tgz STOP.txt?" python3 -I tools/box/box.py create <run> pc1202-s2-job.sh --creds-late --prep prep.sh --untrusted untrusted.sh`. The creds of the `a` box hold `PC_ADMIN_PASSWORD_A` and `A_PREP_AT`; the `b` box needs neither.
3. `box.py status <run>` until a line `build-done True` reads and `FAILED` is false. Only then `box.py release <run> <creds.env>` (it refuses otherwise).
4. `box.py fetch`, `box.py destroy` (reads the creds object back 404).

The creds file (#1696 M2): the job stops (exit 19) unless the key names of the file are exactly `CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID PC_LOG_TOKEN` (tier b), or those plus `PC_ADMIN_PASSWORD_A A_PREP_AT` (tier a), each once, as `KEY=value` lines (blank lines allowed) with values from `A-Za-z0-9_.:@+/=-` only: no quotes, because the file is sourced. `box.py` refuses a `BOX_OUTPUTS` that does not list `out.tgz` as a required name (no `?`) when the job script names it, and any token that is not a plain file name (RV11 N13). The temporary R2 credentials minted on a tier b box are in no mask (#1696 M4; the limit is stated in the job header and in `conditions.txt`).

Tests (both run by `tools/box/tests/box-test.py`, so by CI): `s2-test.sh` checks static rules of the three scripts (no `cmd | grep -q`, no `_sqlimport`, database name, port 3306 or versions install in the job, tier A rows tagged) and runs each rule against a planted violation. `s2-behaviour-test.sh` RUNS the real functions of the scripts (the tarball check, the site.zip check, the box's read-only kind a precondition, the laptop prep, the identity files, the row tagging) on real tarballs and on shims that die on a closed pipe, then mutates every guard and demands RED.

Before kind a prep, add `pc1202a` with `WFP_STATE=r2` or move its Terraform workspace to R2. Give the laptop the state bucket credentials. Prep checks that the site operator token can be read from R2 before it changes the database. The token is not printed.

Kind a (pc1202a) has no store import (`/_sqlimport` answers 409, #1478), and the box NEVER gets a database name, credential or route (#1649; the database is PlanetScale, and its password stays on the laptop). Every database step is in `pc1202-s2-a-prep.sh`, which runs on the operator's laptop before the box is created. PlanetScale needs no firewall rule: the prep connects with a password for the site's OWN database (#1820, R10):

| Step | Where |
| --- | --- |
| prefix and orders (SELECT, must be 900), products (Store API, must be 2609) | laptop prep |
| `/_ocversions` status. `A_OCV=1`: install and read back if the table or its 3 triggers are missing. `A_OCV=0` (PlanetScale): no table and no trigger is the passing state, checked by name, and nothing is installed (exit 52 otherwise) | laptop prep |
| the harness admin identity (made by `pc_lib.py identity`), its hash into user ID 1, ROW_COUNT 1 | laptop prep |
| record (time, orders, products, versions state, build id, prefix; no secret) and two creds lines | laptop, in `$A_PREP_OUT` and `$A_PREP_OUT.creds`, outside any git tree (refused inside one), mode 600, never committed |
| Store API products 2609 and `/_ocversions` status as the site records it (`A_OCV=1`: complete with 3 triggers; `A_OCV=0`: no table, no trigger), READ ONLY (exit 51, 60) | box job (`a_pre`; it installs nothing) |

The operator appends the two lines of `$A_PREP_OUT.creds` (`PC_ADMIN_PASSWORD_A`, `A_PREP_AT`) to the creds.env the box receives. The box builds the harness env file and run record from them (the record by `pc_lib` itself). Every tier A row carries `load_path`, which cites the prep record by its UTC time. The job does not remove pc1202a; the lead does at item 7. Inputs of the prep: `A_MYSQL_ENV` (a 0600 file with `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD` and `MYSQL_DATABASE`; on PlanetScale a password for the site's own database, made with `pscale password create <db> main <name> --role readwriter --ttl 2h`, host `us-east.connect.psdb.cloud`; the prep refuses a file that group or others can read; delete the file and the password when the prep ends; it never goes in the box `creds.env`, and `creds_keys_ok` stops a `creds.env` with any such key), `A_OCV` (`0` or `1`, no default), `A_URL`, `A_SPIKE_TOKEN_FILE`, `A_PREP_OUT`; run it from the root of the integration checkout. The placement a `site update` gets is `A_PLACEMENT` (never a constant in the job), so a PlanetScale us-east site is not moved away from its database.

## Not proven until the first run (stated, not hidden)

- The scripts were never run. The build lines (`build_dosql`, `build_a`), the fixture placement (the fixture is copied into `build/wordpress/wp-content/plugins`, `site.zip` is rebuilt, and the script checks that the fixture and every plugin are in it), the identity install (the same bcrypt UPDATE the sample-store loader uses, through `/_dbimport` or `/_sqlimport`), and `site update` with `BUILD=0` on kind a (#1669, tested offline on the real update text, not run against an account) are written from the READMEs and `lib.sh`. Each has a CHECK that stops the box on a mismatch.
- The fixture is copied into the tree BEFORE `opcache.sh` and `file-trace.sh` (tier b) and before the packs (both tiers). It is inactive and not in `PLUGINS`, so the prime does not activate it. The control still has to fatal; if it does not, the controls fail and the run stops.
- The `-c` part of both build ids is made by `build.sh` before the fixture is added, so it names a tree WITHOUT the fixture. For two throwaway sites that is accepted: the id is not a true name of the content, and the rows say which fixture ran.
- Kind a is deployed by `site update` with `BUILD=0`, which uses the staged build in place and builds nothing (#1669). The harness is given the staged id as `PC_BUILD_ID` for both tiers and stops before any row when the live site reports another build.
- Native code in phase 2 is walled by user, file modes and an iptables owner rule, checked from pfjob's side on the box. A kernel bug or a mistake in the wall is not covered.
- Phase 1 (prep) is trusted by choice: apt, node, npm packages and terraform run as root before the wall, with no creds on the box.
- The build tarballs are uploaded to Cloudflare as the product bundle; root only checks paths, links and the build id, it does not read the code.

## Not proven until the S2-ONE run (stated, not hidden)

- The per-plugin loop of the trusted job has never run on a box: the repeated `site update` of one site (with `ALLOW_PLAIN_BUILD=1`, pending review), `site add` of kind b with the first bundle, the harness with `--controls pc-known-bad --base-active woocommerce` against a live site, and the identity install once per bundle. The behaviour test runs the real text of `deploy_failed_ok`, `read_id`, `staged_id` and the tar line; the loop itself is checked by static rules only.
- A failed deploy has no control: the bundle never went live. The row says `breaks` and the cause; `conditions.txt` says that no control ran for it. The cause reads only the platform's own fields (`$workers.outcome` exceededMemory, `$metadata.error`); a log with no row at all is `not classified`. It rests on the site's Worker log, measured once (s2d, 2026-12-03: `$metadata.error` "Worker exceeded memory limit." on the verify GET); the reply shape for other errors is not measured. A log that cannot be read gives `not classified`.
- A `memory` row is a limit of the installed set on one isolate (base, plugin, fixture), not a verdict on the plugin alone (#1673).
- The wait for the log is 150 s per failed deploy; a longer ingestion lag reads `deploy`, not `memory`.
- An active base plugin other than WooCommerce is not handled (`--base-active` names it, and the job passes only `woocommerce`).

`shellcheck-test.sh` (a CI step) runs `shellcheck -S warning` over every script in this directory and fails red on any finding; its control plants the s2f-b line (`local s=$SITE hdef B=...$s`, SC2318) in a copy of the job and demands a failure. `s2-behaviour-test.sh` also runs the real `check_bindings` under `set -euo pipefail` (suite_cb) with its three outside calls stubbed.

**Window clock (RULING PC-CLOCK, #1649).** A live window (pc_run `--live`) takes BOTH bounds from the site's own log clock, not the box clock: the harness requests a unique start marker path (`/pc-start-<hex>/`) before the window and a unique end marker path (`/pc-end-<hex>/`) after it, finds their `perf`/`req` rows by path (`pc_events.find_marker`), and reads the rows AFTER the start marker row and BEFORE the end marker row. The box clock only says where to look (20 s either side). A marker row that never shows leaves the window `not classified`, never `works`. Why: on 2026-12-05 the box clock ran about 0.6 s ahead of the log clock and the first three requests of a control (its php-fatal and statement-failure) fell before the box `t0`. Each live window prints one `CLOCK` line (integers: box and log time of both bounds, and the marker row's log time minus the box time of its request); a negative start offset is the box ahead. The job logs `chronyc tracking` at start (the prep installs chrony). Offline replay (`--events`, tests without a live reader) keeps the box clock and says so in the code. Not proven offline: that PHP logs a `req` row for an unknown path (a 404 through WordPress); the first live run proves it, and a missing row is a STOP, not a wrong row. Limits, stated: (N5) the end marker request's own earlier rows (its frame-open row, written before its perf and req rows) sit inside the window as `other` events, and each CLOCK line carries both marker HTTP codes (an engine failure on a marker request is otherwise in no window); (N4) the bounds are read at first sight of both marker rows, before the export floor, so if an early row of a marker request that carries `path` is exported before its `req` and `perf` rows, the start can be a few ms early and the marker's own later rows fall in the window: that adds noise toward `breaks`, never toward `works`.

## Before each add or update (#2823)

The trusted job checks the staged build ID against the recorded ID and
checks the destination again. Tier a uses pc1202a. Tier b uses pc1202b.
The check applies even when the fixture is already inside a pack.
A live or demo marker stops deployment.

Keep the operator token out of plugin requests. Only an explicit operator
read can send it to the tier's build route. A missing token stops the run.
Use the generated site identity. The record holds its source, email and
login state. The runner spends the identity before the login attempt.
Record run and plugin activation names in the resource ledger. Never put
credential values there. Separately record resources created outside the
runner.

The bindings guard reads the entire reply as a list of JSON documents
(#4004). It requires one document with an array and one SPIKE_TOKEN
binding. Only then can the job check for absent mail settings.
An empty stream can pass a plain jq 1.6 exit check. Counting documents
also rejects a second reply on jq 1.8.1.
