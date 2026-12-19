# Independent integration checks

The package preview fixture uses the manifest planner's input fields. Its
workflow expectations describe pending API and package approval behavior.
A planner result has a manifest revision. It does not have a built artifact
digest, approval or management operation ID. Do not substitute one for another.
The history test uses the actual operation store and HTTP handler with a local
listener and an in-memory database. Its dispatch count measures successful
claims, not provider writes.

The packed parity test requires the merged CLI machine contract and management
executor. Pack once, install the archive in an empty directory outside the
checkout, and set absolute paths before running it.

    PF_PACKED_ENTRY=/absolute/install/node_modules/pagefeather/bin/pagefeather.mjs \
    PF_PACKED_CWD=/absolute/empty-state \
    PF_TEST_NODE=/absolute/node \
      deno test -A tests/integration/packed-parity_test.mjs

Record the source SHA, Node and Deno versions, package version and archive
SHA-256 with the result. The test compares complete JSON results without
normalization. Its passing case lists an empty local Bunny site state.
The unknown command and missing site name must retain distinct error kinds.

    node --test tests/integration/operation-history-test.mjs
    python3 tests/integration/package-preview-test.py

For experiments, PF_EXECUTOR, PF_MANAGEMENT_DIR and PF_PACKAGE_PLANNER can
select files from an isolated checkout of an exact producer revision.
PF_EXECUTOR must be the absolute path to execution.mjs with its sibling
node-runner.mjs. Permanent CI must use merged files. Missing dependencies
are errors. The approval and changed-candidate workflow checks remain pending
until the producer exposes a confirmed contract.

Required CI runs the history, full planner and packed parity checks in
ci-rest-b2. Run the packed check locally with:

    bash tests/integration/run-packed.sh tests/integration/packed-parity_test.mjs

This command installs one archive in a temporary directory and requires Deno
and Node. The site status HTTP check remains pending #3290.
