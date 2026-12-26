# Management service components

The authentication components implement the schema in schema.sql.
SQLite runs locally through node:sqlite. D1 and Bunny use parameterized
queries over their HTTP interfaces. The remote tests use simulated responses.
Verify each adapter against a disposable database before claiming live
provider support.

The service operator initializes the schema and creates tenants,
principals, sites and grants. A grant with a null site applies only to
tenant-level actions. Site actions require an explicit site grant.
Store only the digest returned by issueToken. Deliver the token once
through a protected channel. Set expires_at in Unix milliseconds.
Revoke by setting revoked_at. Rotate by issuing a second token for
the same principal, verifying the replacement, then revoking the old
token. Keep provider credentials in a separate secret store.

A removed grant stops a person from confirming work with a passkey. It does not
stop that person from refusing work: a refusal needs only an enabled passkey of the
site. This is on purpose, because a refusal can only stop work. To take this right
from a person, disable each passkey of that person with `passkeys.disable`.

The authorization helper must run on each request. The caller must
derive the target site and action from the route and validated request.
A store error denies access. Do not log bearer tokens or database
credentials. This component alone does not provide tenant execution
isolation.

Run the component tests with `deno test -A management/*test.mjs`.

See [controller state transfer](../docs/engineering/management-state.md)
for the store contract, the migration from an older schema version, the logical
snapshot format and the limits.

## Bundle order (#3935)

Run `deno test -A management/bundle_test.mjs` with Deno 2.9.9.
The manifest follows the host and file order in `bundleFiles`.
The first build warms the cache. Later builds can finish in any order.
The test forces two files of one host to finish in reverse order.
It checks the key order separately from the digest comparison.

## Operation retention

Idempotency keys and request digests remain valid for the lifetime of the
store. The store keeps each operation. No method removes the request or the
result of old work from a store. Removing a store
also removes its retry protection. An operator must reconcile outstanding
operations before replacing the store.

## Local HTTP service

Grant Deno read and write access to the database directory for SQLite
journal files. Bind network access to 127.0.0.1 and the selected port.
The service accepts only one origin and one Host header. The default is
`http://127.0.0.1` with the listening port. Set PF_MANAGEMENT_ORIGIN to
`http://localhost` with that port to use the name instead. Any other value
stops the start. A request with another host or port gets `wrong_origin`.
See [hosting](edge.md).
The current routes expose health, OpenAPI and authorized operation reads.
Each start needs `PF_MANAGEMENT_STORE_ID` and `PF_MANAGEMENT_GENERATION`, and
Deno access to both. The two values must be the same as in the database. The
service does not start without them, or on another store. The command
`pagefeather manage install --provider local` sets up a store and prints a
start command with both values.

That command has the permissions for a service with no status config only. It
has no `--allow-run` and no `--allow-sys`, and it can write the database folder
only. Add these:

- For status, set `PF_MANAGEMENT_STATUS_CONFIG` and add `--allow-run=<node>`.
  `<node>` is the `node` of that file.
- For the preflight, also add `--allow-sys=uid`.
- For the site add, also set `PF_MANAGEMENT_SITE_ADD=site-add` and
  `PF_MANAGEMENT_WRITES=test-change`. Use `--allow-sys=uid,gid,userInfo`, and
  add each `writeRoot` to the list of `--allow-write`.

