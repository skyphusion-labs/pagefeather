# Command metadata

Metadata version 2 describes installed CLI declarations. The metadata
version is independent of the result envelope's schema number. Consumers
must reject an unknown major metadata version. Additive fields may be
ignored. Changes to field meanings or additions to a closed list require a
new version. Version 2 adds `local-write` to the closed `effect` list (#4267).
Treat an unrecognized effect as `unknown` and block remote access.

| Effect | What the command can do |
| --- | --- |
| `read` | Read state without changing it. |
| `local-write` | Read the provider and write local records. Cloudflare site list can rebuild missing records. |
| `write` | Create or change resources or data. |
| `destructive` | Remove resources or data. Confirmation is required. |
| `unknown` | The effect has no classification. Keep the command local. |

Each command has a stable ID, description, effect, exposure, options,
positional bounds, credential names, capability decision and result
schema. Option exposure is local unless explicitly classified. Credential
and path inputs are controlled by the server. Metadata contains no
credential values or local paths.

The projection reads adapter option declarations. It does not execute
commands or contact providers. Remote clients must require an explicit
remote decision for the command and each input. Unknown commands and
inputs remain unavailable remotely.

Run `pagefeather-metadata --json` from the installed package. The JSON
schema is shipped in `deploy/provision/command-metadata.schema.json`.
The site command entries include per-edge and database decisions and
adapter option declarations. Public options follow the site help grammar.
Adapter options describe the adapter and may differ from public flags.
Commands with unclassified inputs stay local. The site status command is
marked remote when at least one declared variant is remote. The command
level exposure alone does not authorize execution. Check the selected edge
and database variant, its exposure and its credentials. Command credentials
include only remote variants. Shared or unclassified adapter inputs stay local.

Use the argv rule in the document. Place flags first, then `--`, then
positionals. Refuse a positional beginning with `-` and validate site names
against the published pattern. The CLI also checks reserved names.
Applicable shell flags appear alongside public options. For remote site
status, supply the required edge from the published choices. These choices
come from the remote variants. The site record determines the database.
The CLI accepts --db, --attach and --create only for site add. Remote string options require a nonempty list of choices. Only explicitly classified
value inputs can be remote. Adapter input classes are maintained in
`adapter-input-metadata.mjs`. Unknown classes remain local. Server inputs
must never be supplied by a remote caller. Other command groups remain local until classified.

This version covers the site grammar in detail. It does not yet describe
all nested command groups, provider-specific conditional requirements or
every result payload. Those fields must be classified before a remote
client exposes them.
