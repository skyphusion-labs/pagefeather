# Management API architecture

Design for #3228 under #3227. The CLI contract is tracked in #3203 and
#3230. [The management README](../../management/README.md) describes the
routes that the service ships, and [Client routes](#client-routes) on this
page describes the client reads. The rest of
this page is design, and a part that no shipped route covers is a proposal.
The management service is Preview.

## Ownership and calls

The Deno service owns authentication, grants, HTTP transport and durable
operations. The npm CLI owns parsing, defaults, provider compatibility,
preflight and deployment. The service selects a pinned local package and
starts Node with an argument array. It never invokes a shell. Provider
adapters remain behind the CLI.

| Boundary | Owner | Evidence |
| --- | --- | --- |
| HTTP and OpenAPI | API, #3234 | Route and schema tests |
| Grants and credentials | API, #3229 and #3231 | Adapter and denial tests |
| Execution | API, #3232 | Process and result tests |
| Operation store | API, #3233 | Restart and idempotency tests |
| Command definitions and JSON | CLI, #3203 and #3230 | Packed CLI golden tests |
| Package validation and builds | WordPress, #3244 through #3247 | Package integration tests |

Console and remote MCP clients use the same authenticated HTTP routes as
third parties. Local stdio MCP may call the local CLI with the operator's
authority. It does not inherit hosted grants. The WordPress plugin uses
site-scoped service grants. It receives no provider credentials.

## Request paths

For a status read, authenticate the caller, resolve its tenant and
site grant, and select the server-owned state directory and provider
profile. Translate the approved command through the shared metadata.
The Node process imports the pinned npm entry point. Validate the JSON
schema and exit code before returning the result.

For an add preflight, validate the typed inputs against the published
metadata and the caller's preflight grant. Select credentials on the
server. Invoke the CLI preflight without supplying a write confirmation.
Return the closed preflight result of the command table. No text or field
of the CLI result is passed on.

For a destructive request, check the action grant and any independent
approval bound to the principal, tenant, site, inputs and expiry.
Reject a missing approval before dispatch. A caller's confirmation
string cannot grant authority. The CLI still enforces its own
confirmation and site lock.

Illustrative transport envelopes follow. These are proposed API shapes,
not captured CLI output.

```json
{"operationId":"example-id","state":"completed","created":1,"updated":2,"result":{"code":0,"ok":true}}
```

```json
{"error":{"kind":"forbidden"}}
```

The second response has HTTP 403 and no CLI result. A CLI refusal
after dispatch retains code 2 and its structured error.

## The command table

`management/commands.mjs` holds a frozen table of the commands that the
service can start. No other module imports the executor. A row has the
command id, the argument list, the input, the time and output limits, the
two environment names and the projector. A request selects an id and gives
typed values. It cannot give an argument, a path, a flag or a provider id.
An id that is not in the table starts no process.

The table has three rows: `site status`, the preflight of `site add` on
`cloudflare`, and the add of a new site on `cloudflare`. The add is the one
row that writes. A status or preflight call cannot start it.

The preflight row is live only when the packaged metadata gives the
`cloudflare` variant of `site add` the class `remote-preflight`. That class
is for the preflight mode only. `site add` stays a local command. The
argument list is `site add <name> --edge cloudflare --state <dir>
--preflight --json`, and a second check reads the final list before the
process starts.

The metadata also gives the same variant the class `remote-add`, for a real
add of a new SQLite site. The `--json` envelope of that add has the list
`made` (the
[operator guide](../guide/operator.md#resume-a-standalone-npm-install) names
the words). The add row is live only with that class, and only the local
service can use it. See [site add](../../management/README.md#site-add).

A tenant gets the preflight only when the host turns it on, gives an empty
and private work folder, and gives the tenant a profile of its own: account
id, token variable name and state folder. Two tenants must not share an
account, a token name or a state folder.

The service reads the real path of each state folder of each tenant, so it
needs read permission for all of them when the preflight is on. Only "not
found" lets it compare by the parent path. A folder that it cannot resolve
(no permission, a link loop, a link to a target that is not there, a part
that is a file) can be any folder: no tenant gets the preflight, the log
has `preflight_state_folder_unknown`, and `site status` is not changed. A
state folder with a control character is refused at the start.

The service reads the state folders again before each preflight start. The
folder of the tenant must pass the start checks and have the same real path,
or no process starts and the log has `preflight_state_folder_changed`.
`site status` does not read them again: after a change to a state folder or to
its parent, restart the service.

The work folder of a child is empty, private, owned by the service user,
and apart from the package and each state folder. It is read again before
each start; if it fails, no process starts and the log has
`work_folder_refused`. Deno needs `--allow-sys=uid` for the owner check.

| Limit | Value |
| --- | --- |
| Processes at one time, host and tenant | 4 and 2, no queue, both rows |
| Time and output of a preflight | 30 seconds, 64 KiB, not joined |
| Preflight starts in 60 seconds, tenant and host | 10 and 30 |
| Time and output of an add | 3000000 ms, 1 MiB |
| Adds at one time, host and tenant | 2 and 1, inside the process limits above |

The service also reads the work folder before the claim of an add. The 1 MiB of
an add is for its reply. Its standard error above 1 MiB is dropped, and the run
goes on.

The limit of starts counts each accepted request, also one that the folder
check then refuses. A request that gets `busy` is not counted.

The result is made again from fixed lists: the site name that was sent, one
state word and the id and state of each check. An unknown value gives the
state `unknown`. The reply, the log and the record never hold text from the
CLI.

## Client routes

All paths are under `/api/v1/tenants/{tenant}/`. Each needs a bearer token.

| Route | Grant | Reply |
| --- | --- | --- |
| `GET capabilities` | a token of the tenant | the actions of this token |
| `GET sites` | `sites.read`, for the tenant or a site | `{"sites":[{"siteId","state"}]}` |
| `POST preflights/site-add` | `sites.preflight` for the tenant | the preflight result |

No token, a wrong token, no grant, another tenant and a tenant that does
not exist get the same status 403 and the same body. No body is read
before the grant check.

`capabilities` gives one entry for each capability of each action of the
token: `capability`, `action`, `tenantWide`, `sites` and `support`. An
entry with `support: "unavailable"` has a `reason`: `not_served`,
`tenant_grant_needed` or `site_grant_needed`.

A host that runs the CLI also gives `versions`: `cli`, the pinned CLI version,
and `nodejs`, the version of the Node executable. The service reads `nodejs` one
time at its start, and leaves it out if the executable gives no version within 5
seconds. The Workers and Bunny hosts run no CLI and give no `versions`.

`sites` lists the site records of the service, not of the provider, and
starts no process. A grant for the tenant shows all of them. Site grants
show those sites only. A removed site is not in the list. `state` is `active`,
or `pending` when an add holds the name and the site is not ready.

The routes of a site add are in the
[service README](../../management/README.md#site-add-routes).

The preflight body is `{"name":"<site name>"}` and nothing else, with
content type `application/json`, at most 1024 bytes and no query. Status
200 has `kind`, `site`, `state` and `checks`. Other replies are 400, 413,
415, 429 (`limited`), 503 (`busy` or `unavailable`) and 501
(`capability_unavailable`: the host switch is off, the tenant has no
profile, or the host starts no process, as the Workers and Bunny hosts).
A preflight creates no operation record, and the service keeps no earlier
result. (TM-MS1223 P16 limits what such a record may hold if there is one.) A preflight that did not finish has the state `unknown`.

Give a grant for the tenant with `pagefeather manage grant add --tenant-only`.

The OpenAPI description comes from the routes, the command table and the
packaged metadata. It lists the preflight only when the host switch is on
and the command is live. It holds no tenant, site, path or account.

`tests/integration/preflight-client.mjs` is a client that reads the served
description at run time. It runs the local service with the packed CLI:
capabilities, site list, preflight, one test change that it submits and
reads, and a refusal for a second tenant. By default the provider is a
fixture, so it proves no real account. It makes its store and its grants with
the `manage` commands. The test change step writes one row to the management
store, and nothing to a provider or a site. For a live run, give a token that
can only read the one test account:

```sh
deno run -A tests/integration/preflight-client.mjs --live \
  --account <account id> --token-file <mode 600 file> --name <new site name>
```

## Versioning and exposure

Negotiate metadata and result schema versions separately. Reject an
unknown major version before dispatch. Additions must preserve existing
field meaning. Require an explicit remote exposure classification for
each command and each input. Reject local paths, environment overrides,
interactive login and arbitrary argument vectors. Generate OpenAPI from
the approved metadata and the HTTP transport definitions. Do not publish
a route solely because a CLI command exists.

Start with health and version, authorized discovery, readiness, site
list and status, preflight, site creation and operation lookup and
history. Bind to loopback by default. Map invalid credentials to 401,
denied grants to 403, invalid inputs to 400 and unavailable stores to
503. Keep HTTP errors separate from CLI codes. CLI codes 0, 1, 2 and 3
mean completed, failed, refused before writes and partial completion.
A process failure without a valid result can leave effects unknown.

## Durable operations

Persist an operation and its idempotency key before dispatch. Scope the
key to tenant and principal and bind it to a canonical request digest.
Reject reuse with different inputs. A disconnected client can poll by
ID or repeat the same submission. Record queued, running, completed,
refused, failed, partial and unknown states. Preserve sanitized audit
events and enforce grants on every read. Bound retention and storage.
On restart, mark an interrupted running operation unknown until an
operator reconciles its effects. Never automatically replay a possible
write. Permit unrelated sites to proceed independently and retain the
CLI's per-site lock.

## Runtime and hosting

Deno hosts HTTP and storage adapters. Node runs the packaged CLI.
Some provider operations also require local files or external tools.
Inventory and pin those tools before enabling the corresponding
capability. A Node subprocess isolates process state and provides no
security sandbox. Shared hosting needs separate tenant execution and
credential boundaries before it can be advertised as safe.

Local Deno and Node and a Linux host can provide subprocess execution.
An OCI image needs pinned runtimes, tools and persistent state.
Cloudflare Containers and Bunny Magic Containers require separate
verification of process support, persistence, secrets and startup
behavior. D1 and Bunny DB access alone do not provide subprocess
execution. Distribution implementation belongs to #3239.

## WordPress contract

Enrollment binds a site to a tenant and revocable principal. The
WordPress owner defines package manifests, validation and candidate
generation. The API owns authorization and operation tracking. A
future upload grant must be short lived and scoped to one private
staging object. Registration must bind the validated artifact digest
to the site. Preview and deployment must bind the same candidate and
approval. Recovery remains available to an authorized external operator.
Confirm request and response schemas with #3243, #3245 and #3247 before
publishing permanent endpoints. Track their design in #3252.

## Existing paths and open decisions

The shell paths in deploy/oneclick and deploy/oneclick-live retain
their behavior. Review their input and output contracts before any
migration. The API must use the CLI safety checks for equivalent work.
The local deploy/deno-api prototype at 1a44d5d9 is research. Its generic
argument transport, inherited environment and global busy flag are
unsuitable for this design.

The CLI producer must confirm command IDs, metadata, result schemas
and noninteractive behavior in #3203 and #3230. The security owner
must review the permission matrix and isolation requirements in
#3229. Verify the actual packaged CLI before claiming parity.
