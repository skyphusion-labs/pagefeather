# WordPress management API integration

This is a proposed data contract for #3242. Confirm field names and
schemas with the WordPress producer before publishing routes. The
package service owns validation, manifests and candidate generation.

| Exchange | Request fields | Response fields |
| --- | --- | --- |
| Enroll | site ID, operator authorization reference | enrollment ID, site ID, scoped grant reference |
| Revoke | enrollment ID | revocation time |
| Upload grant | site ID, package kind, size, digest | grant ID, upload URL, expiry, required headers |
| Register artifact | grant ID, object reference, digest | artifact ID, validation state |
| Inspect | artifact ID | package identity, version, validation findings |
| Batch preview | site ID, ordered artifact IDs | preview ID, manifest revision, candidate digest, proposed changes |
| Deploy | site ID, preview ID, manifest revision, candidate digest, approval reference, idempotency key | operation ID, state |
| Status | site ID, operation ID | operation ID, state, timestamps, sanitized result |
| History | site ID, limit, cursor | operations with operation IDs, next cursor or null |
| Recover | site ID, operation ID, approval reference, idempotency key | operation ID, state |

All identifiers are opaque strings. Times use UTC. Size is an integer
in bytes. Digests identify the algorithm and value. Package kind is
plugin or theme. Validation findings and proposed changes require
producer schemas before publication.

Follow the [enrollment and authority design](wp-admin-packages.md#enrollment-and-authority).
The operator enrolls a site and controls grants. The WordPress
administrator needs the dedicated capability and CSRF protection.
The service binds upload grants to one private object and an expiry.
The browser receives only the scoped upload URL and required headers.
The service checks the stored object and digest before registration.

The manifest revision identifies the source manifest used to build
the candidate. The candidate digest identifies the verified build
outputs. The preview ID binds those outputs to the reviewed inputs.
The producer must define both formats and how to detect a stale
manifest. A batch preview covers the complete ordered set of artifacts.
The producer must confirm ordering and whether conflicting packages
are refused.

History uses an opaque cursor and a bounded limit. Return a null next
cursor at the end. Each record carries its operation ID for status
lookup. Recheck site grants on every page.

Bind approval to the principal, tenant, site, preview, manifest revision
and candidate digest. Recheck authorization at dispatch. Deployment creates a durable
operation. Polling and history require current site grants. Recovery
uses the same authorization boundary from an external operator client.
Executable changes use versioned builds and deployments.

The WordPress owner defines the package-specific payloads in #3244
through #3247. The API owner defines transport and operation envelopes.
Neither side may expose provider credentials to the browser.
