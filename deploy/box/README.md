# deploy/box: a throwaway Vultr box for a heavy job (#1327)

The standing rule (2026-11-22): heavy jobs run on throwaway Vultr boxes, not on the laptop. A heavy job is a `BUILD=1` deploy, a bundle build, a release build, or a heavy suite run. `box.py` makes the box, hands it its creds once, collects its outputs and destroys it. It uses only the Python standard library.

## What it guarantees

- **No credential in the user-data.** The Vultr API and the instance metadata both expose the user-data for the box's whole life. It carries only presigned urls. `build_userdata` refuses (`SecretInUserData`) if any creds value, or its base64, is in the job script or the user-data, and the refusal never repeats the value. The R2 secret and the Vultr key are always on that check list; so is **every** value in `BOX_CREDS_FILE` when it is set (fail closed). `BOX_PUBLIC_KEYS` names the keys whose values are known identifiers, not secrets (for example `ACCOUNT_ID`; never a database name: the pc1202 box gets none), so a job may name them. Only those listed names are exempt. No name pattern decides it, because a secret can sit under any name (a `DATABASE_URL` with a password in it). A listed key that is not in the file is reported (#1405). The base64 check finds a value encoded on its own, or at the start of an encoded run (an aligned match); a value encoded mid-run is not found that way. That gap is covered because the job script is also checked in clear text, before it is encoded into the user-data.
- **No inbound, on IPv4 and IPv6.** Every box gets its own firewall group with one sentinel rule (tcp/1 from 192.0.2.1/32, a documentation address). Vultr's *empty* group allows everything, so the rule is required, and `create` reads it back before it makes the box. That rule is IPv4, so the box gets no IPv6 address at all: `create` sends `enable_ipv6: false` and reads back the instance's `v6_main_ip`. If it is set (or cannot be read), the box and its firewall are destroyed and `create` fails. No SSH key is attached. The box only calls out.
- **The creds are one-shot.** With `--creds`, the box polls ONE presigned GET for `box/<run>/creds-<16 hex>.env`. `release` puts the file there, waits for the box's `creds-read` marker, deletes the object, and reads it back. Only a **HEAD 404** passes. A HEAD that still finds the object fails the release (exit 1). The object is deleted even if the box never read it. On the box, `creds.env` is mode 600 and is removed when the job ends.
- **Teardown reads back.** `destroy` deletes the instance, then the firewall, then lists both and fails if either is still there.

## Use

```
export VULTR_API_KEY=...  BOX_R2_ENDPOINT=https://<account>.r2.cloudflarestorage.com  BOX_R2_BUCKET=<bucket>
export BOX_R2_KEY_ID=...  BOX_R2_SECRET=...      # an R2 S3 key for the results bucket, kept on the laptop
export BOX_OUTPUTS="result.json run.log"          # files the job writes to /root/out/ (each gets a presigned PUT)
python3 -I deploy/box/box.py create  <run> job.sh --creds   # BOX_CREDS_FILE=creds.env also checks its values against the user-data
python3 -I deploy/box/box.py release <run> creds.env        # exit 0 only when the box read them AND the object is 404
python3 -I deploy/box/box.py status  <run>                  # started / creds-read / done / FAILED
python3 -I deploy/box/box.py fetch   <run> <out-dir>
python3 -I deploy/box/box.py destroy <run>                  # exit 0 only when both read back gone
```

