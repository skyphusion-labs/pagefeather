# FastEdge with a dedicated SQLite relay

This research option keeps the WordPress snapshot, media and login budget
on a persistent disk. It replaces the Worker and D1 for these roles.
Use one private directory and one process per site on a host with TLS.
Back up the disk using SQLite's backup API or stop writes and copy the closed
database. Keep the original when moving a site. A new FastEdge add checks
for an empty relay. It does not copy existing data.

## Run the relay

Use Deno with node:sqlite support (tested with 2.9.9). In research/wasi-edge,
set PF_DURABLE_SECRET from a private secret store to a random 32-byte value
encoded as 64 lowercase hexadecimal digits. Set PF_SQLITE_PATH to the absolute
filename in a private persistent directory. Start with a restrictive umask.

```sh
umask 077
deno run --allow-read=site-login-budget.sql,"$(dirname "$PF_SQLITE_PATH")" \
  --allow-write="$(dirname "$PF_SQLITE_PATH")" --allow-net=127.0.0.1:8000 \
  --allow-env=PF_SQLITE_PATH,PF_DURABLE_SECRET sqlite-deno-relay.mjs
```

Forward a dedicated bare HTTPS origin to 127.0.0.1:8000. Preserve Authorization,
ETag, If-Match and the request body. Disable caching and redirects. Keep the
origin under your control. The relay serves /fixture and its asset, commit
and login-budget routes. It has no scheduler, mail or cache service.

## Connect the site

Use a private mode 0600 JSON bridge file owned by the operator. Set
`adapter` to `sqlite`, `origin` to the bare HTTPS origin and `secret` to the
same secret. Omitting adapter retains the Worker hostname check for SQLite.
Use a component built with this checkout and a binary WordPress seed.

```sh
npx pagefeather fastedge add "$run" --kind sqlite --source "$checkout" \
  --artifact "$component" --build "$build" --wordpress "$wordpress" \
  --bridge-config "$bridge" --gcore-token-file "$token_file"
```

Use the same bridge file for site-backup.py. FastEdge removal retains
the database. The 0.7.2 CLI candidate passed the file to this checkout
with provider calls mocked. The disk and HTTP tests ran locally.
Hosted TLS, WordPress setup and end-to-end recovery remain unverified.
