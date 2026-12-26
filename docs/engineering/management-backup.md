# Controller backup and inactive recovery

Use the operator API in [backup.mjs](../../management/backup.mjs) from a
trusted controller host. The same methods serve a local operator tool and
a future console. There is no public CLI command, HTTP route, timer or
activation step in this module. No provider has been tested live here.

The private copy of `manage upgrade` is another thing: see
[the way back](../../management/install.md#go-back-to-a-copy).

The archive protects management history only. Recover the WordPress
database, media, package ZIPs and executor files separately. Keep site
code and DNS unchanged during recovery. A backup does not fence a writer.

## Prepare an independent recovery kit

1. Generate 32 random bytes with a cryptographic random source. Keep this
   recovery key in a separate secret store accessible after controller
   loss. Test retrieval from a second host. Keep the key out of the
   controller database, bucket, shell arguments, logs and source tree.
   Losing the key loses the archive. A holder can read and forge archives.
2. Record the source store ID, private bucket, exact prefix, recovery key
   reference, trusted code revision and snapshot version independently.
   Save each verified ID and cutoff in an external inventory. Check it
   before choosing a restore point. Authentication cannot detect a deleted
   newer backup or a rollback of the whole bucket.
3. Restrict storage credentials to this bucket and prefix. Allow listing
   only under the prefix. A recovery reader needs list and get. A backup
   writer also needs conditional put. Grant delete only to the retention
   owner. Keep a single scheduler and retention owner per store. Disable
   lifecycle expiration for these objects. Protect against external deletes
   separately. The adapter cannot check policy or public exposure.
4. For Cloudflare use a dedicated private [R2 binding](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/).
   Disable public endpoints and custom domains. For Amazon use a private
   general purpose bucket, [Block Public Access](https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html),
   ACLs disabled and the expected account ID. Supply an AWS SDK v3 aggregate
   S3 client with scoped credentials. The operator supplies clients and
   credentials outside the snapshot. No provider SDK enters the shared
   controller.
5. Rotate to a new key and prefix together. Verify a new point and a
   clean-host recovery before retiring an old prefix. Retain its old key
   for the lifetime of every required archive.

## Create and inspect backups

Use `management/state-snapshot.mjs` from the reviewed controller revision.
`source` is `{ driver, storeId, host }`: the store driver, the store ID and the
full host name of the management service. The snapshot has format version 4 and
reads a schema version 4 store. An archive with a snapshot of an older version is
refused.
The store can stay in use. If it changes during the read, the backup fails with
`busy`. Run it again. The snapshot module owns the
permitted fields, schema checks, sanitized history and replay protection. Never
pass raw database dumps or a validator that accepts unreviewed request data.

```js
import { controllerBackups } from './management/backup.mjs';
import { r2Storage, s3Storage } from './management/backup-storage.mjs';
import * as snapshots from './management/state-snapshot.mjs';

const storage = r2Storage({ bucket: privateBinding, prefix });
// Alternatively use s3Storage({ client, bucket, prefix, expectedOwner }).
const backups = controllerBackups({
  storage, snapshots, storeId, recoveryKey, source, revision, keep: 3,
});
const point = await backups.backup();
const verified = await backups.verify(point.id);
const points = await backups.list();
const health = await backups.status();
```

Use a nonempty relative prefix made of simple directory names. Supply
the installed revision as a public identifier. Supply the key as a
Uint8Array. Treat all returned metadata as operator-only data.

The archive stores two objects under
`PREFIX/v1/HASH_OF_STORE_ID/UUID`. The suffixes are `.snapshot` and
`.complete`. Each body contains a fresh 12-byte IV followed by Web Crypto
[AES-GCM](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams)
ciphertext and its 128-bit tag. The authenticated context includes
archive version, prefix, store ID and object name. The encrypted manifest
binds snapshot format version, schema, digest, generation, cutoff,
revision, creation time and counts. Each encrypted object is limited to
16 MiB. The host must have enough memory to process the full snapshot.
Object names, sizes and storage times remain visible to the provider.

The writer uploads a unique payload, reads and validates it, then
conditionally creates the completion record. It verifies both again
before returning success. If a reply is lost, run list and verify before
retrying. A completed write can survive a lost reply. A payload without
a completion record is never listed or restored. Inventory reads every
completion and its payload. Budget for those reads.

## Scheduling, failure and retention

Scheduling is off by default. To opt in, set a positive integer
`intervalMs` and have one trusted scheduler await `backups.tick()`.
A local scheduler only runs while the host is on. After downtime, the
next due tick takes one current snapshot. It cannot recover missed
history. A failed upload does not advance the schedule. A completed
upload with a failed prune may require a separate prune retry.

An unreadable completion stops scheduled writes and pruning. A denied
inventory read also stops both operations. Monitor failures externally.
There is no automatic quarantine. Preserve the objects and independent
inventory. Check access, prefix and key before investigating individual
failed IDs. If those checks pass, a manual backup can still create a
verified point without pruning. Verify it independently. Resolve damaged
objects through an authorized recovery procedure before resuming retention.

The default retention count is three. Scheduled backup calls prune after
verification. For manual retention use `await backups.prune()` separately.
The minimum is one. Retention orders by writer generation, cutoff time,
creation time and ID. Within one generation this relies on a reliable
clock. A future creation time can delay the schedule. A regressed
generation or clock can put a new upload outside the retained set.
Check the returned removed IDs and verify the retained point before
recording it in the external inventory.

Retention refuses pruning on verification failure, checks
the newest retained copy again before each removal, and deletes an old
completion before its payload. A crash after payload upload but before
completion leaves an encrypted orphan. The same happens if deleting
the payload fails after the completion was removed. Neither listing
nor pruning discovers these unmarked objects. They can incur storage
charges. There is no broad prefix sweep. Preserve them until an authorized
operator matches exact IDs to the inventory and verifies a retained copy.
Versioned buckets can retain noncurrent objects after a delete.

Monitor the returned or thrown outcome outside the controller. Status
reports the latest verified point, last verification time, invalid
completion IDs and the last local failure. Last failure is process-local.
A verification timestamp is not a freshness guarantee. Compare the
cutoff and generation to the independent inventory. List returns only
verified points. Check status before interpreting an empty list.

| Code | Operator response |
| --- | --- |
| configuration, size | Check key length, scope, ID, policy and archive size. |
| storage | Check private access and connectivity. Inspect completions before retrying. |
| integrity, incompatible, snapshot | Preserve objects. Check key, store, revision and schema. Try an earlier verified point. |
| busy, authority, bindings, reconcile | Stop. Resolve writer ownership, work in progress and missing bindings. |
| stage | Quarantine the inactive destination. Verify its identity and use an empty target. |
| retention | Verify the latest point and inspect exact remaining objects before another prune. |
| backup | Treat an unexpected failure as unverified. Do not activate or prune. |

## Recover without the source

Use a clean host with trusted controller code and the independent kit.
Recover the original storage access separately. Recreate the same
storage adapter and prefix. The source database is unnecessary. The
destination must be a new empty store with independent identity,
no routes and no execution: `{ driver, storeId, host }` for a new store that
`migrateStore` made. Do not point a running service at this store.

```js
const reader = controllerBackups({ storage, snapshots, storeId, recoveryKey });
const available = await reader.list();
const plan = await reader.preview(id);
```

Compare the chosen ID, source identity, schema, revision, counts,
generation and cutoff with the external inventory. Inspect exclusions
and required reconciliation. The revision comes from the authenticated
completion. The snapshot has no independent revision field.
Use `preview(id)` for a dry run. It does no import. Calling `restore(id)`
without a destination fails with `authority`. For a drill, stop
here or stage into a disposable inactive destination only.

```js
const staged = await reader.restore(id, destination, { expectedStoreId });
```

The destination ID comes from the operator, never the archive. Restore
rechecks the archive and delegates to the snapshot module for inactive
staging and readback. Inspect counts, effective grants, consumed approvals,
retained retry keys and partial or unknown outcomes. No recovery operation
activates a controller or replays work.

Before any separate cutover, independently fence the old controller and
workers including restart. Reconcile all later grants, revocations,
submissions and outcomes. Invalidate pending approvals. Re-enroll access
credentials and rebind provider accounts, site records, host paths,
executor identity and artifacts. Require fresh authorization. If any
effect or writer is uncertain, keep access and execution disabled.

**A restored backup cannot become active.** Activation of a copy needs a source
that was paused before the snapshot, and it needs that source to retire it. See
[the limits of a move](management-state.md#limits-of-a-move). An operation can
have run after the backup, and an active copy could repeat it. Recovery after
the loss of the source is not part of this version. The copy is for reading.

## Offline drill and hosted prerequisites

Run `deno test management/backup_test.mjs` from the repository root.
The [fixtures](../../management/fixtures/backup-storage.mjs) implement
in-memory R2 binding and S3 client calls. Use a new reader without source
or revision. Inject `failNext('put', '.snapshot', true)` to lose the payload
reply or `failNext('put', '.complete')` to interrupt publication. Confirm
the prior point verifies, the target is unchanged and no second writer
exists. The focused tests use a snapshot double. #3549 owns independent
controller, SQLite and backend integration.

For each hosted drill the operator must first obtain a change request
and approval for the account, cost, private disposable bucket, unique
prefix, temporary roles, destination and cleanup. Verify access from a
clean host and public denial independently. Record object IDs, versions,
cutoffs and outcomes without keys or records. Remove only the approved
test objects and versions, empty disposable bucket and roles. Revoke
temporary access and verify removal. R2, S3, D1 and Bunny hosted recovery
remain unverified.
