# Live CLI matrix

`tests/live/cli_matrix.py` runs the published `pagefeather` CLI (`npx -y pagefeather@<version>`) against a real Cloudflare account. It records one row per case. It is for a conformance run by a person with a test account. CI never runs it against a live account; CI runs only the offline test, `tests/ci/cli_matrix_test.py`.

The driver is Python 3 standard library only. Run it with `python3 -I`.

## Run

```
python3 -I tests/live/cli_matrix.py run --cases tests/live/cases/<file>.json --out /path/run.jsonl --vantage LABEL
python3 -I tests/live/cli_matrix.py render --in /path/run.jsonl [/path/other.jsonl ...] --out /path/matrix.md
python3 -I tests/live/cli_matrix.py scan --in /path/matrix.md /path/run.jsonl /path/run.jsonl.logs --needles-from /path/cred.env ...
```

Options of `run`: `--only ID,ID` runs only those ids; `--version 0.7.1` picks the CLI release; `--record FILE` names rows of an earlier run (see Safety); `--npx-cmd`, `--pack-cmd` and `--cf-api` exist for the offline test only. `--cf-api` accepts the default or a loopback address, nothing else.

The driver exits 0 when every executed case passes, and 1 when one fails. It exits 2 when it refuses the cases file.

## Cases file

A JSON object with an `accounts` header (`{label: id}`), a `cases` list, and these header facts: `scratch_root` (an absolute directory that is not in a git work tree), `tarball_shasum` (sha256 of the `pagefeather` tarball, 64 lowercase hex), `source_sha` (40 lowercase hex, needed by a case with `--source`) and `cr_zone` (`{"zone": "<dns name>", "issue": <number>, "zone_id_sha256": "<sha256 of the zone id>"}`, needed by a Cloudflare for SaaS write on prod) and `wasmer_owner` (`[a-z0-9-]{1,39}`, needed by every Wasmer write). `tests/live/cases/example.json` has placeholders only. Keep a real cases file out of the repository if it holds an account id; the id is checked by hash, so it must not be in a public file.

Case fields: `id` (unique), `edge`, `plan` (a label), `family` (site, db, auth, preflight, edge, onboard, upstash), `verb`, `argv` (the first element is the word `pagefeather`; `${NAME}` expands from the run environment and earlier captures), `account` (a label of the header), `site`, `env_files`, `env_pass`, `cwd`, `expect_exit` (a number or a list), `json` (default true: the driver adds `--json`, and stdout must be one JSON object), `readback`, `not_run` (a reason; the case is recorded and not executed), `timeout_s` (default 900), `capture` (`{VAR: "result.dotted.path"}`), `writes` (a claim only; the driver reads argv).

`env_files` lists credential files: `KEY=VALUE` lines, or `{"path": "...", "env_name": "NAME", "label": "..."}` for a file with one bare token. The `label` is optional; the driver reads two: `planetscale-test` and `upstash-management`. `upstash_id` (a case field) names the Upstash or QStash resource a delete case removes. The values go to the child environment only. The child gets no other variable except PATH, HOME, TMPDIR, LANG and the names in `env_pass`.

## Envelope check

stdout must be one JSON object with exactly the keys `schema`, `ok`, `code`, `command`, `site`, `result`, `error`. `schema` is 1. `ok` is true exactly when the exit status is 0. `code` equals the exit status. When `ok` is true, `error` is null. When `ok` is false, `error` is an object with a string `kind` and a string `message`. Anything else sets `envelope_ok` to false.

## Output

