# Site portability across SQLite and MySQL

A Pagefeather site needs to move between database backends without losing its WordPress data or uploads. The standalone command is tracked in [#2236](https://github.com/skyphusion-labs/pagefeather/issues/2236). Existing-site adoption is tracked in [#1748](https://github.com/skyphusion-labs/pagefeather/issues/1748). The SQLite-to-MySQL move is tracked in [#479](https://github.com/skyphusion-labs/pagefeather/issues/479).

## Command contract

The proposed standalone interface has three operations. These commands do not exist yet. They describe the goal for the npm package.

```text
npx pagefeather worker export old-site --out site.tar.gz
npx pagefeather worker import new-site --bundle site.tar.gz
npx pagefeather worker move old-site new-site
```

Export reads a site and writes a portable archive. Import reads that archive or a WordPress SQL dump and its uploads. Move runs export and import together, verifies the destination, and returns a report. The destination is an existing site. The commands resolve its database kind, media binding, and origin from the site. MySQL export and load use a direct provider connection. Credentials come from the environment or a private file. Each command uses the same export or import code as move.

A normal import targets a new site. Replacing an existing site's data requires an explicit choice and a recoverable snapshot. Move leaves the source in service unless the operator initiates a cutover. The first supported cutover requires a write freeze. The current cron hold blocks cron only. It leaves admin, REST, webhooks, and uploads able to write. Keep the freeze through data verification and the route switch. A failed preflight leaves the destination alone. A failed load names the completed stages and keeps the source available for rollback.

## Transfer artifact

The checkout tools package a MySQL-compatible WordPress dump or a native SQLite file with a wp-content archive. The importer verifies the size and SHA-256 of each payload before reading it. Native SQLite transfers share the same artifact across the Durable Object, D1, and Bunny Database loaders. Conversion from native SQLite to MySQL requires the destination's native MySQL schema. The [import guide](../../deploy/import/README.md#import-a-transfer-archive) gives the source and target settings.

A full export needs a consistent database snapshot and the uploads from the same write window. It also needs the theme and plugin pins that let the destination run the site. Export the uploads as files with verified paths and content digests. Keep storage configuration, API keys, and runtime-owned tables out of the artifact. Treat the archive as private because the database contains user records and password hashes.

## Remaining implementation

| Work | Existing code | Exit criteria |
| --- | --- | --- |
| MySQL export | Native MySQL dump, the archive packer, and the media pull tool | Export table rows, binary values, and uploads from a provisioned site in one command. Restore that archive to both database types. |
| SQLite round trips | The [checkout adapters](../../deploy/import/README.md#export-a-pagefeather-site) use the object dump, Wrangler D1 export, or a consistent Bunny Database read transaction. A private Bunny snapshot is also accepted. | Restore the same snapshot on all three deployed backends. Verify driver metadata, plugin tables, and numeric and binary values. |
| Standalone import and move | [Existing import](../../deploy/import.sh), upload copier, and table count checks | The published CLI works from an empty directory. It identifies the marked Worker, matches the MySQL origin to the direct connection, prepares media and database credentials before loading, and reports how far a failed copy got. |
| Verification and cutover | Database count checks, media read-back, and the cron hold | Test SQLite to SQLite, SQLite to MySQL, MySQL to SQLite, and MySQL to MySQL. Check posts, users, attachments, plugin rows, serialized URLs, binary fields, and upload content. Exercise credential refusal, interruption, and recovery on disposable sites. |

R2, regional S3-compatible storage, and Bunny Storage use the same upload tree and read-back checks. Keep database and storage credentials scoped to the source or target. The published CLI still needs to resolve each site and its bindings before starting a transfer.
