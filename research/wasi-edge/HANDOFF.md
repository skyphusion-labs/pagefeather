# FastEdge stack readiness

This work is tracked in [the FastEdge stack epic](https://github.com/skyphusion-labs/pagefeather/issues/2710).
The first CLI integration needs a documented deployment and check, a
persistent WordPress write, a checked update and rollback, and verified
teardown. FastEdge is a Research provider.
Pagefeather's supported deployments use Cloudflare primitives.

| Area | Research scope and limits |
| --- | --- |
| WordPress | The hosted SQLite fixture has served the public homepage, browser assets, login, admin and posts REST routes. Some invocations hit the FastEdge deadline. |
| Database | SQLite persists JSON snapshots through an isolated D1 binding. Snapshots and backups contain password hashes and WordPress signing salts. Bundle checksums detect corruption. Restore only trusted bundles. The Azure MySQL fixture uses an HTTPS relay and Hyperdrive. MySQL administration and transactions across runtime requests remain open. |
| WooCommerce | The protected SQLite fixture has passed catalog, cart, synthetic bank-transfer checkout, order read-back and one deferred email action. The email calls were intercepted. MySQL checkout remains open. |
| Media | The SQLite research fixture has stored a PNG and a WOFF2 font through raw REST uploads up to 64 KiB. Browser multipart uploads and a production file store remain open. |
| Cache | The public WordPress fixture passed guest cache invalidation and private request bypass. Live WooCommerce cache rules remain open. |
| Jobs and mail | A protected tick published a scheduled post, and the isolated WooCommerce fixture ran one deferred action. General plugin jobs and external mail on the same site remain open. |
| Operations | A site can update and roll back while retaining its data. The SQLite transfer bundle restored posts and asset bytes, with hosted timeouts observed in restored browser downloads. |

The current site fixture serves the front page and posts REST API.
It verified application-password authorization and durable create
and edit on a generated FastEdge hostname. The same updated post,
front page, and one-time setup guard survived replacement of the
FastEdge app. Independent read-back found the post in D1 revision 3.
[Live site results](../../docs/results-raw/wasi-gcore-site-path-2026-12-16.json)

The browser smoke served the WordPress login form and admin dashboard.
WordPress sent two session cookies, redirected an anonymous admin request,
and loaded core CSS and JavaScript from a separate FastEdge asset app.
Independent read-back found the session record in D1 revision 4.
All browser smoke routes require the private probe header.
[Live browser results](../../docs/results-raw/wasi-gcore-site-browser-2026-12-16.json)

A diagnostic FastEdge build accepted a raw PNG at the WordPress media
REST endpoint. An authenticated download and independent D1 read
returned identical bytes. Runs on the ordinary component hit HTTP
502 on media creation and HTTP 532 during one-time site setup. The
production file store, browser multipart upload, fonts, and recovery
remain open.
[Live media results](../../docs/results-raw/wasi-gcore-site-media-2026-12-16.json)

A setup run with operator-side WordPress password hashing finished in
639.3 ms, rejected setup replay, and passed login, dashboard, and PNG
checks. Independent D1 read-back verified the saved attachment and
original file. Two earlier deployments failed before setup. The
deployment gate still needs repeatable results.
[Live setup results](../../docs/results-raw/wasi-gcore-site-setup-2026-12-16.json)

A single FastEdge run passed setup, browser assets, login, dashboard,
durable post editing, and PNG and WOFF2 upload and download. Independent
D1 read-back found both asset references and verified their SHA-256
checksums. Uploads still use raw REST bodies and the disposable file
store. The transport permits up to 64 KiB per file.
[Live media and font results](../../docs/results-raw/wasi-gcore-site-fonts-2026-12-16.json)

The public browser smoke served the homepage and assets without the
probe header. Setup and direct asset-origin access stayed protected.
WordPress rejected a bad password and redirected a guest after the
authenticated dashboard had loaded. Login and admin sent `no-store`.
Separate runs saw hosted timeouts after D1 had recorded a session or
media write. Those failures keep the reliability gate open.
[Live public site results](../../docs/results-raw/wasi-gcore-public-site-2026-12-16.json)

The public smoke passed with an atomic write of each file and its
WordPress metadata. An independent competing-write control found the
winning file and confirmed that the stale request wrote none. An
earlier attempt timed out after creating the font family. The final
run read both original files back from D1 revision 7.
[Live atomic file results](../../docs/results-raw/wasi-gcore-atomic-media-2026-12-16.json)

The in-place update and rollback smoke kept the generated hostname
and database binding. The replacement binary read and changed a post.
The original binary served the new title after rollback. Both builds
identified themselves on the WordPress responses, and D1 revision 4
contained the updated title.
[Live update and rollback results](../../docs/results-raw/wasi-gcore-lifecycle-2026-12-16.json)

The export and restore commands reuse Pagefeather's SQLite transfer
bundle. A fresh FastEdge hostname served the restored post and refused
setup replay. An independent database read matched both uploaded
files. Hosted timeouts prevented the restored browser from finishing
the file download checks. Production file storage, multipart uploads,
and repeatable browser recovery remain open.
[Live export and restore results](../../docs/results-raw/wasi-gcore-backup-2026-12-16.json)

The hosted PAYG socket probe got `access-denied` from standard WASI
TCP socket creation. A direct managed MySQL connection remains
unverified on this host.
[Live TCP capability results](../../docs/research/wasi-fastedge-sockets-2026-12-16.md)

The public WordPress site published a future post on a scheduled,
protected tick. The guest REST read saw the published post. A repeat
tick left the saved revision at 5. General plugin jobs, queue
processing, and mail on the same site remain open.
[Live scheduled publication results](../../docs/results-raw/wasi-gcore-public-cron-2026-12-16.json)

The public site homepage used FastEdge's guest cache. A WordPress
edit was visible on the first miss and all later hits. Authentication,
cookies including cart cookies, query strings, and admin bypassed the
guest entry. WooCommerce cache behavior still needs a live test.
[Live public site cache results](../../docs/results-raw/wasi-gcore-public-cache-2026-12-16.json)

A Terraform-managed PAYG app served a complete WordPress homepage
from temporary Azure MySQL through an authenticated HTTPS bridge.
The probe read an independent MySQL marker and the homepage reflected
an edit made directly on the Azure server. The first build sent each
startup query over HTTPS and returned HTTP 532 in five attempts.
The successful fixture used a captured read profile over four pooled
connections. The same FastEdge app also served the SQLite fixture
through an isolated D1 snapshot binding. MySQL administration,
transaction fidelity, WooCommerce checkout and a fresh hosted
install remain open before CLI integration.
[Live Azure MySQL and Terraform results](../../docs/results-raw/wasi-gcore-azure-mysql-2026-12-16.json)

A second Terraform run provisioned a fresh Azure server and installed
WordPress over verified TLS. Targeted relay placement near East US
improved the MySQL homepage from zero of three successful attempts
to four of five. A write through the relay was confirmed over native
MySQL. The same FastEdge app passed update and rollback with both
database fixtures. A logical dump restored the WordPress user and post
to an empty Azure schema. The restored homepage passed on its fourth
attempt. D1 read-back and guest cache controls passed with the MySQL
fixture active. The MySQL homepage still has intermittent failures.
The deployment and check cover the protected fixture routes.
[Fresh Azure MySQL and FastEdge operations results](../../docs/results-raw/wasi-gcore-azure-stack-retest-2026-12-16.json)

The jobs-enabled public site accepted a protected scheduled mail
fixture and refused duplicate registration. Its live scheduler
removed the WordPress event and committed its mail intent in D1
revision 3. A deliberately injected 429 left the job pending. A
later tick submitted the message once to the SMTP2GO sandbox, and the
provider recorded the same email ID as D1. The FastEdge update retained
the pending WordPress job. The rollback retained the submitted receipt
and did not advance the snapshot revision. The same site passed guest
cache and public REST controls. Arbitrary plugin hooks and production
mail remain open.
[Live scheduled mail results](../../docs/results-raw/wasi-gcore-site-jobs-2026-12-16.json)

A live job handoff froze the source at revision 7 and transferred
two mail receipts with one PNG and its WordPress metadata. A fresh
FastEdge hostname served the restored post and the PNG reference.
An independent D1 read matched the original bytes. The submitted
SMTP2GO sandbox message stayed at one attempt. A pending job resumed
at attempt two and reached the simulated provider. A duplicate tick
did not change either receipt. The source remained read-only. The
restored browser signed in on its third attempt and fetched the
original PNG. The first two sign-ins returned HTTP 532.
[Live handoff results](../../docs/results-raw/wasi-gcore-jobs-handoff-2026-12-16.json)

The optional SQLite seed-page digest build completed the local
WooCommerce flow at 128 MiB. A separate request read back the same
$12.00 order. The opt-in build also loaded a hosted product, kept
a cart, and rejected tampered state. Hosted checkout returned 532.
The full checkout gate remains open.
[FastEdge WooCommerce seed-page digest results](../../docs/results-raw/wasi-gcore-woo-opcache-digests-2026-12-16.json)

Setting the WordPress route context on internal dispatch lets
WooCommerce select controllers for the request. The measured
`wc/v3` route count fell from 111 to 19 alongside the Store API.
Both local controls with route context completed checkout and order
read-back. Both hosted repeats passed the cart checks and reached
checkout, where FastEdge returned 532.
[FastEdge WooCommerce route context results](../../docs/results-raw/wasi-gcore-woo-route-context-2026-12-16.json)

A fresh SQLite fixture also completed the local flow with WooCommerce
order tables and legacy synchronization disabled. A separate request
found the saved order in `wp_wc_orders`. Three hosted runs passed the
cart checks and returned 532 at checkout, including the build staged
with the repository flag.
[FastEdge WooCommerce order-table results](../../docs/results-raw/wasi-gcore-woo-hpos-2026-12-16.json)

The order callback profile found 167 queries in WooCommerce's
order-step debug logger. Local checkout and separate order read-back
passed with logging on and off. Both hosted logging-off runs reached
checkout and returned 532. The logging-on controls timed out during
add-to-cart, before the logger could run.
[FastEdge WooCommerce order callback profile](../../docs/results-raw/wasi-gcore-woo-order-phases-2026-12-16.json)

WooCommerce deferred email reduced local checkout dispatch from 496
to 310 ms with debug logging off. The saved checkout snapshot carried
one Action Scheduler job. A fresh request restored the order. Another
request completed the saved action and captured two mail calls. Both
repository artifacts passed this local control. All five hosted
deferred-mail runs returned 532 at checkout. The mode control
confirmed that the hosted guest registered the deferred WooCommerce
email callback and used the requested checkout settings.
[FastEdge WooCommerce deferred mail results](../../docs/results-raw/wasi-gcore-woo-deferred-email-2026-12-16.json)

A fresh Azure Flexible Server accepted a protected transaction from
the Terraform-managed FastEdge app. The write changed a WordPress
post title and its revision metadata together. A stale write rolled
back after trying to change the title. Two competing writes left
exactly one winner. Native MySQL verified both rows. Three of five
WordPress homepage requests showed the winning title. Two returned
HTTP 532. The FastEdge app kept its ID through an update and rollback.
Both deployed builds served the MySQL marker after rollout and kept
the Azure rows. General WordPress admin writes still use the
single-query bridge. MySQL admin, reliable homepage serving, and hosted
checkout remain open.
[FastEdge Azure transaction results](../../docs/results-raw/wasi-gcore-azure-transaction-2026-12-16.json)

Fresh WooCommerce staging now finishes the Action Scheduler and
variation gallery migrations before packing the SQLite image.
Both local controls completed checkout, a separate order read, and
the deferred mail job. Both migrated hosted runs passed catalog and
cart checks. Both returned HTTP 532 at checkout. The original seed
returned HTTP 532 at checkout once and at catalog on the repeat.
[FastEdge WooCommerce seed migration results](../../docs/results-raw/wasi-gcore-woo-seed-migrations-2026-12-16.json)

The opt-in deferred fileinfo build preserved the full builtin magic
database. It matched MIME results for PNG, plain text, separate handles,
and a custom database. Local checkout used 151 fewer 64 KiB pages.
Both hosted repeats matched that decrease for the catalog and saved
cart reads. All four hosted checkouts still returned HTTP 532.
The alternate allocator used more memory in the local runner and
exhausted the 128 MiB limit before checkout.
[FastEdge fileinfo memory and allocator results](../../docs/results-raw/wasi-gcore-woo-fileinfo-memory-2026-12-16.json)

Use a separate live change request for each disposable deployment.
Record the artifact checksum, platform limits, and an independent
read-back for durable writes. Keep credentials, fixture exports, and
generated probe addresses in the private run directory. The fixture
defaults to probe-protected routes. Public access is an explicit
deployment setting for the generated hostname.

### Hosted WooCommerce checkout with file OPcache

The primed file cache let three hosted PAYG apps complete the signed
SQLite WooCommerce checkout. A fresh request read the $12.00 on-hold
order and found one deferred mail job. The checked-in build compiled
zero PHP source files during checkout. Deferred mail returned HTTP 531
with internal status 3020 in all three hosted runs.

The same packed component completed the mail job locally at 134,217,728
bytes. The local runner reproduced the hosted error at 128,000,000 bytes.
The trace showed a failed memory allocation during VFS decompression.
A second build used the known file size to allocate a decompression
buffer once and packed the archive at deflate level 6. On hosted PAYG,
the same fixture completed checkout, order read-back, and the deferred
email action with zero source compilations and two intercepted mail
calls. This fixture uses signed SQLite snapshots and a synthetic bank
transfer. General WooCommerce use, external mail delivery, and MySQL
checkout remain outside this result.

[FastEdge WooCommerce file OPcache results](../../docs/results-raw/wasi-gcore-woo-opcache-2026-12-16.json)

### Azure MySQL operating run

Terraform applied new FastEdge binaries to the same disposable app.
A protected update committed the post title and revision in Azure.
Direct MySQL verified the same rows after update and rollback. The
check also preserved an exact binary column through the HTTPS relay.

The SQL dump restored the WordPress user, edited title, and revision.
The original component served five complete homepage responses from
the restored schema. Other homepage trials returned 502 or 532. The
experiment uses captured homepage queries and a fixture transaction.
General WordPress admin and WooCommerce on MySQL remain open.

[FastEdge Terraform and Azure operating results](../../docs/results-raw/wasi-gcore-azure-operating-2026-12-16.json)

## Fixture review (#2844)

The live harness generates a fresh probe key for the app. The bridge uses
its own durable secret. Scheduled tests also require a cron key and reject
the bridge secret in that role. Keep all three private.

Keep a trusted copy of the snapshot. A checksum detects damage. Anyone
who can replace both the data and its checksum can change the snapshot.
See #2753 for the limits of the SQL fixture and Woo stage replay. Do not
extend the binary replay checks to claims about logical exports.

Local Terraform state, backups, variable files, plans, the provider cache
and the binary ownership receipt are ignored. Keep the receipt until
cleanup. Cleanup checks the receipt and app inventory before it removes
a binary. Another app can reference the same ID as a number or a string.
Either form blocks deletion.
