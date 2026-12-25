# Management authorization boundaries

Design for #3229. The architecture is tracked in #3228. The current
service exposes health, OpenAPI, authorized operation reads and the
configured read-only site status route. It can also submit and cancel a harmless
test change, and a person can confirm it with a passkey on a page. Those routes
and pages are off by default behind
[one switch](../../management/edge.md#the-switch). The remaining controls below are requirements for other work.

## Grants

The action vocabulary is defined in management/actions.mjs. A site
action requires one matching site grant and the token's tenant must
match the route tenant. A tenant-level grant cannot authorize a site
action. Missing grants deny access.

schema.sql creates the action vocabulary and its insert and update triggers.
To change an existing store, use the
[migration](management-state.md#schema-version-4). It keeps the grant rows. Operators
should inspect legacy rows whose action is absent from grant_actions and
reconcile them before relying on those grants. Unknown actions do not
match the actions used by the service. To remove one, use `pagefeather manage
grant remove` with the word. The word must start with a small letter, have at most
64 characters, and have only small letters, numbers, `_` and `.`. The command
refuses another word and does not print it. `grant add` takes only the actions of
the table below.
A snapshot refuses a store that has such a grant. It also refuses a grant on a
removed site that is not `operations.read`. The refusal does not name the grant.
To find it, run `pagefeather manage site list --tenant <tenant>`, and then
`pagefeather manage list --tenant <tenant> --site <site>` for each site. Removed
sites are in both. Each `grant` line has the principal, the word and the scope.
The lines with `the tenant` are the grants for the tenant. Then use `grant
remove`. `manage` writes only to the active store. So do this before the pause of
a [move](management-state.md#steps-of-a-move), or resume the source first.

The store also has eight reserved words: `sites.update`, `sites.rollback`,
`sites.backup`, `sites.rotate_secrets`, `sites.reset_password`,
`sites.remove.approve`, `sites.delete_data.approve` and `sites.restore.approve`.
They are in `reservedActions` of management/actions.mjs. No person can get one, and
they give no right. The change that uses a word moves it to `actions`.

The results of `sites.reset_password` and `sites.rotate_secrets` are secrets. They
never go into `operations.result`, a public reply or the audit table. The change
that adds these actions must obey this rule.

Of a removed site, only `operations.read` still gives a right. So a person can read
the result of the removal.

| Action | Scope | Status |
| --- | --- | --- |
| sites.add | Tenant | [Store only](management-state.md#add-a-site). No route and no executor |
| sites.add.approve | Tenant | [Store only](management-state.md#add-a-site). No route |
| operations.read | Site | Enforced by HTTP read routes |
| sites.read | Site | Enforced by the site status route |
| sites.preflight | Site | Pending preflight, #3234 |
| sites.write | Site | Pending submission, #3234 |
| sites.restore | Site | Pending recovery, #3234 |
| sites.remove | Site | Pending removal, #3234 |
| sites.delete_data | Site | Pending deletion, #3234 |
| operations.approve | Site | Internal approval store only. Pending route, #3234 |
| packages.write | Site | Store only. No route and no executor |
| packages.test_change | Site | Enforced by the write routes, which are off by default. No executor |

`packages.test_change` permits the harmless test change only. It is separate
from `packages.write` and `sites.write`, so a grant for one gives nothing for
the others.

The read grant permits a principal to read operations of all principals
on that site. An authenticated caller without a grant gets 403 whether
or not the target exists. Tokens expire at the operator-selected time.
The current schema does not impose a maximum lifetime. The operator
must set expiry and revoke tokens through the store. Token lookup and
grant checks run on every request. Local stdio uses the local operator's
authority and has no hosted authorization guarantee.

## Execution

The runner uses a separate POSIX process group and bounds output and
wall time. It accepts only server-supplied configuration and an explicit
environment allowlist. The runner clears the inherited environment and
accepts only `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` for
provider calls. Offline execution can supply `HOME` alone. It must match
the configured working directory and cannot accompany credentials.
When you set `HOME`, only the service account may write to that directory.
Node can load modules from `$HOME/.node_modules`. Tools the CLI starts
can also read configuration and caches there.

A missing CLI entry returns `spawn_failed` before launch. This file check
cannot detect a replacement between the check and execution.

Cleanup targets the process group. A descendant that calls `setsid()`
can leave that group and survive cleanup. A timeout returns `unknown`
and does not prove that all descendants stopped. Use a container or PID
namespace with independent teardown to contain detached processes.

The HTTP service exposes only the configured
read-only site status command. It selects the package, executable, state
directory, site name, edge and provider credentials from operator
configuration. Callers cannot supply arguments, paths or credentials.
Pin and verify the CLI artifact at installation. Use a separate read-only
provider token scoped to the account. Execution routes and the submission of
other work remain pending in #3232 and #3234. Remote agent read-only defaults
require a session policy that is not yet implemented.

After authorization, status requests for the same tenant and site share
one run. Each service process permits four concurrent runs, and two for one
tenant. Thus one tenant cannot hold every slot. A new run above either limit
gets 503 busy, and no process starts. A cancelling run holds its slot until the
supervisor exits. The last disconnected caller cancels the run. Status
sets a 10 second timeout and a 64 KiB output limit. These limits apply
per service process. There is no limit on the request rate of status reads.

Keep API tokens separate from provider credentials. A separate process
does not isolate a hostile tenant. Restrict deployment to one trusted
operator boundary per service instance until separate filesystem,
process and credential boundaries and resource limits are verified.

## Independent approval

The [store contract](management-state.md#store-contract) implements independent approval.
There is no HTTP approval route. An approver must be a
different principal from the requester and hold operations.approve on the
same site. A separate authenticated request supplies the approver token.
A confirmation string cannot grant approval.

The [dashboard install design](wp-admin-packages.md#who-can-do-what) proposes two
exceptions for #3231, under a site policy: a passkey assertion for one exact
package change, or for a code-only return to a verified release. The store has the
tables and the atomic methods for the first one. The verifier and the [passkey routes](#passkeys) serve only the test change, not a package change. Execution is not implemented. A bearer token never approves its own request.

A bearer token approves site work only: add, write, restore, remove and delete
data. An add needs `sites.add.approve` on the tenant in place of
`operations.approve`. The list is `approvalActions` in `management/actions.mjs`, and both the approval
and the claim check it. Package work is not on the list, and a new action is
refused until someone adds it. Package work starts only with a passkey.

The principal of a package operation is the credential that asked for it, such
as the intake key of the site. It is not the person who confirms. The person is
the principal of the passkey. A passkey confirms only if the site has a policy
that lets one person confirm. If the policy needs a second approver, or if there
is no policy, each confirmation is refused, whoever holds the passkey. The store
cannot record two confirmations yet ([#3892](https://github.com/skyphusion-labs/pagefeather/issues/3892)).

The principal of the passkey must also hold a grant for the exact action on the
same tenant and site. The statement that starts the work reads the grant. Thus a
removed grant stops the passkey at once, also after its challenge was made.

A refusal needs an enabled passkey of the site, but no grant. This is on purpose: a
refusal can only stop work. If you remove a grant, the person can still refuse. To
take this right from a person, disable each passkey of that person on the site.

The record holds the approval ID, approver, requester, tenant, site,
operation ID, expiry, consumed time, digest and configuration revision.
Approval expires within five minutes of issuance. Both the requester and
approver credentials and site grants must remain valid at claim. The transport
must authenticate the requester and supply its digest. At submission the store
refuses a request whose command does not agree with the action. The approval
copies the action and the digest of the request from the operation. The record
stores credential digests, never bearer tokens. Revocation or expiry of
either credential blocks claim. Legacy approvals without these bindings
are refused.

The digest is lowercase SHA-256 hex of the UTF-8 JSON encoding of
`[site, request]`. The request is the exact validated canonical JSON string
stored with the operation. It cannot change after submission. The approval stores
the tenant, requester, operation ID, expiry, action and configuration revision in
their own columns, and the claim compares each one. The code that runs the work
takes the action from that column, or from `requiredAction()`, and never from a
second parser. See [the action of an
operation](../../management/README.md#the-action-of-an-operation). The server supplies the
configuration revision at approval and dispatch. It must change when the
execution configuration changes.

One transaction checks the binding, the expiry and the two authorities,
consumes the approval and changes the queued operation to running. A failed
check changes neither record. A failed update cancels both changes. Only a
claim that won permits execution. CLI confirmation remains required. Execution
integration remains disabled.

If you suspend a site, no queued operation of that site can be confirmed with a
passkey. A test change that was confirmed before the suspension still gets its
end, because that end changes only the record. It has no effect on the site.

## Passkeys

`management/webauthn.mjs` verifies WebAuthn replies. `management/passkeys.mjs`
holds the registration and confirmation flow and its four route handlers.
Both use Web Crypto only, with no dependency and no host API.
[Two pages](#passkey-pages) use the routes.

**The routes are off by default.** `PF_MANAGEMENT_WRITES`, with the exact value
`test-change`, turns on the write routes, these routes and the pages, on each host.
Any other value means off, and each path then gets the 404 of an unknown path. See
[the switch](../../management/edge.md#the-switch). `passkeyFlow` accepts the test
change only, so a stored package change gets the usual refusal.

| POST below `/api/v1/tenants/{tenant}/sites/{site}/passkeys/` | Body | Reply |
| --- | --- | --- |
| `registration/begin` | `link` | `nonce`, `adminOrigin`, `options` |
| `registration/finish` | `link`, `nonce`, `credentialId`, `clientDataJSON`, `attestationObject` | `pendingId`, `shortCode` |
| `decision/begin` | `operationId`, `purpose` | `nonce`, `options`, `change` |
| `decision/finish` | `operationId`, `purpose`, `nonce`, `credentialId`, `clientDataJSON`, `authenticatorData`, `signature` | `operationId`, `changeId`, `state`, `final`, `adminOrigin` |

Each member of a body is a string, and binary values are base64url text with no padding.
`purpose` is `confirm` or `refuse`. The body is the exact output of
`JSON.stringify`, 16 KiB at most. `options` is the `publicKey` value for
the browser, with `challenge` and `user.id` as base64url text.

### Checks before the flow

A route refuses a request that carries `Authorization` or a query, a
`Sec-Fetch-Site` that is not exactly `same-origin`, an `Origin` that is not
exactly the management origin, a content type that is not exactly
`application/json`, and a body with a missing, extra or repeated member. It
sets no cookie and sends no CORS header. An error is one fixed code.
Each refusal of the flow is `refused`, so the reply does not say which check failed.
`unknown` means that the reply of the store was lost. Read the state. Do not send
the request again.

### What the passkey signs

The challenge is the SHA-256 of 256 random bits (the nonce), the purpose and the
record. The record of a decision is the tenant, site, operation ID, change digest,
enrollment revision and policy revision. The record of a registration is the
tenant, site and link digest. The service keeps only the digest of the
challenge. The page returns the nonce, and the service makes the challenge again
from the stored record. Thus an assertion for one change is not valid for another.
The statement that uses the challenge checks each of these fields again.

A challenge lives for 300 seconds. The value is a constant, and no request can
change it. One operation, or one registration link, has five live challenges at
most. At that limit the begin routes answer 429 with the kind `limited` and
`retryAfter`, the milliseconds until the oldest one expires.

The [limit on submissions](management-state.md#limits-on-submissions) is a different
limit. When the tenant is at that limit, `retryAfter` tells each person with the grant
when the next place becomes free. Thus that person learns a little about the work of
other people of the tenant.

### The end of a test change

A confirmed test change has no work to do, so `decision/finish` records its end at
once and answers `completed` with `final: true`. If the store does not take the end,
the confirmation still counts: the answer is `running` with `final: false`. Send the
same reply again to store the end. The service verifies the signature again, but
not the counter, and it starts nothing twice. No begin route records an end.

A repeat must be the confirmation that the store has. The store must have a used
challenge with the same digest, the claim that used it must be the claim that
started the operation, and the audit row of that claim must name the same passkey.
Thus a new nonce, a challenge that was not used and another passkey are refused. A
true repeat still works after the challenge expired, and after the person lost the
grant, because it can only store the end of a change that is already confirmed. The
passkey must still be enabled.

If the service stops between the two steps, that test change stays `running` and
blocks its site. The next confirmation on the site ends it first. This occurs only
after the signed reply is verified, and never for a refusal, a begin route or a read.
It cannot end other work. If this end is not stored, the site is not free and the
store does not take the new confirmation.

### What the verifier checks

- The type, the challenge, the exact origin and the RP ID hash.
- No cross-origin frame. `topOrigin` is refused, whatever its value.
- User presence and user verification.
- ES256 on P-256, or RS256 with 2048 to 4096 bits and exponent 65537. No other
  algorithm. The verifier checks that an ES256 point is on the curve, because one
  host (Deno) accepts a point that is not.
- The signature. ES256 must be in strict DER form.
- The credential ID and the counter. The counter must grow, or be zero each time.
- The backup flags. Backup eligibility must not change after registration. The
  store keeps both flags and the counter.
- One correct form of each input. It refuses trailing bytes, repeated keys and
  CBOR that is not in its shortest form.

The RP ID is the full host of the management origin. The flow refuses a site if
its WordPress admin host equals the RP ID or is below it.

### Limits

- **Attestation is not trusted.** The service asks for none, and it ignores a
  statement that arrives. It cannot say which device or product holds the key.
  Registration also has no proof that the person holds the private key. The one-time
  link and the short code that the operator compares are the control.
- A synced passkey is accepted. The backup flags are recorded, and no policy
  refuses them yet.
- The service does not keep the assertion. The audit row names the credential.
- The operation ID is random, with 122 bits. A person who has it can read the stored
  change through `decision/begin` before any passkey is used.
- `confirm` and `refuse` share the five live challenges of an operation. Thus a
  person who has the operation ID can open five `refuse` challenges and block a new
  `confirm` challenge until one expires, 300 seconds at most, and can repeat this
  until the operation expires. It does not stop a challenge that is open already, it
  decides nothing, and it reaches no other operation. A new request has a new ID.
- A passkey for `localhost` is shared by every port and local program. It gives no
  defence against a different program of the same user. A service at `127.0.0.1` has
  no RP ID, so it has no passkeys.
- The tests use a software authenticator and fixed vectors from the W3C. No
  physical authenticator is tested yet (#3868). The test of the passkey flow runs on
  local SQLite, D1 and Bunny Database: see
  [the race test](management-race.md#the-test-of-the-passkey-flow). The
  [end-to-end run](../results/runs/3927-management-service.md) also runs the flow on
  an installed service, with the same kind of software authenticator.

### CPU time of one check

Cloudflare Workers Free allows 10 ms of CPU time for one request. One check was
measured on 2026-12-21 in local `workerd` 2026-12-16 on an Apple A18 Pro. This is
not Cloudflare hardware, and the load of the computer was high.

| CPU time of the process, median | ES256 | RS256, 2048 bits |
| --- | --- | --- |
| Request with no check, warm | 0.11 ms | 0.12 ms |
| Request with one full `decision/finish` flow, warm | 0.26 ms | 0.26 ms |
| More time for the first request of a new process | 3.3 ms | 3.5 ms |

The warm values are 7 runs of 10,000 requests, and the highest run was 0.79 ms for
one request. The last row is the difference between the medians of 40 new processes with
the flow and 40 without it. The store was a stub, so the time of the store calls
is not in these values. A check on a Cloudflare account is still necessary before
hosted writes start.

## Passkey pages

`management/pages.mjs` serves the two pages and their routes, and
`management/pages-assets.mjs` holds the style and the scripts. The shared handler
serves them, so each host serves the same bytes. No host asset service is used.

**The pages are off by default**, as the routes are. Only the shared handler makes
them, and only when a host gives it a store for the switch and an origin with an
RP ID. A test proves that no host file imports `pages.mjs`.

| GET | Page |
| --- | --- |
| `/passkeys/register/{tenant}/{site}#{link}` | Register a passkey with the one-time link |
| `/changes/{tenant}/{site}/{operationId}` | Read one change, then confirm or refuse it |
| `/assets/pages/` | `style.css`, `ui.js`, `register.js`, `confirm.js` |

- The link secret is in the fragment, so a browser does not send it in the address
  or in a `Referer`. The page removes it from the address bar at once.
- If the page script does not load, the registration link stays in the address bar,
  so close the tab and make a new link.
- Each page has a policy with no inline script or style, no other origin and no
  frame, and `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.
- The pages use no cookie, no browser storage and no login.
- A stored value is plain text in a list, so it does not look like an input. The
  site address is the largest value.
- A hidden character, a direction character and a space that is not the usual one
  are shown as their code point, for example `\u200B`. A value is cut at 200
  characters and a name at 64. A mark outside the value says so, and a value that
  is not text has a mark too. Letters that only look alike are not marked.
- A name or value with a space at an end, two spaces together, or accents that
  are not in the NFC form has a mark too.
- A change with one of these, a cut or a code point has no confirm button. The
  same is true for a request that is not a plain object. Refuse stays possible.
- The register page shows the stored WordPress admin address before it makes a
  passkey. It asks for a challenge when it loads.
- The site and each item stand above the buttons. A change that the page cannot
  show in full, and a site that needs a second person, have no confirm button.
- The page compares the record again before it asks for the passkey. If the record
  differs, the page shows the new one and asks nothing.
- The return link is for an `https` address only. It uses the stored admin origin and adds `pagefeather_change` with the
  change ID. No value of the request can change it. This link is not final: the
  WordPress screens (#3248) set it.
- A refusal does not say why. An expired change and a change of another site look
  the same.
- Only a test change has a confirm button. It has no package and starts no work.
- Each load of either page makes one challenge. When the limit of open challenges
  is reached, the service answers 429 with `limited` and `retryAfter` in
  milliseconds. The page says how long to wait and does not retry by itself.
- A confirm reply with `final: false` makes the page send the same finish body
  again, with no new passkey prompt. It waits 1, 2 and 4 seconds, then stops and
  shows the last reported state, `running`.

The tests run the pages in headless Google Chrome with a virtual authenticator
(`management/pages_browser_test.mjs`). Set `PF_CHROME` if the browser is not in a
usual place. They do not test Safari, Firefox, a physical authenticator or a real
screen reader. The screen reader test reads the accessibility tree of Chrome.

## Evidence and recovery

Operation storage retains scoped IDs, principals, timestamps and
outcomes. Public result projection excludes arbitrary messages.
The read routes omit results from history. Each write through the
[store contract](management-state.md#store-contract) adds an audit row in the
same transaction. Retention limits for audit records remain pending in #3233.
The write routes have fixed limits for the request size, the queued operations
and the new operations of a person and of a tenant. A limit on the rate of reads and of refused
requests remains pending in #3234. Cookie-based sessions and CSRF protection remain pending for
browser integration. No cookie authentication is currently exposed.

Disconnect must not cancel an accepted write. Interrupted writes have
unknown effects until reconciled. Dispatch and recovery authorization
remain pending in #3233 and #3234.

## Acceptance

Test malformed records, cross-tenant and cross-site reads, revoked and
expired tokens, removed grants, and tenant grants on site routes.
Test approval and write denials when their mechanisms are implemented.
