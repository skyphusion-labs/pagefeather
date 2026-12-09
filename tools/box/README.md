# tools/box: a throwaway Vultr box for a heavy job (#1327)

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
python3 -I tools/box/box.py create  <run> job.sh --creds   # BOX_CREDS_FILE=creds.env also checks its values against the user-data
python3 -I tools/box/box.py release <run> creds.env        # exit 0 only when the box read them AND the object is 404
python3 -I tools/box/box.py status  <run>                  # started / build-done / creds-read / wants-creds2 / creds2-read / done / FAILED
python3 -I tools/box/box.py fetch   <run> <out-dir>
python3 -I tools/box/box.py destroy <run>                  # exit 0 only when both read back gone
```

- `<run>` is letters, digits and dashes. The box is labelled `pfbox-<run>`. Its ids go to `$BOX_STATE_DIR` (default `~/scratch/box/<run>`, mode 700).
- Results go to `box/<run>/` in the bucket: the markers, `box.log`, and `out/<name>`.
- Defaults: `BOX_REGION=lax`, `BOX_PLAN=vhf-3c-8gb` (3 vCPU, 8 GB, about $0.066/h). `create` reads `/plans?type=all` first and stops if the plan is not offered in the region. When that happens, read `/regions/<r>/availability` before deciding why (see #1327's notes).
- The presigned urls last 6 days, the S3 presign maximum is 7. The box keeps them only for its own life, and destroying it ends that.

## `create --creds-late`: no creds while third-party code runs (pc1202, TM-PC1202 MUST 3 and M5; ernst RV-CREDS-LATE)

With `--creds`, the creds are on the box before the job starts. A job that fetches and builds third-party code (plugin zips) must not have them. `--creds-late` splits the job in three and puts the creds between the second and the third:

```
python3 -I tools/box/box.py create <run> <post-creds-job.sh> --creds-late --untrusted <build.sh> [--prep <prep.sh>]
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

## `create --creds2`: a second one-shot release, at the step the job chooses (#1972, TM-FR1208-BOX)

A job that must hold a more powerful credential for one late step (the clean-room proof deletes its own database) gets it only when it asks:

```
python3 -I tools/box/box.py create <run> <job.sh> --creds-late --untrusted <build.sh> --prep <prep.sh> --creds2   # needs --creds-late
python3 -I tools/box/box.py release  <run> creds.env       # as before, after build-done
python3 -I tools/box/box.py release2 <run> creds2.env      # by hand, only once `status` shows wants-creds2
```

- **The job calls `/root/need-creds2` once.** It refuses a second call, and refuses at once past the deadline. It writes `wants-creds2`, polls the creds2 GET (every 15 s, at most 60 min, never past the deadline), checks the key names of what arrived against the FIXED list `PS_REMOVE_TOKEN_ID PS_REMOVE_TOKEN` (a refusal names a line number, never a value), places `/root/creds2.env` through a `.part` file (mode 600), and writes `creds2-read`. It prints fixed words only (`box.log` ships unscanned). The creds1 file and the creds2 file share no key name.
- **No url reaches the job.** The three urls are in `/root/creds2.d` (mode 700, files 600), read with `curl -K`: in no argument and no environment of the job. `finish` removes `creds2.env`, its part file and that directory on every exit path. The pfjob wall is unchanged and still runs before any of this; no creds2 file or url is outside `/root`.
- **The job runs under a limit** (`timeout -k 30`, default 10800 s, `BOX_JOB_TIMEOUT_S` sets it, only with `--creds2`). A job past it ends FAILED with no creds2 poll.
- **The url life is derived, never 6 days:** build limit + creds poll + job limit + 30 min (23400 s by default; the creds2 poll runs inside the job, so the job limit covers it). The creds2 GET and its two marker PUT urls get that life; `create` refuses a life past 12 h. The box also gets an absolute deadline (the life less a minute) and stops asking when it is past it.
- **`release2` refuses, and puts nothing, unless** `build-done`, `creds-read` and `wants-creds2` read 200 and `creds2-read`, `FAILED` and `done` read 404 (so a second `release2` refuses), the instance in `ids.json` is read from the Vultr API as `active` and `running`, `destroy` has not run (`destroy` writes a `destroyed` flag in the state dir first), and the file holds exactly the creds2 keys. It puts at the creds2 key only. While it waits it reads `FAILED` and `done` on every poll and stops and deletes at once when either appears. The delete is in a `finally`. It passes only when `creds2-read` is 200 AND the HEAD after is 404. `release` refuses a file that holds a creds2 key, so the wrong file cannot put the delete token on the box for the whole run.
- **`destroy`** reads the creds2 object, deletes it if it is there, and fails unless it reads 404. Run it even after a failed `release2`.
- **`BOX_CREDS2_FILE`**: every value is checked against the user-data and the job (`SecretInUserData`), fail closed, as for `BOX_CREDS_FILE`. With the late release the file does not exist at create; `create` then prints a note, as it does for a missing `BOX_CREDS_FILE`.
- **The token is the lead's.** The lead makes it on the laptop only when `wants-creds2` reads 200, with `--ttl 3600` or less, with database-level access only (`delete_database`, `read_database`, `read_branch` on the one site database; no organization `delete_databases`), and deletes it after `destroy` with a read-back (`service-token list` does not show the id). Root on the box reads the user-data, so root holds the creds2 urls from boot: the late release cuts the time the token is on the box, not who can get it. The size of the token is the main control.
- **After a failed run** the terraform state is local to the box and dies with it. The site, its Hyperdrive config and its PlanetScale database may still exist: remove them by name from the laptop (`deploy/wfp/site remove <site>`, with `pscale database delete` and `pscale database show` as in onboarding.md) before the next run.
- Limits, stated: the stubs prove the order and the shell logic, not cloud-init, R2 or a real curl; the first real run is the proof.

