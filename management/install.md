# Install the hosted management service

Status: tested with simulated providers only. No install has run on a real account.
The store driver for a hosted database is not connected yet, so each command stops with
`store_not_wired` before it calls a provider.

```
pagefeather manage install|status|upgrade|remove --provider cloudflare|bunny
```

Run `pagefeather manage --help` for the options.

## The record

`install` writes a record file before it makes anything. The default is
`~/.pagefeather/manage-<provider>.json`, mode 600. It holds names and ids, and no token or key.

**The record is the only list of what was made. Keep a copy.** If you lose it, the resources
stay live, with their service credential, until you delete them by hand. A list from the
provider does not replace it: a list can show nothing while resources exist.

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

## Remove

`remove` deletes only what the record names, after it reads each id and finds the recorded
name there. It keeps the database unless you add `--delete-store`. It cannot see resources
that are not in the record. A released provider host name can be taken by another party,
and the passkeys stay on the devices.

## Limits

- No local host install: these commands cover Cloudflare and Bunny.
- The npm package does not hold the service bundle. In a source checkout, build it first:
  `deno run -A management/bundle/build.mjs`.
- The command does not turn off the `b-cdn.net` name of a Bunny pull zone. The service
  refuses each request that is not for its one origin.
