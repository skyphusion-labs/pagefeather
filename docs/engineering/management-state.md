# Controller state

## Store contract

`management/store.mjs` holds all SQL and all rules of the management store,
one time. A provider supplies only a driver, and `management/store-driver.mjs`
defines it:

- `driver.atomic([{ sql, params }])` runs the statements in order, as one
  transaction in one request. It gives one `{ rows, changes }` for each.
- `driver.read({ sql, params })` reads from the primary.
- `driver.work` is the work that the store can queue and start there. With no
  value the store takes none.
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

The local host uses the local driver, `sqliteDriver` in
`management/sqlite.mjs`. `management/d1-driver.mjs` and
`management/bunny-driver.mjs` are the drivers for D1 and Bunny DB. Both can write,
because both passed the live [race test](management-race.md). The Workers host
and the Bunny host use them. On Bunny DB the store takes only the test change
([why](management-race.md#only-the-test-change-on-bunny-database)).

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

Only `management/store.mjs` and `management/schema.mjs` write to a store that a
service uses. `management/state-snapshot.mjs` fills an empty store with a copy.
A test reads the other modules of `management/` and fails if one of them
contains a write. `operationStore` in `management/operations.mjs` only reads.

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

## Add a site

The store can hold a request for a new site, and its approval and run (#4327).
The local service can run it: see
[site add](../../management/README.md#site-add). Its
[HTTP routes](../../management/README.md#site-add-routes) submit, approve, look
up and cancel it.

A site has a state: `pending`, `active` or `removed`. No command writes `removed`
yet. A site that `sites.add` or an
earlier schema made is `active`. A pending site takes no grant, enrollment,
policy or other operation.

A removed site takes no work of any kind. Its row and its history stay, and its
name is not free. See [removed sites](#removed-sites).

A host passes the list of commands that it can execute as `commands` in the
store identity. The list is closed and empty by default. The only entry is
`site-add`. The driver does not decide it. A host without that entry accepts no
add, and it does not approve or start one that another host stored.

| Step | Rules |
| --- | --- |
| Submit | The grant `sites.add` for the tenant. The request is `{"command":"site-add","name":"<name>"}`, and the name is the site of the operation. The audit row, the pending site and the operation are one transaction. The site row keeps the ID of the operation in `add_id`. A name that the tenant has is refused |
| Approve | The grant `sites.add.approve` for the tenant, and another principal. The call names the digest that the approver saw, and the store compares it |
| Claim | The same configuration revision as the approval. One add runs for a tenant at a time, and two for the store. An add in the state `unknown` also holds the place of its tenant, until an operator settles it |
| Cancel or expiry | If the add never ran, the pending site is removed. The name is free |
| Finish | `completed`, `refused`, `failed`, `partial` or `unknown`. Only `completed` makes the site `active`, and only while the site is pending and its `add_id` is this operation or empty. If not, the store refuses `completed` and the service stores `unknown`. `refused` and `failed` name no step. `completed` and `partial` name one step or more |
| Start of the service | `recoverAdds` sets each running add to `unknown` |

The result of an add has the site name, the state word and a list of step words.
The words are `probe`, `reservation`, `database`, `bucket`, `kv`, `packs`,
`script`, `route` and `install`. The store refuses each other word and field.

An operator settles an add in the state `unknown`, `refused`, `failed` or
`partial` with one evidence word:

| Evidence | New state | Effect on the site |
| --- | --- | --- |
| `nothing_left` | `refused` or `failed` | The pending site is removed |
| `site_answers` | `completed` | The site is `active` |
| `left_as_named` | `refused`, `failed` or `partial` | The site stays pending, and its name stays taken |

The site must be pending, and its `add_id` must be this operation or empty. There is
one exception: an add in the state `unknown` that does not own a pending site row
takes `left_as_named`, and no other evidence. This changes no site. It ends the hold
on the tenant.

A tenant can submit 10 adds in an hour, and a person 5. The
[limits on submissions](#limits-on-submissions) also apply.

`operations.getAdd` gives one add to its requester, and to a holder of
`sites.add` or `sites.add.approve` on the tenant. `sites.list` gives the state
of each site.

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

## Schema version 4

`management/schema.sql` creates version 4. The service does not create or
change tables. At startup it refuses each other version, and a store whose
tables, indexes or triggers are not those of version 4. So a service of an
earlier version refuses a version 4 store.

Version 4 adds the state `removed`, five columns of `sites` that can be empty, two
indexes and the eight [reserved words](management-authorization.md#grants).

| Column of `sites` | Meaning |
| --- | --- |
| `account_id`, `worker_name`, `worker_id` | The Worker of the site. All three are set, or none |
| `nonce` | The tag of the claim that made the Worker. It is not a secret |
| `add_id` | The ID of the site add that made this row |

A completed site add writes the first four, and only for the Worker that its
own claim check proved. This write is in the transaction of the outcome. It is
optional: it changes a row that is active and has no identity, and no other row.
If another site that is not removed has the Worker ID or name in the account,
the site keeps no identity and the add completes. Sites of an older version and
sites that an operator added have none. Two sites that are not removed cannot have the
same Worker ID or Worker name in one account. No public reply, result or audit row
has a value of the four identity columns. `add_id` is not one of them: it is the
operation ID of the add.

A migration from version 3 keeps the state of each site. From version 1 or 2 each
site becomes `active`. The new columns stay empty, because the store does not guess.

To move a store of an older version:

- With an install record, use
  [`pagefeather manage upgrade`](../../management/install.md#move-to-a-new-store-version).
- For a store file with no record:
  1. Stop the service.
  2. Run `node management/migrate.mjs /absolute/path/auth.db`. It prints what will change.
  3. Run it again with `--confirm-store-version 4`. A version 1 store also needs `--port` with the
     port of the service, to see that it is stopped. `--drop-reserved-grants` deletes the grants of
     reserved words.
  4. Start the service.

`migrate.mjs` needs Node 22.16 or later. It refuses a store that is part of a store move that is not
finished. It makes a private copy in the folder `copies` beside the store and prints its path and
SHA-256. No record names this copy, so `restore` does not take it. To go back, stop the service,
delete the store and its `-wal`, `-shm` and `-journal` files, and put the copy in the place of the store
by hand. **No command then lists the rights that come back**: each token, grant and passkey that you took
away after the copy is there again, and you must take it away again. The writer generation does not
change, so an old start command works again too.

`migrateStore` takes no store above version 0 without a checked copy. The batch of the move first
compares the head of the audit trail and the writer row with those of the copy, so a write after the
copy cancels the move. A version 1 store has no audit trail: there every table is compared again.
If the move is refused, the command prints one cause: `already_moved`, `late_write`,
`store_altered` or `unknown`.

`restore` gives the store the next writer generation, so a service or a start command of an earlier
generation gets `wrong_store`. A store of version 1 has no writer row, so this is true for it only after
the next `upgrade`. It is not true for a store that you put back by hand.

The migration is one transaction. A failure leaves the store as it
was. Version 2 and later permit one running or unknown operation for each site. If a
version 1 store has more, the migration fails. Decide the result of that work
first. The migration also fails if a table, index or trigger is not one that
version 1 made. It compares them before it commits, so the store stays version 1.
This includes the table `controller_store_identity`, which the transfer code of
version 1 could add. The check does not see a table whose name starts with `_`,
`sqlite_` or `libsql_`, so a version 1 store with such an extra table still
migrates. Queued work from version 1 has no expiry time, so it can be cancelled or
expired, but it cannot start.

A store that the migration made has the same tables, indexes and triggers as a
new store. `SCHEMA_DIGEST` in `management/schema.mjs` is the digest of all of
them. A change of `schema.sql` must also change that value, and a test compares
the two. The digest covers the schema, not the rows.

A change of the column `state` in a later version must first drop the indexes
`sites_worker` and `sites_worker_name`, because both use that column.

## Removed sites

These rules are written before the code that removes a site. That code must obey them.

1. A command that updates or removes a Worker reads the Worker by `worker_name` in
   `account_id` just before it acts. It refuses unless the three identity values are
   set, the account is the account of the tenant profile now, the ID of the live
   Worker is `worker_id`, and the live Worker has the tag of `nonce` when `nonce` is
   set. It never acts by name alone, and it never corrects the stored values. The
   account compare uses lower case on both sides. An update where the upload
   worked and the tag check failed is stored as `unknown`.
2. The row of a removed site is never deleted. Its history needs it.
3. The removal is one transaction. It deletes each grant of the site except
   `operations.read`, and each passkey. It suspends the enrollment, sets the policy
   to no self confirmation, and adds 1 to both revisions. It ends queued work, open
   links, pending registrations, challenges and approvals.
   The batch that sets `removed` must do all of this. A contract test must read the
   enrollment, the passkeys, the grants and the queued work after that write. Then a
   store that the service made always passes its own snapshot check.
4. The removal deletes the add folder of the site. A completed add cannot be handed
   over when its site is not active or when the row has another `add_id`.
5. A name is used again only by an update from `removed` to `pending`. The update
   clears the identity and sets a new `add_id`. It is refused while a grant, a
   passkey, an open link, a pending registration, an unused challenge or approval, an
   open operation, an active enrollment or a policy with self confirmation is left.
   An open operation is one that is queued, running or unknown.
6. If the new add did not run or left nothing, the row goes back to `removed`. This
   includes the copy that a state transfer makes.
7. After a name is used again, a person sees only the history from the audit row of
   the present `add_id`. An `add_id` of NULL means no filter. After a name is used
   again, an operation with no submit row is old.
8. Before the first removal, the writer generation must change, so that a service of
   an older version cannot write.
9. A restore of a copy that was made before a removal brings the site back as it was
   in the copy, with its rights. So a site that was removed after the copy must be in
   the list of the rights that come back, which
   [`restore`](../../management/install.md#go-back-to-a-copy) shows.
10. No code acts on `confirmed` alone: rule 1 applies each time. The tests of the
    update and removal code need a row whose stored Worker ID is not the ID of the
    live Worker.

## Limits of the store

- The local driver is tested on a disposable database file. The D1 and Bunny DB
  drivers passed this contract only on offline copies. Each one also passed the
  live [race test](management-race.md), which has one case of this contract.
- Bunny DB can lose each confirmed write of the last seconds if its primary fails,
  for example a token revocation or a new writer generation. See
  [which writes, and what an owner must do](management-race.md#writes-that-bunny-database-can-lose).
- A [move](#move-the-state-to-another-store) needs the source store.

# Move the state to another store

`management/state-move.mjs` moves the state of one store to another store. Each
of the two can be SQLite, D1 or Bunny DB, because the code uses only the
[driver](#store-contract). The moves are tested with SQLite. The
[live move test](management-race.md#the-test-of-a-state-move) passed on D1 and on
Bunny DB, the last time at `468b28b2`
([newest result](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7973826558),
[first result](https://github.com/skyphusion-labs/pagefeather/issues/3543#issuecomment-7937814041),
[second result](https://github.com/skyphusion-labs/pagefeather/issues/3543#issuecomment-7939368940),
[third result](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7941832715)).
The other side of each move was
a local SQLite store. The writes of both hosted drivers are
on. A store on Bunny DB starts
[only the test change](management-race.md#only-the-test-change-on-bunny-database).

`pagefeather manage move-store` calls this code, from the computer of the
operator. It moves only between two stores of the same provider. No HTTP route
calls it.

## Steps of a move

A side of the move is `{ driver, storeId, host }`. `host` is the full host name
of the management service. Each store needs a store ID of its own. Never use an
ID for a second store.

1. Make the new store with `migrateStore`, and do not write to it.
2. `previewMove({ source, destination, bindings })` changes nothing. It shows
   the store IDs, the generation, the number of rows, the work that is running,
   queued or not known, the sites with no binding on the new side, and what is
   not copied. Go on only if `canPause` is true.
3. If the source is Bunny DB, first
   [compare it with your own record](#compare-the-source-with-your-own-record).
   Do this while the source still takes writes. Then stop the services that use
   the source, and compare one more time.
4. `pauseSource({ source, generation, claimId, actor })` stops each write of the
   source. It is refused while an operation runs. Finish that operation, or
   settle it, first.
5. `readSnapshot(source)` gives the snapshot of the paused store.
6. `stageSnapshot(destination, snapshot, { expectedStoreId })` fills the new
   store. The copy is paused, so it takes no write. If the step stops, run it
   again with the same snapshot. Another snapshot is refused.
7. `activateMove({ source, destination, snapshot, bindings, claimIds, actor })`
   compares the copy with the snapshot and the snapshot with the source. Then it
   retires the source, reads that back, and opens the copy. It gives the new
   generation.
8. Set the store ID and the generation in the configuration of the new service,
   and start it.
9. Make new tokens. All old tokens are revoked, on both sides.
10. [Enable each passkey again](#enable-a-passkey-again), one at a time.

`claimIds` is `{ retire, open }`. Make them with `newClaimId()` and write them
down before the call. If a step says that it is not confirmed, run the same step
again with the same input. It finds the parts that are done.

At each moment at most one of the two stores takes writes. Between the two parts
of step 7 none does.

To move the state back later, do the same steps in the other direction, into a
new empty store. The old source stays retired.

### Compare the source with your own record

Bunny DB can lose a change that it confirmed, and no step of the move finds that.
So do this before step 4, because a paused store takes no repair.

1. Compare the tokens, grants, passkeys, enrollments and policies in the source
   with your own record of the changes that you made.
2. Do each lost change again with the store of the source. Use the current
   generation, and a new claim ID from `newClaimId()` for each call:

   | Lost change | Call |
   | --- | --- |
   | A token was revoked | `tokens.revoke` |
   | A grant was removed | `grants.remove` |
   | A passkey was disabled | `passkeys.disable`, also when the passkey is off |
   | An enrollment was changed or suspended | `enrollments.set`, with the revision that is in the store now |
   | A policy was changed | `policies.set`, with the revision that is in the store now |

   Each call must give `won`. With another answer, read the store again before
   you go on. No CLI command does this yet, so an operator tool makes the calls.
3. Read the source again, and see that each repair is there. Wait at least
   15 seconds and read it one more time, because Bunny DB can also lose a repair.
4. Stop the services and compare again. If something is different, repair it now.
   The source takes writes until step 4 of the move.

### Enable a passkey again

Each passkey is off after a move. `passkeys.list(tenant, site)` shows them.
`passkeys.enable({ claimId, actor, tenant, site, credentialId, host })` turns on
one of them. There is no call that enables all.

1. Look at `created` of the passkey, and ask its person if they still use it. If
   a passkey was disabled after the snapshot, the copy does not know it. Then call
   `passkeys.disable` and not `enable`. It also takes a passkey that is off, one
   time, and its audit row keeps the passkey off.
2. Call `enable` with the host name from the configuration of the new service.

`management/install/passkey-enable.mjs` has these two steps for an operator
command. It first prints the time, and changes nothing until it gets that time
back.

The store refuses the call in these cases. Then the person registers a new
passkey.

- The host name is not the one that the source had. A passkey belongs to one host
  name. This counts for each move that the passkey went through.
- The passkey was registered less than 24 hours after a move with another host
  name, and then moved again. Two databases can have different clocks, so the
  store cannot be sure that the passkey is newer than that move.
- An operator disabled the passkey, before or after the move.

**The limit of the 24 hours.** This counts for a store that moved two times or
more, with a change of the host name in an earlier move. The time of a move comes
from the clock of the new database. If the clock of that middle database was more
than 24 hours slow, an older passkey can look newer than the move. Then the store
does not refuse to enable it. A browser does not use a passkey on another host
name, but do not depend on that. Compare `created` with your own record of each
move, and do not enable a passkey that is older than a change of the host name.

### Stop a move

- Before step 7, `resumeSource` lets the source go on, with a new generation. The
  copy can then never become active.
- After step 7, `cancelMove` gives the authority back to the source. It works
  only while the copy has no write of its own. After such a write, move the state
  back into a new store.
- After `cancelMove`, all tokens stay revoked, in the source and in the copy, so
  issue new ones. The open challenges, registration links and queued operations
  of the source are not ended. They stay valid until they expire. Cancel a queued
  operation that must not run.

### Another service for the same store

If the new service can use the same store, do not copy it. Stop the old service,
call `pauseSource` and then `resumeSource`, and start the new service with the
new generation. A write from the old service then changes nothing. This does not
revoke tokens.

## What the copy holds

| Data | In the copy |
| --- | --- |
| Tenants, principals, sites, grants | The same |
| Operations | The same IDs, retry keys, digests, states, results and times. The request text is not copied. Queued work becomes cancelled. Partial or unknown work stays so |
| Approvals | The history. None can be used. The expiry of an unused approval becomes 0, so a slow clock of the copy does not matter |
| Tokens | The digests, all revoked |
| Enrollments and policies | The same, with the next revision |
| Passkeys | The same, all off until the operator enables each one |
| Audit record | Each row, and one new row `store.restore` |
| Challenges, registration links, pending registrations | Not copied |

A retry of an old request finds the old operation, so it does not run again. An
unknown operation still blocks its site until an operator settles it. Work that
was queued needs a new request and a new approval.

The snapshot holds no token, no request text, no challenge, no session, no
provider credential and no path of the computer. It holds digests of tokens,
public keys of passkeys and the audit record. Keep it private.

The snapshot has a digest of its content. A changed or cut snapshot is refused,
also if somebody makes the digest again: the audit rows must follow each other,
and `activateMove` compares the snapshot with the source. For a snapshot in an
archive, the [backup](management-backup.md) adds a key.

## Limits of a move

- **The four steps that move the authority do not check the other store.** They
  are `retire`, `open`, `abandon` and `reclaim`. Each one reads only its own
  database. `open` sees that the store is a copy that no one gave up. It cannot
  see a second copy. So a direct call of `open` on a second copy gives a
  second active writer. `managementStore` does not have these steps. `moveSteps`
  has them, only `management/state-move.mjs` may use it, and a test fails if
  another shipped file does. Always use `activateMove` and `cancelMove`, which
  read both stores.
- **A copy of a store that was not paused cannot become active.** You can stage
  it and look at it. An operation can have run after that snapshot, and the copy
  does not know it. Activation could then repeat that operation. The refusal
  says this.
- **Recovery after the loss of the source is not possible yet.** `activateMove`
  needs the source, to retire it. If the source is lost, a backup gives a copy
  that you can read, and no more.
- A snapshot does not know a revocation that was made after it.
- Bunny DB can lose a write that it reported as done. So each step waits
  15 seconds and then reads the primary again. This is longer than the 10 seconds
  in which Bunny DB can lose it. The other limit of Bunny DB, 4096 frames, has no
  time, so a loss after the wait is still possible in theory. `lossWindow: 0` on
  a side is only for a provider that does not lose a confirmed write.
- A move does not find a removal that Bunny DB lost before the move. If the
  removal of a grant or a passkey was lost, the copy has that grant or passkey.
  On Bunny DB it can start only the test change. On a store with no limit, such
  as SQLite or D1, it can start all work that the grant permits. So before you
  move from Bunny DB, compare the tokens, grants, passkeys, enrollments and
  policies with your own record, and
  [do each lost change again](#compare-the-source-with-your-own-record). See
  [Writes that Bunny Database can lose](management-race.md#writes-that-bunny-database-can-lose).
- The writer row stops each write that goes through `management/store.mjs`. A
  party with the database key can write past it. After a move, revoke the
  database key of the old service.
- The operator makes the bindings, and the code checks only the list that it
  gets: `{ tenant, site, ready: true }` for each site.
- The whole snapshot is in memory. The audit record is not made shorter, so it
  sets the size.
- An archive of a store of an older version is not restorable with this code. Migrate
  the store and make a new backup.

| Code | Meaning |
| --- | --- |
| `incompatible` | The version, tables, indexes or triggers are different |
| `integrity`, `snapshot` | The snapshot or the copy is changed or not complete |
| `stage` | The destination is not empty, or it did not take a row |
| `authority` | The store or the host is not the one of this move, or it has no authority |
| `busy` | An operation runs, or the store changed during the read |
| `bindings` | A site has no binding on the new side |
| `reconcile` | A step is not confirmed, or a store changed. The message says which |
