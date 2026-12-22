# Controller state

## Store contract

`management/store.mjs` holds all SQL and all rules of the management store,
one time. A provider supplies only a driver, and `management/store-driver.mjs`
defines it:

- `driver.atomic([{ sql, params }])` runs the statements in order, as one
  transaction in one request. It gives one `{ rows, changes }` for each.
- `driver.read({ sql, params })` reads from the primary.
- `StoreError('unavailable')` means that nothing was stored.
  `StoreError('unknown')` means that the reply was lost.

The only driver today is local SQLite, `sqliteDriver` in
`management/sqlite.mjs`. D1 and Bunny DB have read adapters only.

The first statement of each write decides. It adds the audit row, and its
WHERE clause holds every condition of authority: the writer, the token, the
grant, the state, the revision and the expiry. The later statements act only
if that row exists. If one of them changes no row, the transaction stops. Thus
no change exists without its audit row, and no part of a change is visible.

The caller makes a claim ID for each write, and the audit row stores it. After
an unknown result, call `resolve(claimId)`. If the row exists, the write won.
If it does not exist, the result stays unknown, because the request can still
arrive. Never send the change again with a new claim ID.

The database clock decides each expiry. The clock of the host does not.

## Writer authority

The table `writer_authority` has one row: the store ID, a generation and a
phase. Each write checks all three. `writers.advance` moves the generation, and
then each write of the old generation changes nothing.

## Audit record

A trigger refuses an update or a delete of an audit row. Each row holds the
digest of the row before it, so a lost or moved row is visible. The digest
does not cover the time. A person who can write to the database can drop the
triggers and make a new chain. The audit record does not protect against that
person.

## Schema version 2

`management/schema.sql` creates version 2. The service does not create or
change tables. At startup it refuses each other version, and a store whose
tables, indexes or triggers are not those of version 2.

To move a version 1 store:

1. Stop the service.
2. Make a backup of the database file.
3. Run `node management/migrate.mjs /absolute/path/auth.db`.
4. Start the service.

The migration is one transaction. A failure leaves the version 1 store as it
was. Version 2 permits one running or unknown operation for each site. If a
version 1 store has more, the migration fails. Decide the result of that work
first. The migration also fails if a table, index or trigger is not one that
version 1 made. It compares them before it commits, so the store stays version 1.
This includes the table `controller_store_identity`, which the transfer code
below can add. Queued work from version 1 has no expiry time, so it can be cancelled or
expired, but it cannot start.

A store that the migration made has the same tables, indexes and triggers as a
new store. `SCHEMA_DIGEST` in `management/schema.mjs` is the digest of all of
them. A change of `schema.sql` must also change that value, and a test compares
the two. The digest covers the schema, not the rows.

## Limits of the store

- The local driver is tested on a disposable database file. No test has run
  this contract on a live D1 or Bunny DB.
- Bunny DB can lose a confirmed write if its primary fails. The time limit is
  10 seconds or 4096 frames. No write adapter for Bunny DB exists yet.
- Snapshot, restore and transfer do not support version 2. They refuse it. The
  text below is about version 1 stores only. A backup of a version 2 store is a
  copy of the database file with the service stopped.

# Controller state transfer

This part applies to schema version 1 only. A version 2 store is refused, as a
source and as a destination.

The logical format in `management/state-snapshot.mjs` has version 1. Its
envelope contains the format, version, source store ID, cutoff generation and
Unix millisecond observation time, tables, row counts and a SHA-256 digest.
The digest covers canonical JSON of every other envelope field. It detects
changes and does not authenticate or encrypt the archive. The archive owner
must protect and authenticate the envelope before accepting it.

The exported inventory `STATE_TABLES` specifies the exact columns and
nullable types for schema_version, tenants, principals, tokens, sites,
grant_actions, grants, operations and approvals. Store identity and controller
identity are separate. The store identity and the authority database are
provisioned independently and never copied as table data. Unknown tables,
columns, versions, broken references and duplicate logical keys are refused.

Operation request bodies are always omitted, including nested values.
Operation IDs, scoped retry keys, request digests, states, timestamps and
action and credential references remain. Results are reduced to the
`publicResult` projection. Unreadable legacy results are omitted. Import
rejects request bodies and results outside that projection even when the
envelope digest is valid. Token digests and approval history are sensitive
and must stay inside the protected archive. Copied tokens are revoked at
the cutoff unless already revoked. Live sessions, provider credentials and
host paths are not transferred. Rebind sites and enroll new credentials
separately. Queued operations need external reconciliation and fresh
authorization; their missing request bodies cannot be replayed. Partial
and unknown outcomes remain available for investigation and must never be
automatically replayed.

## Local adapter and operator procedure

`readSnapshot` reads a consistent SQLite transaction. An active snapshot
is useful for inspection or backup. A handoff requires a paused snapshot
at the current authority generation. `stageSnapshot` validates the envelope,
requires an independently supplied destination store ID, and stages into
an empty inactive store. SQLite imports in one transaction and checks the
result. A failed import rolls back. An occupied destination is refused.
Restore alone never activates a controller.

The migration functions preview the source, destination and required site
bindings. Pause requires an exclusive authority and no running operations.
After pausing, export and stage, compare the records and grants, confirm
the site bindings, then transfer the authority to the destination
controller and increment the generation. Both shared and separate store
handoffs revoke source tokens. A shared store transfers authority
without copying rows. A stale lease cannot
write through the adapter. Every write and claim must use the same
authority and `runWrite` fence. A controller with direct database access
can bypass this fence, so activation is unsafe until all write paths
are covered and access to the coordinator is controlled.

The lease is a plain state record and is not a secret or authentication
credential. Restrict coordinator access to trusted controllers. Provision a
unique store ID for each physical store. Reusing an ID can make a separate
database appear to hold authority and prevent staging.

The snapshot layer checks that a destination reports generation zero and
contains no controller rows before staging. The adapter must repeat both
checks atomically with its import. Validation returns a detached copy so
the caller cannot change the validated data while staging is in progress.

If export or import fails, leave the source paused while investigating.
Resume the source with a new generation and revoke its tokens when it is
safe to abandon the transfer. An interrupted stage may require a new empty
destination. Before a destination write is attempted, rollback can restore
the previous authority. After any attempted write, reconcile or perform a
verified reverse transfer to a new empty store. If the source is lost,
a protected backup can be staged for inspection, but its historical cutoff
cannot establish exclusive authority or account for later writes.

## Limits

The SQLite coordinator serializes cooperating writers with a separate
database. It records write intent before executing a write so interruption
conservatively blocks rollback. The coordinator and store do not share a
distributed transaction. A crash during token revocation may leave tokens
revoked while authority remains paused. Resume and re-enroll after
inspection. Never treat a failed handoff as proof that no change occurred.

Activation is disabled by default and is available only for explicitly
enabled transient SQLite fixtures. No production controller is wired to
the fence. D1 and Bunny write adapters and their atomicity guarantees
remain unverified. Do not enable live activation until the controller
integration, provider guarantees and independent review are complete.
