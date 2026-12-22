# Race test of the management store

The management store must give one winner when many requests claim one
operation, and no winner after a change of authority. This test checks that on
local SQLite, on offline copies of D1 and Bunny Database, and on the live
services. `management/race/cli.mjs` is the command.

## Which hosted driver can write

| Driver | Constant | Writes | Live result |
| --- | --- | --- | --- |
| D1, `management/d1-driver.mjs` | `D1_WRITES_ENABLED` | on | [pass, 2026-12-22 UTC](https://github.com/skyphusion-labs/pagefeather/pull/3905#issuecomment-7936490139) |
| Bunny Database, `management/bunny-driver.mjs` | `BUNNY_WRITES_ENABLED` | on, for the test change only | [pass, 2026-12-22 UTC](https://github.com/skyphusion-labs/pagefeather/pull/3905#issuecomment-7936490139) |

The run used commit `314acaf907c49ccc2eb995f2684d25be22e11914`. Its limits:

- It is one run for each provider at that commit. A rare fault can stay hidden;
  see the numbers below.
- The Bunny database had a primary region only. The run does not show what the
  store does with a replica.
- No run tested a failover of a provider, or the clock of the database after one.
- Each provider also passed once on 2026-12-21, from an earlier version of the test
  ([D1](https://github.com/skyphusion-labs/pagefeather/issues/3870#issuecomment-7934446360),
  [Bunny Database](https://github.com/skyphusion-labs/pagefeather/issues/3870#issuecomment-7934686462)).
  Two D1 runs before that stopped on a lost reply, and the cause is not known.

A constant that is on lets the driver write. It does not add a route, and it does
not turn one on. No host uses a hosted driver yet.

Set a constant to true only in a change that links a live result with the verdict
`pass` for that provider. Set it to false if the result no longer holds. The gate
refuses each write if its value is not exactly `true`. A test fails if a driver
has no constant, or if its constant is on with no link to a result.

### Only the test change on Bunny Database

Bunny Database can lose a write that it confirmed, if its primary fails. The time
limit is 10 seconds or 4096 frames. A revocation or a used challenge can then come
back. That does no harm for the test change, because it has no effect on the site.
It is not safe for other work.

So the driver declares a limit, `work`, and the store enforces it. `WORK` in
`management/store-driver.mjs` has the values:

| Driver | `work` | The store can queue and start |
| --- | --- | --- |
| Local SQLite, D1 | `WORK.any` | Each action that the store knows |
| Bunny Database | `WORK.testChange` | Only the action `packages.test_change` with the exact request `{"command":"test-change"}` |
| A driver that gives no value, or another one | | Nothing |

- `operations.submit` gives `unsupported` for other work. It sends no request to
  the database, so no row is stored.
- Work can be in the store already, for example after a move from another
  provider. The SQL that approves, claims or confirms work then gives `refused`.
- A host cannot change the limit: the shipped driver is frozen, no input of the
  store changes it, and the store reads it one time. A copy of the driver with
  another limit would be possible in code, so a test refuses that in each file of
  the service. To permit more on Bunny
  Database, change its driver after a later threat model permits it.

On Bunny Database the store still writes these rows, because the test change
needs them, or because they start no work:

- the audit row and the claim ID of each write;
- tenants, principals, sites, tokens and grants. A grant can name each action,
  but it starts nothing by itself;
- enrollments and policies;
- registration links, pending registrations, passkeys and challenges;
- the operation of a test change: submit, confirm and finish;
- the end of any operation in the store: cancel, expire, refuse, finish, recover
  and settle. These record or stop work and start none;
- the writer generation, and the schema.

The limit is a rule of the store contract. Code that sends its own SQL to a driver
does not pass it. A test permits writes only in the store contract and in the
schema module.

The race test claims work that has an approval, which is never the test change. So
for that one method it lifts the limit, on its own copy of the driver, to test the
transactions of the database. It confirms the test change under the limit. A
test refuses each import of the race files outside the race test.

## What the test does

1. It checks 16 rules that the store needs from a provider, one at a time. The
   first failure stops the run. Examples: a failed constraint cancels the whole
   transaction, no other write commits between two statements of one
   transaction, and counts in a reply are numbers.
2. It runs one case of the store contract with no change: if a later statement
   fails, the first is not visible.
   If the reply of a check in step 1 or 2 is lost, that is not a broken rule.
   The test empties the store and runs the check again, at most 2 times for one
   check and 3 times for one run. The result shows each lost reply. A wrong
   answer, or `unavailable`, is never tried again. A race round is never tried
   again.
3. It starts eight client processes, each with its own connection. They send
   their requests at the same time through the store code that a host uses.
4. It reads the stored rows and judges each round from them. A reply can only
   make a verdict worse.
5. It runs a control: a store that is wrong on purpose. It reads the authority,
   waits, and then writes. The same judge must report it red in the same run.

| Case | Rounds | Must be true |
| --- | --- | --- |
| Many claimers of one operation | 60 | One claim is stored |
| Many users of one challenge | 40 | One confirmation is stored |
| A revocation races a claim | 40 | No claim is stored after the revocation. Both orders occur |
| A revocation, a suspension or a policy change commits first | 5 each | No claim is stored |
| A new generation commits first | 5 | The old one stores no claim, the new one stores one |
| A revoked token | 20 | Each check after the revocation refuses it |
| A lost reply | 1 | The claim ID finds the stored claim |
| Two copies of one request at the same time | 10 | One change is stored, and at most one copy gets `won` |
| A second copy after the first one is stored | 10 | The same, and the second copy gets `unknown` |
| The control | 10 and 10 | Red |

The two copies are two store calls with the same claim ID. They send the same
statements, so the database sees one request that arrived twice. Half of the
rounds claim an operation and half add a grant. If the second copy fails before
the first one is stored, it can find no row and get `unavailable`. So that is
not a fault in the first of these two cases. But if a change is stored, one of
the two copies must get `won` or `unknown`. In the second case this must be the
first copy. `secondCopy` in the result counts the answers.

The judge of the first case has a limit. If one copy gets `unknown`, the other one
gets a wrong `unavailable`, and one change is stored, it reports no fault. It
cannot know which copy stored the row.

With no fault in 60 rounds, a fault that shows in more than 5 percent of the
rounds is excluded with 95 percent confidence. For 40 rounds the value is 7
percent. A rarer fault can stay hidden. The cases with 5 rounds have a fixed
order, so they do not depend on timing.

A case is `not valid` if requests did not overlap in at least 75 percent of the
rounds, or if it reached fewer than half of its rounds in 45 seconds. That is
not a pass.

## Offline

```sh
node management/race/cli.mjs check
node management/race/cli.mjs rehearse d1 --wrangler /path/to/wrangler/package.json
node management/race/cli.mjs rehearse bunny --sqld /path/to/sqld
```

`check` uses local SQLite. `rehearse` uses the D1 of Miniflare or a local libSQL
server, and also runs the whole store contract. An offline pass is not a live
result. One local server has no replica, no network and no failover.

On a busy computer `check` can say `not valid`, because SQLite is so fast that
requests do not overlap. A live run goes on in that case, but only if no case
failed and the control was red.

## Live

A person runs this. No workflow holds a key for it. Commit all changes in
`management` first. Put the two files outside the repository.

```sh
node management/race/cli.mjs run d1 --record /path/d1-record.json --result /path/d1-result.json
node management/race/cli.mjs run bunny --record /path/bunny-record.json --result /path/bunny-result.json
```

The command reads keys only from the environment:

- D1: `RACE_CF_ACCOUNT_ID` and `RACE_CF_API_TOKEN`. The token must be a token of
  the account and must end within 24 hours. The run cannot read its scope, so
  check that yourself. It needs D1 edit and Workers Scripts edit.
- Bunny: `RACE_BUNNY_API_KEY`.

It creates these resources and deletes them at the end:

- D1: one database `ms1221-race-<4 hex>` with the location hint `weur`, and one
  Worker `ms1221-race-w-<4 hex>`. The Worker has the binding `DB` to that
  database, a random secret `RACE_KEY` that each request must send, and its
  workers.dev address. Preview addresses are off. It refuses each request that
  comes more than one hour after the upload (`RACE_END`), so it is of no use if
  its delete fails. The run first reads the name of the Worker and stops if it
  is in use.
- Bunny: one database `ms1221-race-<4 hex>` with storage in `us-east-1`, the
  primary in NY and one replica in DE, and one token for it that ends after one
  hour. These regions are constants, because an account key may not read the
  region lookup of the provider. The provider can refuse the replica. Then the
  run stops, and nothing was created.

Before the first create, the run makes the control call that proves each delete
later. If that call does not give 200 with this key, the run stops.

The account must hold no other D1 database and no other Worker, or the run stops
before it creates anything. If you expect some, give the numbers with
`--expect-d1` and `--expect-workers`.

A run writes about 7,000 rows. It counts its writes and stops before 20,000. All
rows are synthetic.

## The run record

The record holds the planned names before the first create, and each ID before
the next call. It also holds the secret of the test Worker or the token of the
test database, so it has mode 600. Delete it after the run is closed.

Only the IDs in the record are deleted. Before each delete the command reads the
ID and compares the name. A delete is proven by three readings: 200 before it,
404 after it, and then 200 for another call with the same key. A list is not
used as proof, because a list can be empty while resources exist.

After that, the command uses the saved test secret again. `testSecret` in the
result says what it found:

- `refused`: the provider answered 401 or 403.
- `address gone`: the address answered 404. This shows that the secret has no
  use. It does not show that the provider checked the secret. It counts only if
  the same address gave 200 for the same secret before, and one process proved
  the delete of that resource with the three readings. Both providers answered
  404 in the live runs of 2026-12-21, so the word `refused` in those first
  results means this.
- `NOT confirmed`: each other answer, for example 408, 429, a 5xx status or no
  reply. The run then fails.
- `no secret was recorded`: the run stopped before it saved a secret. If the
  reply that holds a token was lost, the provider can have made one.

If the run stopped, or if you stopped it with Ctrl-C, delete what the record
names:

```sh
node management/race/cli.mjs down --record /path/d1-record.json
```

Use the key of the run. Another account gives 404 for each ID. So if `down` finds
a resource already gone, it accepts that only if the record shows that the same
key read it before (as a digest, not the key), and the control call works before
and after a new read. If one process sent the delete and another one found it
gone, a 404 for the test secret does not count, and the result stays `NOT
confirmed`. Then a person must look.

If the reply to a create is lost, the run stops and never sends the create
again. The result says `possible leftover, not confirmed`. This stays so even if
the command found a Worker by its name and deleted it, because the lost request
can still arrive. A person must read the dashboard.

Only 404 proves a delete. Bunny gives 403 for an ID that does not have its form,
so 403 is not a proof.

The result file holds counts, verdicts, regions, the date and the revision. It
holds no secret, account ID, host name, or name or ID of a resource. For Bunny,
`regions.requested` is what the run asked for and `regions.shown` is what the
provider then showed for the new database. `tokenEndShown` is true if the
provider confirmed the end date of the token.

`race.noReplies` counts and lists each lost reply: the phase, the HTTP status or
the type of the error, the time of the request and the time since the start of
the race. A lost reply is a request with no complete reply, a status of 500 or
more, or a D1 message that says the connection to the database broke.
`race.otherErrors` has the other errors of the races, and `providerNoReplies` has
the lost replies of the provider API. If a run stopped, `cause` says why.

## What the test does not show

- The clock of the database after a failover, or on another primary.
- A confirmed write that Bunny Database loses when its primary fails.
- The D1 REST path. The run uses the binding, as the service does.
- That a replica was running. The provider shows the regions where a replica can
  run, not where one runs.
- What the store does when a replica is behind. The result gives the number of
  plain reads that were stale. In the first Bunny run that passed, this number
  was 0 (see the
  [record](https://github.com/skyphusion-labs/pagefeather/issues/3870#issuecomment-7934686462)).
  So that run did not show a replica that was behind, or that the test can see
  one. No accepted read of a revoked token in that run is not a proof for a
  replica that is behind.
- Resources outside the record.
- That a provider refuses an old secret while the database still exists. The test
  deletes the database, so `address gone` is not that proof.
