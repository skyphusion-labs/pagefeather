# Controller state transfer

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
