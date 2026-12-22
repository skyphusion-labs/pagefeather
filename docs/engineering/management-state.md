# Controller state

## Store contract

`management/store.mjs` holds all SQL and all rules of the management store,
one time. A provider supplies only a driver, and `management/store-driver.mjs`
defines it:

- `driver.atomic([{ sql, params }])` runs the statements in order, as one
  transaction in one request. It gives one `{ rows, changes }` for each.
- `driver.read({ sql, params })` reads from the primary.
- `StoreError('unavailable')` means that this request stored nothing. If the
  network delivered it twice, the first copy can be stored.
  `StoreError('unknown')` means that nobody knows, for example because the reply
  was lost.
- Each call of a hosted driver, also a read, ends after 15 seconds. Without a
  reply a write is `unknown` and a read is `unavailable`.

The drivers for D1 and Bunny DB refuse a read that is not one plain SELECT, WITH
or `PRAGMA table_info` before they send a request. This is a check of the text.
Bunny DB also rolls back each read. D1 has no read-only call and no rollback, so
D1 itself does not prevent a write in a read. If D1 reports a write for a read,
the driver gives an error, but the change is stored then.

The service uses only the local driver, `sqliteDriver` in
`management/sqlite.mjs`. `management/d1-driver.mjs` and
`management/bunny-driver.mjs` are the drivers for D1 and Bunny DB. Their writes
are off until the [race test](management-race.md) passes live at the reviewed
commit.

The first statement of each write decides. It adds the audit row, and its
WHERE clause holds every condition of authority: the writer, the token, the
grant, the state, the revision and the expiry. The later statements act only
if that row exists. If one of them changes no row, the transaction stops. Thus
no change exists without its audit row, and no part of a change is visible.

The service makes each claim ID, one for each write, and the audit row stores
it. It does not take a claim ID from a request. After an unknown result, call
`resolve(claimId)`. If the row exists, the write won. If it does not exist, the
result stays unknown, because the request can still arrive. You can then send the
same input again with the same claim ID. The change runs at most one time, and the
answer can be `unknown` again. Do not send the change again with a new claim ID.

After `unavailable` from the driver, the store reads the claim row. During a short
outage that read fails too, and the result is `unknown`.

The network can deliver one request two times. The second copy changes nothing.
If the caller gets the reply of the second copy, the result is usually `unknown`,
and `resolve` finds the stored change. `submit` finds the operation itself and
gives `existing`. If the first copy is not committed yet when the second one
fails, the read finds no row and the result can be `unavailable`. The read makes
this less likely and does not exclude it.

A claim ID of other work changes nothing and gives `unavailable`. The store
compares the event, the tenant, the site, the subject and the actor. It does not
compare the other input, such as a lifetime, the principal of a new token, a
result or a revision. If only that input differs, the result is `unknown`, and
`resolve` gives `won` for the first input.

The database clock decides each expiry. The clock of the host does not.

Only `management/store.mjs` and `management/schema.mjs` write to a version 2
store. A test reads the other modules of `management/` and fails if one of them
contains a write. `operationStore` in `management/operations.mjs` only reads.
`management/state-sqlite.mjs` writes version 1 stores, and it refuses a version 2
store.

The operator methods `tenants.add`, `principals.add` and `sites.add` make the
first rows of a tenant. `sites.list(tenant)` gives the sites of a tenant.
`grants.list(tenant, site)` gives the grants of one site.

The request, the digest and the action of an operation are permanent. A trigger
refuses a change. It permits only that the request text becomes empty.

## Limit on challenges

Any person who can open a page can ask it for a challenge. Therefore one
operation, and one registration link, can have at most 5 live challenges. The
statement that adds the challenge counts them. At the limit it adds nothing: no
challenge and no audit row. An expired or used challenge does not count.
`challenges.retryAfter` gives the milliseconds until the oldest live challenge
expires, or `null` below the limit. An unknown operation or link also gives
`null`.

`challenges.startedWith` tells if one challenge and one passkey started an
operation. A repeated confirmation needs this. It reads the used challenge and the
audit row of the claim that started the operation. It checks no expiry.

Each new challenge also removes at most 10 expired challenges that were not
used. The audit rows of those challenges stay.

## Limits on submissions

| Limit | One tenant | One person of that tenant |
| --- | --- | --- |
| Queued operations | 20 | 5 |
| New operations in one hour | 60 | 15 |

The limit of a person counts all their tokens, sites and actions. It is one
quarter of the limit of the tenant. Thus one person cannot stop the others, and
four persons together can still reach the limit of the tenant. A person confirms
queued work one operation at a time, so five in the queue are enough. Fifteen in
one hour is one operation each four minutes. These numbers are choices, not
measurements. They are constants in `management/store.mjs`.