The routes that submit and cancel a harmless test change, the passkey routes and
the two pages are off by default. One switch turns them all on. See
[the switch](edge.md#the-switch). To turn it on for this local
service, set `PF_MANAGEMENT_WRITES=test-change` and add that name to
`--allow-env` below. Without access to the switch variable, all of them stay
off. Passkeys also need the `http://localhost` origin.

From the repository root, use a dedicated database directory.
Startup requires exactly one row in `schema_version` with version 4.
The service never migrates a store. To move a store of an older version, stop the
service and run `pagefeather manage upgrade`
([steps](install.md#move-to-a-new-store-version)). A store file with no install record has
[its own command](../docs/engineering/management-state.md#schema-version-4).
Startup also compares each table, index and trigger with those of version 4,
and refuses a store that differs.

For a local service with status disabled, start with a new database.
The first three lines create the directory, initialize the database and name
the store in it. Skip them on later starts. To start a database that has no
store name yet, run the third line one time.

```sh
mkdir -p "$PWD/var/management"
sqlite3 "$PWD/var/management/auth.db" < management/schema.sql
sqlite3 "$PWD/var/management/auth.db" "INSERT INTO writer_authority VALUES (1, 'local-store', 1, 'active')"
export PF_MANAGEMENT_SQLITE="$PWD/var/management/auth.db"
export PF_MANAGEMENT_PORT=8080
export PF_MANAGEMENT_STORE_ID=local-store
export PF_MANAGEMENT_GENERATION=1
unset PF_MANAGEMENT_STATUS_CONFIG
deno run --no-prompt \
  --allow-env=PF_MANAGEMENT_SQLITE,PF_MANAGEMENT_PORT,PF_MANAGEMENT_STATUS_CONFIG,PF_MANAGEMENT_ORIGIN,PF_MANAGEMENT_STORE_ID,PF_MANAGEMENT_GENERATION \
  --allow-read="$PWD/var/management" --allow-write="$PWD/var/management" \
  --allow-net=127.0.0.1:8080 management/serve.mjs
```

Check `curl -q -fsS http://127.0.0.1:8080/api/v1/health` from another shell.
This launch grants no subprocess access.

## Read-only site status

Set PF_MANAGEMENT_STATUS_CONFIG to an operator-owned JSON file to enable
the status route. The file supplies an absolute packageRoot, exact
package version, absolute Node executable, and a sites array. Each site
has tenant, id, name, edge, stateDir, accountId and tokenEnv fields.
The current adapter permits only the cloudflare edge. tokenEnv names
an environment variable containing a read-only provider token scoped to
that account. Use a separate token from deployment credentials. Grant Deno
access only to the configured variables, package files, database
directory and Node executable. The service requires
sites.read on the target site.

For status, keep the database, port and store settings above. For example,
use a config with `packageRoot` set to `/opt/pagefeather`, `node` set to
`/usr/local/bin/node` and one `tokenEnv` named `PF_STATUS_TOKEN`.
Supply that variable from the operator secret store before launch.

```sh
export PF_MANAGEMENT_STATUS_CONFIG="$PWD/status.json"
deno run --no-prompt \
  --allow-env=PF_MANAGEMENT_SQLITE,PF_MANAGEMENT_PORT,PF_MANAGEMENT_STATUS_CONFIG,PF_MANAGEMENT_ORIGIN,PF_MANAGEMENT_STORE_ID,PF_MANAGEMENT_GENERATION,PF_STATUS_TOKEN \
  --allow-read="$PWD/var/management,$PF_MANAGEMENT_STATUS_CONFIG,/opt/pagefeather" \
  --allow-write="$PWD/var/management" --allow-run=/usr/local/bin/node \
  --allow-net=127.0.0.1:8080 management/serve.mjs
```

The local host reads `packageRoot`, `version`, `node` and `sites` from this
file, and for the preflight `preflight`, `profiles` and `workDir`. It reads no
other key.

Match the paths and variable names to the config. Deno loads package
metadata modules in the service. Trust and protect the installed files.
Node runs with the OS user's access, including state files and outbound
network access. Deno grants do not confine that child. Use a dedicated
OS account. See [execution limits](../docs/engineering/management-authorization.md#execution).

The route is GET /api/v1/tenants/{tenant}/sites/{site}/status.
The config can also turn on the preflight of a new site. Add
`"preflight": true`, `"workDir"` (an empty folder of the service user with
mode 700) and `"profiles"`, one for each tenant: `tenant`, `accountId`,
`tokenEnv` and `stateDir` (a folder with mode 700; for a tenant with site
entries, the same folder, account and token name as those entries). Two tenants must not share an account,
a token name or a state folder. Add each `tokenEnv` to `--allow-env`, and
`workDir` and each `stateDir` to `--allow-read`, and add `--allow-sys=uid`. See
[client routes](../docs/engineering/management-api.md#client-routes).

### A site that the API added

The service reads `sites` one time, at its start. The add does not change the
status config. Until you add the site there, the status reply is 404
`not_found` for a caller with a grant on the site, and 403 without one. To get
the status:

1. Add an entry to `sites`. Use the tenant id as `tenant`, the site name as
   `id` and as `name`, and `cloudflare` as `edge`. Use the `stateDir`,
   `accountId` and `tokenEnv` of the preflight profile of the tenant.
2. Give the caller a grant on the site:
   `pagefeather manage grant add --provider local --tenant <id> --principal <id>
   --site <name> --action sites.read`.
3. Start the service again.

### After a CLI upgrade

The published 0.7.2 has no `manage` command.

The status config holds the exact package `version`. After an upgrade of the
CLI, set the new version there, then start the service again. With the old
version, the service does not start. An add that waits for approval stays, and
you can approve it after the upgrade, before it expires. The service binds each approval to the
CLI version, so an approval from before the upgrade starts no run.

A valid CLI result returns HTTP 200 even for CLI refusal or failure.
The response contains the CLI schema, command, code, ok and error kind.
It exposes only the recognized site state from the CLI output.
An interrupted or invalid result returns HTTP 503 with kind unknown.
The service does not accept caller arguments, paths or credentials.

After authorization, concurrent requests for the same tenant and site
share one execution. At most four status executions run at once per
service process, and at most two for one tenant. A new site request above
either limit returns HTTP 503 with kind busy. Joined requests receive the same result. The service does
not cache results after execution ends, including on failure. Multiple
service processes each have their own limit. Status executions have a
10 second timeout and a 64 KiB output limit. A disconnected caller
leaves the shared execution. When no callers remain, the service
stops the execution and releases its slot after the supervisor exits.

The service checks the installed CLI grammar and Cloudflare edge
definition. Versioned command discovery remains pending in #3230.
Pin the installed package artifact and verify its digest at installation.
The configured version check alone does not authenticate an artifact.

The offline packed smoke test takes a task-owned scratch directory
containing install/node_modules/pagefeather and an absolute Node path.
It creates a test-only Node wrapper and a fetch stub in that directory.
Run it with Deno permissions for local files, processes and loopback.
The stub rejects writes and unexpected origins. It exercises a real
HTTP listener and the installed CLI with simulated provider responses.

## Site add

The local service can add one new SQLite site on `cloudflare` with the npm
CLI. A tenant submits the request and a second person approves it. The service
then starts the CLI one time and records how it ended. The operator commands
below inspect and settle an add.

The add is off by default. It needs all of these:

- `PF_MANAGEMENT_WRITES=test-change`.
- `PF_MANAGEMENT_SITE_ADD=site-add`.
- In the status config, `workDir`, the `profiles` of the preflight, and
  `addProfiles`.
- A packaged CLI whose metadata gives `site add` the class `remote-add`, and
  whose bundle pin names the bundle of its own version.

Only the local host can run an add. The Cloudflare and Bunny hosts have no
executor.

`addProfiles` has one entry for each tenant: `tenant`, `accountId`, `tokenEnv`,
`stateDir` and `writeRoot`.

- The tenant also needs a preflight profile. `accountId` and `stateDir` must be
  the same as in that profile.
- `tokenEnv` names a token that can write. It must not be a token name or token
  value of a preflight profile or a site entry, or of another tenant.
- `writeRoot` is a folder of the service user with mode 700, with no link in
  its path. It must not be the same as, inside or around a state folder, the
  work folder, the package, the folder of the management database, the cache
  folder of the CLI or another write root.

A profile that fails a rule makes the add unavailable for that tenant. The log
has a code that starts with `add_`. Status and preflight do not change.

Add `PF_MANAGEMENT_WRITES`, `PF_MANAGEMENT_SITE_ADD` and each `tokenEnv` to
`--allow-env`. Add each `writeRoot` to `--allow-read` and `--allow-write`, and
each `stateDir` and `workDir` to `--allow-read`. Add `--allow-sys=uid,gid,userInfo`.

For each run the service makes the folder `<writeRoot>/<operation id>` with
mode 700. It writes one empty file there, `started`. The CLI writes the retry
file and the secret files of the site: `site.token` and `admin.json`. The
service does not read them, and it removes nothing. `envelope.json` holds the
last reply of the CLI, which can hold a secret word. Protect the folder, and
give the secret files to the owner of the site in a safe way.

The approval holds a digest of the CLI version, the bundle pin, the argument
list, the write profile and the two switches. The service computes it again
before the run. A change makes the approval of no use.

A service with the add on takes a lock on `<database>.service-lock`. A second
service on the same database does not start. At each start, an add that was
left in the state `running` becomes `unknown`. Nothing starts again.

### Work that stays with the CLI

In 0.8.0 the API cannot update, back up, restore or remove a site. Run these
with the CLI on the service machine, as the user of the service, with the
account token. Give `--state <stateDir>` of the tenant: the add wrote the record
of the site there.

Before the first run of `pagefeather site remove --delete-data`, give that token
Pages Read too. A CLI with the fix for #4602 (a release after 0.7.2) refuses
without it: it exits 2 and deletes nothing. Give the permission and run the same
command again. In 0.7.2 the command deletes the Worker, keeps the R2 bucket (and
a KV namespace, when the site has one) and exits 3. A second run cannot finish
that removal: it finds no Worker and exits 2. Then empty the bucket and delete it
by hand.

The CLI does not change the list of sites of the service. After a
`pagefeather site remove` of the site of a `completed` add, the list still shows
the name as `active`, and the API cannot add a site with that name again. No
operator command takes that name off the list. For an add that is settled as
`left_as_named`, the list shows `pending`: when the site and each resource of
the name are gone, `add settle --state failed --evidence nothing_left` makes the
name free. In each case, remove the entry of the site from `sites` in the status
config, then start the service again.

Keep the site token. After `add hand-over` the service has no copy of it, and a
backup of this SQLite site needs it. The `--out` file of `hand-over` is JSON, and
the token is its `siteToken` value. For `pagefeather site backup` with
`--token-file`, give a file of mode 600 that holds the token only.

### The Worker of a site

A completed add stores which Worker the site has: the account, the Worker name,
the Cloudflare id of the Worker and a tag of the claim. The values come only
from the proof that the run made. No reply shows them.
`pagefeather manage site list` shows `confirmed` or `not confirmed`. Only an
active site can show `confirmed`.

An add that an operator command ends stores no identity and logs no word, also
when the saved reply has one. `add finish` runs the CLI again, and `add settle`
records the end.

When the identity is not stored, the add still completes and the site is
`not confirmed`. If the CLI sent an identity, a log word `identity_dropped_` and
one of these says why. If it sent none, there is no word.

| Log word ends in | Why |
| --- | --- |
| `member` | The CLI sent another value, or one was missing. |
| `form` | A value had another form. |
| `in_use` | A site that is not removed has that Worker or that name in the account, or an earlier copy of the outcome was stored without it. |
| `not_first` | The site already had another identity. |
| `not_read` | The row could not be read back, or the store did not take the outcome with the identity two times. |

### An add with a lost result

The store can lose the reply of the claim that starts an add, or fail the write
that records how a run ended.

- When the reply of the claim is lost, the service reads the claim one time at
  once. If it finds the claim, the run starts as normal.
- If it does not find the claim, or if the claim call fails with an error, the
  approve reply is 503 `unknown` and no run starts, also when the claim is found
  later. A claim call that fails with an error gets no read at once.
- The service looks at the add again after 1 s, 5 s, 30 s, 2 minutes and
  10 minutes. It never starts a run.
- A claim that was stored: the add becomes `unknown`. Use the operator commands
  below. It has no private folder.
- A run that ended: the service stores its real outcome. The log has
  `add_finish_not_stored` after the first write that fails, also when a later
  one succeeds.

Two log words can follow the last try:

| Log word | The add | What to do |
| --- | --- | --- |
| `add_claim_not_stored` | It is `queued`. Nothing ran. | Approve it again, before it expires. |
| `add_row_left_running` | It can be `running` with no run, or it could not be read. | Restart the service one time. |

The service does this for at most 16 adds at one time. For one more, the log
word comes at once and the add waits for the next start. A stop of the service
ends the waits with no last try. The next start sets a `running` add to
`unknown`, only with both the write switch and the site add on.

On `SIGINT`, `SIGTERM` or `SIGHUP` the service takes no new request, waits for
each run and then ends. It sends no signal to a run. A run ignores `SIGINT`,
`SIGHUP` and `SIGQUIT`. Its standard error above 1 MiB is dropped.

### Limits of the add

- A run has a time limit of 3000000 ms (50 minutes). The limit is not a
  promise. At the limit the run is stopped, and the add is `unknown`.
- A normal stop of the service can wait up to 50 minutes for a run. It also
  waits for each open request, with no limit: an approve whose store call never
  returns holds the stop.
- A tenant cannot start a second add while one is `running` or `unknown`.
- A service manager that sends a signal to each process of the unit ends the
  run too. With systemd, use `KillMode=mixed` and a stop time of at least 51
  minutes.
- After `SIGKILL` of the service, a run can go on until its own time limit. The
  add is `unknown` after the next start, also when the run succeeds.
- The CLI keeps its bundle in `~/.cache/pagefeather/<tag>` of the service
  user. The home comes from the passwd entry, not from `HOME`. A service user
  without a home that it can write cannot run an add.
- The first add of a CLI version needs `github.com`, because the CLI downloads
  the bundle. The service reads the pin and not the bundle: the CLI makes the
  check.
- A package that is packed from a clone has a placeholder pin, so its add is
  refused.
- One service uses one database. Two services on two databases must not share
  a write root or an account.

### Site add routes

All routes need a bearer token. Each path starts with
`/api/v1/tenants/{tenant}/site-adds`.

| Route | Who | Body | Success |
| --- | --- | --- | --- |
| `POST` | `sites.add` | `{"name":"..."}` and an `Idempotency-Key` header | 201, or 200 for the same key again |
| `GET /{operationId}` | the requester, or a holder of `sites.add` or `sites.add.approve` | none | 200 with the state |
| `POST /{operationId}/approve` | `sites.add.approve`, not the requester | `{"digest":"..."}` from the lookup | 202 |
| `POST /{operationId}/cancel` | the requester | empty | 200 |

- Cancel stops a queued add only. A cancel of a running, partial, unknown or
  ended add gives 409, and no signal goes to the run. A second cancel also
  gives 409.
- A requester who lost `sites.add` cannot cancel. The add cannot be approved
  either, and its name is free after it expires.
- The digest covers the request that is shown (command and site name), and the
  path names the operation. The service checks the pinned CLI, bundle, account
  and switches itself at approval and again before the start.
  The capabilities reply gives the CLI version.
- A 503 `unknown` reply means that the store can hold the change. Look up the
  operation, or send the submit again with the same key.
- On a route with an operation ID, no grant, another tenant and an unknown
  operation give the same 404 reply. A wrong token gives it too.
- With a switch off, on a tenant with no write profile, or on a host with no
  executor, submit and approve give 501 `capability_unavailable` to a caller
  with a grant. The store does not change. On a host with a switch off or no
  executor, lookup and cancel also give 501, so they do not show an add that an
  earlier start recorded.
- The lookup gives the site name, the state and the step words. It gives no
  URL, path, account or secret. The operator gives the site URL and the
  credentials.
- The OpenAPI description lists these routes only when one tenant can run an
  add.
- The list of sites gives each site ID with its state. `pending` means that an
  add holds the name.

### Operator commands of an add

Use these for an add that is `unknown`, `refused`, `failed` or `partial`, and to
take the secrets of a site from the service machine. They run on that machine,
as the user of the service. No HTTP route runs them.

Each command starts with `pagefeather manage add` and takes
`--provider local --tenant <id> --site <name> --operation <id>`. Give
`--config <file>`, or set `PF_MANAGEMENT_STATUS_CONFIG`. `inspect`, `finish`,
`settle` and `remove` also need the write token in the variable of `tokenEnv`.

| Command | What it does |
| --- | --- |
| `inspect` | Show the state, if a run can still be alive, the names and sizes of the files, what the account holds for this add, and why the saved run did not complete. It changes nothing and prints no secret. |
| `finish --yes` | Run the CLI again with `--resume` and the same files. The add must be `unknown` or `partial`. It removes the retry lock of a process that is gone. It does not settle the add. When the run does not complete, it says why. |
| `settle --state <state> --evidence <word>` | Record how the add ended. See the words below. |
| `remove --yes` | Delete only the resources that hold the nonce of the add, or its tag, with their data. Then read each one back as gone. It deletes a Worker only with `--delete-site` too, and a KV namespace or a bucket also only with it when the install can have run. Without `--delete-site`, it deletes nothing while the site name can have a deployment (see Limits). When something of the name that is not shown to be of the add stays, it prints the `left_as_named` step, not `nothing_left`. |
| `hand-over [--out <file>]` | Give the site token and the administrator login, write an audit row with no value, and remove the private folder of the add. `--out` names a new file, with mode 600, outside the write root. Without it, the secrets go to a terminal, never to a pipe. |

| Evidence | States | The command checks |
| --- | --- | --- |
| `nothing_left` | `refused`, `failed` | Two readings of the account, 120 seconds apart. Each read answers, and nothing has the name or the nonce. Both times, the settings of the site name answer 404 with code 10007 or 10222. The site name is free again. |
| `site_answers` | `completed` | The Worker has the Pagefeather mark and is shown to be of this add (see Limits). Then the site takes the saved administrator login: `wp-login.php` at its `workers.dev` address answers with a redirect and a login cookie. The home page is not read. |
| `left_as_named` | `refused`, `failed`, `partial` | One complete reading. What it lists stays. A site row, if one is there, stays and keeps the name held. |

If a run was killed:

1. Start the service one time with the write switch and the site add on, so
   that the add is `unknown` and not `running`. With one of them off, the start
   does not change the add. If the service does not start, repair its
   configuration first. No operator command changes a `running` add.
2. Run `add inspect`. Wait while it shows `child: can still run`.
3. Run `add finish --yes`. Then run
   `add settle --state completed --evidence site_answers`. It logs in to the
   site as `admin` with the saved password.
   `finish` does not complete when a static file of the site (style sheet,
   script, image) is wrong or was not checked. Before you settle such an add as
   `completed`, open the site and see that it shows with its styles. `finish`
   compares with the release of the installed `pagefeather`, so a site that
   another release made can fail on a file although it is good. To repair, run
   `pagefeather site update <name>` with the installed `pagefeather` and the
   account token (for MySQL add `--placement` as in the add, `none` included).
   This updates the site to that release. Then run `add finish --yes` again.
4. If `finish` says that the install is shown as finished, run
   `add settle --state completed --evidence site_answers` first. It checks that
   the site takes the saved login, and it changes nothing when it refuses.
   Only when `add inspect` lists no Worker and no reservation with the site
   name, run `add remove --yes`, then use the step that `remove` prints. To keep
   the data, run `add settle --state failed --evidence left_as_named`. When the
   records of the add are gone, `inspect` shows the Worker as
   `worker <site> (not shown to be of this add)`. That Worker still counts.
   For a listed reservation, run `add remove --yes` without `--delete-site`
   first: it reads if a deployment is there. When `inspect` lists a bucket or a
   KV namespace of this add, `add remove --yes` says if a deployment is there
   and stops. Use `add remove --delete-site --yes` only when both are true: the
   command reports no deployment, and you do not need the data. Then use the
   step that `remove` prints.
5. When `why:` names the static files, do not remove the site: use the step that
   `Next:` names (see step 3). In each other case, when `finish` does not
   complete, run it once more first: a run that was killed
   can have ended the install. If `finish` is refused for another reason, or
   does not complete again, run `add remove --yes`. Then use the step that
   `remove` prints. When `remove` refuses, it
   lists what is left, which can be data with no Worker, and says if a deployment
   is there. If there is a Worker, open the site. Then use one of these:
   - It is the finished site: run
     `add settle --state completed --evidence site_answers`.
   - `settle` says that the site did not accept the login: the install is not
     finished, or the password was changed. Do not delete it for this reason.
     Set the saved password again and run `settle` again, or keep the site with
     `add settle --state failed --evidence left_as_named`.
   - `settle` says that the site did not confirm the login, for example because
     it does not answer. Do not delete it. Run `add finish --yes` when all of
     these are true: the add is `unknown` or `partial`, the retry file and its
     upload record are there, the install is not shown as finished, and `why:`
     does not say that WordPress is already installed. It can
     install WordPress and turn on the route. Then run `settle` again. In each
     other case, try again later. To keep the add for later, run
     `add settle --state partial --evidence left_as_named`.
   - You are sure that the site and its data are not needed: run
     `add remove --delete-site --yes`, then use the step that `remove` prints.
6. Run `add hand-over`, but only for an add that the command accepts: a
   `completed` add, or one that is settled as `nothing_left`. Do not run it
   after `left_as_named`: it is refused.

Limits:

- `finish`, `settle`, `remove` and `hand-over` change nothing until something
  shows that no run of the add is alive: its saved reply, a lock of a process
  that is gone, or the end of the time limit. When none of these is there, wait
  up to 51 minutes from the start of the run.
- The CLI removes its retry records when an add succeeds. Then `site_answers`
  needs the saved reply of the add, which must say completed and be no older than
  the start of the run, and one attempt tag on the Worker.
- With no record of the nonce, `inspect` and `settle` say that the owner is not
  shown, also after a finish that was good. This does not say that a resource
  is of another add. When `settle` then accepts `site_answers`, it says what it
  took as proof: the CLI mark, one attempt tag, the reply of the last child and
  the accepted login.
- `site_answers` needs the saved administrator password to still work. After a
  change of that password, set it again first. The file with the login is
  `<write root>/<operation id>/admin.json`. The `password` value in this file
  must be 12 to 128 characters, and each one a letter `A-Z` or `a-z`, a digit,
  `_` or `-`. With another character, `settle` says that the file "is missing,
  or it is not the administrator login of this site".
- A login that needs more than the password, or that is not at `wp-login.php`,
  makes `site_answers` refuse.
- An install that stopped before the administrator user was made is refused,
  because no login works. An install that stopped after that can be accepted, as
  the resume of the CLI accepts it. When the site does not accept the login,
  `finish` does not repair it: keep it with `left_as_named`, or remove it with
  `remove --delete-site --yes` when its data is not needed.
- If the machine stops after the CLI removed the records and before the reply was
  saved, `site_answers` is refused. Settle the add with `left_as_named`, or
  remove what is left by hand and then settle it with `nothing_left`. `add
  remove` is refused with no record of the nonce.
- A retry lock that is empty or damaged names no process. It counts until the
  time limit of the add. After that the commands go on, and `finish --yes`
  removes it.
- The time limit starts at the `started` file of the add. When a retry lock
  names no process and that file is not there, the lock counts with no end, and
  each command that changes something refuses. First make sure that no run is
  alive: `ps -axww -o pid,command | grep <operation id>` must show no process but
  `grep`. Then delete only `<write root>/<operation id>/retry.json.lock` and run
  the command again.
- A site lock that is empty or damaged, or a process id that another process got
  after a restart of the machine, refuses each command for as long as it is
  there. The refusal names the lock file. Before you remove it by hand, make
  sure that no run is alive: `ps -axww -o pid,command | grep <operation id>` must
  show no process but `grep`, and no `pagefeather` command for this site can be
  in progress. Then remove that one file and run the command again.
- This looks at the process of the CLI. It does not look at a process that the
  CLI itself started.
- `finish` needs the retry file and its upload record. A run that stopped
  before the upload cannot be finished: use `remove`.
- `remove` deletes a Worker of this add only with `--delete-site --yes`. It asks
  for the flag for a KV namespace and a bucket too when the install can have run:
  the upload record is there, the retry file is gone and a `.claim` file is
  there, or a saved reply says completed.
- The Worker list can omit a deployed Worker. So without `--delete-site`,
  `remove` first reads the settings of the site name, and deletes nothing when
  the answer is 200. A reservation of the name goes only on 404 with code 10222,
  and with `--yes` the account and that answer are read again after 120 seconds.
  With no reservation, 404 with code 10222 or 10007 goes on. With another answer,
  nothing is deleted: run the command again later, or keep what is there with
  `left_as_named`. When it keeps a Worker, a KV namespace or a bucket, the
  refusal says what that answer was.
- `remove` holds the site lock of the CLI while it deletes. It refuses when a run
  of the add can have started since its first look, and without `--delete-site`
  also when the retry records or the saved reply changed since then. A run that
  starts after that last check, with no site lock, is not seen.
- The `why:` line of `finish` and `inspect` is a fixed text of this command,
  chosen by the saved reply. No text of the reply is printed, stored or sent over
  HTTP. When no text is known, the line gives the path of the reply. That file can
  hold a reply of the provider: do not share it unread.
- `inspect` and `finish` take an install as finished when a `.claim` or
  `.upload` file is there with no retry file, or when a saved reply says
  completed. `finish` then refuses. If the site does not answer, or does not
  accept the saved login, `site_answers` is refused: end the add with `left_as_named`, which keeps what is there.
  `remove --delete-site --yes` works only while a record of the nonce is there.
- `remove` needs a record of the nonce in the private folder. With no record, it
  deletes nothing. Delete by hand what `inspect` names, after you check it. A
  Worker that it lists can be the live site: open the site first.
- With no record of the nonce, a preflight probe Worker of another add also
  stops `nothing_left`.
- `hand-over` is for a `completed` add, or for an add that is settled as
  `nothing_left`. The folder of an add that ended as `left_as_named` stays.
- `inspect`, `finish`, `settle`, `hand-over` and `remove` ran on a live account
  on 2026-12-25 UTC, on macOS, with a package built from main at `06cab9fa`.
  `remove` ran on an empty reservation, and on a deployed Worker with
  `--delete-site`. See the
  [record](../docs/results/runs/4595-management-api-remove.md). That run failed
  at a later check, a `site remove --delete-data` of the CLI. A
  [later run](../docs/results/runs/4654-site-remove-refusal.md) of that CLI
  command passed. An
  [earlier record](../docs/results/runs/4324-management-api-site-add.md) holds a
  run of `inspect`, `finish`, `settle` and `hand-over` with an older version. The
  tests of all five use a simulated provider.

### A client run of an add

`tests/integration/site-add-client.mjs` adds one site as a client of the served OpenAPI document
(#4332). It uses a real local service, the packed CLI and the operator commands. CI runs it with
a stand-in for the provider (`management/site-add-client_test.mjs`): one full add, one add whose
service is killed after the upload, and one refused reservation.

That run is no proof for a real account. The stand-in answers for Cloudflare and for the new
site, the bundle is a file of one line, and the pin is a placeholder. The `--live` form makes a
real Worker and a real bucket. Use it only under a change request (#4387). The run does not
delete them: each create is in `resources.json` of the run folder, and `--cleanup` deletes from
that file only. A resource with no recorded id is reported and stays.

## Submission and approval

Each write goes through the contract in `management/store.mjs`. See
[controller state](../docs/engineering/management-state.md#store-contract) for
its rules, and
[management authorization](../docs/engineering/management-authorization.md#independent-approval)
for the approval rules. `operationStore` in `management/operations.mjs` gives the
service its reads only.

One HTTP route submits the harmless test change, and one cancels it. The only
routes that approve or run work are the site add routes above. `completeTestChange` in `management/test-change.mjs`
records the end of a confirmed test change. It has no executor. The next
submission on the site ends a test change that a stopped service left running.

### The action of an operation

A part of the service that runs work must take the action from `required_action`
of the operation row, or from the command that `requiredAction()` in
`management/actions.mjs` reads. Do not decode the stored request again with
another parser and take the command from that. Parsers differ. For example, Go
matches the names of struct fields without the letter case, so it can read
`{"command":"write","Command":"remove"}` as `remove`. JavaScript reads `write`,
and the store approved `write`.

### The canonical request

The store accepts a request only if it is exactly the text that JavaScript
`JSON.stringify` gives for the parsed value:

- UTF-8 with no byte order mark, no whitespace between tokens and no newline at
  the end.
- Each key one time. Keys that look like an array index (`0`, `7`, `12`) come
  first, in ascending order. The other keys keep their order.
- Numbers in the shortest JavaScript form: `1` and not `1.0`, `1e+21` and not
  `1e21`, `0` and not `-0`. An integer above 2^53 must keep its exact value in
  JavaScript.
- `/` and characters outside ASCII are not escaped. Control characters use the
  short escapes `\b`, `\t`, `\n`, `\f` and `\r`, or `\u00xx` in lowercase.
- A surrogate without its partner is a lowercase `\udxxx` escape.

The digest of the change covers these exact bytes.

## Process cleanup test (#3972)

Run `deno test -A management/execution-process_test.mjs`.
The tracked fixture signals readiness after its grandchild writes the PID.
The test allows 15 seconds for that signal. It then starts a three-second
timer to cancel the command through the executor's abort signal.
The test checks that the recorded process disappears. The output cap
has a separate case. The inherited pipe test still uses the supervisor's
own timeout. These tests do not change production deadlines.
