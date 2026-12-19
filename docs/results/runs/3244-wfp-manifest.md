## Package manifest on WfP (#3244)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3244 manifest | Workers for Platforms, disposable b-dosql site | 2026-12-19 | 4.107.0 | `site add`, staged `site update`, manifest attach/read and private artifact read-back | Site add and two staged updates passed the site check. The changed package produced a new content ID. Carry-forward refused the changed inputs. A new release snapshot inventory verified and read back with 50 entries. |

The first site ran build `d9b27761b1cd-e43d4cb15-c805da730`.
The next build was `616f773a922f-e43d4cb15-c805da730`. The changed
plugin and theme ran in build `616f773a922f-e43d4cb15-cfa83f983`.
The site check observed the last build after 25 seconds. The public
home page returned HTTP 200. This is one run on one site.

The bundle size check reported 27.81 MiB against a 62 MiB gate.
The saved deployment artifact contained site.zip, opcache.zip and
build-id.js with SHA-256 prefixes `a559a32a39f5c384`,
`73c3c8c6096f7674` and `1a3898ce6403a9f6`. Each matched the
local staged file on read-back.

The first two automatic local build attempts stopped during OPcache
priming. A separate local priming run succeeded. The updates used
BUILD=0 with the checked staged build. The test then ran the record
commands and carry helper explicitly. It did not exercise automatic
BUILD=1 record writes on the live account.

The inventory uses release-derived snapshots, including framework
MU files. It verifies bytes against the saved site bundle. It does
not establish original upstream ZIP provenance. This run did not
measure request failure rates, peak memory, or database migration
recovery. It did not exercise wp-admin upload or the management API.