## The run-3 job (`tools/box/jobs/fr1208-proof/`, epic #1914)

`prep.sh` (root, no creds), `untrusted.sh` (pfjob) and `job.sh` (root, creds, then creds2) prove the documented fresh-install path on a clean box. Replace `__PF_SHA__` (a 40-hex commit of main; prep and untrusted) and `__SITE__` (the site and database name; job) with `sed`, read the files back, then `create ... --creds-late --creds2 --prep prep.sh --untrusted untrusted.sh` with `BOX_OUTPUTS="out.tgz STOP.txt?"`.

- **Prep** installs only what `start-here.md` and `onboarding.md` name, as they name them (apt packages, NodeSource Node 22, the HashiCorp apt repository, the pscale `.deb`). Root also makes its own clone at `PF_SHA`, runs `npm ci`, `prepare.sh` and `terraform init`, so the job phase fetches nothing. **Untrusted** makes a fresh `git clone` at `PF_SHA` and builds the b-dosql and the approach A bundle; root checks each tarball as data (regular files only, no absolute path, no `..`, no link), unpacks it into its own clone and deploys with `BUILD=0`. No script of pfjob's tree runs as root.
- **Job steps, in order; the first failure stops it FAILED, with its exact redacted output in `out.tgz`:** onboarding PlanetScale steps; `SITES=none up.sh`; `KIND=a WOO_ACTIVE=1 ONBOARD_ENV=onboard.env site add`; `deploy/doctor --check` right after the add and after 180 s (epoch seconds, UTC); admin login 302, `/wp-admin/` 200 with Dashboard, `plugins.php` shows WooCommerce active, Store API 200, `/shop/` 200; `need_creds2`; `site remove` confirmed by name (`DELETE_DATABASE` is a constant in the job text), then `pscale database show` must read not found; a second `site remove` on the account with no Hyperdrive config (#1939; it runs BEFORE `down.sh`, because after it the remove stops at "no shared pieces"; exit 0 or 2 only, and no crash text); `down.sh`; list read-backs.
- **`findings.txt`** lists each prerequisite a step needed that the docs do not name (a `command not found` in a step file) and what prep did differently from the docs line.
- Creds keys: creds1 `CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID PSCALE_ORG PS_CREATE_TOKEN_ID PS_CREATE_TOKEN` (the onboarding token, `create_databases` only); creds2 `PS_REMOVE_TOKEN_ID PS_REMOVE_TOKEN`. The job maps them to the `PLANETSCALE_SERVICE_TOKEN*` names the docs use, the creds2 pair only inside the subshell that runs `site remove`.
- Limits, stated: the box holds the power to delete its own database from the creds step (the automatic grant of the onboarding token), so the true claim is no access to any other database at any time, not no delete access before the remove step. Terraform providers, npm packages and the engine are fetched in prep, by the pagefeather scripts. Not run yet.

## The np1209 npx job (`tools/box/jobs/np1209-npx/`, epic #2002, #2051)

This job proves one claim: the PUBLISHED package `pagefeather@0.4.1` (npm, SLSA provenance) installs a WordPress site on a fresh stock Ubuntu LTS box that has NO clone of the repository. Every product step is `npx --yes pagefeather@0.4.1 <subcommand>`. The files are `prep.sh` (root, no creds), `untrusted.sh` (pfjob, no creds) and `job.sh` (root, creds, then creds2). They follow the run-3 job above: the same finalize shape, `findings.txt`, `STOP.txt?` and `out.tgz`.

The operator's runbook for this job is [docs/runbooks/npx-exit-proof.md](../../docs/runbooks/npx-exit-proof.md): the run order, the ledger, the tokens, the pass bar, the shared-account rules, the read-back to baseline and the run record. The release that makes the version under test is [docs/runbooks/npm-release.md](../../docs/runbooks/npm-release.md).

**Before create.** Replace two placeholders in `job.sh` with `sed`, then read the file back:

```
sed -i 's/__SITE__/np1209x/; s/__ZONE__/<the SaaS zone name>/' tools/box/jobs/np1209-npx/job.sh   # GNU sed; on macOS: sed -i '' ...
grep -nE '^(SITE|ZONE)=' tools/box/jobs/np1209-npx/job.sh
```

- `__SITE__` is the site AND database name. It must start with `np1209` (the job refuses anything else, exit 9, before any call). The fixed name is `np1209x`: another sprint (psa1206) has live resources on the same Cloudflare account.
- `__ZONE__` is the SaaS zone NAME (a lower-case DNS name). The job reads the zone by `WFP_SAAS_ZONE_ID` and refuses a name that does not match. The zone must be one made for this: no Worker route, no proxied DNS record, no custom hostname, Cloudflare for SaaS on.

**Run.**

```
export BOX_OUTPUTS="out.tgz STOP.txt?" BOX_PUBLIC_KEYS="CLOUDFLARE_ACCOUNT_ID WFP_SAAS_ZONE_ID PSCALE_ORG" BOX_CREDS_FILE=<creds1 file>
python3 -I tools/box/box.py create np1209x-run1 tools/box/jobs/np1209-npx/job.sh --creds-late --creds2 --prep tools/box/jobs/np1209-npx/prep.sh --untrusted tools/box/jobs/np1209-npx/untrusted.sh
python3 -I tools/box/box.py release np1209x-run1 <creds1 file>     # after build-done
python3 -I tools/box/box.py release2 np1209x-run1 <creds2 file>    # only when `status` shows wants-creds2
python3 -I tools/box/box.py fetch np1209x-run1 <out dir>; python3 -I tools/box/box.py destroy np1209x-run1
```

`<creds1 file>` keys: `CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID WFP_SAAS_ZONE_ID PSCALE_ORG PS_CREATE_TOKEN_ID PS_CREATE_TOKEN`. The creds2 file keys are `PS_REMOVE_TOKEN_ID PS_REMOVE_TOKEN` (box.py fixes them).

**Steps, in order; the first failure stops the job FAILED:**

1. `prep.sh` installs ONLY Node 22 (NodeSource, as `start-here.md` names it) and the pscale `.deb` (v0.360.0, the sha256 is a constant of the file). No git, no terraform, no npm packages, no clone. A tool a step later finds missing is a finding in `findings.txt`, never a silent prep add.
2. `untrusted.sh` (as pfjob, no creds): in an empty folder, `npx --yes pagefeather@0.4.1 --version` and `--help`. Any version but `0.4.1` is refused.
3. `job.sh`: a NEW EMPTY folder (`/root/np1209-work`), asserted empty, with no checkout (no `.git`, no `deploy/provision/cli.mjs` outside the npx cache) under `/root /home/pfjob /opt /srv /tmp`. Then `resolve`: first the box must be clean (no `/root/.npm/_npx`, `node_modules`, `package.json` or `.npmrc`; no `npm_config_` variable; `npm config get registry` is `https://registry.npmjs.org/`; no global `pagefeather`), so what npx runs is what the registry answer describes. Then `npm view` must give version `0.4.1` and the pinned `dist.integrity`, `npx --version` must print `0.4.1`, and the one hidden lockfile npx wrote (`/root/.npm/_npx/*/node_modules/.package-lock.json`) must hold only `node_modules/pagefeather` with the pinned integrity (that file name and shape are read from npm's behaviour, not measured: the first real run shows it). This runs BEFORE the creds are sourced, so npm and npx run with no credential in their environment. After the sourcing, the create token is a shell variable only; `onboard`, `pscale`, the post-delete database read and the read-backs export it for themselves, so no other package process holds it.
4. The ACCOUNT PRE-CHECK (reads only, with the run token). A WfP namespace already in the account, a fallback origin already set on the zone, or a `100::` DNS record already on the zone means the shared pieces are not ours (another sprint's). The job then STOPS with exit 19 and `STOP.txt`, and runs NO setup and NO `teardown --yes`. A read that fails is a STOP too: absence is not proven. Counts only are written.
5. `pscale version`, `pscale org list`; `onboard planetscale --name np1209x --out onboard.env` (a Cloudflare-billed database; the file is checked as mode 600, and names this database and organization); the database is read back with `cloudflare_billed` true.
6. `setup --zone-name <zone>` (exit 0; `WFP_SAAS_FALLBACK=fallback.<zone>` is set by the job); `site add np1209x --kind a --hyperdrive <id>` (exit 0, so its post-install check is green; the admin password goes to a root-only file, never to a step log).
7. HTTP checks on `https://np1209x.<zone>/` with one User-Agent: home 200, `wp-login.php` 200, admin login 302, `/wp-admin/` 200 with Dashboard. The epoch seconds (UTC) of the add and of the checks go to `epochs.txt`.
8. `site remove np1209x --delete-data` (no remove token is on the box yet); then the Hyperdrive config is READ and must be named `np1209x` (anything else: nothing is deleted, the job fails), deleted by id, and must read 404; then `/root/need-creds2` (the remove token arrives only now, after the package's last write to the site; its key names are checked, exit 21 on a refusal); then, in a SUBSHELL that alone holds the remove token, the database is read, `pscale database delete np1209x --force` runs (the name is the constant `SITE`, the only assignment of `DELETE_DATABASE`, checked against `onboard.env`), and `pscale database show` must read exit 2 with "does not exist" or "not found". `creds2.env` is removed. Then the create token reads the database again and must get a not-found answer (the remove token cannot tell "gone" from "no access").
9. `teardown --zone-name <zone> --yes`: exit 0 and the line `teardown done: every piece was deleted and read back gone.` Exit 3 is a FAIL.
10. List read-backs with the run token: WfP namespaces, KV namespaces, Workers scripts, Hyperdrive configs, zone routes, `100::` DNS records, custom hostnames, R2 buckets; none of the run's names (or the shared pieces) may be left.

**Findings the job records on purpose (`findings.txt`).** No package command deletes the PlanetScale database or the Hyperdrive config that `onboard` made (`site remove` leaves both: `deploy/provision/provision.mjs:301-336` has no such step), so the job deletes them itself. `setup` and `teardown` need `WFP_SAAS_FALLBACK` in the environment (`deploy/provision/setup.mjs:86,309-311`, `--zone-name` alone is not enough). `site remove` needs `WFP_KV_ID` and `WFP_NAMESPACE` (`deploy/provision/cli.mjs:557`) while `site add` derives them (`preflight.mjs:106-112`); the job reads the KV id from the `setup done. WFP_KV_ID=` line.

**Redaction.** There is no clone on the box, so the run-3 `scan.py` and `redact.py` are not there. `job.sh` carries its own small `redact.py` (a heredoc): it masks every secret value (plain, URL-quoted, base64) in every staged file, scans with a planted-value control first, tars, extracts the tar and scans it again. A scan that cannot find its planted value ends the job with exit 20 and ships only `STOP.txt`.

### Cloudflare API token permissions for this run (the lead mints it; derived from the code, not guessed)

One token, scoped: each ACCOUNT permission to the one account, each ZONE permission to the one SaaS zone. Short expiry; delete it after `destroy`, with a read-back.

| Permission group | What calls it (file:line, at the head this job was written on) |
| --- | --- |
| Account: Workers Scripts Edit | dispatch namespace create, read and delete, the Worker list, script upload and delete, tags and `/subdomain`, active version bindings: `deploy/provision/setup.mjs:155-159,323-345,429-430,477,586-603`; the site Worker in the namespace: `deploy/provision/ops.mjs:79-90,210,505-511`; the setup permission names it: `setup.mjs:141-143` |
| Account: Workers KV Storage Edit | the site map namespace: `setup.mjs:129,434,482,591`; the site registry entry and the per-site object cache namespace: `deploy/provision/registry.mjs:13-44`, `ops.mjs:708-748` |
| Account: Workers R2 Storage Edit | the media bucket create, drain and delete: `ops.mjs:13,514-531`; the read-back lists buckets |
| Account: Hyperdrive Edit | create, read, list and delete the config: `deploy/onboard/hyperdrive.mjs:54,62,68,75`; read by `site add`: `deploy/provision/server-config.mjs:424`, `hyperdrive-gate.mjs:24` |
| Account: Hyperdrive PlanetScale Setup | `createDatabaseSignature`: `deploy/onboard/onboard.mjs` (`resolvePlanetscale`) and `deploy/onboard/preflight.mjs:137`; Hyperdrive Edit does not cover it (`docs/guide/onboarding.md`, line 84) |
| Account: Queues Edit | `site remove` lists and deletes the site's two email queues, and a failure there stops the remove: `ops.mjs:779-793`, `provision.mjs:313-314` |
| Account: Vectorize Edit | `site remove` deletes the search index. Without this permission the step answers 10000 and the remove ends PARTIAL with exit 3 (`provision.mjs:317,327-330`, `cli.mjs:598-602`), which the job counts as a FAIL |
| Zone: Zone Read | the zone read (id, name, account): `preflight.mjs:92`, `setup.mjs:146` |
| Zone: DNS Edit | the site's routing record and the fallback record, list and delete: `ops.mjs:395-401,554-565`, `setup.mjs:150-151,446-447,562-563`, `preflight.mjs:143` |
| Zone: Workers Routes Edit | the `*/*` route: `setup.mjs:149,459-460,548-549` |
| Zone: SSL and Certificates Edit | Cloudflare for SaaS: the custom hostname list and the zone fallback origin: `setup.mjs:147-148,452-453,553-559` |
| Zone: Zone WAF Edit | the two floor rulesets: `setup.mjs:152-154,367,570-578` |

Three limits of this token. (a) The account groups reach EVERY Worker, KV namespace, R2 bucket, Hyperdrive config, queue and index of the account, another sprint's included, because Cloudflare has no narrower scope: mint it right before `release`, with the shortest end date. (b) Account Settings Read is left out on purpose (the account-name read at `setup.mjs:146` is soft). (c) The job never sends the token on a curl command line (`-K` with a config line). `GET /accounts/{id}/tokens/verify` needs no permission (`deploy/onboard/preflight.mjs:125`). The job's read-backs use only list endpoints of the groups above. The package does not call the Cloudflare account-token endpoints for a kind a site (`mintScopedR2Token`, `ops.mjs:31`, is not on the add path).

**PlanetScale (the lead mints both on the laptop).**

- creds1, `PS_CREATE_TOKEN_ID` and `PS_CREATE_TOKEN`: the organization access `create_databases` ONLY (`onboard.mjs` `resolvePlanetscale` runs `pscale database create --cloudflare-billing` and `pscale password create`; measured enough, `docs/guide/onboarding.md`, step 3). `pscale org list` works with any service token. Never `delete_databases`.
- creds2, `PS_REMOVE_TOKEN_ID` and `PS_REMOVE_TOKEN` (the claim is: no access to any OTHER database; the create token can still delete its own, the limit the run-3 section states): DATABASE-LEVEL access on the one database `np1209x`: `read_database`, `read_branch` and `delete_database`. No organization `delete_databases` (it covers every database of the organization). Make it only when `status` shows `wants-creds2`, with `--ttl 3600` or less, and delete it after `destroy` with a read-back.
- Limit, stated: `delete_database` as the database-level access name, and `pscale database delete --force` with that access, are written from the run-3 notes and `docs/guide/onboarding.md`; the delete itself is the thing this run measures.

**Tests.** `tools/box/tests/np1209-test.py` (run by `box-test.py`, so by CI) runs the REAL `job.sh`, `prep.sh` and `untrusted.sh` text under bash on stub `npx`, `npm`, `pscale` and `curl`, with `/root` mapped to a temp dir and a local HTTP server for the site checks. It checks the step order, the pinned spec on every npx line, the empty folder and the no-checkout rule, the version and integrity pins, a failing step (exit 22, the later steps do not run, the results still ship), teardown exit 3 as a FAIL, the pre-check (each of the three signs, and an unreadable list) with no setup and no teardown, the `np1209` prefix, the creds key allowlist, the redaction (no planted secret in the shipped files), and that the remove token reaches only the delete subshell. A mutation phase (`MUT` in the file) breaks one guard per copy of `job.sh`; each must turn the suite red. Limit, stated: the stubs prove the shell logic and the order, not npm, npx, the Cloudflare API, PlanetScale or cloud-init. Not run yet.

**Limits of this job, stated.** `prep.sh` pipes the NodeSource setup script to bash as root with no pin, before the creds arrive (as the setup guide names it, and as the run-3 job does). The attestation URL is recorded, not verified. `out.tgz` holds the account's topology (every KV title, Worker name and Hyperdrive config name the read-backs list, and the database user name that onboard prints): no secret, but do not attach it to a public issue. The Cloudflare token is in the environment of every package step after the sourcing (they all need it) and of curl and `/root/need-creds2`; it is the pinned package and our own text. Not covered by a red test (listed by the review as clean-up proofs, not secret guards): the pre-ship scan, the tar-contents scan and the planted-value control in `finalize`.

## Limits

- The creds file is in R2 from `release` until the box reads it. That is up to 1 hour if the box is slow to boot, and the box polls every 15 s for at most 60 min. Run `release` only after `create`.
- The outputs stay in R2 until you remove them. Delete `box/<run>/` once you have fetched it.
- Which creds a box may hold is set in #1327: a per-run Cloudflare token the lead mints (short expiry, only the grants needed, deleted at teardown), and only a per-site MySQL user, never the server admin password.

## Tests

`python3 -I tools/box/tests/box-test.py` (CI job `ci`) runs with no network. It also runs the mutation phase: one-line removals of the gates above (the creds2 gates included), each in a copy of `tools/box`, each proved loaded (the edit occurred once, compiles, hash changed) and each must turn the suite red; an unmutated copy must stay green. It needs bash 4+ (the user-data uses `declare -A`). It checks that the SigV4 presigning reproduces AWS's published example, and that a secret in the job script (plain or base64) is refused. Against the fake S3 (`deploy/wfp/tests/fake-s3.py`), it checks that the handoff passes only on a 404 read-back and **fails when the object is left in place**. Against a fake Vultr API, it checks that `destroy` fails when a firewall is still listed.

## The conformance job on three tiers (#1680, TM-BL1203)

`tests/conformance/box-job.sh` makes its three sites (wp, wc, wc-api) on one tier, chosen by `SITE_KIND` at the top of the job script text: `b-dosql` (default; PF_TIER=WfP), `a` (WfP kind a, MySQL through Hyperdrive; PF_TIER=Hyperdrive) or `approach-a` (`deploy/deploy.sh VARIANT=a`, a standalone Worker; PF_TIER=Hyperdrive). `ARMS` (default `wp wc wc-api`) picks the arms. Kind a loads the sample store itself (through the `mysql` client; #1478 is fixed), unless `WP_STORE=preloaded`. Approach-a refuses `wp` unless `WP_STORE=preloaded`: the job wires no loader for it.

- **The job runs on a test account only (cf1209, pagefeather#2069).** It never reads `deploy/wfp/reference.env` (that file is the production account and stack). The account is `CLOUDFLARE_ACCOUNT_ID` in `creds.env`. The preflight refuses, before any API call (exit 19), the production account `fabcb25d...`, and any account that is not on the list `TEST_ACCOUNT_PREFIXES` (`32ce15b8`, the paid test account, and `b7fc7545`, the free one). One check (`acct_check`) serves the preflight and `stack_env`; `stack_env` runs right after `load_creds`, before the token verify, so no API call is made before the account is proven. A key that appears twice in `creds.env` refuses the job (names only), because the preflight reads the first line and the job the last. Adding a test account is an edit of that list in the job.
- **The WfP tiers (b-dosql, a) take their stack from job inputs**, set at the top of the job script text: `NAMESPACE`, `SITEMAP_TITLE`, `OUTBOUND_NAME` (no defaults; each must be a lower-case name of 3 to 40 characters and not `wp-wfp`, `wp-wfp-sites`, `wp-wfp-outbound` or `wp-dispatch`, the names np1209 deletes on the same account) and `STATE_BUCKET_NAME` (also approach-a; not `wp-on-cf-tfstate`). `deploy/wfp` reads them as `WFP_OUTBOUND`, `WFP_SITEMAP_TITLE` and `WFP_STATE_BUCKET` (deploy/wfp/lib.sh); `NAMESPACE` is its own input. The per-site names (`wp-<site>`, `site-<site>`, `wp-wfp-<site>-media`) carry the site name, which carries the tag, so they never meet production's. No SaaS zone and no custom domain: `WFP_ZONE_ID`, `WFP_SUBDOMAIN`, `WFP_SAAS_ZONE_ID`, `WFP_SAAS_FALLBACK` and `WFP_CUSTOM_DOMAIN` are unset (phase A, workers.dev), so `WFP_SAAS_*` need not exist.
- **The site map is refused by id, before any site is added** (exit 23). After the clone, the job reads `tfr shared output kv_namespace_id` (a read) and refuses an id that starts `6b50a17e` (the production site map), or one it cannot read (no shared pieces on this account). The lead brings the stack up first (below).
- **`SITE_TAG`** (default `bl1203`; `^[a-z]{2}[0-9]{4}[a-z]?$`; `pc1202` is refused) is the sprint tag. The default site names are `<tag>a`, `<tag>b`, `<tag>c`. Every site name and every MySQL database name must carry it.

**The lead's steps before a run on the test account** (one time per account, the same token and `WFP_STATE=r2` as the job):

```
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=<32ce15b8...>  AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...   # the R2 key pair for the state bucket
export NAMESPACE=cf1209-wfp WFP_OUTBOUND=cf1209-wfp-outbound WFP_SITEMAP_TITLE=cf1209-wfp-sites WFP_STATE_BUCKET=cf1209-tfstate WFP_STATE=r2
unset WFP_ZONE_ID WFP_SUBDOMAIN WFP_SAAS_ZONE_ID WFP_SAAS_FALLBACK WFP_CUSTOM_DOMAIN
# create the R2 bucket cf1209-tfstate (the state bucket must exist), then harden it: STATE_BUCKET=cf1209-tfstate deploy/wfp/state-bucket.sh harden
SITES=none deploy/wfp/up.sh        # the namespace, the site map, the outbound Worker, the purge budget; no site
```

Then `NAMESPACE`, `SITEMAP_TITLE`, `OUTBOUND_NAME` and `STATE_BUCKET_NAME` go into the job script with the same four values. `up.sh` and `down.sh` also act on `wp-dispatch` only in phase B; phase A never makes it.

- **The MySQL admin login never leaves the laptop, and no firewall rule admits a box.** The lead makes one PlanetScale database for each site (org `skyphusion-testing`, with `deploy/onboard`, names `<tag><x>` such as `cf1209a`) and a login for it, and drops them after the tier. A PlanetScale login name is generated, not `pfa_*`; the grants guard (below) is the wall, not the name. The job only reads them from `creds.env`: `MYSQL_HOST` (a `<region>.connect.psdb.cloud` direct host; any other host is refused), `PLACEMENT` (for example `aws:us-east-1`), optional `MYSQL_PORT`, and for each tag T in `WP`, `WC`, `WCAPI`: `MYSQL_DATABASE_T`, `MYSQL_USER_T`, `MYSQL_PASSWORD_T`. List the non-secret keys in `BOX_PUBLIC_KEYS`; leave every `MYSQL_PASSWORD_*` unlisted so `create` still checks it against the user-data.
- **The `creds.env` key names are an allowlist** (RV-1685 m5). b-dosql takes `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `BROWSER_RUN_TOKEN`; the MySQL tiers add `MYSQL_HOST`, `MYSQL_PORT`, `PLACEMENT`, an optional `HYPERDRIVE_SQL_MODE` and `MYSQL_DATABASE_`, `MYSQL_USER_`, `MYSQL_PASSWORD_` for `WP`, `WC`, `WCAPI`. Any other key, a line that is not `KEY=value`, or a MySQL key on b-dosql refuses the job. The refusal names the key, never a value.
- **A refused preflight ships its reason.** It runs before the clone, so finalize cannot redact anything yet: the job writes `/root/out/STOP.txt` itself (names only) and exits 19. The reason is no longer only in `job.raw`, which never ships.
- **A failed or refused MySQL site stops the tier and comes down at once** (RV-1685 m1, m4), not at finalize. The test is "the add did not exit 0", not an exit code: `deploy/wfp/site` answers 2 after it removed a refused site and 1 when that remove did not finish. If the remove at once fails, the site stays in the list and finalize retries it (STILL UP, exit 21).
- **The provider is named by the job.** On the MySQL tiers the job exports `HYPERDRIVE_PROVIDER=planetscale` into the site's deploy subshell (the host is always PlanetScale), so `provider_apply` derives the sql mode and turns the object-cache versions off. It no longer sets the Azure strict sql mode. `kind a` site add does not derive the provider from the host, which is why the job sets it.
- **Kind a loads the store itself** (`WP_STORE` unset): `load_sample` runs `tests/fixtures/load-sample-store.sh` with the wp login in the environment of that one subshell (the loader stages it into a mode-600 option file, `deploy/import/mysql-login.sh`). The box installs `mysql-client`. The `MYSQL_PASSWORD_WP` login needs rights to DROP and CREATE tables, so the lead makes it a short-lived PlanetScale `admin` role password (`pscale password create <db> main <name> --role admin --ttl 2h`); PlanetScale takes the connection from any address. `conditions.txt` says "loaded ... by the job through the mysql client, kind a, #1478". The wp arm still needs a store that passes the loader's checks (2609 products, 900 orders).
- **`WP_STORE=preloaded` (kind a and approach-a; refused on b-dosql)** runs the wp arm on a store the lead loaded into the wp database on the laptop, before the box. The job does not load that store. The site add finds it installed, so the admin password is still the dump's: after the add the job sets the site's own through `/_admin-password` (#1375) and reads the Store API product count back (2609). A failure of either is a job failure and the wp arm does not run. `conditions.txt` says "store preloaded by the lead into <database>". Unset (the default), the wp arm is refused on approach-a and loaded by the job on kind a.
- **Refused before any API call (exit 19):** an unknown tier, a bad or `pc1202` `SITE_TAG`, a site name that contains `pc1202` or lacks the tag, the production account or an unlisted one, a stack name that is unset, malformed or production's, a host that is not `*.connect.psdb.cloud`, a database that is not `<tag><x>`, a login that is not a plain 8 to 64 character name or equals the database name, a short password, a missing placement.
- **A password is in scope for its own deploy only.** `load_creds` loads every `creds.env` line except `MYSQL_PASSWORD_*`; `mysql_pw` reads one into the subshell that runs `site add` or `deploy.sh`. Finalize hands the passwords to the one `scan.py gather` process, which names them in `--need`: a run that holds none STOPs.
- **The grants guard runs on every MySQL site** (`GET /_sqlimport?grants=1`, `deploy/wfp/grants_check.py`, fail closed) after the add and before any seed write. A refusal stops the tier. Limit, stated: `deploy.sh` runs its own install before the job's guard (the guard cannot be placed inside it without a change to `deploy/`), so on approach A the install has already written to the site's own database when the guard answers. The lead's `SHOW GRANTS` read-back before `release` is the first wall.
- **A failed step fails the job** (exit 22, the box marks FAILED, redacted results still ship): a failed add, grants check, sample load, preseed, seed, prepare, run (an exit other than 0 or 1), summarize, a requested arm with no report, or a test total that is not the expected one (wp 22, wc 229, wc-api 214 on the Hyperdrive tiers and 244 on b-dosql). Playwright exit 1 (failing tests) is a result.
- **Finalize removes Cloudflare parts only**, by exact name: `site remove` for kind a and b-dosql, `deploy/destroy.sh` for approach A, then a presigned HEAD of the state object `env:/<site>/deploy/<site>/terraform.tfstate` in `wp-on-cf-tfstate` must read 404 (any other answer is "not shown gone", exit 21). After each approach A deploy the same probe must read 200, or the 404 later proves nothing. `resources.txt` (names only) is written before each create and ships in `/root/out`.
- **A run name is never reused.** `box.py create` reads the run's markers first and refuses (exit 3) when any is present or unreadable. `BOX_RUN_MUST_CONTAIN=bl1203` makes it refuse a run name without that tag (exit 2).
