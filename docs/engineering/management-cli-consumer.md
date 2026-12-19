# Management API CLI consumer contract

The API consumes the installed CLI through #3203 and #3230.
The CLI owner controls the registry and parser. The following are
consumer requirements pending producer confirmation.

## Discovery

Publish a versioned metadata document from the packaged CLI. Each
command needs a stable ID, description, typed inputs, required fields,
defaults, choices and constraints. Include provider support tiers,
refusal reasons, credential requirements, effect classification,
preflight support, confirmation requirements and result schemas.
Mark local-only commands and server-controlled inputs explicitly.
Never publish secret values or machine paths.

Version metadata independently from result envelopes. Reject unknown
major versions. Require explicit remote exposure for each command and
input. A new registry entry must remain unavailable remotely until
classified. Test discovery against parsing, help and capability decisions.

## Invocation

Use the pinned local package entry point with noninteractive stdin,
explicit state directory and the JSON flag. The server supplies
credentials and paths. The client supplies only validated business
inputs and any required confirmation. The CLI must emit one JSON
object and preserve exit codes 0, 1, 2 and 3. Match the envelope code
to the process exit code. Preserve error kinds. An invalid envelope
or interrupted process leaves possible writes unknown.

## Verification

Run the packed CLI golden corpus against the consumer. Include
successful reads, preflight, refused confirmation, locks and partial
completion. Add a metadata mutation that introduces an option and
verify discovery changes. An unclassified command must fail exposure
validation. Keep fixture results separate from packed CLI evidence.
