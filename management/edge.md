# Management hosts

One shared handler serves three hosts. The files in [hosts/](hosts/) hold
configuration and wiring only. All three serve the same five GET routes and the
same OpenAPI document. If you turn [the switch](#the-switch) on, all three also
serve the same write routes, passkey routes and pages.

| Host | File | Configuration |
| --- | --- | --- |
| Local Deno | `hosts/local.mjs`, started by `serve.mjs` | `PF_MANAGEMENT_SQLITE`, `PF_MANAGEMENT_PORT`, `PF_MANAGEMENT_ORIGIN`, `PF_MANAGEMENT_STORE_ID`, `PF_MANAGEMENT_GENERATION`, `PF_MANAGEMENT_STATUS_CONFIG`; for the switch `PF_MANAGEMENT_WRITES` |
| Cloudflare Workers | `hosts/cloudflare.mjs` | variables `PF_MANAGEMENT_ORIGIN`, `PF_MANAGEMENT_STORE_ID` and `PF_MANAGEMENT_GENERATION`, D1 binding `DB`, optional variable `PF_MANAGEMENT_WRITES` |
| Bunny Edge Scripting | `hosts/bunny.mjs`, started by `hosts/bunny-main.mjs` | `PF_MANAGEMENT_ORIGIN`, `PF_MANAGEMENT_STORE_ID`, `PF_MANAGEMENT_GENERATION`, the database URL and token, optional `PF_MANAGEMENT_WRITES` |

The local host listens on loopback only. Do not publish it under a public
name, through a proxy or a tunnel. A rewrite of the Host header would accept
every public name. A container has no host rule of its own yet.

The hosted hosts require Web Crypto, Fetch, AbortSignal.any and
AbortSignal.timeout.

## One origin

Each host accepts one exact origin: scheme, host and port, with no path and no
final slash. The check runs before routing.

- A hosted origin is `https` with a public DNS name.
- A local origin is `http://127.0.0.1` or `http://localhost` with the listening
  port. The local host also requires the exact Host header.
- A missing or invalid value gives 503 `origin_not_configured` for every
  request, health included. The local host does not start on an invalid value.
- Any other origin gives 421 `wrong_origin`. This includes a second provider
  name for the same deployment, such as a Workers version URL.

The passkey RP ID is the full host name. An IP address cannot be an RP ID, so
local passkeys need the `localhost` origin. A passkey on `localhost` gives no
protection against another program of the same user.

## The switch

One variable, `PF_MANAGEMENT_WRITES`, turns on three parts together: the
[write routes](#write-routes), the
[passkey routes](../docs/engineering/management-authorization.md#passkeys) and
the [pages](../docs/engineering/management-authorization.md#passkey-pages).

| Value | Result |
| --- | --- |
| `test-change` | On |
| `off` | Off. Bunny always gets this value for off |
| No value, an empty value or any other value | Off |

- The value must be exact. `Test-Change`, `true` and `1` mean off.
- While the switch is off, each path of the three parts gets the same 404
  `not_found` as an unknown path.
- With the switch on, the test change is the only command that a person can ask
  for, and the only one that a passkey can confirm or refuse.
- The passkey routes and the pages need an RP ID. With the origin
  `http://127.0.0.1` they stay off, and the write routes work.
- The passkey routes are for the pages of this service only, so they are not in
  the OpenAPI document.

The local host also needs the ID and the generation of its store. It does not
start with the switch on if one of them is missing or invalid.

A hosted host also needs the ID and the generation of its store. If one of them
is missing or invalid, or the store is not that one, a request that needs the
store gets 503. With the switch off, a hosted service gives its store a driver
that refuses each write. With the switch on, the shipped D1 and Bunny Database
drivers can write: see [the race test](../docs/engineering/management-race.md).
`manage install` leaves the switch off unless you give `--writes on`; see
[the write switch](install.md#the-write-switch).

## Write routes

The write routes are off by default. See [the switch](#the-switch).

| Route | Result |
| --- | --- |
| `POST /api/v1/tenants/{tenant}/sites/{site}/operations` | 201 for a new operation, 200 for the same key again |
| `POST /api/v1/tenants/{tenant}/sites/{site}/operations/{id}/cancel` | 200 if the operation is cancelled |

- Both routes need a bearer token with the `packages.test_change` grant on that
  site.
- The submit body is exactly `{"command":"test-change"}`. The service compares
  the text. Another letter case, a space, a second key or another command gets
  400 `invalid_request` and stores nothing. The test change does nothing on the
  site.
- The submit request needs `Content-Type: application/json` and an
  `Idempotency-Key` header of 1 to 128 letters, digits, `_` or `-`. The cancel
  request has no body. A body above 1024 bytes gets 413 `too_large`.
- The same person can send the same key again. The reply names the first
  operation. If a reply is lost or is 503, send the same key again. The same key
  on another site gets 409 `conflict`.
- A site needs an active enrollment and a policy. If not, the reply is 409
  `refused`.
- One person has 5 queued operations at most, and 15 new operations in one hour,
  over all sites of the tenant. One tenant has 20 and 60. Above one of these
  limits the reply is 429 `limited`. Its `Retry-After` header gives the seconds
  until a place is free. See
  [limits on submissions](../docs/engineering/management-state.md#limits-on-submissions).
- A person with this grant can read the state of their own test changes, also
  without `operations.read`. An operation of another person and a missing
  operation both give 404.
- Only the person who asked can cancel, and only while the operation is queued.
- To stop the queued operations of other persons, an operator first suspends the
  site: `enrollments.set` with the state `suspended`. No queued package work or
  test change of that site can then be confirmed, also not after the site is
  active again. New requests for that work are refused until then.
- The second choice is to revoke the token of the person (`tokens.revoke`). It
  stops all queued work that this token asked for, on each site.
- In both cases the operation stays `queued` until its expiry time. Then
  `operations.expire` ends it. `operations.settle` is for work in the state
  `unknown` only. An operator cannot cancel one operation directly
  ([#3915](https://github.com/skyphusion-labs/pagefeather/issues/3915)).
- No route here confirms an operation. A bearer token cannot confirm. A person
  confirms with a passkey on the page `/changes/{tenant}/{site}/{operationId}`.
  A queued test change expires after one hour.
- There is no limit on the rate of reads or of refused requests
  ([#3914](https://github.com/skyphusion-labs/pagefeather/issues/3914)).

## Security headers

Every response from the three hosts has `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer` and `Content-Security-Policy: default-src 'none';
frame-ancestors 'none'`. A page can set its own policy for the last two.

Every response from Cloudflare and Bunny also has `Strict-Transport-Security:
max-age=31536000`, on refusals and unknown paths too. A browser then uses only
HTTPS for this host name for one year after its last visit. The header has no
`includeSubDomains` and no `preload`, so it does not change your other hosts. The
local host uses HTTP and does not send it.

## No caching

Every response from the three hosts has `Cache-Control: private, no-store,
no-cache, max-age=0`, `CDN-Cache-Control: no-store` and
`Surrogate-Control: no-store`. Also keep caches off for these paths in the
provider.

A Bunny Pull Zone, as Bunny makes it, gives the visitor `public, max-age=0` in
place of the header of the service (measured on one live zone on 2026-12-22 UTC).
The install command thus adds one edge rule that sets the header for all paths,
and keeps both cache time values at 0. `install` and `upgrade` then read one
reply of the service and need `no-store` in it. `status` names a zone where the
rule is absent, disabled or different, or where a cache time value is not 0.
The other provider caches are not measured.
Every protected request needs a fresh grant decision.

## Store

The portable store ([#3864](https://github.com/skyphusion-labs/pagefeather/issues/3864))
reaches a hosted host through a driver with `atomic(statements)` and
`read({sql, params})`. The Cloudflare host file opens the D1 driver on its
binding. The Bunny host file opens the Bunny driver from two secrets. Before a
protected route, the service checks the schema version, the schema digest and
the writer row of the store: it must name the store ID and the generation of the
configuration. Without a store identity, with a changed store or with another
store, it answers 503. A running copy keeps a passed check of the version and the
schema. It reads the writer row again for each protected request, which is one
more read of the store. So from the pause of a state move, each copy of the old
service refuses all protected requests with 503, reads too, and never with 401 or
403. If a move is cancelled, the service refuses until it is published again,
because the generation of the store is then a new one. The
local service does the same, and does not start on another store.

A move can land after this check and before the end of the same request. A read
can then give the old rows, or 401 or 403, one time. A write stores nothing: each
write asks for the same writer row in its own transaction.

## Provider account keys

A hosted service never holds a provider account key.

The Worker has one D1 binding and three plain variables: the origin, the store
id and the generation. If you turn the switch on, it also has that variable. It has no secret. If the
Worker environment has a variable with a Cloudflare API token name, every
request gets 503 `forbidden_credential`.

The Bunny script has the same three variables, the switch and two secrets: the
database URL and the database token. A Bunny variable stays until it is set
again, so the switch is always sent, with the value `off` for off. If the script
environment has a Cloudflare API
token name or a `BUNNY...KEY` name, every request gets 503
`forbidden_credential`. If the script cannot list its environment, every
request gets 503 `environment_unreadable`. The list call is not measured on
Bunny.

The name check is a trip wire. It does not find a key under another name. The
exact lists in `cloudflare-config.mjs` and `bunny-config.mjs` are the control.
The install command makes and checks these lists.

## Bundles

`deno run -A management/bundle/build.mjs` builds one bundle for each host in
`management/bundle/dist/` and writes their digests to
`management/bundle/manifest.json`. Use Deno 2.9.9. The bundler is part of that
version. `verifyBundle` in `management/bundle/verify.mjs` checks the files
before an upload. `verifyDeployed` compares what a provider returns. The npm
package holds the bundles and the manifest.

A bundle holds the pages, the passkey routes and the write routes also when the
switch is off. A test makes sure that no bundle holds text of a test or a
fixture. The size of `service.mjs` before and after
[#3926](https://github.com/skyphusion-labs/pagefeather/issues/3926), in bytes:

| Host | Before | Before, gzip | After | After, gzip |
| --- | --- | --- | --- | --- |
| Local | 53,738 | 16,380 | 87,529 | 27,813 |
| Cloudflare | 50,162 | 15,164 | 84,021 | 26,594 |
| Bunny | 56,996 | 17,628 | 90,819 | 29,015 |

### For contributors

The manifest and `dist/` are committed. A change to any file that a bundle holds
changes its digest. A pull request that lands after another one must rebuild on
top of it. The command, from the repository root, is:

```sh
deno run -A management/bundle/build.mjs
```

Commit `manifest.json` and `dist/`. A test rebuilds the bundles, compares them
with the committed files and prints this command when they differ.

## Runtime wiring

A wrapping Worker module can give private adapters in `env.CONTROLLER` and call
`worker.fetch(request, env)` from `hosts/cloudflare.mjs`. Create the object
once per environment. A JSON binding alone cannot supply functions.

A Bunny wrapper calls `serveBunny(BunnySDK, config)` from `hosts/bunny.mjs`.
`config` holds `origin`, `environmentNames` and the adapters. `environmentNames`
is the list of the names of the script variables and secrets. Without a list, the
script answers 503 `environment_unreadable`. The bundle pins
`@bunny.net/edgescript-sdk` 0.13.0 and includes it.

- `auth.lookup(digest)` reads the current record and grants by SHA-256 hex.
  Reject inactive stores and stale generations. Return null for no record.
- `ready()` is the check of the store for each protected request. It throws when
  the store is not, or is no longer, the store of this service, and the route
  then answers 503. A host with `auth` and no `ready` is not built: a Worker
  answers 503 on each path, and `serveBunny` throws. Each of them writes
  `store_check_missing` to the log. `serveBunny` also throws, with `two_stores`,
  for `auth` together with `driver` or `createStore`.
  Adapters that check their store in `auth.lookup` say so with the exact value
  `ready: 'self-checked'`. The service then makes no check of its own, so
  `auth.lookup` must refuse a store that moved. A store from `createStore`
  cannot say this.
- `operations.get(tenant, site, id)` returns the scoped row or null.
  `operations.historyPage(tenant, site, {limit, cursor})` returns
  `{operations, nextCursor}`. Both methods may return promises. Scope all
  queries at the authoritative store. Throw on store failure. Invalid
  cursor and limit errors retain the local adapter messages.
- `revision` is the full lowercase Git SHA of the verified CLI build.
  Bind this to the installed artifact through a trusted release manifest.
  CLI command metadata version and CLI result schema are independent.
  Neither identifies an artifact. The host checks the installed package
  version and grammar. The controller cannot attest the host installation.
- `executor.status(input, {signal})` is an optional private capability.
  The edge sends only command, tenant, site, principal, digest and revision.
  The only command is `site status`. The executor owns target configuration,
  paths, provider secrets and the pinned npm CLI. A missing executor or
  invalid revision returns 503 after authorization.

## Trust and failure handling

Only give the controller a capability authenticated to the intended host.
For a separate host require mutual service authentication and an encrypted
channel. Verify the controller identity and active generation at the host
before invoking statusExecutor. Never expose the object as a public RPC
endpoint. The digest identifies a record and cannot authenticate a service.
The host must use its own revision and authoritative auth adapter. It checks
the command, revision, principal, expiry, revocation and site grant again.
Use one siteStatusService instance on that host across all controllers.

Each controller instance admits four distinct tenant and site pairs, two
for one tenant, and at most 32 outstanding private calls per pair. Every waiter passes its own
edge and host grant checks, even when it uses the same credential. Only the
host shares execution by tenant and site after authorization. If the first
caller loses authority before its host check, it receives 503 unavailable.
It cannot start work for anyone else. An authorized caller can still start
or join work independently. A revoked caller cannot join that result.

Workers isolates do not share memory. The
host enforces the process limit across those callers. Each edge waiter
has 12 seconds. The last disconnect or timeout cancels the shared request.
The adapter must propagate cancellation and settle after cleanup. A slot
remains occupied until settlement. The host bounds the process to 10 seconds
and 65536 bytes. Busy, unavailable and unknown results return 503. Never
retry a dispatch automatically. CLI refusals retain HTTP 200 and code 2.
Only the public status projection crosses the HTTP boundary.

No activation, ownership transfer or approval route exists. No write route
starts an executor. Writes that change a site require independent review, a fenced single writer and an
atomic claim bound to the approved inputs, operation ID and revision.
Preserve retry records and reconcile unknown outcomes before any replay.

## Offline verification

Run `deno test -A management/edge_test.mjs` with Deno 2.9.9. The tests build
both browser bundles and exercise their exports. The first bundle may fetch
the Deno bundler dependency. With a clean npm install under
`$scratch/install/node_modules/pagefeather`, run the following from the repo.

```sh
for target in local worker bunny; do
  deno run -A management/packed-status-smoke.mjs "$scratch" "$(command -v node)" "$target"
done
```

These tests simulate the SDK, service binding and provider responses.
Hosted operation requires an approved change request, isolated test targets,
verified store and service authentication, cache bypass and cancellation
tests, and cleanup of the exact resources created. Keep activation disabled.
