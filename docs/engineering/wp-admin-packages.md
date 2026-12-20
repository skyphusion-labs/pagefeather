# Deploy packages from wp-admin

Epic [#3242](https://github.com/skyphusion-labs/pagefeather/issues/3242) adds a
site-scoped deployment request to WordPress. The running site stays code-locked.
The CLI owns deployment. The management API owns authorization and operation
tracking. The MU plugin presents the request and its status.

## Current build path

[build.sh](../../runtime/build.sh) downloads WordPress with a pinned SHA-1 and
WooCommerce with a pinned SHA-256. [fetch.sh](../../tests/plugins/fetch.sh)
uses the slug, version and SHA-256 in the plugin and theme pin lists. The
[content importer](../../deploy/import/content.sh) copies named custom packages
from a local wp-content tree. It refuses unsafe names and links. Uploads and
database drop-ins are outside that import.

The build writes site.zip and initializes an empty opcache.zip. The
[OPcache build](../../runtime/opcache.sh) boots local workerd, primes the cache
and checks the resulting archive. The split and remote pack tools produce
additional assets from the same build. Keep those assets together. The engine
has its own [lock](../../runtime/engine.lock) and can be reused when its version
and hashes match. Package changes require new site files and matching cache
artifacts. Reusing arbitrary cache files can run old code.

WfP records inputs and the custom content tree under private per-site storage
using [build_inputs.py](../../deploy/wfp/build_inputs.py). It also records site
settings separately. These records do not establish that every older site has
all original inputs. Enrollment must check for missing inputs and request
operator-supplied originals when needed. Never infer a complete manifest from
the currently active plugin list.

## Offline manifest recovery

The WfP build record can contain a `package_manifest` with a manifest and its
revision. Read it using local copies of the two records and the expected site and
database reference:

```sh
python3 -I deploy/wfp/build_inputs.py manifest-read inputs.json settings.json site-name database-ref
```

The reader checks the manifest hash, the expected site and database reference,
the saved build and settings records, the release and engine references, and
the required package metadata. Supply the expected identities from a trusted
source independent of the record. The hash detects changes. It does not
authenticate a record against a writer who can replace it and recompute the hash.
The site bucket remains the trust root. The reader refuses
incomplete or changed records. Keep the prior records when a new build cannot
carry the inventory. A retained inventory can describe the prior release and
must not be treated as the current release.

The planner takes the recovered manifest, its revision and explicit package
changes. It returns `base_revision`, `revision`, `manifest` and `changes`.
The revision hashes canonical manifest JSON. Each package has a kind, slug,
version, source reference and SHA-256 of the original ZIP. A theme may also
name its parent. Use `private:<id>` or `local:<id>` for an opaque reference.
An ID uses lowercase letters, digits, underscores or hyphens, with an optional
`.php` suffix. A plain HTTPS host and path is also accepted. User information,
URL parameters, fragments, encoded characters and signed URLs are refused.
Do not put credentials in an opaque ID. The manifest, database and package
objects reject unknown fields. Site, release, engine, WordPress, database and
package version identifiers use short tokens of letters, digits, dots,
underscores, colons and hyphens. A stale base revision is refused before planning.

The manifest and a site ZIP cannot recreate the original package ZIP bytes.
For verification of an existing release, the operator must supply the
original archives and the matching site ZIP. The verifier checks each original
digest and compares its files with the site ZIP. Missing originals, mismatched
digests or changed contents require the correct originals or a newly verified
inventory. A release reference identifies the recorded build. A site snapshot
is not an original package archive. A planner revision does not identify a
built artifact. This offline check does not verify a live site or restore a
database.

For an enrolled WfP site, the caller must supply
`WFP_MANIFEST_DATABASE_REF` from the trusted site configuration when running
an update. The site name comes from the update target. Carry refuses if the
reference is absent or differs from the saved record. Do not copy the expected
reference from the manifest being checked. For updates of multiple sites, run
each enrolled site with its own expected reference. Legacy sites without a
manifest do not require this input.

The local regression checks are
`python3 -I deploy/wfp/tests/package-manifest-test.py` and
`bash deploy/wfp/tests/update-build0-test.sh --cases`. They use synthetic
records and local storage. Enrollment and staging remain subject to #3243.

## Proposed contract

Extend the existing site record with a versioned manifest reference. Record the
base release and engine hashes, WordPress version, build settings, database
reference, hosting target, package type, slug, version, SHA-256, private source
reference and theme dependencies. Store credential references only. Record the
base revision, candidate digest, previous verified release and operation IDs.
Keep immutable revisions and update the current reference after live verification.
Use the existing operation service for history and retries.

The API grants one short-lived upload to a server-selected private R2 object.
The validation service checks archive limits and identity and computes the
digest. The builder verifies the bytes again. It receives no production database
or deployment credentials. The operator controls enrollment and revocation.
A dedicated WordPress capability and nonce protect the UI request. A site
credential alone must not authorize unrestricted deployments.

Build a candidate from the full base manifest plus the reviewed changes. Refuse
a stale base. Serialize deployment per site and deduplicate submissions. The
CLI checks the candidate digest and preserves existing bindings and data.
Record success only after checking the serving release. Report partial and
unknown outcomes separately. Keep the last verified release for recovery through
the management service if wp-admin cannot load. Code rollback cannot undo
database migrations. Require a backup and an explicit recovery plan when
migration effects are unknown.

## Execution and targets

The existing [hosted build](../../.github/workflows/opcache-build.yml) uses
GitHub-hosted runners. The scripts need shell tools, Python, zip and local
workerd. A permanent server is unnecessary. A disposable container can provide
stronger isolation, but its startup, memory, cost and build time need measurement
against the hosted runner. A runner needs narrowly scoped artifact access.
Deployment credentials belong only to the deployment step. Record cold and
warm build times, peak memory, artifact sizes and costs before choosing a target.

The npm CLI consumes a pinned release bundle or a local bundle through
[standalone provisioning](../../deploy/provision/standalone.mjs). Local
bundles must include matching remote packs when used. Standalone SQLite uses a
Durable Object, MySQL uses Hyperdrive, and WfP uses dispatch namespace bindings
and site records. Each target needs a separate deployment and recovery test.
The one-click manager and shell deploy paths need separate verification before
claiming support. Start with one disposable Cloudflare site.

## Delivery order

- [#3243](https://github.com/skyphusion-labs/pagefeather/issues/3243) reviews
  trust boundaries before security-sensitive implementation.
- [#3244](https://github.com/skyphusion-labs/pagefeather/issues/3244) records
  complete inputs. [#3245](https://github.com/skyphusion-labs/pagefeather/issues/3245)
  stages and validates packages.
- [#3246](https://github.com/skyphusion-labs/pagefeather/issues/3246) builds
  candidates. [#3247](https://github.com/skyphusion-labs/pagefeather/issues/3247)
  adds CLI operations after the unified grammar and result contract.
- [#3248](https://github.com/skyphusion-labs/pagefeather/issues/3248) adds
  the UI through the shared API. [#3249](https://github.com/skyphusion-labs/pagefeather/issues/3249)
  proves recovery and records the support matrix.

Reuse #3229 for authorization, #3230 for command metadata, #3231 for grants,
#3232 for isolated CLI execution, #3233 for operation tracking and #3234 for
REST. The console in #3237 can provide a recovery interface. WordPress.org
discovery follows the ZIP milestone and uses the same pinned pipeline.
