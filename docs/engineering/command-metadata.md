# Command metadata

Metadata version 1 describes installed CLI declarations. The metadata
version is independent of the result envelope's schema number. Consumers
must reject an unknown major metadata version. Additive fields may be
ignored. Changes to existing field meanings require a new version.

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
marked remote only for supported edge and database decisions. A client
must check the selected variant and enforce the CLI's server-controlled
inputs. Other command groups remain local until classified.

This version covers the site grammar in detail. It does not yet describe
all nested command groups, provider-specific conditional requirements or
every result payload. Those fields must be classified before a remote
client exposes them.
