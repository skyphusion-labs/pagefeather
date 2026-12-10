# Conformance rows of sprint cf1209 (#2068): raw runs and failure classes

These are the raw runs behind the `docs/results.md` rows whose Ids start with `#2068` or `cf1209`. Each folder is one run: `results-<arm>.json.gz` (one status per test), `report-<arm>.json.gz` (Playwright's report, redacted by `tests/conformance/redact.py` on the box), the run, seed and prepare logs, and the job's own `job.log`, `conditions.txt`, `resources.txt` and site add or remove logs. Everything is gzip, so the dash gate skips upstream test names.

**Scan.** Before the copy, the laptop ran `tests/conformance/scan.py gather` over every cf1209 credentials file and token file (16 values, 64 value forms), then `scan.py check` on an unzipped copy of every folder: the control passed, 287 files were scanned, and 0 had a finding. One gathered value planted in a copy of `kinda-wc/job.log` was found (exit 1), so the scan can go red on this run's values. Every credential of the run is also deleted and read back 404.

**Folders.**

| Folder | Run | What it is |
| --- | --- | --- |
| `stock-wp/` | cf1209-stock-run4 | stock wp (22 of 22) |
| `stock-wc/` | cf1209-stock-run3 | stock wc (224 of 229) and wc-api (211 of 214) |
| `appa-wp-abn1/`, `-abn2/`, `-abn3r/` | f3622c64 | approach A wp on PlanetScale: 21, 20, 19 |
| `appa-wp-abo1/`, `-abo2/`, `-abo3r/` | 5f0eb9b0 | approach A wp on PlanetScale: 22, 21, 17. The control: 5f0eb9b0 contains the #2028 and #2029 split steps, so this control tests only the later runtime steps in `5f0eb9b0..f3622c64`: #2037, #2030, #2038, #2039 and #2041 |
| `appa-wp-a2r3/` | f3622c64 | approach A wp, first run (21), not in the median |
| `appa-wp-az1/`, `-az2s/`, `-az3/` | f3622c64 | approach A wp on Azure westus2: 21, 22, 22 |
| `appa-wc-api/` | cf1209-a1-r2 | approach A wc-api (214 of 214); its wc arm has no result |
| `appa-wc-stop/` | cf1209-a1-r3 | approach A wc, stopped in global setup |
| `kinda-wp/` | cf1209-k2r | kind a wp, preloaded store (20 of 22) |
| `kinda-wc/` | cf1209-k1-r4 | kind a wc (184 of 229) and wc-api (213 of 214) |
| `bdosql-d1r3/`, `-dbn1/`, `-dbc1/` | f3622c64 | b-dosql on main: seeds and setup 500 |
| `bdosql-dbo1/` | runtime from 5f0eb9b0 | b-dosql split instrument: seeds 500. The same control: it contains #2028 and #2029 and tests only the later steps |
| `bdosql-dbe1/` | v0.3.0 engine | b-dosql engine instrument: 21, 191, 239 |
| `bdosql-dbh/` | hot profile off | b-dosql hot-profile instrument: wc 162, wc-api 239 |

**Classes** are those of `docs/results-raw/ev1130/README.md`: SUITE (the test also fails on stock), LATENCY (it fails on ours only, and a server request in its window took 2 s or more), OURS (a write-loss event in the window), and OPEN (none of these). The window is the test's start plus its duration plus 1 s, read from Workers Logs (`$metadata.service`, `m=perf` lines and the event needles) BEFORE the observability token was deleted. The earlier run is #1682 (`docs/results-raw/bl1203/`), at the same suite pins and exclude rows.

## WfP kind a, wp (22 tests): 20 expected, 2 unexpected

| spec | test | window start | slowest server request | class |
| --- | --- | --- | --- | --- |
| edit-posts.test.js | allows an existing post to be quick edited using the Quick Edit button | 01:07:07Z | POST /wp-admin/admin-ajax.php 3887 ms | LATENCY (#1078) |
| edit-posts.test.js | allows an existing post to be deleted using the Trash button | 01:07:36Z | DELETE /wp-json/wp/v2/posts/3539 4122 ms | LATENCY (#1078) |

No write-loss, memory-reset or php-fatal event in either window. #1682's one failure (dashboard Quick Draft) passes here.

## WfP kind a, wc (229 tests): 184 expected, 45 unexpected

Against #1682 kind a wc, per test: 29 pass-to-fail, 14 fail in both, 2 skipped then and failing now, 11 fail-to-pass, and 6 of #1682's 8 skipped tests now pass.

**The 29 pass-to-fail**, each window read from Workers Logs. The needles column is write-loss / memory-reset / php-fatal:

| spec | test | window start | slowest server request | needles | class |
| --- | --- | --- | --- | --- | --- |
| analytics-overview.spec.ts | Analytics pages > a user should see 3 sections by default - Performance, Charts, | 21:55:18Z | GET /wp-json/wc-admin/options 2504 ms | 0/0/0 | LATENCY (#1078) |
| page-loads.spec.ts | can load Analytics > Overview page | 22:00:25Z | GET /wp-admin/admin.php 3695 ms | 0/0/0 | LATENCY (#1078) |
| create-product-brand.spec.ts | Merchant can add brands | 22:02:26Z | GET /wp-admin/term.php 4818 ms | 0/0/0 | LATENCY (#1078) |
| cart.spec.ts | can undo product removal in classic cart | 22:03:17Z | POST /wp-json/wp/v2/pages 3398 ms | 0/0/0 | LATENCY: strict-mode alert race (#1078) |
| cart.spec.ts | can add and remove products, increase quantity and proceed to checkout - blocks | 22:04:01Z | GET /shop/ 6240 ms | 0/0/0 | LATENCY (#1078) |
| checkout.spec.ts | guest can checkout paying with cash on delivery on classic checkout | 22:07:53Z | PUT /wp-json/wc/v3/settings/account/woocommerce_enable_signup_and_login_from_checkout 3304 ms | 0/0/0 | LATENCY: strict-mode alert race (#1078) |
| checkout.spec.ts | guest can create an account at checkout on blocks checkout | 22:08:30Z | GET /wp-json/wc/v3/settings/account/woocommerce_enable_signup_and_login_from_checkout 2728 ms | 0/0/0 | LATENCY: strict-mode alert race (#1078) |
| checkout.spec.ts | guest can create an account at checkout on classic checkout | 22:09:09Z | POST / 7604 ms | 0/0/0 | LATENCY (#1078) |
| checkout.spec.ts | customer can login at checkout and place the order with a different shipping add | 22:12:36Z | GET /wp-json/wc/store/v1/cart 2681 ms | 0/0/0 | LATENCY: strict-mode alert race (#1078) |
| checkout.spec.ts | customer can login at checkout and place the order with a different shipping add | 22:13:17Z | GET /wp-json/wc/v3/payment_gateways/bacs 3622 ms | 0/0/0 | LATENCY: strict-mode alert race (#1078) |
| order-emails.spec.ts | Merchant can resend order details to customer | 22:25:24Z | GET /wp-admin/admin.php 4438 ms | 0/0/0 | LATENCY (#1078) |
| settings-email-listing.spec.ts | WooCommerce Email Settings List View > Email listing assets load only where the | 22:26:54Z | GET /favicon.ico 6062 ms | 0/0/0 | LATENCY (#1078) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can preview in new tab | 22:29:26Z | GET /wp-admin/admin.php 4478 ms | 0/0/0 | LATENCY (#1078) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can use personalization tags in the Button block | 22:31:12Z | GET /wp-admin/admin.php 5027 ms | 0/0/0 | LATENCY (#1078) |
| core-flows.spec.ts | Update propagation - core flows > @pr Plugin update triggers divergence detectio | 22:37:47Z | POST /wp-json/wc-email-test-helper/v1/reset-post/customer_processing_order 4328 ms | 0/0/0 | OPEN (#2086) |
| core-flows.spec.ts | Update propagation - core flows > @pr Update-available indicator appears on emai | 22:38:22Z | POST /wp-json/wc-email-test-helper/v1/reset-post/new_order 4191 ms | 0/0/0 | OPEN (#2086) |
| core-flows.spec.ts | Update propagation - core flows > Review drawer: pick per-conflict yours vs core | 22:41:47Z | GET /wp-json/wc-email-test-helper/v1/canonical-hash/new_order 3516 ms | 0/0/0 | LATENCY (#1078) |
| round-trip-idempotency.spec.ts | Update propagation - round-trip and idempotency > Selective apply round-trip: ed | 22:42:50Z | POST /wp-json/wc-email-test-helper/v1/delete-option 2543 ms | 0/0/0 | OPEN (#2086) |
| round-trip-idempotency.spec.ts | Update propagation - round-trip and idempotency > Detection sweep is idempotent: | 22:43:23Z | POST /wp-json/wc-email-test-helper/v1/reset-post/new_order 1053 ms | 0/0/0 | OPEN (#2086) |
| scope.spec.ts | Update propagation - scope and allow-list > Opted-in third-party email: version | 22:44:37Z | POST /wp-json/wc-email-test-helper/v1/trigger-sweep 3090 ms | 0/0/0 | OPEN (#2086) |
| add-product-task.spec.ts | Add Product Task > Products page redirects to add product task when no products | 22:48:11Z | GET /wp-admin/edit.php 2238 ms | 0/0/0 | LATENCY (#1078) |
| setup-checklist.spec.ts | Can connect to WooCommerce.com | 22:51:39Z | GET /wp-admin/admin.php 3811 ms | 0/0/0 | LATENCY (#1078) |
| order-refund.spec.ts | WooCommerce Orders > Refund an order > can delete an issued refund | 23:00:32Z | POST /wp-admin/admin-ajax.php 6418 ms | 0/0/0 | LATENCY (#1078) |
| order-refund.spec.ts | WooCommerce Orders > Refund and restock an order item > can update order after r | 23:00:59Z | POST /wp-json/wc/v3/orders 3109 ms | 0/0/0 | LATENCY (#1078) |
| product-create-simple.spec.ts | can create a simple virtual product | 23:06:11Z | GET /wp-admin/post.php 3859 ms | 0/0/0 | LATENCY (#1078) |
| product-delete.spec.ts | can delete a product from edit view | 23:08:45Z | GET /wp-admin/post.php 3717 ms | 0/0/0 | LATENCY (#1078) |
| product-reviews.spec.ts | Product Reviews > Merchant manages reviews > can delete a product review | 23:26:55Z | POST /wp-json/wc/v3/products/batch 5266 ms | 0/0/0 | LATENCY (#1078) |
| product-tags-attributes.spec.ts | Browse product tags and attributes from the product page > can see products show | 23:30:30Z | GET /wp-admin/post-new.php 4762 ms | 0/0/0 | LATENCY (#1078) |
| users-manage.spec.ts | can delete a shop manager | 23:51:18Z | GET /wp-admin/users.php 4328 ms | 0/0/0 | LATENCY (#1078) |

- 19 LATENCY: a request of 2.2 to 7.6 s in the window.
- 5 LATENCY by a strict-mode alert race: the helper `addAProductToCart` waits for one `getByRole('alert')`. On a URL with a query string, WooCommerce's own `woocommerce.js` (`refresh_sorted_by_live_region`) gives the result count `role=alert` and `aria-hidden=true`, then sets `aria-hidden=false` after 2,000 ms. If the add-to-cart notice takes more than 2 s, two alerts are visible. Each window holds a request of 2.7 to 3.6 s. "can undo product removal in classic cart" also fails on stock today.
- 5 OPEN, filed as #2086: the email update-propagation tests are REST-only and awaited, with no timer. All their requests answered 200, with no write-loss, memory reset or php-fatal, and ocCalls 0, over about 10 isolates. They pass on stock and passed on kind a in #1682 and ev1130. "Detection sweep is idempotent" has no request over 1,053 ms in its window, so it is not latency.

**The 16 others** keep their #1682 class (from `docs/results-raw/bl1203/README.md`): 6 SUITE, 7 LATENCY, 1 OPEN. 2 more ("can delete all variations" and "can manage stock levels" in update-variations.spec.ts) were skipped in #1682 and fail now. They are OPEN: their windows were not read before the token was deleted.

## WfP kind a, wc-api (214 tests): 213 expected, 1 unexpected

reports-crud.test.ts "can view sales reports": a deep-equality mismatch. OPEN, not window-checked. It passes on stock and on approach A, and fails on both b-dosql instruments.

## Approach A wp on PlanetScale and on Azure

Per run, from Workers Logs over each arm window (`absaves.py` and `isostat.py` in the sprint scratch, not committed). DB per query is sum dbMs / sum dbN; boots is the share of requests that booted an isolate.

| Run | Code | Host | wp | DB per query | post.php dbN | requests | isolates | boots |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| abn1 | f3622c64 | PlanetScale | 21 | 13.6 ms | 61, 102, 102, 102 | 281 | 87 | 26% |
| abn2 | f3622c64 | PlanetScale | 20 | 13.9 ms | 61, 102, 102, 102 | 279 | 77 | 24% |
| abn3r | f3622c64 | PlanetScale | 19 | 15.3 ms | 61, 102, 102, 102 | 274 | 97 | 33% |
| abo1 | 5f0eb9b0 | PlanetScale | 22 | 14.6 ms | 61, 102, 102, 102 | 282 | 71 | 21% |
| abo2 | 5f0eb9b0 | PlanetScale | 21 | 13.7 ms | 61, 102, 102, 102 | n/a | n/a | 23% |
| abo3r | 5f0eb9b0 | PlanetScale | 17 | 17.6 ms | 61, 102, 102, 102 | n/a | n/a | 28% |
| az1 | f3622c64 | Azure westus2 | 21 | 16.3 ms | 25, 62, 66, 66 | 284 | 31 | 8% |
| az2s | f3622c64 | Azure westus2 | 22 | 12.9 ms | 21, 62, 62, 66 | 282 | 21 | 5% |
| az3 | f3622c64 | Azure westus2 | 22 | 15.3 ms | 25, 62, 62, 63 | 284 | 31 | 8% |

A probe Worker placed at `aws:us-east-1` measured the network floor to PlanetScale: SELECT 1 median 6 to 10 ms, connect 2 to 4 ms. Findings and the next steps are on #2083. The per-test classes of these runs are not assigned.

## WfP b-dosql, hot profile off (cf1209-dbh1): the 22 wc tests that pass on the v0.3.0-engine instrument and fail here

| spec | test | window start | slowest server request | needles |
| --- | --- | --- | --- | --- |
| page-loads.spec.ts | can load WooCommerce > Home page | 00:55:08Z | none logged | 1/4/0 |
| order-emails.spec.ts | customer receives email for processing order | 01:08:13Z | /wp-json/wc/v3/orders 114 ms | 0/0/0 |
| backward-compat.spec.ts | Update propagation - backward compatibility > BC Case A - content matches curren | 01:16:28Z | /wp-json/wc-email-test-helper/v1/tracks 3865 ms | 1/0/0 |
| launch-your-store.spec.ts | Launch Your Store - logged in > Homescreen badge coming soon store only | 01:23:52Z | /wp-admin/admin.php 374 ms | 0/0/0 |
| create-order.spec.ts | WooCommerce Orders > Add new order > can create an order for an existing custome | 01:26:33Z | /favicon.ico 3780 ms | 1/2/0 |
| create-order.spec.ts | WooCommerce Orders > Add new order > can create new order | 01:27:03Z | /favicon.ico 4268 ms | 1/2/0 |
| customer-payment-page.spec.ts | WooCommerce Merchant Flow: Orders > Customer Payment Page > should show the cust | 01:28:05Z | /favicon.ico 5407 ms | 1/3/0 |
| order-item-quantity-validation.spec.ts | Order item quantity validation > the items panel Save button refuses a negative | 01:29:55Z | /favicon.ico 4507 ms | 1/3/0 |
| order-refund.spec.ts | WooCommerce Orders > Refund and restock an order item > can update order after r | 01:31:20Z | /wp-admin/admin.php 4879 ms | 0/0/0 |
| create-product-attributes.spec.ts | can add custom product attributes | 01:32:02Z | none logged | 1/4/0 |
| product-create-simple.spec.ts | can create a simple non virtual product | 01:34:24Z | /wp-json/wc-admin/options 4135 ms | 2/5/0 |
| product-delete.spec.ts | can permanently delete a product from trash list | 01:36:15Z | /wp-json/wp/v2/ 4186 ms | 0/0/0 |
| product-edit.spec.ts | can restore regular price when bulk editing products | 01:37:17Z | /product/rustic-cotton-chicken/ 6174 ms | 0/0/0 |
| product-grouped-stock-status.spec.ts | resets stock settings when converting a product to grouped | 01:38:55Z | /favicon.ico 3470 ms | 1/3/0 |
| product-images.spec.ts | Products > Product Images > can manage the product image through the classic edi | 01:40:20Z | /wp-admin/admin-ajax.php 4543 ms | 1/0/0 |
| product-reviews.spec.ts | Product Reviews > Merchant manages reviews > can approve a product review | 01:44:00Z | /wp-json/wc-admin/options 1045 ms | 0/0/0 |
| product-search.spec.ts | Products > Search and View a product > can view a product's details after search | 01:45:47Z | /favicon.ico 3792 ms | 1/0/0 |
| product-variable.spec.ts | Variable Product Page > should be able to add variation products to the cart | 01:47:55Z | /favicon.ico 3720 ms | 1/0/0 |
| update-variations.spec.ts | Update variations > can individually edit variations | 01:48:40Z | none logged | 0/0/0 |
| shop-search-browse-sort.spec.ts | Search, browse by categories and sort items in the shop > should let user search | 01:52:10Z | none logged | 1/4/2 |
| users-create.spec.ts | can create a new Customer | 01:52:42Z | /favicon.ico 4072 ms | 1/0/0 |
| create-post.spec.ts | Can create a new post > can create new post | 01:54:03Z | /wp-admin/post-new.php 3736 ms | 0/0/0 |

14 of the 22 windows hold a write-loss event or a memory reset. That class shows on both engines: over the whole wc arm, write-loss 26 (25 on the v0.3.0 engine) and memory resets 55 (48). One run each. The evidence on the engine and the hot profile is on #1570; the fix is #2089.
