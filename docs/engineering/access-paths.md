# Scope of the admin path check (#2828)

The first acceptance item in #1700 describes every PHP script. The
shared gateway protects admin and login scripts. A general rule that
rejects every non-canonical PHP path is outside this check. Do not use
the admin gate as evidence for that broader criterion.

The gateway checks the path before cache lookup and PHP dispatch.
An ambiguous admin spelling returns 400 even with Access off.
When either Access setting is present, a protected canonical request
needs a valid token or gets 403. The two public handlers in
`ADMIN_BYPASS_PATHS` retain their own WordPress checks.

XML-RPC has its own switch. It is off unless `XMLRPC=on`.
WordPress checks REST application passwords. Passing the admin gate
does not authenticate a REST request.

Run `node --test runtime/tests/access-gate.test.mjs`. The tests execute
the gateway statements with b-dosql, b-do and approach A bindings.
They cover the shared code before dispatch. They do not deploy a
variant or test credentials against a live WordPress install.

## Acceptance checks for the shared router

For each configuration, require a 400 for a non-canonical admin path,
a 403 for a protected admin script without a token when Access is on,
and passage through the token check when Access is off. At the PHP
handoff, `runtime/index/php-request.mjs` repeats the admin path check.
The separate `phpSourcePath` check refuses paths that could serve PHP
source as static content. It permits WordPress PATH_INFO routes such
as `/index.php/2026/hello/`. Keep that compatibility when reviewing
the broader wording in #1700.
