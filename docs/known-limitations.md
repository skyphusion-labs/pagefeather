# Known limitations

This page moved to [Known limitations](guide/limits.md).

See [b-dosql rollback from 0.8.0](guide/limits.md#do-not-leave-a-site-on-an-older-release-after-a-rollback-from-080-4356) before deploying an older release.

## Open from the sb1120 conformance runs (#759)

The current text is [Open from the sb1120 conformance runs (#759)](guide/limits.md#open-from-the-sb1120-conformance-runs-759).

### A guest product page on a page-cache MISS on Hyperdrive was slow (#1277, open until measured end to end)

The current text is [A guest product page on a page-cache MISS on Hyperdrive was slow (#1277, open until measured end to end)](guide/limits.md#on-the-mysql-option-a-guest-product-page-that-was-not-cached-yet-was-slow-1277-open-until-measured-end-to-end).

### WooCommerce checkout on Hyperdrive is slow (#1218, #1210)

The current text is [WooCommerce checkout on Hyperdrive is slow (#1218, #1210)](guide/limits.md#woocommerce-checkout-is-slow-on-the-mysql-option-1218-1210).

### WooCommerce admin screens and bulk product edits are slow on Hyperdrive (#1078)

The current text is [WooCommerce admin screens and bulk product edits are slow on Hyperdrive (#1078)](guide/limits.md#woocommerce-admin-screens-and-bulk-product-edits-are-slow-on-the-mysql-option-1078).

### A database query is cut off after 30 s on Hyperdrive (#1359)

The current text is [A database query is cut off after 30 s on Hyperdrive (#1359)](guide/limits.md#a-database-query-is-cut-off-after-30-s-on-the-mysql-option-1359).

### Order emails on Hyperdrive were late (#1215, fixed)

The current text is [Order emails on Hyperdrive were late (#1215, fixed)](guide/limits.md#order-emails-on-the-mysql-option-were-late-1215-fixed).

### The WooCommerce "development version" admin notice (#1221)

The current text is [The WooCommerce "development version" admin notice (#1221)](guide/limits.md#the-woocommerce-development-version-admin-notice-1221).

### WooCommerce on b-dosql: isolates reset under load, a tracked limit (#1022)

The current text is [WooCommerce on b-dosql: isolates reset under load, a tracked limit (#1022)](guide/limits.md#woocommerce-on-the-built-in-database-option-the-site-resets-under-heavy-load-a-tracked-limit-1022).

### Parallel REST reads can fail on b-dosql (#1042)

The current text is [Parallel REST reads can fail on b-dosql (#1042)](guide/limits.md#parallel-rest-reads-can-fail-on-the-built-in-database-option-1042).

## Requests to the site's own URL (#1157)

The current text is [Requests to the site's own URL (#1157)](guide/limits.md#requests-to-the-sites-own-url-1157).

## Permalinks: a structure saved with /index.php stays until you re-save it (#1345)

The current text is [Permalinks: a structure saved with /index.php stays until you re-save it (#1345)](guide/limits.md#permalinks-a-structure-saved-with-indexphp-stays-until-you-re-save-it-1345).

## WP-CLI operator route (#1258)

The current text is [WP-CLI operator route (#1258)](engineering/limits-engineering.md#wp-cli-operator-route-1258).

## b-dosql

The current text is [b-dosql](guide/limits.md#the-built-in-database-option).

### Cold-start write can return 1101 under a test seam (#213)

The current text is [Cold-start write can return 1101 under a test seam (#213)](engineering/limits-engineering.md#cold-start-write-can-return-1101-under-a-test-seam-213).

### Deactivating WooCommerce can return 500 on a warm isolate (#219)

The current text is [Deactivating WooCommerce can return 500 on a warm isolate (#219)](guide/limits.md#deactivating-woocommerce-can-return-500-on-a-site-that-has-been-running-219).

## The guest page cache

The current text is [The guest page cache](guide/limits.md#the-guest-page-cache).

### A page that depends on a request header must say so

The current text is [A page that depends on a request header must say so](guide/limits.md#a-page-that-depends-on-a-request-header-must-say-so).

## Provisioning

The current text is [Provisioning](engineering/limits-engineering.md#provisioning).

### Durable email through Queues is not yet a default

The current text is [Durable email through Queues is not yet a default](engineering/limits-engineering.md#durable-email-through-queues-is-not-yet-a-default).

### Vectorize semantic search: the plugin side is closed upstream, not measured here

The current text is [Vectorize semantic search: the plugin side is closed upstream, not measured here](engineering/limits-engineering.md#vectorize-semantic-search-the-plugin-side-is-closed-upstream-not-measured-here).

### Per-tenant limits and outbound metering are a future direction (#247)

The current text is [Per-tenant limits and outbound metering are a future direction (#247)](engineering/limits-engineering.md#per-tenant-limits-and-outbound-metering-are-a-future-direction-247).

### The per-site Terraform has no default zone (#157)

The current text is [The per-site Terraform has no default zone (#157)](engineering/limits-engineering.md#the-per-site-terraform-has-no-default-zone-157).

## Memory limits: the three figures

The current text is [Memory limits: the three figures](guide/limits.md#memory-limits-the-three-figures).

## A heavy plugin set: memory and bundle size (b-dosql, measured 2026-11-11)

The current text is [A heavy plugin set: memory and bundle size (b-dosql, measured 2026-11-11)](guide/limits.md#a-heavy-plugin-set-memory-and-bundle-size-the-built-in-database-option-measured-2026-11-11).

## How many plugins fit

The current text is [How many plugins fit](guide/limits.md#how-many-plugins-fit).
