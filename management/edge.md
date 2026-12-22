# Management hosts

One shared handler serves three hosts. The files in [hosts/](hosts/) hold
configuration and wiring only. All three serve the same five GET routes and
OpenAPI document.

| Host | File | Configuration |
| --- | --- | --- |
| Local Deno | `hosts/local.mjs`, started by `serve.mjs` | `PF_MANAGEMENT_SQLITE`, `PF_MANAGEMENT_PORT`, `PF_MANAGEMENT_ORIGIN`, `PF_MANAGEMENT_STATUS_CONFIG` |
| Cloudflare Workers | `hosts/cloudflare.mjs` | variable `PF_MANAGEMENT_ORIGIN`, D1 binding `DB` |
| Bunny Edge Scripting | `hosts/bunny.mjs`, started by `hosts/bunny-main.mjs` | `PF_MANAGEMENT_ORIGIN` |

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

## No caching

Every response from the three hosts has `Cache-Control: private, no-store,
no-cache, max-age=0`, `CDN-Cache-Control: no-store` and
`Surrogate-Control: no-store`. Also keep caches off for these paths in the
provider, including the Bunny Pull Zone. The provider caches are not measured.
Every protected request needs a fresh grant decision.

## Store

The portable store ([#3864](https://github.com/skyphusion-labs/pagefeather/issues/3864))
reaches a hosted host through a driver with `atomic(statements)` and
`read({sql, params})`. The Cloudflare host file opens the D1 driver on its
binding. The Bunny host file opens the Bunny driver from two secrets. Before a
protected route, the service checks the schema version and the digest of the
store. Without a store identity, or with a changed store, it answers 503. Hosted
writes are off (see [install.md](install.md)).

## Provider account keys

A hosted service never holds a provider account key.

The Worker has one D1 binding and three plain variables: the origin, the store
id and the generation. It has no secret. If the
Worker environment has a variable with a Cloudflare API token name, every
request gets 503 `forbidden_credential`.

The Bunny script has the same three variables and two secrets: the database URL
and the database token. If the script environment has a Cloudflare API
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
`config` holds `origin` and the adapters. The bundle pins
`@bunny.net/edgescript-sdk` 0.13.0 and includes it.

- `auth.lookup(digest)` reads the current record and grants by SHA-256 hex.
  Reject inactive stores and stale generations. Return null for no record.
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

Each controller instance admits four distinct tenant and site pairs and
at most 32 outstanding private calls per pair. Every waiter passes its own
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

No submission, activation, ownership transfer or approval route is added.
Future writes require independent review, a fenced single writer and an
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