Each row of the `.jsonl` file has the fields `id`, `edge`, `plan`, `family`, `verb`, `command`, `expect_exit`, `exit`, `exit_ok`, `envelope_ok`, `envelope_reason`, `error_kind`, `error_message`, `readback`, `readback_note`, `vantage`, `version`, `started_utc`, `duration_s`, `status`, and four extra fields: `site`, `not_run_reason`, `tarball` (the sha256 the run checked) and `kind` (read, add or delete, as the driver read the argv). Scrubbed stdout and stderr of each case go to `<out>.logs/<id>.out` and `<id>.err` (the directory is mode 700). No environment value is written anywhere. Every value from `env_files` and every `env_pass` value (except PATH, HOME, TMPDIR and LANG), and its base64, is replaced with `[REDACTED]`. A `${VAR}` that holds such a value is refused. Any run of 32 or more hex characters in a row, a log or a table is cut to its first 8. A needle is a needle whatever its length, so do not put a short common word in a credential file.

`render` draws one table from a closed set of fields: id, edge, plan, verb, command, numbers, true and false, the fixed status words, and the not-run reason. It never prints `error_message` or `readback_note`. It replaces U+2013 and U+2014 with `--`. It refuses (exit 2, no file) when any cell holds a run of 32 or more hex characters.

## Safety

The rule is deny by default. The driver never trusts what a case says about itself (`writes`, `verb`). It reads `argv` the way the CLI does (`classify` in the driver), from closed tables.

