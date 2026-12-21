# WordPress management API integration

This is a proposed data contract for #3242. Confirm field names and
schemas with the WordPress producer before publishing routes. The
package service owns validation, manifests and candidate generation.

Only the management origin makes these calls. PHP and the wp-admin origin
receive no API credential. See the [browser boundary](wp-admin-packages.md#browser-and-service-boundary).
Derive tenant and principal from the authenticated session. For each call
check the site grant and policy. **Scope** means site ID, enrollment ID and
expected enrollment revision. **Change** means scope plus change ID.
Validate ownership and the current mapping on each change lookup.
Identifiers alone grant no rights.

| Exchange | Request fields | Response fields |
| --- | --- | --- |
| Enroll | site ID, target, admin origin, manifest revision, recovery point, expiry, allowed actions, quotas, independent approver policy | scope, state, confirmed policy, empty user mappings |
| Add, replace or remove mapping | scope, action, WordPress user ID, management principal ID | new scope, mapping result, effective time |
| Suspend, rotate or revoke | scope, action, reason, replacement policy or target if rotating | new scope, state, effective time |
| Open change | scope, mapped user ID, action, base manifest revision, idempotency key | change ID, scope, expiry, state |
| Upload grant | change, package kind, size, digest | grant ID, upload URL, expiry, required headers |
| Register artifact | change, grant ID, object reference, digest | artifact ID, validation state |
| Inspect | change, artifact ID | package identity, version, validation findings |
| Batch preview | change, base manifest revision, ordered artifact IDs | preview ID, manifest revision, candidate digest, proposed changes, risk, expiry |
| Submit deployment | change, preview ID, manifest revision, candidate digest, idempotency key | operation ID, state awaiting approval |
| Submit recovery | fresh change, prior operation ID, verified recovery point, compatibility evidence, idempotency key | new operation ID, state awaiting approval |
| Approve | change, operation ID, reviewed request digest, decision, independent approver session | decision ID, state, expiry |
| Deploy or recover (service only) | change, operation ID, decision ID, stored request digest | operation ID, claim result, state |
| Status | change | change ID, operation ID if assigned, state, stages, serving version or unknown, safe next action, support reference |
| History | scope, optional change ID, limit, cursor | authorized status records, next cursor or null |

Each stage records its name, state, UTC update time and sanitized outcome.
Track upload, validation, build, approval, deployment and verification
separately. Persist stages before an operation exists. The approver needs
a separate site grant and reads the exact stored request for review.
A revision change invalidates old sessions and pending work. Serialize
invalidation with claim. Reconcile a prior claim before another write.

All identifiers are opaque strings. Times use UTC. Size is an integer
in bytes. Digests identify the algorithm and value. Package kind is
plugin or theme. Validation findings and proposed changes require
producer schemas before publication.

Follow the [enrollment and authority design](wp-admin-packages.md#enrollment-and-authority).
The operator enrolls a site and controls grants. The WordPress
administrator needs the dedicated capability and CSRF protection.
The service binds upload grants to one private object and an expiry.
Keep the scoped upload URL and required headers on the management origin.
The service checks the stored object and digest before registration.

The manifest revision identifies the source manifest used to build
the candidate. The candidate digest identifies the verified build
outputs. The preview ID binds those outputs to the reviewed inputs.
The producer must define both formats and how to detect a stale
manifest. A batch preview covers the complete ordered set of artifacts.
The producer must confirm ordering and whether conflicting packages
are refused.

History uses an opaque cursor and a bounded limit. Return a null next
cursor at the end. Use the change ID for status even before submission. Recheck site grants on every page.

Bind approval to the principal, tenant, site, preview, manifest revision
and candidate digest. Recheck authorization at dispatch. Submission creates a durable operation before approval. Polling and history require current site grants. Recovery
uses the same authorization boundary from an external operator client.
Executable changes use versioned builds and deployments.

The WordPress owner defines the package-specific payloads in #3244
through #3247. The API owner defines transport and operation envelopes.
Neither side may expose provider credentials to the browser.
