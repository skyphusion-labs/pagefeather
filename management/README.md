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

The authorization helper must run on each request. The caller must
derive the target site and action from the route and validated request.
A store error denies access. Do not log bearer tokens or database
credentials. This component alone does not provide tenant execution
isolation.

Run the component tests with `deno test -A management/*test.mjs`.

## Local HTTP service

Initialize schema.sql in the database selected by PF_MANAGEMENT_SQLITE.
Start with `deno run --allow-env=PF_MANAGEMENT_SQLITE,PF_MANAGEMENT_PORT --allow-read --allow-write --allow-net=127.0.0.1 management/serve.mjs`.
The service binds to loopback on port 8080 unless PF_MANAGEMENT_PORT is
set. The current routes expose health, OpenAPI and authorized operation
reads. Submission and execution remain disabled until the CLI metadata
and approval contracts are available.

## Operation retention

Idempotency keys and request digests remain valid for the lifetime of the
operation store. Pruning removes payloads from completed and refused
operations only. It retains their IDs, keys, digests and states so a
retry cannot enqueue another operation. Failed, partial and unknown
operations retain their evidence for reconciliation. Removing a store
also removes its retry protection. An operator must reconcile outstanding
operations before replacing the store.