- `<run>` is letters, digits and dashes. The box is labelled `pfbox-<run>`. Its ids go to `$BOX_STATE_DIR` (default `~/scratch/box/<run>`, mode 700).
- Results go to `box/<run>/` in the bucket: the markers, `box.log`, and `out/<name>`.
- Defaults: `BOX_REGION=lax`, `BOX_PLAN=vhf-3c-8gb` (3 vCPU, 8 GB, about $0.066/h). `create` reads `/plans?type=all` first and stops if the plan is not offered in the region. When that happens, read `/regions/<r>/availability` before deciding why (see #1327's notes).
- The presigned urls last 6 days, the S3 presign maximum is 7. The box keeps them only for its own life, and destroying it ends that.

## `create --creds-late`: no creds while third-party code runs (pc1202, TM-PC1202 MUST 3 and M5; ernst RV-CREDS-LATE)

With `--creds`, the creds are on the box before the job starts. A job that fetches and builds third-party code (plugin zips) must not have them. `--creds-late` splits the job in three and puts the creds between the second and the third:

```
python3 -I deploy/box/box.py create <run> <post-creds-job.sh> --creds-late --untrusted <build.sh> [--prep <prep.sh>]
```

1. **Wall.** Root makes the user `pfjob`, closes `/root` and `/var/lib/cloud` to others, REJECTS pfjob's traffic to the metadata address, names pfjob in `/etc/cron.deny` and `/etc/at.deny`, makes a POSITIVE control first (root reaches the metadata address, reads a non-empty user-data and `/root/job.sh`, and a `grep -rIl X-Amz-Signature` sweep finds the signed urls as root; a wall check that passes only because the read failed proves nothing), then checks all three and the same sweep from pfjob's side (curl to the metadata address, read of the user-data, read of `/root`). A check that fails ends the box FAILED before any third-party code runs.
2. **Prep** (`--prep`, optional, root, no creds): pinned installs of the tools the trusted job will run (apt, node, terraform with a checksum).
3. **Untrusted** (`--untrusted`, as `pfjob`, `timeout -k 30 7200`): fetch, unzip, build, prime. Native code runs here as a user that cannot read the user-data, the presigned urls, `/root` or the creds, and cannot reach the metadata service. A build that exits non-zero or hits the limit ends the box FAILED and the creds are never polled.
4. **build-done.** Root locks `pfjob`, drops its crontab and at jobs, ends its systemd user manager and lingering, REJECTS all its traffic, kills every process (`-u` and `-U`), then READS BACK zero processes, cron entries, at jobs, user-manager entries and lingering; any survivor ends the box FAILED. THEN it writes the `build-done` marker. Only root writes it.
5. **Creds.** Root polls the creds GET, writes `/root/creds.env.part`, `chmod 600`, renames it to `/root/creds.env`, and writes `creds-read`.
6. **Job** (`<post-creds-job.sh>`, root): runs with the creds. Files `pfjob` left in `/home/pfjob` are DATA to it: it must not execute them as root with the creds (tools come from the prep phase).

`release` of a `--creds-late` run **refuses** (nothing is put) unless `build-done` reads 200 and `FAILED` and `done` read 404. It deletes the creds object in a `finally` (Ctrl-C and a network error included). The creds object has a key no other run shares (`creds-<16 hex>.env`, recorded in `ids.json`) and its GET url lives 3.5 h (build limit, creds poll, margin), not 6 days. `create` refuses a run name that already has an `ids.json`. `destroy` reads the creds object, deletes it if it is there, and fails unless it reads 404.

**Required outputs (all modes).** `BOX_OUTPUTS` names the files the job must leave in `/root/out/`. One that is absent or empty ends the box FAILED, whatever the job's exit status (a step that failed and wrote an empty file used to read `done`). A name with a trailing `?` (`BOX_OUTPUTS="out.tgz STOP.txt?"`) is OPTIONAL: it gets a presigned PUT and `fetch` pulls it when the job wrote it, but its absence does not fail the box, so a clean job ends `done`. The job script itself must also stop on a failed step (`set -euo pipefail`).

Limits, stated: the wall is iptables owner-match plus file modes, checked from pfjob's side on the box; the tests run the user-data under bash with stubs (curl, runuser, useradd, iptables, pkill, pgrep, timeout), so they prove the shell logic and the order, not cloud-init, a real iptables, the metadata service or R2. The first real run is the proof of the wall. Code that already runs as root before the wall (prep) is trusted by choice.

## Limits

- The creds file is in R2 from `release` until the box reads it. That is up to 1 hour if the box is slow to boot, and the box polls every 15 s for at most 60 min. Run `release` only after `create`.
- The outputs stay in R2 until you remove them. Delete `box/<run>/` once you have fetched it.
- Which creds a box may hold is set in #1327: a per-run Cloudflare token the lead mints (short expiry, only the grants needed, deleted at teardown), and only a per-site MySQL user, never the server admin password.

## Tests

`python3 -I deploy/box/tests/box-test.py` (CI job `ci`) runs with no network. It also runs the mutation phase: 14 one-line removals of the gates above, each in a copy of `deploy/box`, each proved loaded (the edit occurred once, compiles, hash changed) and each must turn the suite red; an unmutated copy must stay green. It needs bash 4+ (the user-data uses `declare -A`). It checks that the SigV4 presigning reproduces AWS's published example, and that a secret in the job script (plain or base64) is refused. Against the fake S3 (`deploy/wfp/tests/fake-s3.py`), it checks that the handoff passes only on a 404 read-back and **fails when the object is left in place**. Against a fake Vultr API, it checks that `destroy` fails when a firewall is still listed.

## The conformance job on three tiers (#1680, TM-BL1203)

`tests/conformance/box-job.sh` makes its three sites (wp, wc, wc-api) on one tier, chosen by `SITE_KIND` at the top of the job script text: `b-dosql` (default; PF_TIER=WfP), `a` (WfP kind a, MySQL through Hyperdrive; PF_TIER=Hyperdrive) or `approach-a` (`deploy/deploy.sh VARIANT=a`, a standalone Worker; PF_TIER=Hyperdrive). `ARMS` (default `wp wc wc-api`) picks the arms. Both MySQL tiers refuse `wp` unless `WP_STORE=preloaded`: the sample-store loader reads the `deploy/wfp` site workspace, which an approach A site does not have, and on kind a its `/_sqlimport` call fails at v0.3.0 (#1478).

- **The MySQL admin login never leaves the laptop, and no firewall rule admits a box.** The lead makes one database and one user for each site (names `pfa_bl1203<x>`, the grant written `` `pfa\_bl1203<x>`.* `` with no `GRANT OPTION`) and drops them after the tier. The job only reads them from `creds.env`: `MYSQL_HOST`, `PLACEMENT`, optional `MYSQL_PORT`, and for each tag T in `WP`, `WC`, `WCAPI`: `MYSQL_DATABASE_T`, `MYSQL_USER_T`, `MYSQL_PASSWORD_T`. List the non-secret keys in `BOX_PUBLIC_KEYS`; leave every `MYSQL_PASSWORD_*` unlisted so `create` still checks it against the user-data.
- **The `creds.env` key names are an allowlist** (RV-1685 m5). b-dosql takes `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `BROWSER_RUN_TOKEN`; the MySQL tiers add `MYSQL_HOST`, `MYSQL_PORT`, `PLACEMENT`, `HYPERDRIVE_SQL_MODE` and `MYSQL_DATABASE_`, `MYSQL_USER_`, `MYSQL_PASSWORD_` for `WP`, `WC`, `WCAPI`. Any other key, a line that is not `KEY=value`, or a MySQL key on b-dosql refuses the job. The refusal names the key, never a value.
- **A refused preflight ships its reason.** It runs before the clone, so finalize cannot redact anything yet: the job writes `/root/out/STOP.txt` itself (names only) and exits 19. The reason is no longer only in `job.raw`, which never ships.
- **A failed or refused MySQL site stops the tier and comes down at once** (RV-1685 m1, m4), not at finalize. The test is "the add did not exit 0", not an exit code: `deploy/wfp/site` answers 2 after it removed a refused site and 1 when that remove did not finish. If the remove at once fails, the site stays in the list and finalize retries it (STILL UP, exit 21).
- **`WP_STORE=preloaded` (kind a and approach-a; refused on b-dosql)** runs the wp arm on a store the lead loaded into the wp database on the laptop, before the box. The job does not load that store. The site add finds it installed, so the admin password is still the dump's: after the add the job sets the site's own through `/_admin-password` (#1375) and reads the Store API product count back (2609). A failure of either is a job failure and the wp arm does not run. `conditions.txt` says "store preloaded by the lead into <database>". Unset (the default), the wp arm stays refused on both MySQL tiers.
- **Refused before any API call (exit 19):** an unknown tier, a site name that contains `pc1202` or (on a MySQL tier) lacks `bl1203`, a database or user that is not `pfa_bl1203<x>` (the admin login fails this), a short password, a missing host or placement.
- **A password is in scope for its own deploy only.** `load_creds` loads every `creds.env` line except `MYSQL_PASSWORD_*`; `mysql_pw` reads one into the subshell that runs `site add` or `deploy.sh`. Finalize hands the passwords to the one `scan.py gather` process, which names them in `--need`: a run that holds none STOPs.
- **The grants guard runs on every MySQL site** (`GET /_sqlimport?grants=1`, `deploy/wfp/grants_check.py`, fail closed) after the add and before any seed write. A refusal stops the tier. Limit, stated: `deploy.sh` runs its own install before the job's guard (the guard cannot be placed inside it without a change to `deploy/`), so on approach A the install has already written to the site's own database when the guard answers. The lead's `SHOW GRANTS` read-back before `release` is the first wall.
- **A failed step fails the job** (exit 22, the box marks FAILED, redacted results still ship): a failed add, grants check, sample load, preseed, seed, prepare, run (an exit other than 0 or 1), summarize, a requested arm with no report, or a test total that is not the expected one (wp 22, wc 229, wc-api 214 on the Hyperdrive tiers and 244 on b-dosql). Playwright exit 1 (failing tests) is a result.
- **Finalize removes Cloudflare parts only**, by exact name: `site remove` for kind a and b-dosql, `deploy/destroy.sh` for approach A, then a presigned HEAD of the state object `env:/<site>/deploy/<site>/terraform.tfstate` in `wp-on-cf-tfstate` must read 404 (any other answer is "not shown gone", exit 21). After each approach A deploy the same probe must read 200, or the 404 later proves nothing. `resources.txt` (names only) is written before each create and ships in `/root/out`.
- **A run name is never reused.** `box.py create` reads the run's markers first and refuses (exit 3) when any is present or unreadable. `BOX_RUN_MUST_CONTAIN=bl1203` makes it refuse a run name without that tag (exit 2).
