# Conformance rows of sprint ev1130 (#1558): raw runs and failure classes

These are the redacted raw runs behind the 2026-11-30 rows of `docs/results.md` (ids starting `#1558`). Each directory holds the run's `results.json.gz` (one status per test), `run.log.gz`, the seed and prepare logs and `report.json.gz` (all gzip, so the dash gate skips upstream test names; Playwright's report, redacted by `tests/conformance/redact.py` before it left the box; a credential scan of every file here found no match). Traces never leave the box.

**Posture.** Main `0bbec65` (it includes the security fix #1561), the shipped engine tag `e187d5fa1`, suites pinned in `tests/conformance/pins.env` (`exclude-and-pins.sha256` here holds the hashes of the exclude lists and the pins file used by every arm: the same lists for stock and for ours). Browser Run Chrome 152.0.7977.64, one worker, a Vultr box with no inbound. Every site was a throwaway with `OBSERVABILITY=1`, removed afterwards. The stock arm is stock wp-env in Docker at the same pin, with the suite's own local Chromium.

**Which store.** The wp rows ran on the 2,609-product sample store ("big store"). The wc and wc-api rows ran on the suite's own store: the suite's reset (`GET wc-cleanup/v1/reset`) cannot finish on 2,609 products (524 at 100 s on approach A, then the PHP object stays wedged: #1571; 500 or a Durable Object memory reset on b-dosql), so the sample store was emptied by SQL on the Azure drill database before the seed. That is a harness step stated in each row; it does not change a test.

**Classes.** SUITE: the test also fails on stock (in the full stock run or in the isolated stock repeat). LATENCY: it fails on ours only, and a server request in its window took 2 s or more (the #1078 class: about 13 ms a query times the query count on Hyperdrive); a repeat that passes is also latency. NOT REPRODUCED: it failed once with no slow server request in its window and passed on a repeat. OURS: no slow request and it fails consistently (none in these rows except the b-dosql data loss below). The slowest request is the largest `phpMs` of the Pagefeather `perf` lines in the failing test's time window (Workers Logs, joined by time; a window is the test's start to its end plus 3 s).

## Approach A, wc (Hyperdrive; 229 tests): 29 distinct failing tests over 2 runs, stock 224 of 229

| spec | test | stock full run | stock x3 isolated | ours run 1 | ours run 2 | slowest server request in its window | class |
| --- | --- | --- | --- | --- | --- | --- | --- |
| cart.spec.ts | can add and remove products, increase quantity and proceed to checkout - classic cart | fail | 0/3 | FAIL | FAIL | /classic-cart/ 6247 ms | SUITE (fails on stock: full run fail, isolated 0/3) |
| customer-list.spec.ts | Merchant > Customer List > Merchant can use advanced filters | pass | 0/3 | FAIL | pass | /wp-admin/admin.php 6780 ms | LATENCY (#1078) |
| customer-list.spec.ts | Merchant > Customer List > Merchant can view a list of all customers, filter and download | pass | 0/3 | FAIL | FAIL | /wp-json/wc-analytics/data/countries 4883 ms | LATENCY (#1078) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can access the email editor | pass | 0/3 | pass | FAIL | /wp-json/wp/v2/templates 3535 ms | LATENCY (#1078) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can edit and save content | pass | 2/3 | FAIL | FAIL | /wp-json/wp/v2/taxonomies 2164 ms | SUITE (fails on stock: full run pass, isolated 2/3) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can preview in new tab | pass | 0/3 | pass | FAIL | /wp-json/wc-admin-email/settings/email/preview-subject 2379 ms | LATENCY (#1078) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can send test email | pass | 0/3 | FAIL | FAIL | /wp-json/woocommerce-email-editor/v1/personalization_tags 3951 ms | LATENCY (cascade: the earlier email-editor test fails and its afterAll turns the feature off) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can use personalization tags in the Button block | pass | 0/3 | FAIL | FAIL | /wp-json/wp/v2/woo_email 4343 ms | LATENCY (#1078) |
| email-editor-reset-template.spec.ts | WooCommerce Email Editor Reset Template > Can reset a customized email template to default | pass | 0/3 | FAIL | FAIL | /wp-json/wp/v2/templates/lookup 5222 ms | LATENCY (#1078) |
| email-editor-settings-sidebar.spec.ts | WooCommerce Email Editor Settings Sidebar Integration > Can update email recipients | pass | 0/3 | FAIL | pass | /wp-json/wc-admin-email/settings/email/listing/recreate-email-post 2892 ms | LATENCY (#1078) |
| email-editor-settings-sidebar.spec.ts | WooCommerce Email Editor Settings Sidebar Integration > Can update email status | pass | 0/3 | FAIL | FAIL | /wp-json/wp/v2/templates/twentytwentythree/wooemailtemplate 4310 ms | LATENCY (#1078) |
| email-editor-settings-sidebar.spec.ts | WooCommerce Email Editor Settings Sidebar Integration > Can update email subject and preview text | pass | 0/3 | pass | FAIL | /wp-json/wp/v2/templates 3557 ms | LATENCY (#1078) |
| core-flows.spec.ts | Update propagation -- core flows > Review drawer: pick per-conflict yours vs core and apply | pass | 0/3 | FAIL | pass | /wp-admin/post.php 5535 ms | LATENCY (#1078) |
| editor-tracking-selectors.spec.ts | WooCommerce Email Editor Tracking Selectors > Check selectors for tracking events | pass | 0/3 | FAIL | FAIL | /wp-json/wp/v2/woo_email 3910 ms | LATENCY (#1078) |
| order-emails-block-editor.spec.ts | saved email is sent from the customized post | pass | 0/3 | FAIL | pass | /wp-json/wp/v2/block-renderer/woocommerce/email-content 4484 ms | LATENCY (#1078) |
| settings-email-listing.spec.ts | WooCommerce Email Settings List View > Preview action renders the file template for emails without a saved post | pass | 0/3 | FAIL | FAIL | /wp-json/wc-analytics/admin/notes 3323 ms | LATENCY (#1078) |
| settings-email.spec.ts | WooCommerce Email Settings > See email preview | pass | 0/3 | FAIL | FAIL | /wp-json/wc-admin-email/settings/email/preview-subject 4178 ms | LATENCY (#1078) |
| add-product-task.spec.ts | Add Product Task > Add product task displays options for different product types | fail | 0/3 | FAIL | pass | /wp-json/wc/v3/products/batch 11938 ms | SUITE (fails on stock: full run fail, isolated 0/3) |
| add-product-task.spec.ts | Add Product Task > Products page redirects to add product task when no products exist and task list is hidden | pass | 0/3 | FAIL | pass | /wp-json/wc-admin/plugins/active 3634 ms | LATENCY (#1078) |
| launch-your-store.spec.ts | Launch Your Store - logged in > Homescreen badge live | pass | 0/3 | FAIL | pass | /wp-json/wc-admin/plugins/installed 3608 ms | LATENCY (#1078) |
| customer-payment-page.spec.ts | WooCommerce Merchant Flow: Orders > Customer Payment Page > can pay for the order through the customer payment page | pass | 0/3 | FAIL | pass | /checkout/order-pay/4063/ 5865 ms | LATENCY (#1078) |
| create-variations.spec.ts | Add variations > can generate variations from product attributes | pass | 0/3 | FAIL | FAIL | /wp-json/wp/v2/settings 4459 ms | LATENCY (#1078) |
| product-create-simple.spec.ts | can create a simple virtual product | pass | 0/3 | FAIL | pass | /product/virtual-product-1796050925308/ 8901 ms | LATENCY (#1078) |
| product-grouped.spec.ts | Grouped Product Page > should be able to add grouped products to the cart | pass | 0/3 | FAIL | pass | /product/luxurious-bronze-fish 5832 ms | LATENCY (#1078) |
| product-variable.spec.ts | Variable Product Page > should be able to add variation products to the cart | pass | 0/3 | FAIL | pass | /product/sleek-cotton-hat 3154 ms | LATENCY (#1078) |
| product-variable.spec.ts | Variable Product Page > should be able to remove variation products from the cart | pass | 0/3 | FAIL | pass | /product/tasty-marble-computer 3939 ms | LATENCY (#1078) |
| colour-picker-swatch-height.spec.ts | Colour picker swatch height on Email settings > colour swatch is correctly sized with WP 7.0 body class | fail | 0/3 | FAIL | FAIL | /wp-json/wc/v3/products/batch 35614 ms | SUITE (fails on stock: full run fail, isolated 0/3) |
| shop-search-browse-sort.spec.ts | Search, browse by categories and sort items in the shop > should let user browse products by categories | pass | 0/3 | pass | FAIL | none (no server request in its window) | NOT REPRODUCED (failed once; no slow server request in its window) |
| shop-search-browse-sort.spec.ts | Search, browse by categories and sort items in the shop > should let user sort the products in the shop | pass | 0/3 | FAIL | FAIL | /product-category/ceramic-outdoors-drk5m/ 8306 ms | LATENCY (#1078) |

Also failing on stock in the full run but not on ours: `cart.spec.ts` "blocks cart" and "can undo product removal in classic cart" (stock-only, flaky).

## WfP kind a, wc (229 tests): 30 distinct failing tests over 2 runs, stock 224 of 229

| spec | test | stock full run | stock x3 isolated | ours run 1 | ours run 2 | slowest server request in its window | class |
| --- | --- | --- | --- | --- | --- | --- | --- |
| cart.spec.ts | can undo product removal in classic cart | fail | 0/3 | FAIL | pass | /wp-json/wc/v3/products/3953 4853 ms | SUITE (fails on stock: full run fail, isolated 0/3) |
| checkout.spec.ts | guest can create an account at checkout on blocks checkout | pass | 0/3 | pass | FAIL | /wp-json/wc/store/v1/checkout 5263 ms | LATENCY (#1078) |
| checkout.spec.ts | guest can create an account at checkout on classic checkout | pass | 0/3 | FAIL | pass | /wp-json/wc/store/v1/cart 2354 ms | LATENCY (#1078) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can access the email editor | pass | 2/3 | pass | FAIL | /wp-admin/post.php 3292 ms | SUITE (fails on stock: full run pass, isolated 2/3) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can edit and save content | pass | 2/3 | FAIL | FAIL | /wp-json/wc-admin-email/settings/email/preview-subject 2666 ms | SUITE (fails on stock: full run pass, isolated 2/3) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can preview in new tab | pass | 2/3 | FAIL | FAIL | /wp-json/wp/v2/woo_email/4035/autosaves 4596 ms | SUITE (fails on stock: full run pass, isolated 2/3) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can send test email | pass | 2/3 | FAIL | FAIL | /wp-json/wc-admin-email/settings/email/preview-subject 1717 ms | SUITE (fails on stock: full run pass, isolated 2/3) |
| email-editor-loads.spec.ts | WooCommerce Email Editor Core > Can use personalization tags in the Button block | pass | 2/3 | FAIL | FAIL | /wp-json/wp/v2/templates/twentytwentythree/wooemailtemplate 4639 ms | SUITE (fails on stock: full run pass, isolated 2/3) |
| email-editor-settings-sidebar.spec.ts | WooCommerce Email Editor Settings Sidebar Integration > Can update email recipients | pass | 0/3 | FAIL | pass | /wp-json/wp/v2/woo_email/4007 4085 ms | LATENCY (#1078) |
| email-editor-settings-sidebar.spec.ts | WooCommerce Email Editor Settings Sidebar Integration > Can update email status | pass | 0/3 | FAIL | FAIL | /wp-admin/admin.php 4424 ms | LATENCY (#1078) |
| email-editor-settings-sidebar.spec.ts | WooCommerce Email Editor Settings Sidebar Integration > Can update email subject and preview text | pass | 0/3 | pass | FAIL | /wp-json/wp/v2/templates 3625 ms | LATENCY (#1078) |
| core-flows.spec.ts | Update propagation -- core flows > Review drawer: pick per-conflict yours vs core and apply | pass | 0/3 | FAIL | FAIL | /wp-admin/post.php 7198 ms | LATENCY (#1078) |
| editor-tracking-selectors.spec.ts | WooCommerce Email Editor Tracking Selectors > Check selectors for tracking events | pass | 2/3 | FAIL | FAIL | /wp-json/wp/v2/templates/twentytwentythree/wooemailtemplate 5676 ms | SUITE (fails on stock: full run pass, isolated 2/3) |
| order-emails-block-editor.spec.ts | saved email is sent from the customized post | pass | 0/3 | FAIL | FAIL | /wp-admin/post.php 5681 ms | LATENCY (#1078) |
| settings-email-listing.spec.ts | WooCommerce Email Settings List View > Preview action renders the file template for emails without a saved post | pass | 0/3 | FAIL | FAIL | /favicon.ico 2684 ms | LATENCY (#1078) |
| add-product-task.spec.ts | Add Product Task > Add product task displays options for different product types | fail | 0/3 | FAIL | pass | /wp-json/wc/v3/products/batch 11519 ms | SUITE (fails on stock: full run fail, isolated 0/3) |
| add-product-task.spec.ts | Add Product Task > Products page redirects to add product task when no products exist and task list is hidden | pass | 0/3 | FAIL | pass | /wp-json/wc-admin/onboarding/tasks/setup/hide 3036 ms | LATENCY (#1078) |
| create-order.spec.ts | WooCommerce Orders > Add new order > can create new order | pass | 0/3 | FAIL | pass | /wp-admin/admin.php 4164 ms | LATENCY (#1078) |
| create-variable-product.spec.ts | Add variable product > can create a variable product | pass | 0/3 | FAIL | pass | /favicon.ico 3809 ms | LATENCY (#1078) |
| create-variations.spec.ts | Add variations > can generate variations from product attributes | pass | 0/3 | FAIL | FAIL | /wp-json/wp/v2/settings 4182 ms | LATENCY (#1078) |
| product-grouped.spec.ts | Grouped Product Page > should be able to add grouped products to the cart | pass | 0/3 | FAIL | pass | /wp-json/wc/v3/products 2003 ms | LATENCY (#1078) |
| product-grouped.spec.ts | Grouped Product Page > should be able to remove grouped products from the cart | pass | 0/3 | FAIL | pass | /wp-json/wc/v3/products 5397 ms | LATENCY (#1078) |
| product-linked-products.spec.ts | Products > Related products > add up-sells | pass | 0/3 | FAIL | pass | /wp-json/wc-admin/options 2587 ms | LATENCY (#1078) |
| product-variable.spec.ts | Variable Product Page > should be able to add variation products to the cart | pass | 0/3 | FAIL | pass | /product/practical-aluminum-hat 3017 ms | LATENCY (#1078) |
| update-variations.spec.ts | Update variations > waits for unsaved variation changes before bulk editing | pass | 0/3 | FAIL | pass | /wp-admin/post.php 4592 ms | LATENCY (#1078) |
| colour-picker-swatch-height.spec.ts | Colour picker swatch height on Email settings > colour swatch is correctly sized with WP 7.0 body class | fail | 3/3 | FAIL | FAIL | /wp-json/wc/v3/products/batch 36310 ms | SUITE (fails on stock: full run fail, isolated 3/3) |
| shop-search-browse-sort.spec.ts | Search, browse by categories and sort items in the shop > should let user browse products by categories | pass | 0/3 | pass | FAIL | /wp-json/wc/v3/products/batch 3773 ms | LATENCY (#1078) |
| shop-search-browse-sort.spec.ts | Search, browse by categories and sort items in the shop > should let user search the store | pass | 0/3 | FAIL | FAIL | /wp-json/wc/v3/products/batch 7007 ms | LATENCY (#1078) |
| shop-search-browse-sort.spec.ts | Search, browse by categories and sort items in the shop > should let user sort the products in the shop | pass | 0/3 | FAIL | FAIL | /product-category/bronze-outdoors-qokuq/ 7678 ms | LATENCY (#1078) |
| create-page.spec.ts | Can create a new page > can create new page | pass | 0/3 | FAIL | pass | /wp-admin/post-new.php 1383 ms | NOT REPRODUCED (failed once; no slow server request in its window) |

## Approach A, wp: 1 failing test (stock 22 of 22)

| spec | test | secs | slowest server request in its window | memory resets in window | write-loss in window | error |
| --- | --- | --- | --- | --- | --- | --- |
| dashboard.test.js | should allow Quick Draft to be created with only the Title | 11 | /wp-admin/post.php 3699 ms | 0 | 0 | Error: expect(locator).toHaveText(expected) failed /  / Locator: locator('.drafts .draft-t |

Not reproduced: it passed 3 of 3 in isolation (`approachA-wp-dashboard-repeat-1..3`).

## WfP b-dosql, wp, big store: 8 failing tests (stock 22 of 22), class OURS (data loss)

Each failing test has a `write-loss` event in its own window, and the run (195 requests, 16:13 to 16:19Z) saw 9 Durable Object memory resets and 10 write-loss events (Workers Logs, site-pfev1d). Two tests received `{code: "skyphusion_write_loss", message: "The request did not complete. Nothing was saved."}`. Issues: #1570 (widened) and #1572.

| spec | test | secs | slowest server request in its window | memory resets in window | write-loss in window | error |
| --- | --- | --- | --- | --- | --- | --- |
| dashboard.test.js | should allow Quick Draft to be created with Title and Content | 14 | /wp-admin/admin-ajax.php 1869 ms | 0 | 1 | Error: expect(locator).toHaveText(expected) failed /  / Locator: locator('.drafts .draft-t |
| dashboard.test.js | should allow Quick Draft to be created with only the Title | 16 | /favicon.ico 2071 ms | 2 | 1 | Error: expect(locator).toHaveText(expected) failed /  / Locator: locator('.drafts .draft-t |
| dashboard.test.js | should allow Quick Draft to be created with only the Content | 13 | /wp-admin/admin-ajax.php 2441 ms | 0 | 1 | Error: expect(locator).toHaveText(expected) failed /  / Locator: locator('.drafts .draft-t |
| edit-posts.test.js | shows a single post after one is published with the correct title | 27 | /wp-json/wp/v2/users/me 2303 ms | 0 | 1 | TimeoutError: locator.waitFor: Timeout 10000ms exceeded. / Call log: / - waiting for getBy |
| edit-posts.test.js | allows an existing post to be edited using the Edit button | 15 | /favicon.ico 1748 ms | 1 | 1 | TimeoutError: page.waitForFunction: Timeout 10000ms exceeded. |
| empty-trash-restore-trashed-posts.test.js | Restore trash post | 12 | /favicon.ico 3396 ms | 0 | 1 | TimeoutError: page.waitForFunction: Timeout 10000ms exceeded. |
| media-upload.test.js | Test dismissing failed upload works correctly | 3 | /wp-admin/admin-ajax.php 1996 ms | 4 | 1 | Error: apiRequestContext.post: 500 Internal Server Error / Response text: / The request di |
| applications-passwords.test.js | should correctly create a new application password | 2 | /wp-admin/admin-ajax.php 1996 ms | 0 | 1 | { / code: 'skyphusion_write_loss', / message: 'The request did not complete. Nothing was s |

## WfP b-dosql, wc and wc-api: STOP (not measured)

The suite's store reset answered 500 after 3 to 5 s on a fresh b-dosql store, with write-loss events and memory resets in the same windows (#1572). The one suite run that happened ran after a failed seed, so it is INVALID; only its seed and prepare logs are kept (`bdosql-wc-INVALID-seed-failed/`).

## Open issues from these rows

- #1570: the lazy engine on b-dosql (paired measurement, 7 memory resets against 0), widened by the shipped-engine evidence above.
- #1571 (OURS): the suite's reset on a big store hits the edge limit and wedges the PHP object until a redeploy, on approach A and on b-dosql.
- #1572 (OURS): b-dosql with WooCommerce loses writes and resets the Durable Object on the shipped engine even on a fresh store.
