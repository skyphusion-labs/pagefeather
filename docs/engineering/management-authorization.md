# Management authorization boundaries

Design for #3229. Review with the security owner before exposing any
remote command. The architecture is tracked in #3228.

## Grants

| Action | Required authority | Default |
| --- | --- | --- |
| Discover and read status | Tenant and site read grant | Deny |
| Preflight | Site preflight grant | Deny |
| Create or deploy | Site write grant and validated inputs | Deny |
| Restore | Site restore grant and approval | Deny |
| Remove | Site remove grant and approval | Deny |
| Delete persistent data | Separate data deletion grant and approval | Deny |

A tenant-level grant does not imply a site grant. Resolve current grants
on each request, including operation history and polling. Remote agent
sessions start read-only. The operator enrolls sites and can revoke
their credentials and grants. Local stdio runs with the local
operator's authority and has no hosted authorization guarantee.

## Execution

The server selects the state root, provider profile, credential source,
working directory, source and output locations. Reject caller paths,
environment variables, raw arguments and interactive login. Supply only
the credentials and environment required for the approved command.
Keep API tokens separate from provider credentials. A separate process
does not isolate a hostile tenant. Shared hosting requires separate
filesystem, process and credential boundaries, resource limits and
verified isolation. Until then, restrict deployment to one trusted
operator boundary per service instance.

An independent approval must bind the principal, tenant, site, exact
operation digest and expiry. Verify it at dispatch and consume it once.
The CLI confirmation remains required. A string from a browser or
agent cannot authorize a destructive action.

## Evidence and recovery

Record principal, target, action, operation ID, timestamps and outcome.
Exclude secrets and raw process output. Treat provider output as
untrusted. Require authenticated requests and CSRF protection for
cookie-based browser sessions. Limit request size, rate and concurrent
work. Disconnect does not cancel an accepted operation. An interrupted
write has unknown effects until reconciled. Recovery requires a new
authorization decision. Limit retention and protect audit access.

## Acceptance checks

Test cross-tenant reads and writes, revoked tokens, missing grants,
expired or reused approvals, disallowed commands and diagnostic
redaction. Test that a refused request does not start the CLI. Verify
that site credentials never reach another tenant or a client.
