# Read-only management controllers

The local console and persistent container use serve.mjs with local SQLite.
The two edge entry points use the same five GET routes and OpenAPI document.
They require Web Crypto, Fetch, AbortSignal.any and AbortSignal.timeout.
Keep caches off for these paths, including the Bunny Pull Zone. Every
protected request needs a fresh grant decision.

## Runtime wiring

Worker hosts import the default export from worker.mjs and call
`worker.fetch(request, { CONTROLLER: config })`. Create config once per
environment. It is a private object of adapters. A JSON binding alone
cannot supply functions. Without adapters only public reads work.

For a Bunny standalone script, initialize the same config once and call
`serveBunny(BunnySDK, config)` from bunny.mjs. Supply BunnySDK from
`@bunny.net/edgescript-sdk`. The adapter registers the handler through
`BunnySDK.net.http.serve`. No SDK or provider credentials ship in the
controller bundle.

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
