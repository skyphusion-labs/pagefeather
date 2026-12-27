# Install the hosted management service

Status: the end-to-end test passed on Cloudflare, Bunny and local SQLite at `dc38415a`
(#3866). It ran `install`, `upgrade`, the operator commands, `move-store` and `remove`. See
the [run record](../docs/results/runs/4223-management-api-reads-preflight.md) and [Limits](#limits).

```
pagefeather manage install|status|upgrade|remove --provider cloudflare|bunny
pagefeather manage install|status|upgrade|remove --provider local
```

Run `pagefeather manage --help` for the options.

## Hosted writes

The store drivers for D1 and Bunny Database write. Each driver has one constant for this,
and no option or variable changes it. If a release sets a constant to false:

- `install` stops with `hosted_writes_off` and makes nothing.
- `upgrade` stops the same way only when the store needs a change of its schema.
- `status` and `remove` work. `remove` writes nothing to the store.
- The operator commands that only read work: `list`, `site list`, `passkey pending`, and
  `policy` without `--self-confirm`. Every other operator command stops with
  `hosted_writes_off` before it calls a provider.

This is not the [write switch](#the-write-switch). The switch of the service is off on a
first install.

## The write switch

`manage install --writes on` turns on the write routes and the passkey pages of the service.
The switch is off on a first install. A repeat install without `--writes` keeps the setting.
`install`, `upgrade` and `status` print the setting of the record.

- Off always works. On an installed service, `install --writes off` sends the switch first. It
  does not call the store, so it also works while hosted writes are off or the store does not
  answer. Give it with no other change.
- On needs your word. If the service and the record do not agree, `install` without `--writes`
  and `upgrade` stop and change nothing. `status` is red and names both sides.
- While hosted writes are off, a hosted `install` other than `--writes off` is refused, and so
  is `upgrade` of a record that has the switch on.

With the switch off, a hosted service gives its store a driver that refuses each write and
sends nothing to the database.

A local service reads the switch when it starts, so restart it with the printed command.

### What "off" and "on" mean on a hosted service

`--writes off` says "off" only when the running service showed it. The command sends a write
with no token every half second, each on a new connection. It says "off" only after 61 answers in
a row that are the answer of an unknown path, which is a quiet time of about 30 seconds. Each other
answer starts the time again. It reads for 2 minutes at most. If the quiet time does not come, the
command says "not confirmed" and exits 3. `install --writes on` and `upgrade` with the switch on
wait for the service in the same way. `status` makes one read, from one place, and says so.

For each read of these waits, the command opens a new HTTPS connection and speaks HTTP/1.1. A wait
does not end as good if it used fewer connections than reads. These reads do not use
`HTTPS_PROXY`. So on a computer that can reach the service only through a proxy, a wait ends as
"not confirmed".

**An old copy of the service can answer for some seconds after a change.** Measured on Cloudflare
on new Workers, from one location, on one day, in few runs: some requests went to the version from
before, up to 14.1 seconds after the command had ended, and one time a copy with writes on answered
after five good "off" answers. The wait is longer than what was seen. It is not proof for each
location.

The reads are from one place. Other places can be later. **To stop new writes at once in each
place, use `manage suspend --tenant T --site S` for each site**, because the store decides that
one. A suspended site takes no new change, passkey registration or decision. A requester can
still cancel its own queued change.

On Bunny, `status` reads the visitor header one time and does not wait. It also names each enabled
rule of the pull zone that the install did not make, and exits 3. Such a rule can change what a
visitor gets on a path that `status` does not read.

If `--writes off` stops with an error, or exits 3, writes can still be on. Use `suspend`, then
run the command again. If a part of the install is deleted, the running service cannot show its switch: the
command says so, exits 3 and names `install`, which makes the service whole again.

### Bunny

A Bunny script has a draft and a published release, and a publish takes the draft.

- A variable is not reliably seen by the running service before a publish. So `--writes off`
  publishes. It publishes only when the draft is the code that the record names. If the draft is
  another one, nothing is published, the draft stays, and the command exits 3. A repeat of
  `install` replaces the draft.
- After the publish the command reads the published code, because the draft can change between
  the read and the publish. A publish by another person in that time takes effect. If the
  published code is not the recorded code, or it was not read, the command does not say "off":
  writes may be on and the running code is not known. Use `suspend`.
- `install` and `upgrade` send "off" before all other variables, also when the switch is on.
  They send "on" last, after the published code was read back. So each `upgrade` has a short
  time with writes off.
- The draft is read again directly before the publish of "on". If that publish or the read of the
  published code after it fails, the command sends "off", publishes only the recorded code, and
  says that writes may be on.
- After that stop the record still says "on", and the service was sent "off": they differ. Run
  `install --writes off` to keep writes off, or `install --writes on` after you fix the cause.

While an `upgrade` or a change of the service store token runs, a read on a hosted service can
change between the answer 200 and the answer 503.

## Status and the audit chain

`status` prints the `count` and `full` value of the audit chain in the store. Keep the pair
outside the provider. Give it back with `--audit-count` and `--audit-full`, and `status`
checks that the first rows are still the same. A difference is red (exit 3).

## Service configuration

`install` sets these on the service. `status` compares them.

| Name | Value |
| --- | --- |
| `PF_MANAGEMENT_ORIGIN` | the one origin of the service |
| `PF_MANAGEMENT_STORE_ID` | the store of this install |
| `PF_MANAGEMENT_GENERATION` | the generation of its writer |

Bunny also gets the database URL and the database token as script secrets. Cloudflare binds
the database to the Worker.

## The record

`install` writes a record file before it makes anything. The default is
`~/.pagefeather/manage-<provider>.json`, mode 600. It holds names and ids, and no token or key.
A Bunny record also holds 16 hex characters of a digest of the key, to show that a later run
uses the same key.

**The record is the only list of what was made. Keep a copy.** If you lose it, the resources
stay live, with their service credential, until you delete them by hand. A list from the
provider does not replace it: a list can show nothing while resources exist.

The commands do not take the record as proof. The record must be a regular file of this user with
mode 600, and its name must have the form that `install` makes (`pf-mgmt-` and 8 characters). A
resource is used or deleted only if it has the name that `install` gives to that kind for this
record. A custom domain must also lead to that Worker. A Bunny pull zone is different, because
Bunny adds a hyphen and some characters to its name: it must have such a name and be linked to the
recorded script. `remove` reads that link and keeps it in the record before it deletes the script.
If it cannot read the link, it keeps the script and exits 3. **The limit that stays:** a record that someone changed can name the resources of
another `pf-mgmt` install in the same account, and the commands then act on that install.

## A new API token

A new Cloudflare token can get 401 for some seconds. `install` waits at most 20 seconds on its
first read. It never sends a create again.

## A lost reply

If a create call gets no reply, the command stops and does not send it again. `status` and
`remove` name that step and exit 3. Then do one of these:

- Find the resource in the provider dashboard. Run `install` with `--resolve-step KIND=ID`.
  A lost Edge Script create leaves two steps, `script` and `pullzone`: give both ids in one command.
  While the pull zone step is unknown, `remove` keeps the script.
- If the resource is not there, give the step up with `--abandon-step KIND`. For a part of the
  service, the next part tells what this does. For the store database (`database`), the record
  never makes that resource again: start a new record with `--record`, and delete the old
  database by hand if it is there.

On Bunny one call makes `script` and `pullzone`. While both are unknown, give up both in one command, or
neither: `--abandon-step script --abandon-step pullzone`. One of them alone is refused, and the text
prints the command with both.

If `remove` was cut off, a recorded script, custom domain or pull zone can be gone. `install` and
`status` then name the next commands: `remove`, and then `install`. This was tested live on
Cloudflare and Bunny, for the script and the pull zone: the store was the same after it (#4791). If
you deleted the resource by hand, `remove` also prints the option that you need: see [the part below](#a-delete-that-is-not-proven).

### Give up a service step

The lost create call can land later. That service then has a valid store id, so the store must
refuse it. `--abandon-step script`, `pullzone` or `domain` does this, in this order:

1. It reads the name at the provider. If the resource is there, or the provider does not answer,
   nothing is given up. A custom domain that leads to another Worker is not that resource. The text prints one command with `--resolve-step` for each id, or the command to
   run again. A list of Bunny can leave out a live resource, so on Bunny an empty list is a hint
   and not a proof.
2. It gives the store the next writer generation, and reads it back. The store then
   refuses each write of a service with the old generation, and its protected routes answer 503.
3. It takes the step out of the record, and adds its kind and name to the list `abandoned`. If no new
   generation was needed or possible, the entry also holds why, and `status` shows that.

If the command stops between these steps, run it again. The store does not get a second new
generation for the same step. Until it ended, `move-store`, `upgrade` and `restore` refuse and name
`install`. Nothing is given up when the store is not read, is paused, or has
another generation than the record. No option skips this check. If the store is proven gone, it needs
no new generation, and the text says so.

`install` then makes the service again on the same store, with the new generation. Two states need
another command first, and the text names it:

- A store of version 2 or 3, which is each store of 0.8.0: run `install` with the older package, and
  then `upgrade` with this one.
- Bunny, with only the script or only the pull zone left: run `remove` first.

Each token, passkey and approval stays and works again after that. A passkey works only with the same
host name. On Bunny the default host name goes with its pull zone, so a passkey of that name does not
work at the new one. If a part of the old service still
runs, it answers 503 on each protected route until then. `install --writes off` changes only the
switch, so it does not repair this. A test change that ran at that time ends at the next submit or
confirm on its site.

`status` and `remove` read each name of the list `abandoned` every time. If a resource with that
name is there, `status` exits 3 and prints its id. `remove` deletes it only if it is of this install,
and prints its id if not. A custom domain has an exception, see below. On Cloudflare the entry of a script ends when `install` made that name again. On
Bunny it stays, because Bunny takes a second script with the same name. The entry of a custom domain also
stays, because a later change of the origin does not stop the late call. One name is in the list one time.

**If you use the host name of a given up custom domain for another Worker,** the commands do not count that
domain as the lost one: the lost call can only make a domain that leads to the Worker of this install. `status` and
`remove` print the name of the other Worker, leave its domain alone, and do not exit 3 for it. The entry
stays in the list. If the late call takes the host name over, `status` exits 3 again, and `remove` deletes that domain. If the
provider gives no Worker name for the domain, it is not confirmed. While another Worker has the host name,
`install --abandon-step domain` needs another host name with `--origin`.

**If your service is complete and a second one lands late,** `status` prints the ids of the late one.
Delete only those ids in the dashboard of the provider. Do not run `remove` for this: it deletes your
service too, and a default host name and its passkeys end with it. The entry stays in the list.

If you find the resource later and give its id with `--resolve-step`, and that name was given up before, it
can be the one of the earlier create call. The store then gets a new generation before the id is taken.

If the late upload lands on Cloudflare after the new `install`, it replaces the code and the
settings of the Worker. The store refuses that Worker. `status` says that the Worker names another
store or another writer generation, and one more `install` repairs it. The late upload also brings its own
write switch. If that is not the switch of the record, `install` refuses: run `install --writes off` and
then `install`, or run `install --writes on` if writes must be on.

While a store move is open, a service step is not given up. End the move first: the text names
`move-store --cancel` or `move-store`, and both work while the step is not known.

Limits:

- A store of version 1 has no writer generation. The step is given up, and a service that lands late
  can use that store. The text says so.
- A step that 0.8.0 gave up has no new generation yet. `install` of this version gives it before
  it makes the service again.
- Version 0.8.0 keeps the list `abandoned` but does not read the names. Its `remove` can exit 0
  while such a service is there. Use this version for `status` and `remove`.
- After a new generation, the text about a private copy says that the copy can be older than the lost
  state. This is also said when it is not older.
- A restore with a bookmark writes the old rows back for a short time. The upload of an older package
  that lands in that time is not refused by its generation.
- Tested with the fake providers. Measured live on Cloudflare (Workers Free, 2026-12-26 UTC): an
  upload to a new or deleted name makes a Worker whose `workers.dev` route is off. An upload to a
  Worker whose route is on keeps the route on. An upload that binds a deleted database gets HTTP 400,
  and no Worker is made. Measured live on Bunny (2026-12-26 UTC): a second create request with the same
  name makes a second script with its own pull zone. The record of both is
  [a create call that is sent again, live run](../docs/results/runs/4749-late-service-create.md). Not
  measured: a late upload while a custom domain still leads to that name, and accounts with other defaults.

## A delete that is not proven

`remove` counts a resource as gone only after some reads in a row do not find it, and no list
shows its id or name. An empty list proves nothing. `remove` cannot prove a delete, and it exits
3 each time, when:

- a delete was sent and you then changed the account key; or
- you deleted the resource by hand.

First look in the dashboard of the provider. If the resource is not there, add
`--accept-unproven-delete KIND` to `remove` (`database`, `script`, `domain` or `pullzone`; with
`--delete-store` for the database). It records the resource as removed, says that this is not
proven, and exits 3. Each later `remove` of this record also exits 3. When it accepts the
database, no revoke of the service store token can be sent, and it says so. With the database it also
deletes the private copies and the list of rights that a restore gave back: you say that the store is
gone. The store id and the writer generation stay in the record. So if that generation is not 1, the
next `install` stops at the new store and names the way on. If it is 1, `install` ends.

**A store that the service does not use.** After a store move, the record also holds the old store, as
`database2`, `database3` and so on. `status` prints the name. `database` is always the store of the
service. If such a store is gone, `install`, `upgrade` and `move-store` are refused until you run
`remove --accept-unproven-delete database2`, with the name that `status` prints. Without `--delete-store`,
this command changes only the record: it sends no delete, and the service and its store stay. It exits 3,
or 0 when this key sent the delete itself. The key must see the store of the service, else the
command is refused, because a key with no right to read databases sees none of them. Only when you also
give `--delete-store` and the word for `database` is this check skipped: you then say that both stores are
gone. With `--delete-store`, the command also deletes the service and each other store.

**The store of the service.** If it is gone, its data is gone too, and no command brings it back.
`status` and `install` name the two commands that make a new, empty store, and what else they delete.
Save first what you need. A plain `remove` never says that a store that is not there is kept. It says that
the store is not there, and exits 3.

**Two resources with one name.** Bunny can have more than one resource with the same name. Then the
list still shows the name after a delete, and your word is refused. The text gives both ids. Look at the
other resource in the dashboard. If you do not need it, delete it there first. The same is true for the new
store of a move that is not finished: `status` and the refusals name the other database with its id.

While the database can still be there (it is kept, its delete failed, or its service token was not
proven to be ended), `remove --delete-store` keeps the private copies, an open restore and the list of
rights. A `move-store` that is not finished and its snapshot file stay until each of its two databases is at
its end: the delete is proven, or you gave your word for it. The command says when your word ended the move.

A Bunny key of another account also reads "absent". So the option is taken only when the key
works (the provider answers a read) and one of these is true:

- it is the key that the record holds. The record keeps 16 characters of a digest of the last
  key that made or read a resource of the install. A Cloudflare record names its account; or
- it reads a resource of the record.

When the key was replaced and nothing of the record is left, the option is refused: this key
cannot be shown to be of the same account. Look in the dashboard of the provider, and if nothing
of the install is there, delete the record file by hand.

A Bunny pull zone is deleted only when it is linked to the script of this install. If the
script is not there and no link was kept, `remove` cannot show that the zone is yours. It does
not delete it. When everything else in the record is removed, or the store is kept by your
choice, it prints the id, the name and the host name by which you can tell. If the zone is
yours, delete it in the Bunny dashboard, then run `remove --accept-unproven-delete pullzone`.
This records the zone as removed by you, not proven, and `remove` exits 3. It takes a zone only
when it reads absent, when the script of this install is not linked to it, and when the key is
taken as above. Do not delete the record file while `remove` says so: the record is the
only list of what can still be live, and of a store that is kept.

`status` does not read the store after `remove` ended its service tokens, because a read would
make a new token.

## The host name

Passkeys belong to the host name of the service. Use a name on a domain that you control. A
provider name (`workers.dev`, `b-cdn.net`) cannot move with you. Give no first registration
link until you run `install --accept-host-name HOST`. A new host name ends every passkey.

On Bunny the default `b-cdn.net` name belongs to one pull zone. `remove` deletes the zone, also when
it keeps the store, so the next `install` has another name and the old passkeys do not work there. The
commands take the old name out of the record and say so. A name that you gave with `--origin` stays.
`status` does not offer the old name, and `passkey link` is refused until `install` gave a new one.

## Local target

`install --provider local` makes a SQLite store file with mode 600 beside the record, applies
the schema, and prints the command that starts the service on the loopback address. It never
replaces a store. `--port` and `--store` set the port and the file. A new port is a new origin,
and it is refused. To move a store to a new schema, stop the service and run
`upgrade --provider local`. See [the next part](#move-to-a-new-store-version).

`remove --provider local` keeps the store file and the record, and prints the path of the store.
With `--delete-store` it checks all files first: the store, the copies and the stores of a move. It then
deletes the private copies, a file `STORE.restore` of a restore that a crash stopped, the other stores of the
record, the store file, its `-wal`, `-shm` and `-journal` files, and last the record. If a copy cannot be
deleted, each store stays. An open move and its snapshot file stay until the record is deleted.
If a restore was open at a delete that stopped, `install` and `status` name `remove --delete-store` when
the copy of that restore is gone. It deletes only a regular file
that the record names and that holds the store id of the record. It deletes nothing for a link, a directory, another store or a missing store. If a delete
fails, it says which files it deleted and keeps the record. Run it again to finish. A run that
finishes a delete removes only the side files that were there at the store id check. The record is the
only list of the files of an earlier store move, and `remove` names them. After the record is deleted,
nothing names them.
If the store file is not there at a later run, that run says that it did not delete it. A `restore` that
ends also ends a delete that stopped. So does an `install` or `upgrade` that finds the right store there.

It refuses while the local service runs. It checks two things: a program that answers on the
port of the record, and a transaction on the store file. It does not see a service that was
started on another port, or another program that has the file open and does nothing with it.
Stop each of those yourself first.

## Move to a new store version

A new package can need a store of a new version. `install` and `move-store` refuse an older store
and change nothing. `upgrade` moves it, and an older package cannot use the store after that.

Before you start: finish or cancel each `move-store` with the older package. A move that an older
package started is refused here: "This move was started by an older package. Finish or cancel it
with that package. Nothing was changed." Plain `remove` keeps such a move and its snapshot file, and says
how the older package ends it. After that `remove`, a hosted service is gone, so run `install --writes off`
of the older package first. On Bunny only `move-store --cancel` works then, if the move did not yet name the
new store: the new pull zone has another host name. On local, stop the service. A version 1 store on
Cloudflare or Bunny also needs `install --writes off` first, because it has no audit trail that
shows a late write.

`upgrade`, `restore` and each local command need Node 22.16 or later. An earlier version is refused
before anything is made.

A store that is paused, because a store move is not finished, is refused too. If an older package
stopped in the middle of its first `install`, finish that install with the same package.

**An older store with no complete service.** `remove` deletes the service and keeps the store. `upgrade`
needs the service, and this package does not install on an older store. So run `install` with the older
package first, and then `upgrade` with this one. The message names the version of the older package when
the record knows it. On Bunny, run `install` with this package before that: it changes nothing in the
store, but it takes the old default host name out of the record. Bunny refuses that name for the new
pull zone, and package 0.8.0 then stops with `provider_refused (HTTP 400)`.

1. Run `upgrade`. It prints what will change and the grants to check, and it changes nothing.
2. Run `upgrade --confirm-store-version 4`. The command makes a private copy, compares it with the
   store, and moves the store in one batch. On Cloudflare it also saves a D1 bookmark. If a write
   came after the copy, the move is refused and the store is not changed. That copy keeps no bookmark. Run it again.
3. The command reads the store again and then deploys. A hosted service that already runs the
   older code can go on until the new code is deployed: it still reads and writes the store. A new start
   of the older code answers 503. If the deploy fails, run `upgrade` again soon. On local, start the
   service again.

If a reply is lost, run `upgrade` again. The record has a mark of the move. The next run reads the
store, says if the move was done, and removes the mark. `install` is refused until then.

If the store has grants of [reserved words](../docs/engineering/management-authorization.md#grants),
the move stops and prints them. `--drop-reserved-grants` deletes all of them in the move. The
record keeps the list in `droppedGrants`. A word of another form is only counted.

### The private copy

The copy is one SQLite file with mode 600 in the folder `copies` (mode 700) beside the record. It
holds token digests, grants, passkeys and the audit trail, so keep it as private as the record.
The record holds its name and SHA-256. Each command looks for a copy by its name in the folder `copies`
beside the record. So you can move or rename the folder of the record together with `copies`. The folder
`copies` must not be a link. `copies` lists the copies, and `copies --delete NAME`
deletes one. If its file is not there, the command says so and takes the entry out of the record. If the
copy of an open restore is not there, put the file back, or run `remove --delete-store`. Delete a copy when
the new version works. `remove` names each copy that it keeps, and
`remove --delete-store` deletes them.

An older package does not know the copies. On local, its `remove --delete-store` deletes the store
and the record, and leaves the folder `copies`. Before you run that, delete each copy with
`copies --delete` of this package.

If you moved the folder of the record without `copies`, delete the old copy file by hand.

A table that you added yourself with a name that starts with `_` is not in the copy. A restore of a
local store replaces the whole file, so it does not keep such a table.

### Go back to a copy

`restore` puts a copy back, for the older package. **Each write after the copy is lost, and this
cannot be undone.** Tokens, grants, passkeys and other rights that you took away after the copy come
back.

1. Cloudflare and Bunny: run `install --writes off`. Local: stop the service.
2. Run `restore --copy NAME --from file`. It prints the lost writes and changes nothing. On
   Cloudflare, `--from bookmark` uses D1 Time Travel. It is refused after 7 days, the
   [shorter limit of Cloudflare](https://developers.cloudflare.com/d1/reference/time-travel/).
   The file has the same state and no limit. The bookmark is also refused for a version 1 copy, and
   while Cloudflare does not show that the deployed service is the one of this package (an `upgrade`
   that stopped before its deploy leaves the older one). After the Time Travel call the store has its
   old writer generation for a short time, and an older service would answer from it. The check reads
   the code from the Cloudflare API. It cannot show if each location already runs that code.
3. Run it again with `--confirm-lost-writes N`, where N is the printed count. The word is `unknown`
   when the store cannot show which writes are lost. That is always so for a version 1 copy.
4. Do the work that it prints, before the service answers. Use the older package. **A token that
   was revoked after the copy can read from the moment that the service answers, also with writes
   off.**
5. Cloudflare and Bunny: run `upgrade` with the older package, and later `install --writes on`.
   Local: use the printed start command, and put the path of the older package in it. The old start command
   is refused, because the writer generation is a new one. The older package does not know
   [the private copies](#the-private-copy): delete them with this package before its
   `remove --delete-store`.

If `remove` deleted the service, step 1 is not necessary, and only `--from file` is possible. This is
also so for a restore that was open when you ran `remove`: the printed command has `--from file`. If only
a part of the service is left, run `remove` first. After the restore, run `install` with the older
package in place of its `upgrade` in step 5.

A restored site shows `not confirmed` in `site list`, also when an add had stored its Worker. No
command can store the Worker again yet (#4786).

**The rights that come back.** `restore` compares the rows of the copy with the rows of the store. It
lists each live token, grant, passkey that was not revoked, active enrollment and one-person policy
of the copy that the store does not have now. If the audit trail after the copy is not whole, or the
store cannot be read, it lists every such right of the copy as one that may have been taken away.

An enrollment with another admin origin is another right. The command for an enrollment is always
`suspend`, and no command puts an admin origin back: the record does not know which one is right now.
If the site must stay in use, do not suspend it: `enroll` it with the admin origin that is right now.
A site that is suspended takes `enroll` only after `resume`. When the count of the lost writes is
known, `restore` tells the admin origin that the store had at the time of that count. It tells it one
time, in its own output, and does not keep it.

The list stays in the record in `openRights`. `copies` prints it again at any time, and `upgrade` and
a later `restore` print it too. A right leaves the list only when a read of the store of this record
shows that it is gone. A passkey leaves it when it is revoked, not when it is off, because
`passkey enable` can turn on a passkey that is off. If you want to keep a right that came back, its line stays. A grant word that the older
package does not know has no command there. Remove that grant after the next upgrade.

A right that left the list stays in the record in `settledRights`, also after the last copy is
deleted. A token leaves it when its time ends, and `remove --delete-store` deletes it. If a later restore finds such a right in the store again, it puts the right in the list again,
because the store can have gone back. That is also so when you gave the right again yourself. A right
is never in both lists.

If the list is empty, `restore` says what it compared: tokens, grants, passkeys, enrollments and
policies. Other things of the copy also come back. **A passkey that waited for the operator at the
time of the copy waits again, also if you refused it after the copy, and it can be accepted until
its time ends.** `passkey pending` shows it, and `passkey refuse` ends it.

Work after the copy, such as an operation, an approval or a site that was added, is named without a
command. Check each one by hand. A site that was added after the copy stays at your provider and has
no row in the store.

**A restore that stops.** Run the printed command again. It reads the store first and says if the
store is closed. If the store still takes writes, the command counts the lost writes again and asks
for the new count. Until the restore ends, `install`, `upgrade`, `move-store` and each command that
writes to the store are refused. The local start command does not read the record, so do not start the
service before the restore ends. If Cloudflare does not take the bookmark, run the command with
`--from file` and the same copy. After that, it cannot go back to the bookmark.

If a Time Travel call got no reply, Cloudflare can still do it later. The store then goes back to
the bookmark, and **the work that you did after the restore is lost too**: a right that you took away
is there again. The same is true for a store file or a database that you put back yourself. What
refuses such a store:

- Cloudflare and Bunny: a service that was deployed with the writer generation of the record. An
  older service that was not deployed again after the restore still has the earlier generation, and
  serves the store.
- Local: the start command that the last command printed. An old start command has the earlier
  generation and serves the store. Do not use it.
- A version 1 store has no writer generation, so no older service refuses it. `restore` starts no
  Time Travel call for a version 1 copy.

1. Run `copies` with this package. It cannot see a store with the same writer generation: see the
   exception at the end of this part. For each other store it says that the store went back, names the rights of the list
   that are there again, and prints the `restore` command. It names the last copy of the generation
   of the record. If there is none, it names the newest copy, and that one can be older than the lost
   state. If the record names no copy, this package cannot use the store again: the one way on is
   `remove --delete-store`, which deletes all management data, and then `install`. The new store has a
   new store id and writer generation 1, so no earlier service can use it. If the delete of the
   database was not proven, the record keeps both, and `install` stops and names the way on, unless the
   generation is 1.
2. Run that command. The count is `unknown`, because the store does not show what was lost.
3. Do the work of the list again, before the service answers and before the older `upgrade`.
4. Run the older `upgrade` again.

For a version 1 store, `copies` and `upgrade` compare the rights only. If a right that had left the
list is there again, the first of these commands that sees it prints it. If that is `upgrade`, it
stops one time. If the store went back, run the
printed `restore`. If you gave the right again yourself, run `upgrade` again: it goes on, and the
right stays in the list. A version 1 store that went back and has no such right cannot be seen.

A version 2 or 3 store with no writer row comes from an older package that moved it from version 1.
This package refuses it and does not add the row. Its message names the way on: a private copy, or a
new start with no management data. On Cloudflare and Bunny the new start is `remove --delete-store`
and then `install`. On local, `remove --delete-store` refuses such a store, because nothing shows that
it is the one of the record. Stop the service, delete the store file, its side files (`-wal`, `-shm`
and `-journal`), a file `STORE.restore` if there is one, and the record by hand, and run `install`. The record is the only list of the other
files, such as the private copies: run `remove` before that. It deletes nothing and names them.

A request that closes the store can also land late. It changes nothing, with one exception: a version 1
store that `restore` put back and that had no `upgrade` after it. That store loses its version marker,
and the service refuses it. The same `restore` command puts it back.

A store that is put back with the same writer generation cannot be seen: the service serves it, and
`copies` says nothing. If you put a store back yourself, run `restore` after it. It lists the rights
that had left the list and are there again.

**A store move of an older package.** An older package does not see an open restore, so it can start
a `move-store` during it. Finish or cancel that move with the older package first. Then run the
printed `restore` again. After a move that you finished, the copy is of the store before the move, so
that command only takes the open restore out of the record.

**What was tested.** A live run on 2026-12-26 UTC at commit `4fa41c5e` moved stores from version 3
to 4 and back, on Cloudflare (Workers Free, D1) and Bunny (Edge Scripting, Bunny Database), with
1,500 extra token rows. The older package was the published 0.8.0. The record of the run is
[management store version 4, live run](../docs/results/runs/4692-management-store-version-4.md).
An earlier run on 2026-12-25 UTC at commit `183a244d`, with commit `79bdfec9` as the older package,
tested `upgrade`, `restore` and `remove --delete-store`. One of its checks failed; the record says
which one.

- `upgrade` was stopped after the batch of the move on both hosts, and after the bookmark on
  Cloudflare. A second `upgrade` ended it.
- `restore --from file` was stopped at four points on both hosts: during the load, after the batch
  that closes the store, after the batch that drops the tables, and after the writer row. The service
  answered 503, and the same command ended the restore.
- `restore --from bookmark` was stopped before and after the Time Travel call, and was then ended
  with the bookmark and with the file. In the run on 2026-12-25, the oldest bookmark was 21 minutes
  old and each call took about 1 second.
- In the restore cases, after each restore that ended, each table was as in the copy. In the renamed
  folder case only one later write was checked, and it was gone.
- `remove --delete-store`, and then `install` with the same record, worked on both hosts.
- A `move-store` that was cut off was closed with the printed commands on both hosts. These moves
  were cancelled with `move-store --cancel`, and did not finish: the reply of the create call was
  lost (the id was given with `--resolve-step`), or the command stopped after the pause, also with a
  `remove` and an `install` between them. A move that stopped at its last question, followed by
  `remove` and `install`, was finished by `move-store` again.
- `move-store` was stopped, and then the deletes of `remove --delete-store` failed. The printed
  command ended the `remove`: the move ended with it, and both databases were deleted.
- On both hosts, the new `remove` kept a move that 0.8.0 started, and the move ended with the
  printed commands of 0.8.0.
- The folder of the record was renamed with its copies, and `restore` found them.
- Right after a deploy on Cloudflare, a single request got 503 in both runs, between requests that
  were answered correctly. An old copy of the service is the likely cause; it was not proven.
- Not checked live: a bookmark older than 21 minutes, a call that lands late, stores of version 1
  and 2, a large store, and two operators at the same time.

## Move the store

`move-store` makes a new database, copies the management state into it, and gives it to the same
service with the same host name. The old database is kept. Writes stop during the move.

The account needs room for one more database. The Workers Free plan allows
[10 databases for each account](https://developers.cloudflare.com/d1/platform/limits/) (read
2026-12-24). If the provider refuses to make the database, the command prints the error code and
message of the provider, and nothing is made.

1. It makes a new database with the schema and no other row.
2. It pauses the old store. Work that is still queued is cancelled by the move.
3. It copies the state into a snapshot file beside the record (mode 600), and stages it in the new
   store. The record holds the digest of the file. A file with another digest is not used.
4. It retires the old store, then opens the new one. At each moment at most one of them takes writes.
5. It writes the new database into the record.
6. It gives the service the new store (Cloudflare: a new upload; Bunny: the variables and a publish;
   local: start the service again with the command that is printed).
7. It ends the service token of the old database (Bunny).

Then:

- Every bearer token is revoked. Run `rotate` for each principal that needs one.
- Every passkey is off. Run `passkey enable` for each one.
- The record holds both databases. `remove` keeps them. `remove --delete-store` deletes them.

After step 6 (Cloudflare and Bunny), an old copy of the service can still answer, and it names the old store.
So the command sends a short-lived token of the new store (after a cancel, of the old store) to the service
until it was taken without a break for 30 seconds and at least 20 times, on new connections. Each other answer
starts both again. If that does not happen in 2 minutes, the move is "not confirmed" and the command exits
with 3. Run it again. A late write of an old copy does not change the old store: that store refuses each write
that names its earlier writer.

A run that stops can be repeated. It reads what is done from the two stores, and not only from the
record. While a move is not finished and its service is complete, `install` with writes on and `upgrade` are refused.

**A move with no complete service.** `move-store` starts only with a complete service. If you run `remove`
while a move is not finished, the service goes, and the record keeps the move and its snapshot file. Then run
`install`. It makes the service again, says that the move is not finished, and exits with 3. After it, run
`move-store` or `move-store --cancel`. If only a part of the service is left, run `remove` first. Each
command and `status` name these steps. This is also the way when the old store is retired already. On Bunny
the service then has another `b-cdn.net` name, and the old passkeys do not work there. `remove --delete-store`
ends the move only when both databases are at their end. If one delete fails, the move and the snapshot file
stay, and the command prints the full command to run again. `remove` of version 0.8.0 drops the move: do not run it during a move, because
no command opens the paused store again after that.

Step 2 is refused while an operation is running, and the message does not name the site. Wait for
live work to end, then run `move-store` again. A test change that a stopped service left running
ends at the next submit or confirm on its site. A site add that was left running becomes `unknown`
at the next start of the service and then does not block the move;
[settle it](README.md#operator-commands-of-an-add).

On Bunny and Cloudflare, `move-store` checks the service before it changes a store: its settings and, on
Cloudflare, the route and the version URLs. If one is wrong, it is refused and names `install`. If one gets
wrong while a move is open, the move and its cancel set it again when they publish the service. On local, no
command reads the running service: stop it and start it with the command that is printed.

A move and its cancel do not turn on writes that are off at the provider (Bunny and Cloudflare). They read the
write switch before each publish. If it is off and the record says on, it stays off, the record says off, and
one line says so. When the move has ended, run `install --writes on` to turn it on. This can also be necessary
when a move stopped in its own publish on Bunny, because that publish turns the switch off first. If the
switch was not read, nothing is published and the command exits with 3: run it again.

If the settings are right and the service on Bunny does not read its store after the publish, its store token
is not valid, or the service holds the address of another store. Then the move or the cancel ends all service
tokens of that store, as `upgrade --rotate-store-credential` does, and gives the service a new one. The
command first waits up to about 3 minutes. If it stops, run it again.

`move-store --cancel` goes back to the old store. On Bunny and Cloudflare, it says that the service uses the
old store only after it read the settings and the answer of the service. If they are not right, it publishes
the service again. If that is not confirmed, it exits with 3: run the cancel again. On local, it reads only
the stores: after a pause it prints the start command with the new generation, and before a pause the running
service can stay. A cancel is possible until the new store is open and in the record. The new database then
takes no write, and it cannot be used again. If the old store is retired and the new store does not answer,
the old store stays closed to writes. The output says if the new store is open. Run the cancel again. A cancel
also goes on when the new database is gone and the old store is not retired, or when the new database has no
table yet, because the move stopped just after it was made. If the new database was not read, that is not
taken as "no table".

If the old database is gone and the new store is already the store of the service, run
`remove --accept-unproven-delete` with the name that `status` prints, and then `move-store`: it ends the move.
After your word, only this package can finish that move. With version 0.8.0, `install` and `move-store` do
not end it, and its `remove` drops the open move. If version 0.8.0 began the move, your word also ends the
move and deletes the snapshot file. So the command first reads the store of the service. If that store does
not hold the store of this install, or it cannot be read, the command is refused and the snapshot file stays:
it can be the last copy. On Bunny, this read makes a read-only store token that ends after 15 minutes, as `status`
does. After the move ended, run `upgrade`.

If version 0.8.0 began a move, the service was then removed, and the new database is gone, version 0.8.0 cannot
go on: its `install` stops at the new database. The old database still holds the data. `move-store --cancel` of this
package reads the old store and says what comes next. If the old store is not retired, run
`remove --accept-unproven-delete` with the name of the new store that `status` prints. Here your word only takes
the new store out of the record, and the command exits with 3. The move and the snapshot file stay. Then run
`install --writes off` and `move-store --cancel` of version 0.8.0, and `upgrade` of this package. Your word is
taken only when no part of the service is left and the old database is there with the store of this install. If the
old store is retired, your word is refused, and the move and the new store stay in the record. This package has no
proven way to end such a move yet. The old database and the snapshot file hold the data: keep both.

While a store of the record is not there, the lines of `status` for the move and for its snapshot file do not
name `move-store`, also when that store is of an earlier move. First do what the line of that store says. That
can be `move-store --cancel`, when it is the new store of the move.

Two cases of a move that this package began have no way out. The old store then stays closed to writes, and no
command opens it. The old database still holds the data:

- Bunny and Cloudflare: the old store is retired and the new database is gone or given up (on local, run
  `move-store` again: it makes the new file again from the snapshot file);
- the old store is retired and the snapshot file is gone or changed. Keep this file until the move
  ends.

If a move ends while a store token of this install may still be valid, the command says so and exits
with 3. Run "upgrade --rotate-store-credential" until that line is gone.

The snapshot file holds token digests and passkeys. The command deletes it when the move ends or is
cancelled. `status` says when one is left.

On local, a lost store file can come back after a move or a cancel, for example from a backup. Delete
it, and do not start a service on it. It can still hold tokens, passkeys and an open store.

## Operator commands

These commands change who can do what. No HTTP route does this work. Each one checks the schema
version and digest of the store first, and writes its audit row in the same transaction.

Each command checks all its arguments before it opens the store. On Bunny, to open the store makes
a database token. After a `remove` that kept the store, a command makes a new token, so run `remove`
again to end it. While another command holds the record, a command does not open a hosted store.

| Command | What it does |
| --- | --- |
| `tenant add`, `principal add`, `site add` | Add a tenant, a person or a site. A tenant or site id has 1 to 256 of `A-Z a-z 0-9 _ -`, so that it fits in a link. |
| `tenant list` | Show each tenant with its counts. `status` shows the same lines. |
| `site list` | Show the sites of a tenant, with the state of a site that is not active, and `confirmed` or `not confirmed`. `confirmed` means that the site is active and the store holds the account, the name and the Cloudflare id of the Worker. The list shows no id. An empty list does not prove that there are none. |
| `add inspect`, `add finish`, `add settle`, `add remove`, `add hand-over` | Local only. End a site add that did not complete, and take its secrets. See [site add](README.md#operator-commands-of-an-add). |
| `enroll` | Enroll a site with its exact `https` admin origin. It is refused while the site is suspended. |
| `policy` | Show or set `--self-confirm yes\|no`. |
| `suspend` | Stop the site. A queued change cannot start. |
| `resume` | Start a suspended site again, with the same admin origin. It has its own audit row. |
| `list` | Show the enrollment, policy, grants, passkeys and tokens of a site. |
| `grant add`, `grant remove` | Give or take one action for one person on one site. With `--tenant-only` and no `--site`, the grant is for the tenant and not for a site. It takes `sites.preflight`, `sites.read`, `sites.add` or `sites.add.approve` only, for the routes of a tenant. It never authorizes a site. The preflight of a new site, the site list and site add are such routes, on a host that runs them. `sites.add` and `sites.add.approve` are given only in this way: `grant add` with `--site` refuses them, and `grant remove` with `--site` still removes an old row. |
| `rotate` | Make a token. With `--token-id`, revoke that one after the new one is stored. |
| `revoke` | Revoke a token by its id. The id is not the secret. |
| `passkey link` | Print a one-time registration link (10 minutes). |
| `passkey pending` | Show the passkeys that wait. |
| `passkey accept`, `passkey refuse` | Accept with the short code that the person reads out, or refuse. |
| `passkey revoke` | Disable one passkey, for good. It also takes a passkey that a store move turned off. |
| `passkey enable` | After a store move, turn on one passkey. The first run shows when it was made. Ask the person, then run it again with `--created`. |

A token or a link is shown once. The command prints it only to a terminal, unless you add
`--print-secret`. No command takes a secret as an argument.

`passkey pending` does not show the short code, and no flag shows it. The person reads it out from
their own screen and the operator types it. If the command printed it, an operator could accept a
passkey without that check, also one that another party registered with a stolen link.

The audit chain names each operator command with the label of `--actor`. Without it the label is
`operator` for a hosted store, and the user of this machine for `local`.

With `--self-confirm no`, a second approver is necessary. That is not built yet (#3892), so every
package confirmation is refused.

On Bunny Database a write that was reported can be lost. `suspend`, `revoke`, `grant remove`,
`passkey accept` and `passkey revoke` wait 15 seconds, read the change back, and say
`not confirmed` if it is not there.

On a hosted install, the operator commands open the store with the operator credential from
the record. They take `--token-file` and `--account` as `install` does.

## A store request that is refused

When the provider refuses a store request, the command prints the status of the reply, the code and
the text of the provider, and a plain reason if it knows one. The text holds no key, no account or
database id and no host name of the database. A run of 24 or more token characters is taken out too,
because it can be a part of a key. On Cloudflare, a daily limit of the D1 plan is one such reason: it starts again at
midnight UTC. `install`, `upgrade` and `move-store` also name the steps that are done; run the same
command again. A refused read stores nothing. For a write with no clear answer, the command says that
it is not known if the write was stored. The running service gives a visitor `store_unavailable`
and no text of the provider. These reasons were tested with simulated providers only.

## Credentials

| Function | Cloudflare | Bunny |
| --- | --- | --- |
| Operator (these commands) | API token in `CLOUDFLARE_API_TOKEN` or `--token-file` | API key in `BUNNYNET_API_KEY` or `--token-file` |
| Service to its store | D1 binding, no credential | a token for the one database, in a script secret |

The Bunny service token has no end date. `status` shows the date it was made. To replace it,
run `pagefeather manage upgrade --provider bunny --rotate-store-credential` (see "Revoke").

On Cloudflare the operator commands need only D1 access: give them a token with D1 permission for
the one account, not the token of `install`.

To read or set up a store, these commands use the operator credential: the D1 query API on
Cloudflare, and on Bunny a database token that ends after 15 minutes. That token is read-only when
the command only reads. A token that ends only by its end time can work for about one minute
more. This was measured on 2026-12-22 on one account; Bunny does not promise it.

## Remove

`remove` deletes only what the record names, after it reads each id and finds the recorded
name there. It keeps the database unless you add `--delete-store`. It cannot see resources
that are not in the record. A released provider host name can be taken by another party,
and the passkeys stay on the devices.

On Bunny, `remove` revokes the service token first, reads the refusal while the database is
alive, and only then deletes the database with `--delete-store`. If it cannot read the refusal, it
keeps the database, says "not confirmed" and exits 3. Run it again.

If one recorded resource does not pass the checks in "The record", `remove` says so, does not
delete it, deletes the others and exits 3.

A delete can succeed while its last read is lost. The record keeps that the delete was sent. A
later `remove` with the same key (Bunny) or account (Cloudflare) confirms it, if the resource
answers 404 and the list of that kind shows other entries or is read in full.

## Revoke

On Bunny, a revoke ends every token of that one database. A live test on 2026-12-22 UTC showed
that a second database was not touched, and that the old token was still taken 0.3 seconds after
the call and refused 3.6 seconds after it (#3870; one run, region `NY`). So the command does not
trust the answer of the call. It makes a test token that ends after 30 minutes (and about one minute more, as above), proves that the database accepts it, sends the
revoke and then reads with the test token each second, at most 60 times, until the database
answers 401 or 403. Each other answer, 404 too, is not a refusal.

The call is `POST /database/v2/databases/{id}/auth/revoke`.

`upgrade --rotate-store-credential` does these steps: revoke, make a new token, set the secret,
publish, and then ask the service until it shows that it reads the store. **The service is down
for a short time**, from the revoke until the new code is live. If the command stops in between,
run it again.

Before a token is made or revoked, the record gets a mark. Only a revoke with its refusal read
takes the mark away. While the mark is there, a service store token of this install may still be
valid: `install`, `status` and `upgrade` say so and exit 3. Run
`upgrade --rotate-store-credential` until the line is gone.

## Bunny database

| Item | Value |
| --- | --- |
| Name | `pf-mgmt-` and 8 characters. The provider takes at most 16 characters. |
| Primary region | `NY`. Change it with `--region`. |
| Storage region | `us-east-1`. Change it with `--storage-region`. |
| Replicas | none |

The two options are used only when `install` makes the database. If the provider refuses a
region, the command shows the refusal text of the provider and nothing is made.

## Limits

- The end-to-end test on real accounts is the main live test of the `manage` commands (run records:
  [2026-12-22](../docs/results/runs/3927-management-service.md) and
  [2026-12-23](../docs/results/runs/4223-management-api-reads-preflight.md)). Only the second one ran
  `upgrade`, in one run on each host. Other live runs, on 2026-12-25 and 2026-12-26 UTC, tested
  [`upgrade` and `restore`](#go-back-to-a-copy). On 2026-12-22 UTC a probe also ran the provider
  client code on throwaway resources (#3870). Cloudflare: the database, the store queries, the
  Worker upload, read back and delete passed. Bunny: the database, the script, its variables and
  secrets, code upload, publish, read back and delete passed.
- A second test (#3870) checked the Bunny revoke call alone. The end-to-end test runs it inside
  `remove`, `move-store` and, since 2026-12-23, `upgrade --rotate-store-credential`.
- Not checked live: adding a host name and its certificate, the provider lists, and each part that
  no test called.
- `move-store` ran live in the end-to-end runs (the two run records above) and on 2026-12-26 UTC.
  The run on 2026-12-26 tested [these failure cases](#go-back-to-a-copy): a lost reply of the create
  call, a stop after the pause, deletes that failed, and a move that 0.8.0 started. The other
  failure cases were tested with simulated providers only.
- No command turns on a passkey that an operator revoked. `passkey enable` is for a move only.
- The command does not turn off the `b-cdn.net` name of a Bunny pull zone. The service
  refuses each request that is not for its one origin.
