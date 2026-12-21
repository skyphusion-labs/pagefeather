# Deploy packages from wp-admin

Epic [#3242](https://github.com/skyphusion-labs/pagefeather/issues/3242) adds a
site-scoped deployment request to WordPress. The running site stays code-locked.
The CLI owns deployment. The management API owns authorization and operation
tracking. The MU plugin opens the management UI and displays limited progress.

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

## Enrollment and authority

This is a proposal for [#3243](https://github.com/skyphusion-labs/pagefeather/issues/3243).
It does not enable submission. Apply the [management authorization rules](management-authorization.md)
and the [WordPress exchanges](management-wordpress-contract.md) together.
Start with one disposable Cloudflare site. Before enabling changes, enroll
at least two management principals held by different people, a requester
and an independent approver. Separate tokens for one person do not qualify. Keep enrollment
off until independent review of this design and #3229. Keep uploads and
writes off until their controls below pass. A missing check denies the action.

### WordPress dashboard

Start from **Plugins** or **Appearance > Themes**. On an enrolled site
offer **Add with Pagefeather** and a review of pending changes. Explain
why a rebuild is needed. Keep the code lock and existing notice on
unenrolled sites. Return from management confirmation to the same screen.
Persist each stage with its timestamp and result in management. Show upload,
validation, build, approval, deployment and verification separately. On
reopen, use management to fetch history by change ID, linked to the operation ID
once submitted. A lost connection means progress is unavailable. Show
the last confirmed step and time. Never infer success from elapsed time.

Show the verified serving version or **Unknown**. Give an accessible status
announcement and a safe action for each failure. For example, replace a
rejected ZIP, refresh a stale preview or ask the operator to reconcile an
unknown deployment. Include a support reference. Never echo provider logs,
credentials or raw package errors. Only after live
verification link to the normal WordPress **Activate** action or theme
selector. Check native permissions there. Keep existing activation choices
on updates. Deployment grants never authorize activation or uninstall.

### Who can do what

| Actor | Allowed action | Boundary |
| --- | --- | --- |
| Operator outside WordPress | Enroll, suspend, rotate or revoke a site. Select its target, policy and recovery point. | Authenticate separately to management. A WordPress role cannot do this. |
| Must-use plugin | Open management for the user and display a status summary. | Treat PHP, other plugins, the browser and all package metadata as untrusted. No general service token or approval authority. |
| Site requester | Use an operator-linked management identity to confirm one package request. | Require the exact tenant and site grant plus enrollment policy. Never pass a general write or history token through WordPress. |
| Independent approver | Review the change in management and approve the stored operation. | A different principal with `operations.approve` on that site. No approval through WordPress. |
| Isolated builder | Read selected inputs, boot the candidate on disposable data and return artifacts. | Assume uploaded PHP runs. No production data, deployment keys, shared writable cache or unrestricted network access. |
| Deployment service | Run the pinned CLI for a claimed operation. | Select the profile, paths, bindings and credentials from server configuration. Never execute an uploaded script in this process. |

### Enroll and request a change

1. The operator selects an existing tenant and site from the trusted site
   record. Verify the target, allowed admin origin, complete source manifest
   and last known good release. Refuse missing originals or an ambiguous
   target. Never enroll on the strength of a hostname or a callback from PHP.
2. Record an opaque enrollment ID, revision, expiry, allowed package actions,
   quotas and explicit mappings from site-local WordPress user IDs to
   management principals. Start with no mappings. The operator confirms
   each mapping outside WordPress. Store only the public enrollment reference
   in WordPress. Copies of the site must enroll separately.
3. The plugin checks the current login, the dedicated site capability
   `current_user_can( 'pagefeather_deploy_packages' )` and the local
   enrollment reference. Grant this capability explicitly per site.
   Do not require native install, upload, update or delete capabilities.
   WordPress denies those under `DISALLOW_FILE_MODS`. Keep that lock and
   `DISALLOW_FILE_EDIT` enabled. Never filter `file_mod_allowed`. Use POST and verify an action nonce bound to the site and
   change (or a new request ID before creation) on every local mutation. Reject a missing or wrong origin on browser
   writes. Recheck permissions on reads. A nonce limits cross-site request
   forgery. It proves neither identity to management nor single use.
4. Open the trusted management origin for confirmation. Authenticate there
   independently of WordPress. Use a separate session, exact origin checks
   and a server-issued, single-use CSRF token for each change. Bind the
   pending request to the enrollment revision, site, mapped user, authenticated
   principal, action, exact inputs and expiry. Reject mismatches. Return only
   opaque references to the registered origin. Never send session credentials
   or approvals in a redirect. Enforce these checks again on each new request.
5. Show the target and changes from the service record. Escape package names
   and diagnostics as text. For the first release require separate approval
   for every deployment, including an update to active code. The approver
   must see the site, requester, package sources, versions, changes, digests
   and migration risk on a trusted screen. Refuse an unknown migration risk
   without a verified backup and recovery plan.

A compromised site can forge local capability checks, display false progress,
read local data and act with any authority present in PHP. It cannot prove
that a user is still an administrator. Treat the WordPress user ID as a local
claim only. A role change must also revoke the management mapping. Until
then the mapped principal retains its separate management rights. A stolen
requester session can spend that user's staging quota and submit requests.
It must never suffice to deploy. Approval of harmful code can still expose
all data available to the running site. A successful boot cannot rule this out.

### Browser and service boundary

The plugin has **no management credential**. PHP never calls the package
API. A local action opens the configured management origin in a separate
top-level window. Treat all hints from WordPress as untrusted. Select the
site and confirm the mapped identity on that origin. Only management-origin
code requests staging, selects the ZIP, uploads it, previews, submits or
reads status and history. Keep approval in a separate approver session.

This requires the future browser session support in #3234. After independent
login, management issues an opaque, host-only Secure, HttpOnly, SameSite=Strict
cookie. Store the session server-side with tenant, site, principal, mapping,
enrollment revision and allowed actions. Bind each change to this owner.
Expire the session after 15 minutes or at enrollment or credential expiry,
whichever comes first. Invalidate it on logout or revocation. Recheck live
grants on every call. Reauthenticate to resume. A session cannot substitute
for approval. Never enable cross-origin API reads from WordPress.

For optional dashboard feedback, the management window may send a one-way
status summary via `postMessage` to the exact registered admin origin after
the user confirms sharing. Both windows check the expected peer window,
exact origin and a fresh channel ID before linking. Accept no commands from
the admin window. Limit the summary to change ID, stage, time, outcome,
verified version or **Unknown**, safe action code and support reference.
Treat the summary as visible to compromised PHP and scripts. It grants no
access. Never relay credentials, filenames, logs, upload grants or history.
If the window closes or the channel fails, mark the display stale and offer
**View progress** to reopen management. Verify authoritative results there.
Do not require the channel for the job to finish.

### Bound the work

- Before issuing a grant, reserve capacity per principal, site and tenant.
  Require finite limits on request rate, bytes, file count, expansion, build
  time, concurrent jobs and storage lifetime. Refuse at capacity or if policy
  is missing. Count failed attempts. Release reservations on completion or
  expiry. Apply these limits across service instances.
- For #3245 allow one short-lived create at a fresh private object key.
  An upload URL is a bearer capability. Keep it out of logs and history.
  Enforce create-only writes and byte limits at ingress. Use a controlled
  upload service if storage cannot enforce them. Registration consumes the
  grant once and checks the stored version, size and service-computed hash.
  An expired or revoked grant cannot register even if a late upload succeeds.
  Quarantine and expire unclaimed objects. Keep originals needed by retained
  releases private and separate from public packs and media.
- Validate paths, links, duplicate entries and expansion in isolation.
  Recheck the original ZIP hash at build. Bind the ordered changes, base
  manifest revision, enrollment revision, mapped user, preview ID and digest
  of the **built artifacts** to the canonical request. Keep the ZIP hash,
  manifest revision and build output digest distinct.
- Use the existing CLI metadata and approval transaction. A package apply
  needs `sites.write` and the narrower package policy. Use the stored action
  to select the command (#3446). Never accept arbitrary CLI arguments.
  Record the operation before approval. Scope retries to the same tenant,
  site, principal, credential and idempotency key. Reject changed input.
  Serialize writes per site. Before claim, under the site lock, recheck the
  base, artifacts, enrollment, policy, grants and expiry. Include enrollment
  changes in the server configuration revision. Order revocation and claim
  atomically. Consume approval once, within the existing five-minute limit.
  Never dispatch on an uncertain claim.
- Management must filter the view before returning it. The existing
  `operations.read` grant covers all users on a site. Check that grant,
  the current mapping and operation ownership on every lookup and page.
  Expose only package progress and sanitized outcomes. Rate-limit polling.
  Record actor and approver IDs, scope, revisions, digests, times, decisions
  and recovery events in a restricted audit log with operator-set retention.
  Exclude ZIP contents, URLs, tokens, raw exceptions and provider output.

### Revoke and recover

An operator can disable the enrollment even when WordPress is down.
Invalidate the old revision on suspension, rotation, mapping or target
changes. Refuse old sessions for that enrollment, pending grants, previews,
approvals and queued work. Re-enrollment requires new confirmation. A
browser disconnect alone leaves accepted work intact.

If claim won the race, stop further steps where safe and reconcile any
provider call already in flight. Block conflicting writes while the result
is unknown. Verify the serving digest and bindings outside WordPress.
Never repeat an uncertain write. Recovery requires a fresh, independently
approved operator request with `sites.restore` and a verified recovery
point. Check database compatibility first. Data restoration or deletion
requires its own authorization. A code rollback cannot restore data.

If the approver is unavailable, keep recovery blocked. Use another
preauthorized independent person or wait for an authorized replacement
through the operator's identity process. Recheck the mapping and submit a
fresh recovery for approval. Never allow self-approval or reuse an earlier
approval. Keep suspension and read-only reconciliation available.

### Independent review and evidence

Record the reviewer, revision, decision and unresolved limits on #3243.
Review the compromised-site case, identity mapping, approval and revocation
order, credential isolation, quotas and recovery before enabling sensitive
work. The implementation must demonstrate these cases with a valid control
for each refusal.

- With both locks enabled, a mapped user with the dedicated capability can
  open management. A user without it cannot use the plugin action. Native
  file changes remain denied. Refuse stale channels and expired sessions.
- Wrong site, tenant, origin, nonce, mapping, capability or history cursor
  reveals no protected record and starts no job. A forged local administrator
  cannot approve or deploy.
- Replayed upload, changed bytes, exhausted quota and failed build leave
  production unchanged. Check cleanup after expiry and revocation.
- Race two clicks, a base change and revocation against claim. Verify one
  dispatch at most, no dispatch after prior revocation and reconciliation
  after a prior claim. Refuse self-approval and expired credentials.
- Close the tab, lose the provider reply and disable wp-admin. Verify
  operator recovery, actual serving version, code locks and redaction
  across the CLI, API, logs and plugin. Record target-specific proof in #3249.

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
