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
run `pagefeather manage upgrade --provider bunny --rotate-store-credential`. The old token
stays valid, and the command says so. To end it, add `--revoke-store-tokens` (see "Revoke").

To read or set up a store, these commands use the operator credential: the D1 query API on
Cloudflare, and on Bunny a database token that ends after 15 minutes.

## Remove

`remove` deletes only what the record names, after it reads each id and finds the recorded
name there. It keeps the database unless you add `--delete-store`. It cannot see resources
that are not in the record. A released provider host name can be taken by another party,
and the passkeys stay on the devices.

On Bunny, a kept database keeps the service token valid. `remove` says so and exits 3. With
`--revoke-store-tokens` it revokes: it makes a test token, proves that the database accepts it,
sends the revoke and asks until the database refuses the test token. An error that is not a
refusal is not proof. With `--delete-store` no revoke is needed, because the database is deleted.

## Revoke

The Bunny documents do not agree on what a revoke ends: the tokens of one database only, or the
tokens of every database in the account. No live test has shown it. If your account holds other
databases, a revoke can stop their services. Both commands print this warning before the call.
The call is `POST /database/v2/databases/{id}/auth/revoke`.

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

- No local host install: these commands cover Cloudflare and Bunny.
- No `manage` command has run on a real account. On 2026-12-22 UTC a probe ran the provider
  client code on throwaway resources (#3870). Cloudflare: the database, the store queries, the
  Worker upload, read back and delete passed. Bunny: the database, the script, its variables and
  secrets, code upload, publish, read back and delete passed.
- Not checked live: the Bunny revoke, adding a host name and its certificate, the provider lists,
  and each part that the probe did not call.
- The command does not turn off the `b-cdn.net` name of a Bunny pull zone. The service
  refuses each request that is not for its one origin.
