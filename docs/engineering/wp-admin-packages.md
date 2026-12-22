# Deploy packages from wp-admin

Epic [#3242](https://github.com/skyphusion-labs/pagefeather/issues/3242) adds a
site-scoped deployment request to WordPress. The running site stays code-locked.
The CLI owns deployment. The management API owns authorization and operation
tracking. The MU plugin keeps the install steps and the progress in wp-admin. A
passkey on the management origin confirms each change.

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
A dedicated WordPress capability and nonce protect the UI request. The site
holds a key that opens drafts and reads their status. Only a passkey outside
WordPress confirms a change.

Build a candidate from the full base manifest plus the reviewed changes. Refuse
a stale base. Serialize deployment per site and deduplicate submissions. The
CLI checks the candidate digest and preserves existing bindings and data.
Record success only after checking the serving release. Report partial and
unknown outcomes separately. Keep the last verified release for recovery through
the management service if wp-admin cannot load. Code rollback cannot undo
database migrations. Require a backup and an explicit recovery plan when
migration effects are unknown.

## Install from the dashboard

This is a proposal for [#3243](https://github.com/skyphusion-labs/pagefeather/issues/3243).
It enables nothing. Read it with the [management authorization rules](management-authorization.md)
and the [WordPress exchanges](management-wordpress-contract.md).
Keep the feature off until an independent review accepts this design and
the controls of #3229 that it uses. A missing check denies the action.

The person keeps the WordPress experience. The site stays immutable. The
button starts a rebuild. Nothing installs on the running site.

### What the person sees

Plugins and themes use the same steps.

| Step | Plugins | Themes |
| --- | --- | --- |
| 1. Find it | **Plugins > Add**: search WordPress.org or drop in a ZIP. | **Appearance > Themes > Add**: search WordPress.org or drop in a ZIP. |
| 2. Ask for it | Click **Install** or **Update**. A ZIP uploads on this screen. | The same. |
| 3. Confirm | The browser goes to a short Pagefeather page. It names the package and the site. Use a passkey (for example a fingerprint). The browser returns. | The same. |
| 4. Watch | The same screen shows confirmation, build, deployment and verification. | The same. |
| 5. Use it | Click the normal **Activate**. | Click the normal **Activate**. |

For a ZIP, the person selects the same file again in step 3. The page compares
it with the upload. The section on confirmation gives the reason.

One change can hold a few packages and needs one confirmation. The screen
says that the site is rebuilt and that visitors keep the current version
during the build. We have not measured the build time for this flow. Record
it in #3249 before a page states a figure.

- **Updates.** An update or a removal changes live code when the deployment
  ends. Say so before step 3. Keep the activation state.
- **Child themes.** Refuse a child theme when its parent is not on the site
  or in the same change. Offer to add the parent.
- **Removal.** Use the same steps. wp-admin refuses an active plugin, the active
  theme and its parent. That check uses site data, so it is help and not
  a control. The service refuses what the manifest proves: the parent of an
  installed child theme and a plugin that another one requires.
  Removal of code does not delete its data and does not run an uninstall hook.
- **Closing the tab.** The job continues. The screen shows it again on return.
- **Failure.** Say which version serves, what failed and one safe next step.
  Show **Unknown** when the serving version is not verified. Never infer
  success from elapsed time. Never show raw provider or package errors.

WordPress hides its own **Add New** and update controls under
`DISALLOW_FILE_MODS`. The must-use plugin adds these screens and actions.
Keep `DISALLOW_FILE_MODS` and `DISALLOW_FILE_EDIT` on. Never filter
`file_mod_allowed`. The screens check `pagefeather_deploy_packages`, because
WordPress denies the native install, upload, update and delete capabilities
under the lock. Activation and theme selection keep their native checks.
Make the screens accessible and announce each status change. On a site that
is not enrolled, keep the current notice.

### Who can do what

| Actor | Allowed | Not allowed |
| --- | --- | --- |
| Operator | Enroll, set policy, issue passkey links, suspend, rotate and revoke, with the local CLI on the management store. | No HTTP route does this work in the first release. |
| WordPress and its plugins | Open a draft, upload a ZIP to it, read the status of package changes on this site. | Confirm, approve, deploy, recover or read any other operation. |
| Confirming person | Confirm one exact change with a passkey. | Change the site, target, bindings or command. |
| Second approver (optional) | Approve the same change with their own passkey. | Approve a change that they confirmed. |
| Builder | Build from the recorded inputs on disposable data. | Hold production data, deployment credentials, a shared writable cache or open network access. |
| Deployment service | Deploy the recorded build output for a claimed operation. | Run an uploaded script, or take a path, profile or argument from a request. |

A solo owner confirms their own changes. One principal can confirm alone only
with a passkey assertion for this exact change, only for `packages.write` and
a code-only return to a verified release, and only when the site policy allows
it. A bearer token never approves its own request. `sites.write`, `sites.remove`,
`sites.delete_data` and data restore keep a different principal or the local CLI. The operator can require a second
approver for a site, for example when an agency runs it for a client. The
default is one person. The operator sets the policy outside WordPress. A
draft cannot select or relax it. The service can prove that two principals
differ. It cannot prove that they are two people.

### Two limited site credentials

PHP holds an **intake key**. It belongs to one enrollment. It can open a
draft, get an upload grant for that draft and read the package changes of
this site. Store it as a deployment secret of the site, never in the
database, an option, a page or a log. A copied site must enroll again.
The service stores only a digest of the key. Rotate the key as a step of the
cleanup after a site was hacked.

The browser gets a **status pass** for one change. It can read the stages of
that change and nothing else. It expires one hour after the change ends and
at most 24 hours after issue. The browser sends it in a header. PHP can use
the intake key to issue a new one after the current user passes the
capability check.

Status contains the change ID, package names and versions, stages, times,
outcome, verified version or **Unknown**, a safe next step and a support
reference. It never contains ZIP content, grants, provider output or
operations from outside this flow.

Cross-origin access is limited to the upload and status routes. Allow the
exact registered admin origin, refuse cookies and require the grant or pass.

### Confirm with a passkey

1. WordPress checks the login, `pagefeather_deploy_packages` and an action
   nonce bound to the site. It opens a draft with a kind, slug and version, or
   uploads the ZIP to a controlled upload service.
2. The service resolves the packages. For WordPress.org it downloads the
   named version itself and never takes the file from the site. It computes
   every SHA-256, reads the package headers in isolation and freezes the
   change. It derives add or update from the base manifest and refuses a draft
   that disagrees. An edit makes a new change with a new ID.
3. The tab goes to the management origin with the change ID only. The ID is
   random with at least 128 bits. The page reads the stored record and shows
   what the next section lists.
4. The person uses a passkey. The challenge is random and single use. It expires
   in five minutes. Derive it from a random value and the digest of the frozen
   change, its purpose (confirm, approve, refuse or recover) and the policy
   revision. Keep the assertion as evidence. Verify the signature, challenge,
   exact origin, RP ID and user verification. Refuse a cross-origin ceremony. Then map the credential to a principal and check
   its grant on the tenant and site.
5. Record the confirmation and the credential used. Return to the admin URL
   from the enrollment, never to a URL from the request. Add the change ID only.

The passkey signs one change. There is no login session, password, cookie or
emailed code in this flow. So there is no session for a site to steal,
plant or reuse. A management console with sessions (#3237) needs its own review.

- Use the full management host as the RP ID. Refuse to enroll an admin host
  that equals it or is below it. Publish no related origins.
- Send `Cross-Origin-Opener-Policy: same-origin`,
  `Content-Security-Policy: frame-ancestors 'none'` and
  `Referrer-Policy: no-referrer` on every management page. A site that opened the
  page in a window then loses its handle.
- No host at or below the RP ID serves an upload, a stored ZIP or the upload,
  status and intake routes. Send a policy with `default-src 'none'` and only
  same-origin scripts and styles, `X-Content-Type-Options: nosniff` and
  `Cache-Control: no-store`. Confirm routes send no CORS headers and require
  `Sec-Fetch-Site: same-origin` on the POST. The service reads no cookie.
- Use discoverable credentials and send an empty `allowCredentials` list, so
  the page does not reveal credential IDs. Limit the live challenges per change
  and the rate. A new read does not cancel a challenge in use.
- The operator CLI issues a single-use link to register a passkey for a named
  principal. It lives 10 minutes at most. Require a discoverable credential
  and user verification. The new passkey is pending until the operator
  accepts it in the CLI, which shows the same short code as the page. The
  service derives the code from a hash of the new public key. Record
  the backup flags. A policy can refuse a synced passkey. Ask for two
  passkeys, so one lost device does not lock out a solo owner. A lost passkey is
  revoked and replaced through the CLI. WordPress never starts registration.
- A second approver opens management directly, never from a link in WordPress.
  A message from the service needs its own design first.

### What the confirmation page must show

A passkey proves that the person was on the real page. It does not prove that
they read it. A hacked site can draft any change and send the person there. So
this page is the main control.

- Show the site address, the number of items and every item above the passkey
  button. Never fold the list. Set a low limit on the items in one change.
- For each item show the action that the service derived, kind, name, slug,
  version, source, SHA-256, file size and file count, and the version that it
  replaces. Mark an update that changes the source.
- **ZIP.** Mark it as **not checked by WordPress.org**. The passkey button stays
  off until the person selects each ZIP again and its local SHA-256 equals
  the stored one. This is needed because a hacked page can upload a different
  file with the same name and version. The operator can turn it off for a
  site. Record that as a decision to accept the swap risk.
- **WordPress.org.** Show the author it reports. State if the version is not the
  latest release. Refuse a version lower than the installed one unless the
  operator policy allows it.
- Say that an update or removal changes live code at deployment, that added
  code runs when it is activated, and that a hacked site can activate it
  without the person. The service cannot see what is active. Never say that
  added code is inactive or that the live site does not change.
- Say that a code rollback cannot undo database changes.
- Put package text in a marked field. Escape it, limit its length and remove
  control and direction characters.

### What a hacked site can still do

- It can use up its draft quota, read the package changes of this site, cancel
  a change before its claim, show false status and send the person to a false
  page. It can copy the intake key, which works from any place until the
  operator rotates it, also after a clean rebuild. A passkey does not sign
  for a false origin, so that page gets nothing that confirms a change.
- It can swap a package, add items or ask for an old version before the
  confirmation. The page shows this, and the second file selection stops a
  swapped ZIP. A person who does not read the page can still confirm an item
  that they did not ask for. **This is the main open risk.** A second approver
  is the control for a site that needs more.
- A person who confirms a harmful package gives it all data that the site can
  read. A successful build does not prove that a package is safe.
- The attacker already runs code on that site. A confirmed swap would make
  that code survive a clean rebuild. That is what this design protects.

The local capability and the WordPress user ID are hints for display. Any
code on the site can change them. The passkey and its grant decide. Removing
a WordPress administrator does not remove their passkey. The operator must
revoke it. Give each grant an expiry.

### Build and deploy after confirmation

The confirmation covers the exact inputs: tenant, site, enrollment revision,
policy revision, base manifest revision, ordered actions and package digests. A
policy change moves the enrollment revision. The confirmation does not cover
the build output, which does not exist yet. The builder is trusted for that step,
and its candidate start runs package code. Claim the operation immediately,
within the five-minute limit. The build is its first stage, so a slow build
does not outlive the confirmation.

- With a second approver, claim only after both decisions. If either one
  expires, ask again. The two decisions come from the passkeys of two different
  people. The requester does not count, because it is a credential of the site.
  The store cannot record two decisions yet ([#3892](https://github.com/skyphusion-labs/pagefeather/issues/3892)). Until it can, a policy
  that needs a second approver refuses each confirmation, and so does a site
  with no policy. One person can always refuse.
- Start every build from the recorded originals, never from an earlier output.
- For a change with only add actions, compare the output with the last verified
  release. Refuse a difference outside the paths of the added packages, except
  in the generated files below. The builder does not activate the added package
  in its disposable data. Its code is compiled and not run.
- The pinned build tool holds the fixed list of generated files for each engine
  release. A build run cannot add to it. For each generated file, a step
  outside the process that ran package code makes it again from the file tree,
  or checks it: every entry for a path outside the added packages equals the
  entry in the last verified release, and every new entry points below an
  added package path. Compiled cache entries are in scope. If cache output is not
  byte-stable, reuse the entries of the last verified release for unchanged files.
- Recheck every package digest at build. Compute the output digest outside the
  process that ran package code. Deploy only that output, for that operation.
- Before deployment, recheck the enrollment, the policy, the grant, the base
  revision and that no passkey used for the change is revoked. A revocation or a changed base stops the job and leaves the live
  site as it was.
- Take the command from the stored action (#3446). Accept no CLI arguments.
- Deduplicate two clicks to one operation. Never repeat an uncertain write.
- Verify the serving release before reporting success.

If the live check fails after a change that holds only add actions, as the
service derived them, return to the last verified release. The original
confirmation covers this. After an update or a removal, database changes can make
the old code unsafe. Stop, report it and ask for a recovery. Never decide this
from the activation state that the site reports.

### Bound the work

- Set finite limits per site and tenant for drafts, bytes, file count,
  expansion, build time, concurrent jobs and retention. Refuse when a limit is
  missing or reached. Count failures. Hold the limits across service instances.
- Recovery and suspension never use the draft quota.
- An upload grant is for one create at a new private key, with a size and an
  expiry. Enforce both at the upload service. A presigned R2 PUT works again
  until it expires, so it is not enough alone.
- Keep staged and original ZIPs in a bucket that the site Worker does not bind.
  Quarantine and expire unclaimed files.
- Check paths, links, duplicate entries and expansion in isolation.
- A slug is lowercase letters, digits and hyphens. Some paid plugins use
  capitals or an underscore. The first release refuses them (#3248). A ZIP has one top directory,
  equal to the slug. A plugin lands only under `plugins/<slug>/` and a theme
  only under `themes/<slug>/`. Refuse must-use plugins, drop-ins and the slugs
  that Pagefeather owns.
- The service builds the WordPress.org URL itself on one fixed host. It follows no
  redirect to another host.
- Record actor, change, digests, decisions, times and recovery in a restricted
  audit log. Exclude ZIP content, URLs, keys, passes and provider output.

### Enroll, revoke and recover

The operator enrolls with the local CLI. Check the target, the exact admin origin,
the complete source manifest and the last verified release. Refuse missing
originals. Never enroll from a hostname or a callback alone. No exchange in
the contract creates a principal, a credential or a grant, except that a
registration link adds a passkey to the principal it names.

Suspension works when WordPress is down. It moves the enrollment revision and
refuses the intake key, status passes, drafts, confirmations and queued work
of the old one. If a claim came first, stop where that is safe and reconcile
the provider state before the next write.

Cancellation: a person can cancel a change until it is claimed. After the
claim, closing the page or losing the connection does not cancel it.

Recovery does not need WordPress. A person with `sites.restore` confirms it
with a passkey, under the same approver policy as the site. Recovery is offered
only for the latest operation of the site. The target is the last verified
release before it. No request field selects it. Keep one live recovery record
per site. A second read returns the same record. Limit the rate. The record holds
the base revision and an expiry and is refused when either is stale. The page shows
every version that changes and marks each one that goes down. The passkey signs
a frozen recovery record with its own digest. The local CLI
of the operator remains the break-glass path. It uses the operator's own
provider credentials and no approver can stop it. Suspend the enrollment
first, record the act and verify the serving digest before new writes. Data
restore and data deletion need their own authorization.

### What the current code does not provide

`management/store.mjs` and `management/schema.sql` are a base, not
the whole mechanism. "In the store" means that the store has the rule, but no
route, page or executor uses it. Build and test each item before the feature is on.

| Need | Today | Owner |
| --- | --- | --- |
| One person confirms their own change, within the limits above | In the store, under the site policy. `approvals.issue` and `operations.claim` always refuse the same principal. Keep that for bearer tokens. | #3231 |
| A store for passkeys, challenges and registration links | In the store. | #3231 |
| A passkey confirmation bound to the change digest | In the store: `challenges.confirm`. The verifier and the routes are in `management/passkeys.mjs`. One switch, off by default, serves them for the test change only. | #3231 |
| A package action, proposed `packages.write` | The action exists, and no executor does. `write` maps to the general `sites.write`. Do not grant that for this flow. | #3231 |
| Enrollment revision per tenant and site, read inside the claim transaction | In the store. | #3231 |
| One running or unknown operation per site | In the store. | #3233 |
| Expiry and cancellation of queued work | In the store. Nothing calls `operations.expire`. | #3233 |
| One operation at most per change | In the store. | #3233 |
| The output digest on the operation | No column. | #3233 |
| A restart during a build that does not block the site | `operations.recover` sets a running operation to unknown, and that blocks the site. Record the first provider write and use failed before it. | #3233 |
| An audit log | In the store. Retention is pending. | #3233 |
| Intake key, upload and status routes with exact-origin access | No such routes. | #3234, #3245 |
| Builder with no open network access | A GitHub-hosted runner has open egress. | #3246 |
| A management service that a solo owner can install in their own account | Not part of any site install command. | #3242 |

### Evidence before it is on

Record the reviewer, revision, decision and open limits on #3243. Give each
refusal a valid control.

- Add, update and remove a plugin and a theme with both locks on. Include
  a child theme with a missing parent. Native file changes stay denied.
- Use the intake key and a status pass against every other route, another
  site and another change. Refuse all of them.
- Refuse a passkey from another principal, origin or RP ID, without user
  verification, for another digest, and a replayed or expired challenge.
- Refuse each confirmation when the policy requires a second approver, or when
  there is no policy, with the passkey of any person.
- Swap a ZIP before the freeze and see the passkey button stay off. Draft an
  add for an installed slug, a lower version, too many items, a must-use
  plugin and a bad slug. Refuse each one.
- Swap a package after the freeze, replay an upload and exceed each limit.
  The live site does not change.
- Refuse a pending passkey, and a bearer token that approves its own request.
- Race two clicks, a base change and a revocation against the claim. See one
  dispatch at most and none after an earlier revocation.
- Close the tab, lose a provider reply and disable wp-admin. The status is
  honest and the operator can recover. Record live proof per target in #3249.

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
