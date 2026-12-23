# Race test of the management store

The management store must give one winner when many requests claim one
operation, and no winner after a change of authority. This test checks that on
local SQLite, on offline copies of D1 and Bunny Database, and on the live
services. `management/race/cli.mjs` is the command.

## Which hosted driver can write

| Driver | Constant | Writes | Live result |
| --- | --- | --- | --- |
| D1, `management/d1-driver.mjs` | `D1_WRITES_ENABLED` | on | [pass, 2026-12-23 UTC](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7973826558) |
| Bunny Database, `management/bunny-driver.mjs` | `BUNNY_WRITES_ENABLED` | on, for the test change only | [pass, 2026-12-22 UTC](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7973826558) |

Both runs used commit `468b28b28df805f1b3d9e9d6e55f6ea35fac6157` on `main`, and so did the
[passkey test](#the-test-of-the-passkey-flow) and the
[move test](#the-test-of-a-state-move). So the store, the drivers, the schema, the
passkey code and the state move of that commit are the code that ran live. If one of
these files changes later, this result does not cover the change. The limits:

- It is one run for each provider at its commit, from one computer. A rare fault can
  stay hidden; see the numbers below.
- The Bunny run asked for a primary in NY and a replica in DE. The published
  result does not give the number of stale plain reads, so it does not show what the
  store does when a replica is behind.
- The D1 run did not measure stale plain reads.
- On Bunny Database each call of `operations.claim` ran with the limit on the work
  lifted; see [below](#only-the-test-change-on-bunny-database). The
  [test of the passkey flow](#the-test-of-the-passkey-flow) showed one refusal of
  other work live.
- No run tested a failover of a provider, or the clock of the database after one.
- The first D1 runs at this commit failed, on 2026-12-22. The account had used up its
  daily limit of written rows ([#4128](https://github.com/skyphusion-labs/pagefeather/issues/4128)).
  The D1 runs of this page came after the limit was reset.
- On 2026-12-22 the D1 run at `ce79e05a` did not start, because the new test
  Worker answered 404 in the first check. The [record](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7957003225)
  lists each failed run ([#3958](https://github.com/skyphusion-labs/pagefeather/issues/3958)).
- Each provider also passed before, with earlier code: on 2026-12-22
  ([D1 at `50b1bb26` and Bunny Database at `7acd107c`](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7957003225),
  [both, at `c7018efb`](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7941832715),
  [both, at `4522f008`](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7939368514),
  [D1](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7938120804),
  [Bunny Database](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7938121500) and
  [both, older code](https://github.com/skyphusion-labs/pagefeather/pull/3905#issuecomment-7936490139)),
  and on 2026-12-21
  ([D1](https://github.com/skyphusion-labs/pagefeather/issues/3870#issuecomment-7934446360),
  [Bunny Database](https://github.com/skyphusion-labs/pagefeather/issues/3870#issuecomment-7934686462)).
  Two D1 runs before that stopped on a lost reply, and the cause is not known.

A constant that is on lets the driver write. It does not add a route, and it does
not turn one on. The Workers host uses the D1 driver and the Bunny host uses the
Bunny Database driver. Both start with the write routes off.

Set a constant to true only in a change that links a live result with the verdict
`pass` for that provider. Set it to false if the result no longer holds. The gate
refuses each write if its value is not exactly `true`. A test fails if a driver
has no constant, or if its constant is on with no link to a result.

### Only the test change on Bunny Database

Bunny Database can lose a write that it confirmed, if its primary fails. A used
challenge, or a token that was revoked, can then be good again and start work. The
test change has no effect on the site, so it does no harm there. Other work can
change the site, so it is not safe.

The limit covers only work that starts. It does not protect the other writes. See
[Writes that Bunny Database can lose](#writes-that-bunny-database-can-lose).

So the driver declares a limit, `work`, and the store enforces it. `WORK` in
`management/store-driver.mjs` has the values:

| Driver | `work` | The store can queue and start |
| --- | --- | --- |
| Local SQLite, D1 | `WORK.any` | Each action that the store knows |
| Bunny Database | `WORK.testChange` | Only the action `packages.test_change` with the exact request `{"command":"test-change"}` |
| A driver that gives no value, or another one | | Nothing |

- `operations.submit` gives `unsupported` for other work. It sends no request to
  the database, so no row is stored.
- Other work can be in the store already, for example from a service version
  that had no limit. A state move cancels queued work, so it brings none that
  can start. The SQL that approves, claims or confirms work refuses it: the
  answer is `refused`, and no row changes. This request does reach the database,
  because the action is in the stored row. A check in a separate read could be
  old at the time of the write.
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
- registration links, pending registrations, passkeys and challenges, and the
  operator step `passkeys.enable`;
- the operation of a test change: submit, confirm and finish;
- the end of any operation in the store: cancel, expire, refuse, finish, recover
  and settle. These record or stop work and start none;
- the writer generation, and the schema;
- the steps `retire`, `open`, `abandon` and `reclaim` of a
  [move](management-state.md#move-the-state-to-another-store), and the staged copy
  that a move makes. The copy holds the old work as history, or cancelled.

The limit is a rule of the store contract. Code that sends its own SQL to a driver
does not pass it. A test permits writes only in the store contract, in the schema
module, and in `management/state-snapshot.mjs`, which fills an empty store with a
copy.

The race test claims work that has an approval, which is never the test change. So
for that one method it lifts the limit, on its own copy of the driver, to test the
transactions of the database. These cases call that method: many claimers, a
revocation that races a claim or commits first, a lost reply, half of the rounds
of both cases with two copies, the control, and a new generation. The other calls
run under the limit, and so does each confirmation of the test change. `work` in
the result shows the declared limit and the methods for which the test lifts it. A test
refuses each import of the race files outside the race test.

When a change must stop every claim, at least half the replies in each
round must be explicit refusals (#4044). With fewer refusals the case is
`not valid`. A stored claim still fails the case. This check also covers
the old generation after a generation change.

The claim races on Bunny Database are evidence about the transactions of the
database. They are not evidence about a path that a Bunny host runs. In the store
as shipped, `operations.claim` on Bunny Database always refuses: a claim needs an
approval, and the test change never has one. The path that ships there is the
confirmation of the test change. It ran under the limit.

## Writes that Bunny Database can lose

If the primary of Bunny Database fails, **every confirmed write of the last seconds
can be lost**, of each type. Bunny says: "The maximum data loss window is 10 seconds
or 4096 frames"
([Durability and Consistency](https://bunny.net/docs/database/durability-and-consistency)).
The limit on the work does not protect these writes.

After a loss, the old state is back. This table does not name each write. It names
the ones that matter for security:

| Confirmed write that is lost | What is true again |
| --- | --- |
| A new writer generation, or a pause | The old service can write again |
| A token revocation | The token works. It can read again, and it can submit the test change |
| The removal of a grant | The principal has the permission |
| The disable of a passkey | The passkey can confirm the test change |
| The suspension of an enrollment | The site is enrolled |
| A change of a policy | The old policy applies |
| The use of a registration link or a challenge | It can be used again, until it expires |
| The refusal, cancel or expiry of a queued test change | It is queued again. After its expiry time it cannot start |
| The refusal of a pending registration | It is pending again, until it expires |
| The new sign counter of a passkey | The old, lower counter. A copy of the passkey with a counter above that value can be accepted |

The store alone cannot show this loss, because the audit row of the write is lost
with it. So keep your own record outside the database:

- Record each of these changes, except the sign counters.
- After each change, also record `seq` and `digest` of the last audit row.

No command, page or API route of the service gives these two values yet; see
[#3976](https://github.com/skyphusion-labs/pagefeather/issues/3976). You need SQL
access to the database:

```sql
SELECT seq, digest FROM audit ORDER BY seq DESC LIMIT 1;
```

After a failure, read them again. A lower `seq` than the one in your record shows
the loss. If the `seq` is equal or higher, new rows can have taken the numbers of
the lost ones. So also read the row that you recorded. A missing row or another
`digest` shows the loss:

```sql
SELECT digest FROM audit WHERE seq = <the recorded seq>;
```

This does not show the loss of a write that came after your last record.
`audit.verify({ count })` compares the full history, but no command runs it yet
either; see [Audit record](management-state.md#audit-record).

Do these steps after a failure that the provider reports, or if the store does not
agree with your own record. No step brings a sign counter back: if you are not sure
that a passkey has no copy, disable it and register a new one.

1. Compare the writer generation and its phase, in the table `writer_authority`,
   with your own record. If they are not the same, or if you are not sure, stop
   each old service and make a new generation. Then set it in the configuration of
   the service that you keep. There is no command that makes a new generation yet; see
   [#3948](https://github.com/skyphusion-labs/pagefeather/issues/3948).
2. Compare the tokens, grants, passkeys, enrollments, policies, pending
   registrations and queued test changes in the store with your own record.
3. Do each lost change again. Start with the token revocations.

No run tested a failure of the primary.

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

`rehearse bunny` starts the local libSQL server with
`SQLD_CHECKPOINT_INTERVAL_S=3600`, so the server does no automatic checkpoint
during a run. Without that setting, version 0.24.32 can give its write lock to a
connection that is already closed, and then no write gets a reply
([#3952](https://github.com/skyphusion-labs/pagefeather/issues/3952),
[tursodatabase/libsql#2286](https://github.com/tursodatabase/libsql/issues/2286)).
So an offline pass says nothing about the checkpoints of Bunny Database. It is
not known if the hosted Bunny Database has this fault. If it has, writes hang and
the driver answers `unknown`. If a run does not pass, the command prints the end
of the server log.

On a busy computer `check` can say `not valid`, because SQLite is so fast that
requests do not overlap. A live run goes on in that case, but only if no case
failed and the control was red.

## The test of a state move

Add `--test move` to `check`, `rehearse` or `run`. It tests the
[move of a store](management-state.md#move-the-state-to-another-store) with the
provider on one side and SQLite in memory on the other side. The newest live
[pass](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7973826558) is on both providers at
`468b28b2`. Earlier passes on both providers, on 2026-12-22:

- [On D1 at `50b1bb26` and on Bunny Database at `7acd107c`](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7957003225).
  That record also has a D1 run that stopped in its first case.
- [At `c501ec6b`](https://github.com/skyphusion-labs/pagefeather/issues/3543#issuecomment-7937814041).
  That store had no limits on submissions and no end for a test change.
- [At `4522f008`](https://github.com/skyphusion-labs/pagefeather/issues/3543#issuecomment-7939368940),
  a local merge of this code with later work. That store had both, and also the
  limit on the work of Bunny Database.
- [At `c7018efb`](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7941832715).

The test lifts the limit on the work, on its own copy of the driver, because the
cases use each kind of work. A host cannot.

| Case | The provider is | Must be true |
| --- | --- | --- |
| The copy keeps the history, and repeats nothing | the copy | The rows and the audit record are equal. No token, challenge, approval or queued work of the source works |
| A passkey of the source is refused | the copy | It is off after the move. The operator can enable it only with the same host name. After that it works |
| After a write of the copy | the copy | Only a move into a new store goes back |
| No kind of write from the old writer changes a store | the source | 29 kinds of write are refused, and no row changes. Each kind wins with the current writer |
| A pause while clients write | the source | In 12 rounds, eight client processes write while the operator pauses the store. No write is stored after the pause. One client keeps generation 1 and stores nothing |
| A whole move while clients write | the source | The clients also write during the export and after it. Each write that won is in the copy, and no later one is stored |
| The control | the source | Red |

The control is a store whose writes do not look at the writer row. It must store
a write after a pause. Then the old writer sends each of the 29 kinds of write to
it. The check of the refusal must be red for each kind, because the write wins.
The result file gives the number as `redKinds`, and the names of the other kinds
as `notRed`. With 28 or fewer, the run fails. Kinds that do not need each other
run at the same time, to keep the run short. The control does not test the second
part of the check, which compares all rows. An offline test does that.

The pauses are `not valid` if fewer than half of the rounds have a write that won
and a write that was refused at the time of the pause. A rehearsal on Bunny Database
on 2026-12-22 was `not valid` for this reason: 5 of 12 rounds, with no fault
([#4109](https://github.com/skyphusion-labs/pagefeather/issues/4109)). For Bunny Database the
whole move uses the real wait of 15 seconds two times. The other cases use no
wait, so they do not test a write that the provider loses. If a reply is lost in
one of the first four cases, the case starts again on an empty store, at most 2
times. The 29 kinds of the control also start again after a lost reply. In the
whole move the operator sends a step again with the same claim ID. A wrong answer
is never tried again.

`rehearse` also runs every case of `management/state-move-contract.mjs` with the
provider on each side. A live move between two hosted stores, or between D1 and
Bunny Database, is not tested.

A run writes about 4,500 rows and makes about 3,000 requests. It uses the same
resources, limits, record and teardown as the race.

## The test of the passkey flow

Add `--test passkeys` to `check`, `rehearse` or `run`. It runs each case of
`management/fixtures/passkeys-contract.mjs` with the store in the provider: the
registration, the confirmation, the refusals, the lifetime of a challenge, a lost
reply, and the search for secrets in all tables. The newest live
[pass](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7973826558) is at `468b28b2`:
18 of 18 cases on D1 and 19 of 19 on Bunny Database, and the control was red. One D1
case lost a reply, so it started again one time and then passed. An
[earlier record](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7957003225) also has two D1 runs that
failed. In one of them a case gave a single `unknown` with no known cause. Earlier
passes: [at `32c97d31`](https://github.com/skyphusion-labs/pagefeather/issues/3865#issuecomment-7939649616)
and [at `c7018efb`](https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7941832715). See the
limits in the results. Only the store was hosted.

- The flow and a software authenticator run in the process of the test, not in a
  Worker. The clients do not run at the same time. The race test does that.
- Each case starts with an empty store. If a reply is lost, the case starts again,
  at most 2 times. A wrong answer is never tried again. The run stops before
  20,000 rows.
- An expired challenge is made with a write that sets its times in the past. No case
  waits.
- On Bunny Database the limit on the work stays on. The test lifts it only for the
  cases in `liftedCases`, because their work is refused there. `work` in the
  result names them, and `limitLifted` shows it for each case. A test proves that
  the list has no case too many.
- On Bunny Database one more case runs, with the limit on. It shows that a change
  with a label is refused and stores no row, and that the exact test change can be
  confirmed.
- D1 does not permit a read of its own tables. The search for secrets leaves out
  only tables whose name begins with `_cf_`. `tablesNotRead` in the result names
  them.
- The control is a store with one rule less, for five rules: a used challenge, an
  expired challenge, a disabled passkey, the grant on this site, and the policy for
  one person. Each must be red at the check of that rule. `red` and `notRed` in the
  result name the rules. If one is not red, the run fails.

The result has the number of requests and written rows for each case. Offline, a run
makes about 1,900 requests and writes about 6,200 rows. It uses the same resources,
limits, record and teardown as the race.

## The operator command suite

[`operator-contract.mjs`](../../management/fixtures/operator-contract.mjs) is one list of
20 cases for the operator commands (`pagefeather manage`). The same list runs on local
SQLite, D1 and Bunny Database. Each command goes through the command code and the
shipped store driver.

The cases are: add a tenant, a principal and a site; the site list; enroll; policy;
suspend; resume; grant add and remove; a grant for the tenant only; token issue, rotate and revoke; passkey link,
pending, accept and revoke; a suspension stops a queued change; a refused command writes
nothing; the audit row is in the same transaction as the change; and, on Bunny Database, a
removal that the store lost is "not confirmed".

- One seeded failure runs after the cases. The store says that it added a grant, and
  stores nothing. The check of "grant add" must be red. If it is not red, the run is
  `not valid`.
- The report has each case by name. The run fails if a case did not run.
- For the audit case, the store gets one statement that the database refuses, at the end
  of the batch. No audit row and no change may remain.
- `management/operator-suite_test.mjs` runs the list offline, on local SQLite, and on the
  D1 and Bunny Database drivers with a simulated HTTP API. That is not a live result.

```sh
node management/race/cli.mjs check --test operator
node management/race/cli.mjs run d1 --test operator --record /path/d1-operator-record.json --result /path/d1-operator-result.json
node management/race/cli.mjs run bunny --test operator --record /path/bunny-operator-record.json --result /path/bunny-operator-result.json
node management/race/cli.mjs down --test operator --record /path/d1-operator-record.json
```

A live run of this suite uses the run record, the delete proof and the teardown of the
race. It creates one database, `ms1223-<4 hex>`, and no Worker. It calls the database
through the HTTP API of the provider. An offline run counts about 660 written rows, and
the run stops before 2,000. The count is an estimate from the statements and the index
entries.

The suite does not show the passkey routes of a deployed service, or a registration
in a browser. It writes the pending passkey with the same store calls that the route
uses.

## Live

A person runs this. No workflow holds a key for it. Commit all changes in
`management` first. Put the two files outside the repository.

```sh
node management/race/cli.mjs run d1 --record /path/d1-record.json --result /path/d1-result.json
node management/race/cli.mjs run bunny --record /path/bunny-record.json --result /path/bunny-result.json
node management/race/cli.mjs run d1 --test move --record /path/d1-move-record.json --result /path/d1-move-result.json
node management/race/cli.mjs run bunny --test move --record /path/bunny-move-record.json --result /path/bunny-move-result.json
node management/race/cli.mjs run d1 --test passkeys --record /path/d1-passkeys-record.json --result /path/d1-passkeys-result.json
node management/race/cli.mjs run bunny --test passkeys --record /path/bunny-passkeys-record.json --result /path/bunny-passkeys-result.json
```

The command reads keys only from the environment:

- D1: `RACE_CF_ACCOUNT_ID` and `RACE_CF_API_TOKEN`. The token must be a token of
  the account and must end within 24 hours. The run cannot read its scope, so
  check that yourself. It needs D1 edit, Account Analytics Read and, for each test
  but the operator suite, Workers Scripts edit.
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

A race run writes about 7,000 rows. It counts its writes and stops before 20,000. All
rows are synthetic.

### The daily limit of D1

The free plan of D1 permits 100,000 written rows each day for one account. A day starts at
00:00 UTC. Before a D1 run creates anything, the command reads the rows that all
databases of the account wrote today, from the GraphQL analytics API
(`d1AnalyticsAdaptiveGroups`). If that number plus the limit of the run (20,000, or 2,000
for the operator suite) is more than 100,000, or if the number cannot be read, the result
is `not run`. That is not a `fail`.

The number is not exact, and it can go down. On 2026-12-23 one account and one UTC day
gave these written rows with the same query: 20,278 at 15:38, 21,777 at 15:59, 39,730
at 16:00 and 21,857 at 16:01. The rows read went down too. A total for one day cannot go
down. The cause is not proven; sampling in the dataset is one possible cause
([#4293](https://github.com/skyphusion-labs/pagefeather/issues/4293)).

So the command reads the number 3 times, 10 seconds apart, and uses the highest reading.
The result file keeps it as `rowsWrittenToday`, and all readings as
`rowsWrittenTodayReadings`. A run that does not start gives the readings in its cause.
This check cannot promise these things:

- All 3 readings can be too low, so a run can start near the limit and then fail at it.
  No live run has shown how far apart readings must be to differ.
- One reading can be too high, so a run that has room does not start. Run it again later.
- A run that ended a short time before can be missing from each reading.
- A reading of 0 is not proven to mean that no rows were written.

A token without Account Analytics Read does not give 0. Measured on 2026-12-23: the API
answers with status 200, `data: null` and the error `not authorized for that account`
(code `authz`). The command then stops with `not run`.

A full set of D1 runs writes about 18,000 rows: the race 7,000, the state move 4,500, the
passkey flow 6,200 and the operator suite 640. The end-to-end harness writes more. Its
rows are not measured, and it does not read this number before it starts.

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

The test Worker sets the header `x-race-worker` on each of its replies. A 404
without this header did not come from the Worker. Late 404s without our Worker
were seen in live runs, after the readiness check had passed. Nothing was stored,
so such a 404 counts as a lost reply with the cause
`HTTP 404, not from the test Worker`. A 404 with the header, and each other 4xx
status with or without it, is an answer.

After such a 404 a start check, a passkey case and a move case wait 10 s before
they start again. One run got three of these 404s in less than a second, so a new
try at once does not help. After the wait `fetch` also opens a new connection.
The number of tries is the same as for each other lost reply. A race round is not
tried again. No passing live run needed this wait, so it is tested offline only.

`race.otherErrors` has the other errors of the races, and `providerNoReplies` has
the lost replies of the provider API. If a run stopped, `cause` says why.

The store does not tell its caller why a request failed. So each case has
`failures`: the number of failed requests under it, and for the first 20 the
cause, the time since the start, and `lost`, which is true for a lost reply. The
control has this list too, and so does `cause` if a run stopped. A database that
refuses a row by a constraint gave a normal answer, so that is not in the list.
The list never changes a verdict: an `unknown` whose hidden cause is not a lost
reply still fails the case. One live case failed with a single `unknown` that has
no known cause. This list is there so that the next one names itself.

## What the test does not show

- The clock of the database after a failover, or on another primary.
- A confirmed write that Bunny Database loses when its primary fails. See
  [what an owner must do](#writes-that-bunny-database-can-lose).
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
