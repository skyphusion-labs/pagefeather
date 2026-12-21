# Design: one command grammar for `npx pagefeather`

Status: ruled (Conrad, 2026-12-19). All five decisions in section 6 are settled as written. Measured at `origin/main` `41be9d7c` (package `0.5.0`). Design issue [#3152](https://github.com/skyphusion-labs/pagefeather/issues/3152). Fits under epic #2885 and the
lifecycle matrix #2889. It does not replace #2890 (auth and preflight) or #2923 (retire the bare WfP commands); it gives
both a single place to land.

## 1. The problem

Each edge was added as its own top-level command with its own parser, its own words for the same operation, and its own
way to name a site. Today that is 12 top-level entries (`bin/shell.mjs` `SUBCOMMANDS`): `auth`, `azion`, `wfp`, `bunny`,
`fastedge`, `bunny-jobs`, `onboard`, `wasmer`, `preflight`, `worker`, plus the bare `site`, `setup` and `teardown`
aliases. Every new edge adds one more dialect. The risk is not only confusion: the same intent ("remove the site, keep the
data") is spelled differently on each edge, so a flag that is safe on one edge means something else, or nothing, on the
next.

## 2. What main does today

### 2.1 The surface

| Command | Site is named by | Database choice | Credential source | Parser | Needs a checkout |
| --- | --- | --- | --- | --- | --- |
| `worker` (Cloudflare standalone) | `<name>`, a tagged Worker on the account | `--kind wp\|a`, then `--hyperdrive <id> --placement` or `--planetscale` | `CLOUDFLARE_API_TOKEN` env, or `worker --profile` | hand-written, accepts `--x=y` | no |
| `wfp site` (Cloudflare WfP) | `<name>`, a site-map entry | `--kind wp\|a`, `--hyperdrive`, `--provider`, `--hyperdrive-sql-mode` | env | hand-written, no `--x=y` | no |
| `wfp setup\|teardown` | `--zone-name` | none | env | hand-written | no |
| `onboard <provider>` | `--name <config-name>` | the provider is the command | env | hand-written | vultr only |
| `bunny` | `<run-dir>` | `--kind mysql\|sqlite`, `--mysql-config --mysql-ca` | `--bunny-key-file`, `--qstash-token-file` | `node:util parseArgs` | yes (`research/bunny-edge/deploy-example.py`) |
| `bunny-jobs` | `--ledger FILE` | none | env | `node:util parseArgs` | no |
| `azion` | `<run-dir>` | SQLite default, `--mysql-config` at `setup` | `--azion-token-file`, `--cloudflare-token-file` | `node:util parseArgs` | yes (`research/azion-edge/staging.py`) |
| `fastedge` | `<run-dir>` | `--kind sqlite\|mysql`, `--bridge-config` | `--gcore-token-file` | `node:util parseArgs` | yes (`research/wasi-edge/site-deploy.py`) |
| `wasmer` | `<run-dir>`, plus `--owner --name` at add | `--managed-mysql` or `--mysql-config --mysql-ca` | `WASMER_TOKEN` env | `node:util parseArgs` | no (fetches a release asset) |
| `preflight` | wraps `worker` and `wfp` argv | n/a | env | prefix router | no |
| `auth` | `--profile` | n/a | Wrangler session | hand-written | no |

### 2.2 The same operation, spelled six ways

**Remove, and what happens to the data.** This is the one most likely to cause harm.

| Edge | Keep data | Delete data | With no flag |
| --- | --- | --- | --- |
| `worker` | (implied for `--kind a`) | `--delete-data` (required for `--kind wp`) | `--kind a`: removes, keeps MySQL |
| `wfp site` | `--keep-database`, `--no-entry` | `--delete-data` | removes |
| `bunny` | `--keep-data` | `--delete-data` | refused (exactly one) |
| `azion` | `--keep-data` (required) | not offered | refused |
| `fastedge` | always kept | not offered | removes, keeps data |
| `wasmer` | `--keep-data` | `--discard-database`, `--discard-uploads`, plus `--confirm owner/app` | refused |

**Database selection:** `--kind wp|a` (Cloudflare), `--kind mysql|sqlite` (Bunny, FastEdge), a default with an opt-in
file (Azion), `--managed-mysql` (Wasmer), `--planetscale` (worker only), and a separate `onboard` step. The word `kind`
means two different things depending on the edge.

**Backup and restore:** `worker backup --out <dir> --writes-paused`; `bunny backup (--out <file> | --archive-dir)`;
`azion backup (--out | --archive-dir)`; `wasmer backup --out <file>`; FastEdge has none. Restore is
`worker restore <new> --from`, `azion restore <new-run-dir> --snapshot --login-file`, `wasmer restore <run-dir> <bundle>`,
and on Bunny an `add --restore-bundle`.

**Rollback:** `worker rollback --version <id> --keep-data`; the others take only the run dir.

**Interrupted install:** `worker add ... --resume`, `bunny add --prepare-only | --resume`, `wasmer add --prepare-only`
then `wasmer resume`.

### 2.3 Drift already on main

1. **Three provider lists that disagree.** `bin/shell.mjs` `ONBOARD_PROVIDERS` is `azure external planetscale`.
   `deploy/onboard/onboard.mjs` `PROVIDERS` is `aws azure external gcp planetscale vultr`. `provider-caps.mjs`
   `PROVIDER_CAPS` has the same six. So `onboard aws` and `onboard gcp` are refused at the shell even
   though `onboard.mjs` implements them. This needs checking on its own: either the gate is stale, or the refusal is on
   purpose and has no comment.
2. **Two flag syntaxes.** `wfp site` does not accept `--flag=value`; `worker` and the four edge commands do.
3. **`preflight` covers Cloudflare only.** It routes `worker` and `wfp` argv and nothing else.
4. **`bunny-jobs` is a top-level sibling of `bunny`**, not a verb under it.
5. **Help is hand-written per command.** No test checks the 11 docs files that show `npx pagefeather` lines against the
   parser.

## 3. Design

### 3.1 Principle

The command names the operation. The edge and the database are options of the site. One parser reads every command, one
vocabulary covers every edge, and one capability table decides what is allowed before anything writes.

### 3.2 Grammar

```
pagefeather site add <site> [--edge <edge>] [--db sqlite | --db mysql (--attach <ref> | --create <provider>)] [edge options]
pagefeather site list    [--edge <edge>]
pagefeather site status  <site>
pagefeather site check   <site>
pagefeather site update  <site> [edge options]
pagefeather site rollback <site> [--version <id>]
pagefeather site backup  <site> --out <new path>
pagefeather site restore <new site> --from <path>
pagefeather site remove  <site> (--keep-data | --delete-data) [--confirm <site>]
pagefeather site jobs    <start|check|stop> <site>
pagefeather site hostname <site> <add|status> ...

pagefeather db create <provider> --name <n>      (today's onboard, when it makes a database)
pagefeather db attach <provider> --name <n>      (today's onboard, when it points Hyperdrive at your MySQL)

pagefeather edge setup    --edge <edge> ...      (wfp setup, azion setup, fastedge setup)
pagefeather edge teardown --edge <edge> ...

pagefeather auth <provider> <login|status> [--profile <name>]   (cloudflare ships first; other providers: #3202)

--preflight on any write command: run the read-only checks and stop (replaces the `preflight` prefix).
--json on any command: machine output on stdout.
```

**Edges:** `cloudflare` (standalone Worker), `cloudflare-wfp`, `bunny`, `azion`, `fastedge`, `wasmer`. The default is
`cloudflare`, so the headline in `helpText` stays one line: `site add my-blog`.

**Database:** the default is `sqlite`, as `worker add <name>` is today. MySQL has no default (#2301 stands): it needs
`--attach` (a Hyperdrive id on Cloudflare and Azion, a `--mysql-config` file with `--mysql-ca` on Bunny, Wasmer and
FastEdge) or `--create <provider>` (PlanetScale, Azure, Wasmer managed). That keeps the create-versus-attach split
#2889 asks for, and it retires `--kind`, `--planetscale` and `--managed-mysql`.

**Remove:** every edge requires exactly one of `--keep-data` or `--delete-data`. An edge that cannot delete its data
refuses `--delete-data` with a plain message, rather than having no flag at all. `--delete-data` on any edge also needs
`--confirm <site>` (Wasmer's rule, made general). This is the one place the design makes the CLI stricter.
The `site remove` command refuses with exit 2 before loading an edge when both data flags are absent.

**Auth:** `<provider>` names whoever holds the credential, an edge or a database provider (`cloudflare`, `azure`, `aws`,
`gcp`, `planetscale`, `bunny`, `azion`, `gcore`, `wasmer`). #3157 ships `auth cloudflare`; the others follow one per PR
(#3202). `auth login` and `auth status` stay as aliases of `auth cloudflare` for one MINOR.

### 3.3 Naming a site

A site is named by `<site>`, never by a path. Each site gets a local record that `site add` writes:

```
./.pagefeather/sites/<site>.json   (or --state <dir>; mode 600 directory)
{ "edge": "bunny", "db": { "engine": "mysql", "mode": "attach" }, "runDir": "...", "credentials": { "bunny": "file:/..." } }
```

- For the run-dir edges (Bunny, Azion, FastEdge, Wasmer) the record points at the run dir, so the existing installers
  keep their layout. `--state` replaces the positional `<run-dir>`.
- For Cloudflare the account stays the source of truth (the `pagefeather-standalone` tag, the WfP site map). The record
  is a cache that `site list` can rebuild from the account. A missing record never blocks a Cloudflare command.
- The record holds references to credentials, never values (the rule in #2890).

After `add`, no other verb needs `--edge`: it is read from the record.

### 3.4 Credentials

One rule for every edge: a credential named `X` is read from the environment variable, or from `--x-file <path>` (mode
600), or from an `auth` profile. Today's flags map straight across: `--bunny-key-file`, `--gcore-token-file`,
`--azion-token-file`, `--cloudflare-token-file`, `--qstash-token-file`, and `WASMER_TOKEN`, `CLOUDFLARE_API_TOKEN`. The
argv secret guard in `bin/shell.mjs` stays first, unchanged.

### 3.5 Inside: an edge adapter contract

Each edge becomes one module that exports data, not a `main`:

```js
export default {
  edge: 'bunny',
  tier: 'preview',                 // stable | preview | research; shown in help and refused in CI without --allow-preview
  needsCheckout: true,             // the shell asks for --source and checks the installer exists, once, for every edge
  credentials: ['bunny', 'qstash'],
  db: { sqlite: { create: true }, mysql: { attach: ['config'], create: [] } },
  verbs: {
    add:    { options: { assets: { type: 'string', required: true }, ... }, run },
    remove: { options: {}, deletes: true, run },
    ...
  },
};
```

- The shell owns the common flags (`--edge`, `--db`, `--attach`, `--create`, `--state`, `--source`, `--keep-data`,
  `--delete-data`, `--confirm`, `--out`, `--from`, `--version`, `--resume`, `--prepare-only`, `--preflight`, `--json`)
  and parses them once with `node:util parseArgs`, which four of the six edges already use.
- Each adapter declares only its own flags. A flag no adapter for the chosen edge declares is refused before any network
  call.
- `run` gets a normal site description (`{ site, edge, db, state, credentials, options }`), not argv. The existing
  `deploy/provision/standalone.mjs`, `cli.mjs`, `setup.mjs`, `onboard.mjs` and the four `deploy/<edge>/cli.mjs` spawn
  paths become the `run` bodies. The code that does the work does not move.
- Exit codes are the shell's: 0 done, 1 failed, 2 refused before any write, 3 partly done (something left behind). An
  adapter that spawns Python maps the child's code onto these.

### 3.6 One capability table

`edge x db x verb -> supported | preview | research | no (reason)` is built from the adapters' declarations, not kept by
hand. Three things read it:

1. The shell, to refuse an unsupported pair before any write (the #2889 "explain unsupported combinations" item).
2. `site add --help` and the top-level help, which list only what the table allows.
3. A test that writes the support table in `docs/guide/support-matrix.md` and fails when the committed copy differs.

`provider-caps.mjs` stays the one table for database providers; `ONBOARD_PROVIDERS` in `bin/shell.mjs` is deleted and the
shell reads `PROVIDER_NAMES` plus a per-provider `inPackage` flag.

## 4. Migration

Old spellings keep working as aliases. Each alias is a pure function from old argv to new argv, tested on its own, and
prints one stderr note naming the new spelling. They are removed one MINOR after the new grammar ships.

| Today | New |
| --- | --- |
| `worker add <n>` | `site add <n> --edge cloudflare` |
| `worker add --kind a <n> --hyperdrive <id> --placement <p>` | `site add <n> --edge cloudflare --db mysql --attach <id> --placement <p>` |
| `worker add --kind a <n> --planetscale` | `site add <n> --edge cloudflare --db mysql --create planetscale` |
| `worker remove <n> --delete-data` | `site remove <n> --edge cloudflare --delete-data` (the alias does not add `--confirm`; the edge refuses and names it, ruling 3) |
| `wfp site add --kind a <n> --hyperdrive <id>` | `site add <n> --edge cloudflare-wfp --db mysql --attach <id>` |
| `wfp site remove <n> --keep-database` | `site remove <n> --keep-data` |
| `wfp setup --zone-name <z>` | `edge setup --edge cloudflare-wfp --zone-name <z>` |
| `onboard planetscale --name <n>` | `db create planetscale --name <n>` |
| `onboard external --name <n>` | `db attach external --name <n>` |
| `bunny add --kind sqlite <run-dir> ...` | `site add <n> --edge bunny --state <run-dir> ...` |
| `bunny-jobs start --ledger F` | `site jobs start <n>` |
| `wasmer remove <run-dir> --confirm o/a --discard-database` | `site remove <n> --edge wasmer --state <run-dir> --delete-data --confirm o/a` |
| `preflight worker add ...` | `site add ... --edge cloudflare --preflight` |

**One change in meaning, flagged on purpose:** an alias of a remove that today runs with no data flag (`worker remove`
of a MySQL site, `wfp site remove`, `fastedge remove`) translates to `--keep-data`, which is what those commands do
today. The alias never adds `--delete-data`.

**#2923 (bare `site`, `setup`, `teardown` in 0.6.0):** land it as planned, but have the refusal text name the new
spelling once it exists, so a 0.5.x user moves once, not twice.

## 5. Steps

Each step is one PR and leaves main releasable.

1. **Freeze today's surface.** ([#3153](https://github.com/skyphusion-labs/pagefeather/issues/3153)) A golden test in `tests/package/` feeds a corpus of argv for every command (every usage
   line, every refusal) through the current dispatch and records the parsed result and exit code. No refactor starts
   before it is green. Add the docs test: every `npx pagefeather` line in `docs/` and `README.md` must parse.
2. **Fix the drift found in 2.3** ([#3154](https://github.com/skyphusion-labs/pagefeather/issues/3154)) (provider gate, `--x=y` on `wfp site`). Small, separate, and worth doing even if the
   rest waits.
3. **Adapter contract and shell parser** ([#3155](https://github.com/skyphusion-labs/pagefeather/issues/3155)), with the six edges moved behind it and no spelling change. The golden test
   proves nothing moved.
4. **Unify remove** ([#3156](https://github.com/skyphusion-labs/pagefeather/issues/3156)) across all edges (`--keep-data | --delete-data`, `--confirm`). This is the safety step, so it goes
   before the new grammar; old flags become aliases.
5. **New grammar** ([#3157](https://github.com/skyphusion-labs/pagefeather/issues/3157)) (`site`, `db`, `edge`), the site record, aliases from section 4, `--preflight` and `--json` everywhere. Sign-in is per provider (`auth <provider>`, cloudflare first; the other providers
   follow one per PR, [#3202](https://github.com/skyphusion-labs/pagefeather/issues/3202)).
6. **Capability table** ([#3158](https://github.com/skyphusion-labs/pagefeather/issues/3158)) generating help and the support matrix; feeds #2889's packed-CLI lifecycle smokes.
7. **Remove the aliases** ([#3159](https://github.com/skyphusion-labs/pagefeather/issues/3159)) one MINOR later.

## 6. Decisions for Conrad

1. **Grammar: RULED 2026-12-19.** One `site` command; the edge is `--edge <edge>`. Per-edge top-level commands
   (`worker`, `wfp site`, `bunny`, `azion`, `fastedge`, `wasmer`, `bunny-jobs`) become aliases and are then removed.
2. **Defaults: RULED 2026-12-19.** `site add <name>` uses edge `cloudflare` and db `sqlite`. MySQL keeps no default
   (#2301).
3. **`--confirm <site>` on every `--delete-data`: RULED 2026-12-19.** This makes today's
   `worker remove <n> --delete-data` stricter; its alias does not add `--confirm` for the user, so the old spelling
   with `--delete-data` is refused with the new spelling in the message.
4. **Local site record: RULED 2026-12-19.** `./.pagefeather/sites/<site>.json` (or `--state <dir>`), as in 3.3. Run-dir
   sites are no longer named by path. On Cloudflare the account stays the source of truth.
5. **Auth grammar: RULED 2026-12-19.** Sign-in is per provider: `auth <provider> <login|status> [--profile <name>]`, with
   `cloudflare` first (#3202). `auth login` and `auth status` stay as aliases of `auth cloudflare` for one MINOR.

## 6a. The CLI as an engine (#3203)

An application that drives the CLI as a library of operations (a hosting panel, a CI job) gets the same grammar plus a
machine contract, shipped with #3157. The independent packed audit is in
`tests/package/packed-machine-test.mjs`. Its checks use a disposable home and working directory, closed stdin, and a
network-denying Node preload. The audit exercises the installed archive. It uses an injected offline command for
the partial outcome, so that case establishes shell behavior, not a live provider result. The run-directory test
checks the project record convention described below. The eight contract points are

- `--json` prints ONE object on stdout, `{schema:1, ok, code, command, site, result, error:{kind,message}}`; all human
  text goes to stderr. `result.output` holds the printed lines; a single JSON object line a command printed (a status or
  preview report) is parsed into `result.report` and is not in `output` (pagefeather#3304).
- Exit codes: 0 done, 1 failed, 2 refused before any change, 3 partly done.
- No prompt without a TTY: a command that would ask refuses with `usage`.
- Credentials come from an env var, a mode 600 `--x-file`, or an `auth` profile; the record stores the reference, never the value.
- `--state <dir>` holds the site record (`<dir>/sites/<site>.json`, dirs 700, files 600). For the run-dir edges (bunny,
  azion, fastedge, wasmer) `--state` is the run dir and the record stays in `./.pagefeather/sites`. The default is
  `./.pagefeather`; #3203 point 5 names `~/.pagefeather`, which this design does not adopt (a per-project record is
  what the ruled design asks for).
- A per-site lock refuses a second write on the same site with exit 2 and kind `locked`. The lock file holds the pid, the start time of that process (read from ps, in UTC) and a token. A lock is stale, and is taken over, when its process is gone or when a process with that pid started at another time (a reused pid). A start time that cannot be read counts as held. One command at a time takes over a stale lock (a `.steal` guard file; one older than 30 seconds is cleared), and it reads the lock again under the guard. The owner removes only a lock that still carries its token. A file system that cannot make a hard link gets an exclusive create instead. The `locked` message names the lock file; if no pagefeather command is running, remove it.
- `--attach` takes a reference: a Hyperdrive id on Cloudflare, a file path on a run-dir edge. A connection string (`scheme://` or `user:pass@host`) is refused before anything runs, and a value that is not a Hyperdrive id is never written as the database reference of the record.
- `--x-file=path` and `--x-file path` are the same flag for every credential file flag. A token file is opened once and checked on the open file. A token read from `--cloudflare-token-file` (also for `--edge azion`) is scrubbed from every line and error.
- With no `--edge`, a `--state` that is a run directory (it fails the state directory checks) falls back to the record in the default state directory; if there is none, the refusal says to add `--edge`.
- On a miss in an explicit state directory, check the project record for a run-directory edge. Its recorded run directory must match the resolved `--state`. If the project record is corrupt or the project directory is unsafe, explain the lookup and stop before loading an edge. For run-directory edges, `site list --edge <edge> --state <dir>` shows valid project records matching that run directory. Omit `--state` to list all project records for the edge.
- The direct program door `node deploy/onboard/onboard.mjs` has no `--json` and refuses it with exit 2. It exits 0, 2 or 1.
- Error kinds: `usage`, `refused`, `locked`, `unsupported`, `auth`, `provider`, `partial`.

An alias always names the edge its old command ran on (`--edge cloudflare` for `worker`), so a local site record for another
edge cannot send an old spelling to a different edge.

## 7. What this does not cover

- Credential storage and sign-in flows: #2890. This design only fixes where a credential is read from.
- The lifecycle smokes on disposable deployments: #2889. This design gives them one command shape to run.
- Moving the `research/` installers into the package so Bunny, Azion and FastEdge run without `--source`. The adapter's
  `needsCheckout` makes that a per-edge flag flip when it happens.
- Not measured here: how many published-package users run each spelling. There is no telemetry by design, so the alias
  window is a guess at one MINOR.

See the [management API architecture](management-api.md) for hosted consumers.
