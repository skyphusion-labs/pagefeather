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
| Preview | site ID, artifact ID | preview ID, candidate digest, proposed changes |
| Deploy | site ID, preview ID, approval reference, idempotency key | operation ID, state |
| Status | operation ID | state, timestamps, sanitized result |
| History | site ID, cursor | operations, next cursor |
| Recover | site ID, operation ID, approval reference, idempotency key | operation ID, state |

All identifiers are opaque strings. Times use UTC. Size is an integer
in bytes. Digests identify the algorithm and value. Package kind is
plugin or theme. Validation findings and proposed changes require
producer schemas before publication.

The operator enrolls a site and controls grants. The WordPress
administrator needs the dedicated capability and CSRF protection.
The service binds upload grants to one private object and an expiry.
The browser receives only the scoped upload URL and required headers.
The service checks the stored object and digest before registration.

Bind approval to the principal, tenant, site, preview and candidate
digest. Recheck authorization at dispatch. Deployment creates a durable
operation. Polling and history require current site grants. Recovery
uses the same authorization boundary from an external operator client.
Executable changes use versioned builds and deployments.

The WordPress owner defines the package-specific payloads in #3244
through #3247. The API owner defines transport and operation envelopes.
Neither side may expose provider credentials to the browser.
