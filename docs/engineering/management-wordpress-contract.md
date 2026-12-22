# WordPress management API integration

This is a proposed data contract for #3242. No route here exists. Confirm field
names and schemas with the WordPress producer before publishing routes. The
package service owns validation, manifests and candidate generation. The
rules are in [Install from the dashboard](wp-admin-packages.md#install-from-the-dashboard).
Plugins and themes use the same exchanges.

| Exchange | Caller and credential | Request fields | Response fields |
| --- | --- | --- | --- |
| Open draft | PHP, intake key | ordered items (action, kind, slug, version, source), local user hint, idempotency key | change ID, status pass, expiry, state |
| Upload grant | PHP, intake key | change ID, item, size, digest | grant, upload URL, expiry, required headers |
| Upload | Browser, grant | ZIP bytes | item state, service-computed digest |
| Freeze | PHP, intake key | change ID | state, findings, proposed changes, confirmation URL |
| Status | Browser, status pass | change ID | state, stages, serving version or unknown, safe next step, support reference |
| Package history | PHP, intake key | limit, cursor | package changes of this site, next cursor or null |
| Renew status pass | PHP, intake key | change ID | status pass, expiry |
| Cancel | PHP, intake key | change ID | state, or refused if claimed |
| Read confirmation | Management page, change ID | change ID | frozen change, site address, policy, passkey challenge, expiry |
| Register passkey | Management page, single-use link from the CLI | link token, attestation | pending state, short code that the service derives from the new public key |
| Confirm | Management page, passkey | change ID, assertion | operation ID, state, return URL from the enrollment |
| Approve or refuse | Management page, second passkey | change ID or recovery record ID, assertion, decision | decision, state |
| Read recovery | Management page, latest operation ID of the site | operation ID | frozen recovery record, target derived by the service, versions that change, passkey challenge, expiry |
| Confirm recovery | Management page, passkey and `sites.restore` | recovery record ID, assertion | operation ID, state |

Enroll, set policy, issue a passkey link, suspend, rotate and revoke are local
CLI operations on the management store. They are not HTTP exchanges in the
first release.

The service derives the tenant and site from the intake key, never from a
request field. The local user hint is for display and audit. It grants
nothing. The action in a draft is a request. The service derives add or
update from the base manifest and refuses a draft that disagrees. A cancel through the intake key can only stop work. It cannot
start or approve any. An assertion for refusal or recovery uses its own
challenge, so it cannot confirm a change.

All identifiers are opaque strings. An identifier alone grants no write.
A person with the confirmation link can read that frozen change, so a
change ID is random with at least 128 bits. Times use UTC. Size is an integer
in bytes. Digests identify the algorithm and value. Kind is plugin or
theme. Action is add, update or remove. Source is WordPress.org or an
uploaded ZIP. Findings and proposed changes require producer schemas before
publication.

A frozen change records the enrollment revision, the base manifest revision,
the policy revision, the ordered items and every package digest. The passkey
signs a challenge derived from a random value, this digest and the purpose. The output digest identifies the verified build. The service
records it on the operation after the build and before deployment. The
producer must define these formats, the order of items, how conflicts are
refused and how a stale base is detected.

Stages are upload, validation, confirmation, build, deployment and
verification. Approval is a stage when the site requires it. Each stage has a
name, state, UTC update time and sanitized outcome. Stages exist before an
operation does.

Package history uses an opaque cursor and a bounded limit. Return a null next
cursor at the end. It lists changes from this flow only. Recheck the
enrollment on every page.

The WordPress owner defines the package-specific payloads in #3244
through #3247. The API owner defines transport and operation envelopes.
Neither side may expose provider credentials to WordPress or the browser.
