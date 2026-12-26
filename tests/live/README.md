# Live CLI matrix

`tests/live/cli_matrix.py` runs the published `pagefeather` CLI from a verified npm archive with `npx` against a real Cloudflare account. It records one row per case. It is for a conformance run by a person with a test account. CI never runs it against a live account; CI runs only the offline test, `tests/ci/cli_matrix_test.py`.

The driver is Python 3 standard library only. Run it with `python3 -I`.

## Run

```
python3 -I tests/live/cli_matrix.py run --cases tests/live/cases/<file>.json --out /path/run.jsonl --vantage LABEL
python3 -I tests/live/cli_matrix.py render --in /path/run.jsonl [/path/other.jsonl ...] --out /path/matrix.md
python3 -I tests/live/cli_matrix.py scan --in /path/matrix.md /path/run.jsonl /path/run.jsonl.logs --needles-from /path/cred.env ...
```

Options of `run`: `--only ID,ID` runs only those ids; `--version 0.8.0` checks the default release; `--record FILE` names rows of an earlier run (see Safety); `--npx-cmd`, `--pack-cmd` and `--cf-api` exist for the offline test only. `--cf-api` accepts the default or a loopback address, nothing else.

The driver exits 0 when every executed case passes, and 1 when one fails. It exits 2 when it refuses the cases file.

## Published release (#4723)

The default is `pagefeather@0.8.0`. Copy [the example](cases/example.json)
to private storage and replace the account, paths and disposable site name.
Use the same new site name in the confirmation and read-back. The example
creates and deletes a site. It requires separate authorization.

| Input | Pinned value |
| --- | --- |
| Release tag | `v0.8.0` |
| `source_sha` for cases with `--source` | `71214cd8cd38ab8c24c8dd063e4f852d181bf49a` |
| `tarball_shasum` for the registry archive | `5d7a09095fea49673a10c4d0ad19d30129c6c28dc9ccd057066638aaa9c5639c` |