The statement that adds the operation counts all four, so all instances of the
service share the limits. At a limit `submit` adds no operation and no audit row
of a submission. It gives `limited` and `retryAfter`: the milliseconds until each
limit that refused has a free place. If more than one limit refused, it is the
longest wait. A place can be free earlier, for example after a cancel. It can
also be taken by another person first.

A cancelled, refused, expired or started operation gives its place in the queue
back. The limit for one hour counts each new operation, whatever became of it.
A retry adds nothing, so it does not count, and it gives the first operation
also at a limit.

## End of a test change

`operations.completeTest` ends a confirmed test change as `completed`. No
executor runs, because the test change does nothing. The deciding statement
checks that the operation runs, that the caller names the claim that started it,
that the audit row of this claim is a confirmation of this operation by passkey,
that the action is `packages.test_change`, and that the writer is current. It
cannot end other work.

A service can stop between the confirmation and the end. Then the test change
stays `running`, and no other operation can start on its site.
`operations.completeLeftTest({ tenant, site })` ends it, with the same checks.
It gives `none` if no test change runs there. It is safe to call it again.
`submit` calls it before it adds the operation, also if it then refuses the
submission. If this step fails, `submit` continues. A confirmation must call it
first, because it needs a free site. A read must never call it.

## Writer authority

The table `writer_authority` has one row: the store ID, a generation and a
phase. Each write checks all three. `writers.advance` moves the generation, and
then each write of the old generation changes nothing.

A service takes its store ID and its generation from its own configuration. It
must never read the generation from the store. A service that does so would
follow each move of the authority, and then no move could stop it.
`managementStore` refuses to start without a generation. A test fails if a
module of the service reads `writers.get` or the table `writer_authority`. The
operator tool can read them, to compare the store with its own record.

## Audit record

A trigger refuses an update or a delete of an audit row. The digest of a row
covers its claim ID, event, tenant, site, subject and actor. Each row also holds
the digest of the row before it.

The actor says who acted:

| Actor | Meaning |
| --- | --- |
| `operator:<name>` | A person at the operator command |
| `token:<digest>` | A bearer token |
| `approval:<approval ID>` | The approval that started the work |
| `passkey:<credential ID>` | A passkey that confirmed or refused |
| `link:<digest>` | A registration link |
| `service:test-change` | The service, when it ends a confirmed test change |
| `page:<name>` | A page that asked for a challenge. The person is not known yet |

`audit.verify()` reads the rows in order and reports the first bad row. The
reason is `digest` if the row does not agree with its own digest, and `previous`
if it does not follow the row before it. If all rows are good, it gives:

- `count`: the number of rows
- `last`: the digest that the last row holds
- `full`: one digest of all these rows in order, with each column, also the time

The store never holds `full`. Write down `count` and `full` in a place outside
the store. Later, run `audit.verify({ count })` with the count that you kept. It
stops at that row, so new rows do not matter. If `full` is not the value that you
kept, an old row changed. If the store has fewer rows than that, the reason is
`count`.

`audit.verify()` alone has these limits. The kept `count` and `full` are
necessary to find these changes:

- A party who can write to the database can drop the triggers, change a row and
  repair the digests. `verify()` then says that all rows are good. The digests
  have no secret key, and `last` can stay the same.
- The digest that a row holds does not cover the time of the row or the digest
  of the row before it.
- If the last rows are lost, the other rows are still good.

A kept value protects only the rows that it counted. It does not show a change
that was made before you wrote it down.

## Schema version 2

`management/schema.sql` creates version 2. The service does not create or
change tables. At startup it refuses each other version, and a store whose
tables, indexes or triggers are not those of version 2.

Version 2 is in no release yet, so it can still change without a new number. The
service refuses a version 2 store that an earlier commit made, because its
tables, indexes or triggers are different. No migration exists for such a store.
Make it again.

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
below can add. The check does not see a table whose name starts with `_`,
`sqlite_` or `libsql_`, so a version 1 store with such an extra table still
migrates. Queued work from version 1 has no expiry time, so it can be cancelled or
expired, but it cannot start.

A store that the migration made has the same tables, indexes and triggers as a
new store. `SCHEMA_DIGEST` in `management/schema.mjs` is the digest of all of
them. A change of `schema.sql` must also change that value, and a test compares
the two. The digest covers the schema, not the rows.

## Limits of the store

- The local driver is tested on a disposable database file. The D1 and Bunny DB
  drivers passed this contract only on offline copies. Each one also passed the
  live [race test](management-race.md) once, at an earlier commit.
- Bunny DB can lose a confirmed write if its primary fails. The time limit is
  10 seconds or 4096 frames.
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
the fence. One live race pass for each of D1 and Bunny DB is not enough to
turn on writes. Do not enable live activation until the controller integration, provider guarantees and independent review are complete.