- Grammar. A command, verb or flag that no table lists refuses the whole file (exit 2). The tables cover the 0.7.1 commands: `site`, `worker`, `wfp`, `edge`, `db`, `onboard`, `preflight`, `auth cloudflare status`, `bunny-jobs`, and the run-directory edges `bunny`, `azion`, `fastedge`, `wasmer`. To test a command that is not in a table, add it to the table in a pull request. The shell flags (`--edge`, `--state`, and the rest) are read wherever they stand, also in the `--flag=value` form.
- Read-only. Only these are reads: `site list|status|check`, `site hostname <site> status --read-only`, `site jobs check`, `auth cloudflare status`, `preflight`, `edge teardown` without `--yes`, `db` or `onboard` with `--dry-run` (onboard also `--check`), and any argv with `--preflight` or `--help`. A destructive flag (`--yes`, `--delete-data`, `--keep-data`, `--discard-*`) on a read is refused.
- Adds. `site add`, `site restore`, `<edge> add|setup`, `edge setup`, `db create|attach` and `onboard` are adds. Every other write is delete-class (remove, update, rollback, backup, hostname add, jobs start or stop, `edge teardown --yes`, `bunny-jobs start|stop`).
- Account check (N1). The header lists the account ids. The driver holds only SHA-256 hashes of the allowed ids (teststrummer, testmackaye, prod) and of denied ids (test2, the two conformance accounts). It refuses the file when an id is denied or not allowed. A case needs an `account` when its command is a Cloudflare one (cloudflare, cloudflare-wfp, azion, `auth`, `onboard`, or any `--cloudflare-token-file`), or when it writes. A case with no account gets no `CLOUDFLARE_` variable; the driver refuses it when its environment holds one. Before the first case of each account group the driver calls `GET /accounts` with that group's token and refuses the group unless the answer is exactly the expected id. The driver sets `CLOUDFLARE_ACCOUNT_ID` from the header. `--profile` is refused. `--cloudflare-token-file` is allowed only with a path that is one of the case `env_files`.
- Writes (N2). A write needs a `site` that matches `ls1220-[a-z0-9]{1,16}` (a full match). The site the CLI reads (the parsed positional, or the base name of the run directory, `--state` or ledger), `--confirm` and `--name` must each equal it. A write takes no `${VAR}` in those places.
- Deletes. A delete-class write runs only on a site that an earlier case of the same run added (an add is counted from the moment its `started` row is written), or that a `--record` file lists. `--record` takes only rows with `kind: add` and a status of `started`, `pass` or `fail`, so the leftovers of a failed add can be removed. One function, `execute_delete`, runs every delete-class write, and it checks the account and the checked group itself. A read-back must be read-only.
- Prod (N3, N4). Prod is the account whose id hashes to the frozen prod hash; the label in the header does not matter. On prod the driver refuses `edge setup`, `<edge> setup` and `edge teardown --yes`; only `--preflight`, a dry run (`edge teardown` without `--yes`) or `--help` runs. A Cloudflare for SaaS (`cloudflare-wfp`) write on prod needs `cr_zone` in the header. The 0.7.1 `site` verbs take the zone from the environment variable `WFP_SAAS_ZONE_ID` and have no `--zone-name` flag (the driver refuses it). So just before the child starts, the driver hashes that variable of the case environment and refuses unless it equals `zone_id_sha256`.
- Bunny and Azure (N5). A Bunny add needs `--kind sqlite` (or `--db sqlite`), or a `--mysql-config` (or `--db mysql --attach`) path that is an `env_files` entry with the label `planetscale-test`. A flag that starts with `--azure` is refused.
- Source and tarball (N6). A case with `--source <dir>` needs `source_sha` in the header. Just before the child starts, the driver checks that `<dir>` is the top level of a git checkout, that `git status --porcelain` is empty and that `git rev-parse HEAD` equals `source_sha`. Before the first case, the driver runs `npm pack pagefeather@<version> --ignore-scripts` into a new directory, hashes the tarball with sha256 and refuses the run unless it equals `tarball_shasum`. A run that has no case to execute needs neither. The row records the hash.
- Paths (N8). The case `cwd`, and the values of `--state`, `--out`, `--token-file`, `--admin-file`, `--retry-file`, `--report`, `--ledger` and the run directory of a run-dir edge, must be absolute, hold no variable, and resolve with realpath (symlinks followed) under `scratch_root`. This is checked when the file is read and again just before the child starts. A case with no `cwd` runs in `scratch_root`.
- Upstash and QStash (N10). A case with an `env_files` entry labelled `upstash-management` runs only with `--vantage lead`; any other vantage refuses the file. A delete-class case with `--qstash-token-file` (that path must be an `env_files` entry), or with the family `upstash`, needs `upstash_id`. Just before the child starts, the driver reads `run.json` in the run directory and refuses unless that id is one of its string values.
- Wasmer (#3495). The add flags `--owner`, `--admin-email`, `--managed-mysql`, `--mysql-config` and `--mysql-ca` are in the table. `--owner` must equal `wasmer_owner` (and is allowed on no other edge). `wasmer remove` needs `--confirm` equal to exactly `<wasmer_owner>/<site>`, for `--keep-data` and `--delete-data`; every other edge keeps `--confirm` equal to the site. A Wasmer add needs `--managed-mysql`, or a `--mysql-config` that is an `env_files` entry labelled `planetscale-test`.
- Version (#3496). The tables read CLI 0.7.1 (`GRAMMAR_VERSION`); `run --version` with another value is refused, and `render` refuses rows of more than one version. `--preflight` makes a command a read only on `site`, `worker` and `wfp site` (cloudflare and cloudflare-wfp), on `edge` with `cloudflare-wfp`, and on `db create|attach planetscale|azure`; elsewhere it is refused. `--dry-run` is accepted only by `db` and `onboard`, and `--check` only by `onboard planetscale|azure`.
- Record (SM-19). Before the driver starts a write, it writes a row with status `started` and flushes it. The final row follows, with the same id. `--out` must be a new file for each run (the driver refuses an existing file and never truncates it), and so must `<out>.logs`. `render` and `--record` read the last row of each id.

## Before you push

Run the scan on the rendered doc, the run file, the logs and the diff of the pull request, with every credential file the run used:

```
git diff origin/main > /path/pr.diff
python3 -I tests/live/cli_matrix.py scan --in matrix.md /path/run.jsonl /path/run.jsonl.logs /path/pr.diff --needles-from /path/cred.env
```

It exits 1 when a staged value, or its base64, or a 32-hex string (the shape of an account id) is in a file. It prints the file and the needle number, never the value. A scan with no needle exits 2, because it proves nothing.

## Limits

The driver cannot see what the CLI does inside a case; it sees the exit status, the envelope and the read-back. A scrub finds only the values it was given and their base64 forms; a derived form (a hash, a slice) passes. The account check proves the token reaches one expected account at the start of a group, not at every later case.