The [published command inventory](../ci/pagefeather-release-verbs.json)
lists 14 top-level commands for 0.8.0. It adds `manage`. The inventory shows no
flag change in the other commands from 0.7.2. `manage` is in no table, so the
driver refuses it, its `--help` included. For Azion data removal, see the
confirmation rule below (#3854). Azure auth is outside the matrix. Keep
refusing it and unlisted flags.

Two changes of 0.8.0 matter to a run:

- With `--json`, a real `site add` or `worker add` on cloudflare also answers
  `made`, a list of the steps that can have left something. The driver accepts
  that key on those adds only.
- `site list` on cloudflare also writes a missing local site record. It writes
  nothing to the account, so the driver still treats it as a read.

For a verified Cloudflare environment token, `auth cloudflare status`
expects exit 0. For a standalone Cloudflare SQLite site,
`site remove <site> --keep-data` expects exit 2. Check that status still
succeeds before deliberate deletion. Do not apply this expectation to MySQL.
Keep the [0.7.1 results](../../docs/results/runs/3469-ls1220-cli-matrix.md)
unchanged. Render older rows separately. Ownership records for a new run
must match the selected version and archive digest.

### Private build inputs (#4158)

All delete-class commands with `--source` use a private clone (#4169).
The `wfp site` spelling follows the same preparation steps as `site`.

Keep the checkout passed to `--source` clean, including ignored files. For
published 0.8.0 cases that add or update a Bunny or Azion site, or run
Azion setup, build or restore, the driver verifies the source and its
temporary clone. Updates still require the recorded site and pass all
delete-class checks before preparation. The driver runs `npm ci` with
lifecycle scripts disabled in the clone's `runtime` directory.
Azion add needs its own install to bundle the operations Worker, even after
a successful setup. For Bunny the driver also runs `bash prepare.sh` to
fetch and verify the pinned engine and copies the generated loader to
`vendor/php_8_3.mjs`.

These steps use separate private tool directories and receive no provider
variables. They require network access to npm and the pinned engine assets.
A failed step refuses the case before the CLI starts. The clone and its
temporary directories are removed on exit. Supply the matching fixture
archives and public assets separately.

## Replay a reviewed pull request build (#3755)

For the historical 0.7.1 failure replay only, omit `--version` or specify `--version 0.7.1`. Add
`--candidate-tarball /absolute/path/pagefeather-0.7.1.tgz` to `run`. Set these two
fields in the cases header. The driver checks both against constants, even for a
case without `--source`.

- `source_sha` must be `7b7e4b73da2bf0ee9a62a31fa2ab8117cb85091d`.
- `tarball_shasum` must be `6f73b835132499636682bd5a1db1c3a5b9740d2061e69753cdc7dcac4dbb6eb9`.

When changing either pin, run the recipe below and include the source revision,
tool versions and checksum output in the PR. Reviewers should reproduce the
archive and check its digest. The offline driver test checks only that the
pins in this guide agree with the code.

The pin is the reviewed head of #3802. A squash merge gives the change a
different commit on main. The recipe fetches the pull request from the
Pagefeather repository (assumed to be `origin`) and uses the exact pinned
commit. It tests CLI removal with the 0.7.1 runtime.
It cannot qualify installer changes in #3801. For the earlier attempts in
#3756, use the driver and pins at `2c3f9028`.

To reproduce the input, run these commands from the repository root with
Node 26.15.1 and npm 11.21.3. Set `out` to a new private directory outside
the repository. The runtime, engine and WfP trees match v0.7.1. The only packaging
change to the candidate is the bundle pin from the verified public package.
It selects the existing release assets. Do not use this procedure for a
different runtime.

```sh
(
  set -eu
  umask 022
  rev=7b7e4b73da2bf0ee9a62a31fa2ab8117cb85091d
  git fetch origin refs/pull/3802/head
  git diff --exit-code bc3a6543d63ba6938811b329fe396f2a2f05e614 "$rev" -- runtime engine deploy/wfp
  mkdir "$out/src" "$out/published"
  git archive "$rev" -o "$out/source.tar"
  tar -xf "$out/source.tar" -C "$out/src"
  cd "$out/published"
  npm pack --ignore-scripts pagefeather@0.7.1
  echo '0140f727b340a12a1d75c04660b4a563a145e73a5d8bd47445fab7b253289678  pagefeather-0.7.1.tgz' | shasum -a 256 -c -
  tar -xOf pagefeather-0.7.1.tgz package/deploy/provision/bundle-pin.json > ../src/deploy/provision/bundle-pin.json
  cd ../src
  npm pack --offline --ignore-scripts
  echo '6f73b835132499636682bd5a1db1c3a5b9740d2061e69753cdc7dcac4dbb6eb9  pagefeather-0.7.1.tgz' | shasum -a 256 -c -
)
```

The driver hashes the archive before unpacking the same bytes into a private
directory. It invokes the packaged CLI with Node. It refuses test overrides,
mixed records and mixed reports. JSON rows carry `candidate_sha` and `tarball`
separately from `driver_sha`. The report title shows 12 characters of each
candidate pin. Keep a unique ID for every attempt. Keep input files private.
This mode grants no permission to write. All account, ownership, change
request, read-back and cleanup rules still apply.

## Cases file

A JSON object with an `accounts` header (`{label: id}`), a `cases` list, and these header facts: `scratch_root` (required by any file that has a case to run; an absolute directory that is not in a git work tree), `tarball_shasum` (sha256 of the `pagefeather` tarball, 64 lowercase hex), `source_sha` (40 lowercase hex, needed by a case with `--source`) and `cr_zone` (`{"zone": "<dns name>", "issue": <number>, "zone_id_sha256": "<sha256 of the zone id>", "repo": "<skyphusion-labs/name, optional, default skyphusion-labs/pagefeather>"}`, needed by a Cloudflare for SaaS write on prod and by a prod `--domain`), `prod_env_sha256` (`{NAME: sha256 of the value}`, extra environment names that a prod WfP write may carry), `planetscale_org_sha256` (sha256 of `PSCALE_ORG`) and `wasmer_owner` (`[a-z0-9-]{1,39}`, needed by every Wasmer write). `tests/live/cases/example.json` has placeholders only. Keep a real cases file out of the repository if it holds an account id; the id is checked by hash, so it must not be in a public file.

Case fields: `id` (unique), `edge`, `plan` (a label), `family` (site, db, auth, preflight, edge, onboard, upstash), `verb`, `argv` (the first element is the word `pagefeather`; `${NAME}` expands from the run environment and earlier captures), `account` (a label of the header), `site`, `env_files`, `env_pass`, `cwd`, `expect_exit` (a number or a list), `json` (default true: the driver adds `--json`, and stdout must be one JSON object), `readback`, `not_run` (a reason; the case is recorded and not executed), `timeout_s` (default 900), `capture` (`{VAR: "result.dotted.path"}`), `writes` (a claim only; the driver reads argv).

`env_files` lists credential files: `KEY=VALUE` lines, or `{"path": "...", "env_name": "NAME", "label": "..."}` for a file with one bare token. The `label` is optional; the driver reads two: `planetscale-test` and `upstash-management`. `upstash_id` (a case field) names the Upstash or QStash resource a delete case removes. The values go to the child environment only. The child gets PATH, LANG and the names in `env_pass` and `env_files`. The driver sets HOME, TMPDIR, XDG_CACHE_HOME and npm_config_cache to private directories under `scratch_root`. npm needs a home directory for its configuration and cache. The separate gh check keeps the operator HOME to read its stored login. `scratch_root` must exclude group and other access. The run output must be outside a git work tree. `--from` is a read input. For Wasmer, the driver also requires it under `scratch_root`.

## Account labels

Each header label must match the frozen hash for that label. Rows record the label in `account` and never the account id. Production checks use the hash of the account id.

## Row provenance

The rendered table lists the names of command and API overrides recorded in each executed row. A row without the field shows `unknown`. A row with no overrides shows `none`. Override values are never printed.

## Envelope check

stdout must be one JSON object with exactly the keys `schema`, `ok`, `code`, `command`, `site`, `result`, `error` (a real add on cloudflare may also hold `made`, a list of strings). `schema` is 1. `ok` is true exactly when the exit status is 0. `code` equals the exit status. When `ok` is true, `error` is null. When `ok` is false, `error` is an object with a string `kind` and a string `message`. Anything else sets `envelope_ok` to false.

## Output

Each row records `driver_sha`, the first 12 hex characters of the driver checkout's HEAD at run start, or null if Git cannot identify it. Use a clean checkout for measurements. This field is separate from the CLI version and `source_sha`.

For each attempted read-back, the driver saves scrubbed stdout in `<out>.logs/<id>.readback.out` and stderr in `<out>.logs/<id>.readback.err`, including partial output on timeout. A refusal before launch leaves empty streams. The driver rejects overlapping log names before starting any case, ignoring case differences.

- `readback_exit` holds the child return code, including zero. It is null when there is no child result.
- `readback_error` holds a scrubbed driver error for a refusal, timeout or launch failure. A nonzero CLI exit alone leaves it null.
- `readback_note` keeps the first scrubbed stdout line, or the driver error if stdout is empty. Skipped read-backs produce no logs.

Each row of the `.jsonl` file has the fields `id`, `edge`, `plan`, `family`, `verb`, `command`, `expect_exit`, `exit`, `exit_ok`, `envelope_ok`, `envelope_reason`, `error_kind`, `error_message`, `readback`, `readback_note`, `vantage`, `version`, `started_utc`, `duration_s`, `status`, and four extra fields: `site`, `not_run_reason`, `tarball` (the sha256 the run checked) and `kind` (read, add or delete, as the driver read the argv). Scrubbed stdout and stderr of each case go to `<out>.logs/<id>.out` and `<id>.err` (the directory is mode 700). No environment value is written anywhere. Every value from `env_files` and every `env_pass` value (except PATH, HOME, TMPDIR, LANG and the explicitly safe `OBJECT_CACHE_L2=on|off` settings), and its base64, is replaced with `[REDACTED]`. Credential file values are always scrubbed regardless of length or name. A `${VAR}` that holds such a value is refused. Any run of 32 or more hex characters in a row, a log or a table is cut to its first 8. A needle is a needle whatever its length, so do not put a short common word in a credential file.

`render` draws one table from a closed set of fields: id, edge, plan, verb, command, numbers, true and false, the fixed status words, and the not-run reason. It never prints `error_message` or `readback_note`. It replaces U+2013 and U+2014 with `--`. It refuses (exit 2, no file) when any cell holds a run of 32 or more hex characters.

## Safety

The rule is deny by default. The driver never trusts what a case says about itself (`writes`, `verb`). It reads `argv` the way the CLI does (`classify` in the driver), from closed tables.

- Grammar. A command, verb or flag that no table lists refuses the whole file (exit 2). The tables cover the 0.8.0 commands: `site`, `worker`, `wfp`, `edge`, `db`, `onboard`, `preflight`, `auth cloudflare status`, `bunny-jobs`, and the run-directory edges `bunny`, `azion`, `fastedge`, `wasmer`. To test a command that is not in a table, add it to the table in a pull request. The shell flags (`--edge`, `--state`, and the rest) are read wherever they stand, also in the `--flag=value` form.
- Read-only. Only these are reads: `site list|status|check`, `site hostname <site> status --read-only`, `site jobs check`, `auth cloudflare status`, `preflight`, `edge teardown` without `--yes`, `db` or `onboard` with `--dry-run` (onboard also `--check`), and any argv with `--preflight` or `--help`. A destructive flag (`--yes`, `--delete-data`, `--keep-data`, `--discard-*`) on a read is refused.
- Adds. `site add`, `site restore`, `<edge> add|setup`, `edge setup`, `db create|attach` and `onboard` are adds. Every other write is delete-class (remove, update, rollback, backup, hostname add, jobs start or stop, `edge teardown --yes`, `bunny-jobs start|stop`).
- Account check (N1). The header lists the account ids. The driver holds only SHA-256 hashes of the allowed ids (teststrummer, testmackaye, prod) and of denied ids (test2, the two conformance accounts). It refuses the file when an id is denied or not allowed. A case needs an `account` when its command is a Cloudflare one (cloudflare, cloudflare-wfp, azion, `auth`, `onboard`, or any `--cloudflare-token-file`), or when it writes. A case with no account gets no `CLOUDFLARE_` variable; the driver refuses it when its environment holds one. Before the first case of each account group the driver calls `GET /accounts` with that group's token and refuses the group unless the answer is exactly the expected id. The driver sets `CLOUDFLARE_ACCOUNT_ID` from the header. `--profile` is refused. `--cloudflare-token-file` is allowed only with a path that is one of the case `env_files`.
- Writes (N2). A write needs a `site` that matches `ls1220-[a-z0-9]{1,16}` (a full match). The site the CLI reads (the parsed positional, or the base name of the run directory, `--state` or ledger), `--confirm` and `--name` must each equal it, except for provider confirmations described below for Azion, Bunny and Wasmer. A write takes no `${VAR}` in those places.
- Deletes. Azion data removal also needs a successful add as described below. A delete-class write runs only on a site that an earlier case of the same run added (an add is counted from the moment its `started` row is written), or that a `--record` file lists. `--record` takes only rows with `kind: add` and a status of `started`, `pass` or `fail`, so the leftovers of a failed add can be removed. One function, `execute_delete`, runs every delete-class write, and it checks the account and the checked group itself. A read-back must be read-only.
- Prod (N3, N4). Prod is the account whose id hashes to the frozen prod hash; the label in the header does not matter. On prod the driver refuses `edge setup`, `<edge> setup` and `edge teardown --yes`; only `--preflight`, a dry run (`edge teardown` without `--yes`) or `--help` runs. The 0.8.0 CLI reads the edge of a site from the site record, so a prod `site` write with no `--edge` is refused; `--edge cloudflare` must be written, and then the environment may hold no `WFP_*` name and no `WP_HOSTNAME`. A Cloudflare for SaaS (`cloudflare-wfp`) write on prod needs `cr_zone` in the header, and at the start of the run the driver reads the `cr_zone.issue` with `gh issue view` and refuses unless it is OPEN and has the label CR or CR in its title; the row records `cr_issue`. The 0.8.0 `site` verbs take the zone from `WFP_SAAS_ZONE_ID` and have no `--zone-name` flag (the driver refuses it), so just before the child starts the driver hashes that variable and refuses unless it equals `zone_id_sha256`. Only these names reach a prod WfP write: PATH, HOME, TMPDIR, LANG, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, WFP_SAAS_ZONE_ID, and the names in `prod_env_sha256` whose value hashes to the header value. `--domain` (and every `site hostname` write) on prod must be a subdomain of `cr_zone.zone`; `--cust-zone` on prod (any command) must be a literal whose sha256 is `cr_zone.zone_id_sha256` (M5); `cr_zone.repo` must be in `skyphusion-labs`; `--gh-cmd` replaces `gh` in tests; a row lists the test-only overrides that the run used (`overrides`: npx-cmd, pack-cmd, gh-cmd, cf-api).
- Azion data removal (#3854). Use an absolute run directory such as `/scratch/ls1220-az` under the scratch root. Give the same directory to `azion add` and `azion remove`, or use `--state` with the site commands. For `--delete-data`, use the name from `site.json`, for example `--confirm pf-azion-abc123`. The directory name `ls1220-az` cannot confirm removal. The driver checks the name format when it loads the cases. A successful add records a digest of the directory path and the exact SQLite spec in `azion_spec`. Before removal the driver checks the name, account and digest again. A missing, linked or changed file stops removal. An old record without this digest cannot authorize it.
- Azion (#3523). The `azion` verbs of 0.8.0 are in the table: setup, restore, build and add are adds; update, rollback, backup and remove are delete-class; status and check are reads. The Azion flags (`--azion-token-file`, `--wordpress-archive`, `--woocommerce-archive`, `--woocommerce-url`, `--site-url`, `--snapshot`, `--login-file`, `--bundle`, `--archive-dir`, `--backup-max-age-hours`) are accepted only with the azion edge. Credential files: both token files of an Azion case live under `<scratch_root>/creds` (realpath), and every other path flag under `scratch_root` (N8). `--azion-token-file` must be the `env_files` entry labelled `azion`: a bare token with an `env_name` that is not `CLOUDFLARE_API_TOKEN` (the driver reads no variable from the label). `--cloudflare-token-file` must be the bare-token `env_files` entry whose `env_name` is `CLOUDFLARE_API_TOKEN`, the token the account check verifies, and no other entry (a file with that name inside, or `env_pass`) may carry that name. The two token files must have different paths and values. The driver compares Azion entries with Cloudflare tokens from bare files, assignment files and `env_pass` before dispatch (#3582). Every Azion `env_files` entry must be readable when the cases file loads so the driver can compare credentials before starting any child. A missing entry rejects the whole file. Create it before the run, even if an earlier case could produce it. The Cloudflare entry serves the account check and `--cloudflare-token-file` only: the driver does not export `CLOUDFLARE_API_TOKEN` to an azion child (#3532). Azion calls the Cloudflare API for its gateway Worker, so every Azion case needs a Cloudflare `account`. An Azion run is SQLite only: `--db mysql`, `--attach`, `--hyperdrive`, `--create` and `--mysql-config` are refused (#3526). `--woocommerce-url` must be https on a host under `.workers.dev` or `.azionedge.net`, with no user, password or port. Both URL flags (`--site-url` too) refuse a backslash, whitespace, a control character, `?` and `#`, take a lower-case host of `[a-z0-9.-]`, and `--site-url` is https only (#3531).
- Bunny and Azure (N5). A Bunny add needs `--kind sqlite` (or `--db sqlite`), or a `--mysql-config` (or `--db mysql --attach`) path that is an `env_files` entry with the label `planetscale-test`. A flag that starts with `--azure` is refused.
- Bunny (#3584). Measured on the published `pagefeather@0.7.1`: `bunny <verb> <run-dir>` still routes (add, check, update, rollback, backup, remove; `bunny add` prints a note that it is now `site add <name> --edge bunny --state <dir>`), `site <verb> <name> --edge bunny --state <dir>` is the same installer, `bunny status` is a usage refusal, and `bunny-jobs <verb> --ledger <dir>/run.json` and `site jobs <verb> <name> --edge bunny --state <dir>` are the schedule tool (0.8.0 still runs both spellings). In the driver `update`, `rollback` and `backup` are delete-class (like azion), `check` is a read. The Bunny flags (`--assets`, `--public-assets`, `--bunny-key-file`, `--terraform-upstash`, `--qstash-region`, `--qstash-token-file`, `--hostname`, `--restore-bundle`, `--smtp-plugin-relay`, `--mail-allowed-to`, `--alert-url-file`, `--quiesce-script`, `--admin-user`, `--admin-app-password-file`, `--region`, `--cron`, `--max-age-seconds`, `--public`, `--woocommerce`, `--guest-cache`, `--prepare-only`, `--qstash-external-schedules`, `--verify-admin`) are accepted only with the bunny edge; `--snapshot` is a switch on bunny and a path on azion, and `--archive-dir` and `--backup-max-age-hours` are read by both. Every path flag resolves under `scratch_root` (N8); `--bunny-key-file`, `--qstash-token-file`, `--admin-app-password-file` and `--alert-url-file` must also resolve under `<scratch_root>/creds` and be an `env_files` entry (so the value is a scrub needle). `--hostname`, `--smtp-plugin-relay` and `--mail-allowed-to` are only syntax-checked: the driver does not know which host or mailbox is safe. A bunny write by `site` needs `--state` with a run directory named like the site; by `bunny-jobs` the ledger is `<run-dir>/run.json`.
- No Cloudflare account (#3584). A command whose parsed argv reaches an edge with no Cloudflare credential (`bunny`, `wasmer` or `fastedge`, as the command word or `--edge` of `site` and `edge`) and that takes no `--cloudflare-token-file` needs no `account`: no `GET /accounts` runs for it (N1), and the driver strips every `CLOUDFLARE_` variable from its child. Such a case with a `CLOUDFLARE_` variable in `env_files` or `env_pass` and no account is refused before the child. The claim in the case (`edge`, `family`, `writes`) never decides this; `cloudflare`, `cloudflare-wfp`, `azion`, `auth`, `onboard`, `db`, `wfp` and `worker` commands still need an account for any write and for any Cloudflare read.
- Account-free edges and Cloudflare words (#3599). On an account-free command (above) the driver also refuses `site hostname` and the flags `--hyperdrive`, `--cust-zone`, `--placement`, `--dcv-delegation`, `--domain`, `--mode` and `--zone-name`. Measured on the published 0.7.1: bunny answers `site hostname` with `bunny does not support site hostname` (exit 2) and every one of those flags with `Unknown option` (exit 2), and wasmer and fastedge have none of them, so the CLI refuses too; the driver no longer depends on that. The strip of the child environment and the refusals (a case with no account, a `env_files` or `env_pass` name, the delete spelling) match a Cloudflare name without case: any name that starts with `CLOUDFLARE` or `CF_` (a name that only contains `CF_`, such as `MY_CF_TOKEN`, is not matched).
- `--zone-name` (#3587). Accepted only by `preflight wfp setup|teardown` and `edge setup|teardown --edge cloudflare-wfp` (and the old `wfp setup|teardown`), the commands whose 0.8.0 grammar takes it; on prod it must equal `cr_zone.zone` of the header (the same pin as `--domain`), so a prod case needs a `cr_zone`. Every other command, the `site` verbs included (their zone comes from `WFP_SAAS_ZONE_ID`), still refuses it, and the pin is checked again just before the child starts.
- Bunny run names (#3584). The installer names a run `pf-edge-<16 hex>` (or the name an Upstash root fixes), not the `ls1220-*` directory name. `--confirm` of a bunny remove must be that name: at file time it must match `pf-edge-<16 hex>` (never the site name); just before the child starts it must equal the `name` in the run ledger (`run.json` of the run directory, under `scratch_root`). The optional header field `bunny_names` (a map of `ls1220-*` site to `pf-edge-<16 hex>`, names distinct) pins the name ahead of the add: `--confirm`, the `upstash_id` name (N10) and the ledger name of any later bunny write must equal it, so a Terraform root with a known name is checked, not trusted.
- Source and tarball (N6). The driver pins the source commit and tarball SHA-256 next to the grammar version. Header values must match those pins. A case with `--source <dir>` needs `source_sha`. Just before the child starts, the driver checks that `<dir>` is the top level of a git checkout, that `git status --porcelain --ignored --untracked-files=all` is empty and that `git rev-parse HEAD` equals `source_sha`. Before the first case, the driver runs `npm pack pagefeather@<version> --ignore-scripts` into a new directory, hashes the tarball with SHA-256 and refuses the run unless it equals the pinned `tarball_shasum`. A run that has no case to execute needs neither. The driver passes the same bytes to `npx --offline --yes --package=file:<archive> -- pagefeather` in a private environment. The row records the hash.
- Paths (N8). The case `cwd`, and the values of `--state`, `--out`, `--token-file`, `--admin-file`, `--retry-file`, `--report`, `--ledger` and the run directory of a run-dir edge, must be absolute, hold no variable, and resolve with realpath (symlinks followed) under `scratch_root`. This is checked when the file is read and again just before the child starts. A case with no `cwd` runs in `scratch_root`.
- Bunny ledger ownership (#3598). Use a fresh run directory. A pre-existing `run.json` requires a matching `bunny_names` entry or a prior final add row with the same `bunny_name` in `--record`. A symlink in the run path or ledger is refused. After the child exits the driver records only the validated run name, including for a failed add that left a ledger. Later writes, including `--keep-data`, must match that observed name. A started row or an old site-only record cannot prove ownership. Keep scratch and the record private. These checks cannot prevent a concurrent writer from changing files after validation.
- QStash, Upstash and PlanetScale (N10). A QStash write includes both start and stop through `bunny-jobs` with `--ledger <path>` or `site jobs` with `--state <dir>`, a command with `--qstash-token-file`, a case of the family `upstash`, or (checked just before the child starts) any delete-class command with `QSTASH_TOKEN` in its environment. It needs `upstash_id`, which must be `<name>-wp-cron` or `<name>-snapshot` where `<name>` is the `name` field (the CLI writes `pf-edge-<16 hex>`) of the ledger of the case itself: `--ledger` for `bunny-jobs`, else `run.json` of the run directory or `--state`. That path is under `scratch_root` (N8), and the site of the case must have been added by an add row of this run (or a `--record` row). The driver does not call Upstash and does not know which schedules exist. Names that hold `upstash` in any case (also `TF_VAR_upstash_*`) are management credentials, except `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, which a member may hold. A management name in an env file needs the label `upstash-management` (an unlabelled file refuses the run for every vantage), and the label means `--vantage lead`; in `env_pass` it needs `--vantage lead`. A bare token file under a free `env_name` cannot be found by a name rule: custody of the file is the control, and this check is a second net. `DELETE_DATABASE` and `PSCALE_ORG` (and any other `PSCALE_*` or `PLANETSCALE_*` name with DELETE, CONFIRM or ORG in it) in the environment of any case are refused unless `PSCALE_ORG` hashes to `planetscale_org_sha256` and `DELETE_DATABASE` equals the site being removed, and an add row of this run or its supplied record pairs that same site with the same `database` field: the `--name` of `db create planetscale` or `onboard planetscale`, or the site of `site add --create planetscale` (the 0.8.0 teardown reads `DELETE_DATABASE` and wants a database named like the site). Any other such name is refused. The site create path passes the site name as the onboarding `--name`. In `deploy/onboard/onboard.mjs`, `psDerive` uses that name for `PS_DB_NAME` when no explicit `PS_DB_NAME` is set, and validates it with `checkDbName` in `deploy/onboard/derive.mjs`. The matrix only authorizes the matching site name. It refuses `PS_DB_NAME` in any letter case in a case environment, including an empty value, because that override would change the name the driver records. A separate read-back does not inherit `DELETE_DATABASE`.
- Wasmer (#3495). The add flags `--owner`, `--admin-email`, `--managed-mysql`, `--mysql-config` and `--mysql-ca` are in the table. `--owner` must equal `wasmer_owner` (and is allowed on no other edge). `wasmer remove` needs `--confirm` equal to exactly `<wasmer_owner>/<site>`, for `--keep-data` and `--delete-data`; every other edge keeps `--confirm` equal to the site. A Wasmer add needs `--managed-mysql`, or a `--mysql-config` that is an `env_files` entry labelled `planetscale-test`.
- Wasmer verbs (#3606). Measured on the published 0.7.1: `wasmer update <run> <candidate-dir>`, `rollback`, `backup <run> --out <file> [--uploads-dir <dir> | --wasmer-volume]`, `restore <run> <bundle> [--uploads-out <dir>] [--from-origin <https url>]`, `resume [--stage-only]`, `restore-uploads <run> <dir> [--verify-only]` and `check [--diagnose]` are in the tables, and so are the site forms `site update <site> <candidate-dir>`, `site rollback`, `site backup --out`, `site restore --from <bundle>` and `site check --diagnose` (all with `--edge wasmer --state <dir>`). `resume` and `restore-uploads` exist only as `wasmer` verbs; `site resume` and `site restore-uploads` are refused, as the CLI refuses them. The verbs `update`, `rollback`, `backup`, `restore`, `resume`, `restore-uploads` and `remove` are delete-class: only an app that an earlier case of the run added (except the staged restore sequence below), and every path (the candidate, the bundle, `--from`, `--uploads-dir`, `--uploads-out`) under the scratch_root. The CLI takes no `--confirm` on any verb but `remove` (`Unknown option`, exit 2), so the driver refuses it there, and each of the new flags is refused on any other Wasmer verb and on any other edge. `--from-origin` is an https URL with a host, no credentials, no query. A Wasmer add is `--managed-mysql`, `--db mysql --create wasmer` or a labelled `--mysql-config`.
- Refusal probes (#3606). A case with `"refusal_probe": true` and `"expect_exit": 2` (the integer 2; `2.0`, `true` and a list do not count) may send what the CLI refuses at exit 2. Measured on 0.7.1: a Wasmer `remove` with no `--confirm` (also a bare one with no `--keep-data` or `--delete-data`) and `site add --edge wasmer --db sqlite` are refused at parse, before any token read or spawn. A wrong `--confirm` is different: the CLI reads the token, downloads the operator and starts the installer, which compares the value with the app of the run directory and refuses. So the wrong value is the fixed word `<wasmer_owner>/ls1220-wrong-confirm`, which is outside the site grammar (no run has an app of that name), and a probe `remove` takes `--keep-data` or no mode flag, never `--delete-data`, `--discard-database`, `--discard-uploads` or `--yes`. A probe `add` joins the set of added sites only when its exit is known and is not 2 (a probe add that exits 0 may have made an app). The delete guard stays: the site must be one that an earlier case of the run added. Without the marker each of these still refuses the file.
- Wasmer run directory (#3614). For every Wasmer write and check, the run directory (the third word of `wasmer <verb> <run>`, or `--state`), with symlinks resolved, must end in the site of the case; and a delete-class case or check must use the same resolved run directory as the add of that site in this run. Site-form commands require an explicit `--state`. Saved add rows retain the resolved directory for `--record`; older records without it cannot authorize Wasmer operations. `--from-origin` must be a DNS name: an IP literal, a number such as `2130706433` or `0x7f.0.0.1`, `localhost` and `*.localhost` are refused.
- Version (#3496). The tables read CLI 0.8.0 (`GRAMMAR_VERSION`); `run --version` with another value is refused, and `render` refuses rows of more than one version. `--preflight` makes a command a read only on `site`, `worker` and `wfp site` (cloudflare and cloudflare-wfp), on `edge` with `cloudflare-wfp`, and on `db create|attach planetscale|azure`; elsewhere it is refused. `--dry-run` is accepted only by `db` and `onboard`, and `--check` only by `onboard planetscale|azure`.
- Record (SM-19). Before the driver starts a write, it writes a row with status `started` and flushes it. The final row follows, with the same id. `--out` must be a new file for each run (the driver refuses an existing file and never truncates it), and so must `<out>.logs`. `render` and `--record` read the last row of each id.

## Scrub and scan

Credential files are always scrubbed, including short values. An `env_files` entry may set `"config": true` to expose only explicitly allowed settings. The current allowed pairs are `EDGE` with a supported edge name and `OBJECT_CACHE_L2` with `on` or `off`. Other values remain scrubbed.

A capture is public by default. Use `{"path": "result.field", "secret": true}` as its value to mark a secret capture. Secret captures must have at least eight characters. The driver suppresses both logs if it cannot read a requested secret.

Use `scan --in FILE_OR_DIR --cases CASES` to include every credential file named by the cases. You can also use `--needles-from FILE...`. The scan prints a count per file and exits 2 if any file yields no needles. URL passwords and hosts and common JSON and URL encodings are included in the scrub and scan.

## Before you push

Run the scan on the rendered doc, the run file, the logs and the diff of the pull request, with every credential file the run used:

```
git diff origin/main > /path/pr.diff
python3 -I tests/live/cli_matrix.py scan --in matrix.md /path/run.jsonl /path/run.jsonl.logs /path/pr.diff --needles-from /path/cred.env
```

It exits 1 when a staged value, or its base64, or a 32-hex string (the shape of an account id) is in a file. It prints the file and the needle number, never the value. A scan with no needle exits 2, because it proves nothing.

## Request trace of one run

`request-trace.mjs` is a preload for a live run that must show what each answer of a new site looked like (#4524). Set `PF_TRACE_HOST` to the host of the test site and `PF_TRACE_FILE` to a new file, and load it with `NODE_OPTIONS="--import <absolute path of request-trace.mjs>"`. It writes one JSON line for each `fetch` request to that host: time, method, path without the query, status, duration, body length, the `rest_no_route` answer, the names of the mark headers, the REST link and the `cf-ray` location. It writes no request header, body, cookie or token. If a setting is missing, or the host could match no request (upper case, a scheme, a path, a default port, an end dot, a wildcard, a comma or quote marks), the run stops. Each process writes a `ready` row at start and an `end` row on exit, with its count of requests and of rows that were not written. After the run, `node request-trace-check.mjs <file>` must exit 0. The run is a failed measurement if the file has no request row, a `ready` row has no `end` row (a killed process, or a write that keeps failing), a row was lost, or a process made more requests than it has rows. A followed redirect gives a row with no answer fields. A row that cannot be written is named on stderr and the request goes on. The path is written as it is, so a secret in a path would be written. It sees `fetch` only, not requests that a child program makes by other means. `request-trace.test.mjs` is its local proof and runs in CI.

## Limits

The driver cannot see what the CLI does inside a case; it sees the exit status, the envelope and the read-back. A scrub finds only the values it was given and their base64 forms; a derived form (a hash, a slice) passes. The account check proves the token reaches one expected account at the start of a group, not at every later case.

Wasmer `add --prepare-only` prepares a candidate under the named run directory. It does not authorize deletion of an app or database. The directory must resolve under `scratch_root` and end in the case site name. The flag is accepted for Wasmer add and retains its existing Bunny support.

For a fresh restore target (#3718), start with a directory that does not exist. After a successful Wasmer prepare-only add creates it, the same matrix run can issue `wasmer resume <dir> --stage-only`, restore the backup, then `wasmer resume <dir>` in that order. Each write can run once and must succeed before the next. Do not attach a Wasmer `check` read-back to these writes. The driver refuses the read-back after dispatch, fails the case and stops the sequence. Run a separate site check after the final resume. The driver checks the site, resolved directory, device and inode. These steps grant no cleanup authority and cannot be replayed from a record. The final resume creates a live app. Plan removal outside the matrix before staging. Verify the run directory and owner/app, then use `pagefeather wasmer remove <run-dir> --confirm <owner/app>` with `--keep-data` for external MySQL or `--delete-data` for managed MySQL after export. For persistent uploads, export the volume before adding `--discard-uploads`.

## File handling

Run files and their new private log directories are disposable evidence. The driver refuses existing log files and linked or publicly accessible log directories. Use a new output name for each run. In a Git work tree, `render --out` may write only the Markdown report intended for commit. The run file and logs do not belong in the work tree. `scan` reads its input files and never writes a report.

Each source case runs in a fresh temporary clone under scratch. The original checkout and the clone must match the pinned revision and have no tracked, untracked or ignored changes before execution. Case build files are discarded with the clone.

A Cloudflare or Cloudflare WfP site remove refusal probe may use the fixed invalid confirmation
`ls1220-wrong-confirm` with `--delete-data`, an explicit `refusal_probe` and
integer `expect_exit: 2`. The site must have an earlier add in this run or its
record. The driver requires JSON, reads back the same site, and stops the run
if the exit or read-back is unexpected. Other confirmation values retain the
normal exact-site check. The Cloudflare site restore spelling
`--site-token-out` takes a path under `scratch_root`.
