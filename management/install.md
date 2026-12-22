# Install the hosted management service

Status: tested with simulated providers only. No install has run on a real account.
Hosted writes are off, so `install` stops before it calls a provider. See
[Hosted writes](#hosted-writes).

```
pagefeather manage install|status|upgrade|remove --provider cloudflare|bunny
```

Run `pagefeather manage --help` for the options.

## Hosted writes

This package does not write to a D1 or Bunny store yet. The switch is one constant in each
driver, and no option or variable turns it on.

- `install` stops with `hosted_writes_off` and makes nothing.
- `upgrade` stops the same way only when the store needs a change of its schema.
- `status` and `remove` work. `remove` writes nothing to the store.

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

**The record is the only list of what was made. Keep a copy.** If you lose it, the resources
stay live, with their service credential, until you delete them by hand. A list from the
provider does not replace it: a list can show nothing while resources exist.

## A new API token

A new Cloudflare token can get 401 for some seconds. `install` waits at most 20 seconds on its
first read. It never sends a create again.

## A lost reply

If a create call gets no reply, the command stops and does not send it again. `status` and
`remove` name that step and exit 3. Then do one of these:

- Find the resource in the provider dashboard. Run `install` with `--resolve-step KIND=ID`.
- Give the step up with `--abandon-step KIND`. The record never makes that resource again.
  To install, start a new record with `--record`, and delete the old resource by hand.

## The host name

Passkeys belong to the host name of the service. Use a name on a domain that you control. A
provider name (`workers.dev`, `b-cdn.net`) cannot move with you. Give no first registration
link until you run `install --accept-host-name HOST`. A new host name ends every passkey.

## Credentials

| Function | Cloudflare | Bunny |
| --- | --- | --- |
| Operator (these commands) | API token in `CLOUDFLARE_API_TOKEN` or `--token-file` | API key in `BUNNYNET_API_KEY` or `--token-file` |
| Service to its store | D1 binding, no credential | a token for the one database, in a script secret |

The Bunny service token has no end date. `status` shows the date it was made. To replace it,
run `pagefeather manage upgrade --provider bunny --rotate-store-credential`.

To read or set up a store, these commands use the operator credential: the D1 query API on
Cloudflare, and on Bunny a database token that ends after 15 minutes.

## Remove

`remove` deletes only what the record names, after it reads each id and finds the recorded
name there. It keeps the database unless you add `--delete-store`. It cannot see resources
that are not in the record. A released provider host name can be taken by another party,
and the passkeys stay on the devices.

On Bunny, `remove` also ends the service token. It makes a test token, proves that the
database accepts it, ends all tokens of the database and asks until the database refuses it.
An error that is not a refusal is not proof.

## Limits

- No local host install: these commands cover Cloudflare and Bunny.
- No real Cloudflare or Bunny account has run these commands. The request and reply shapes are
  assumptions until that run.
- The command does not turn off the `b-cdn.net` name of a Bunny pull zone. The service
  refuses each request that is not for its one origin.
