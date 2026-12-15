# Pagefeather on Bunny

Design review, 2026-12-13. The goal is to install and operate a site in the
operator's own account through the existing Pagefeather package. Keep one Edge
Script per site for the first release. Give the operator a choice of Bunny
Database for a light WordPress site or an existing managed MySQL database for
WooCommerce and heavier writes. Treat both as candidates until their release
checks pass. The live fixture and its inputs are in the [installation handoff](HANDOFF.md).

## Service map

| Pagefeather function | Bunny service | Proposed integration |
| --- | --- | --- |
| Worker runtime and deployments | Edge Scripting | A standalone Deno script loads the pinned PHP/Wasm and WordPress build. The package tracks the live revision and the previous release for rollback. [Script deployments](https://bunny.net/docs/domains) |
| Static assets and page caching | CDN, Pull Zones, Edge Rules, Cache API | Serve immutable build assets from their own zone. Keep dynamic routes out of the CDN cache for the first release. Test cache eligibility and the response headers seen by browsers before enabling guest HTML caching. Pre-cache execution is a candidate for the request gate. The Cache API stores entries by region. [CDN](https://bunny.net/docs/cdn), [Cache API](https://bunny.net/blog/build-your-own-caching-rules-with-pre-cache-execution-and-cache-api-in-edge-scripting) |
| Durable Object SQLite | Bunny Database | One database and token per site. Start in one region. Preserve read-after-write behavior and transaction boundaries before adding replicas. Bunny lists 50 databases per account and 1 GB per database during preview. [Database limits](https://bunny.net/docs/database/limits) |
| Hyperdrive and MySQL | Edge Scripting TCP and an operator-supplied managed MySQL service | Use the existing TLS MySQL adapter with a scoped database user. Offer Azure provisioning through the existing Terraform module as an option. Verify durable reachability from the supported edge locations before release. [Azure module](../../deploy/azure-mysql/README.md), [Edge Scripting regions](https://bunny.net/docs/scripting/regions) |
| R2 and build artifacts | Bunny Storage | Keep public build assets separate from private per-site uploads, fonts, and backups. Use the existing HTTP media adapter. Assess S3 preview for import and backup tools that need it. [Media adapter](bunny-storage.mjs), [Storage APIs and zones](https://bunny.net/blog/you-can-now-manage-bunny-storage-with-the-bunny-net-cli/) |
| Routes, TLS, and zone protection | Pull Zone hostnames, Bunny DNS, Bunny Shield | Start at the system hostname. Add custom hostnames and TLS after the site passes health checks. Bunny DNS is an option for operators who want it. Offer Shield for WAF and rate limiting, with storefront and admin smoke checks. [Platform domains](https://bunny.net/docs/domains), [Shield](https://bunny.net/shield/) |
| Request and runtime observability | CDN logs and Edge Script logs | Track request IDs, cache decisions, Edge revision, and SQL timing. Use an optional separate Bunny Storage zone for retained CDN logs. [CDN logging](https://bunny.net/blog/introducing-permanent-log-storage-and-cdn-log-forwarding/), [Edge Script limits](https://bunny.net/docs/scripting/limits) |
| Transactional email | Operator-supplied mail service | Reuse the Pagefeather mail integration where the Bunny adapter can support it. Verify password reset and an order email on the live fixture. [Existing mail deployment helper](../../deploy/email-sending.sh) |
| Image delivery | Optimizer | Offer transforms for public image URLs. Preserve WordPress metadata and the stored originals. Measure impact and zone cost before recommending it. [Optimizer](https://support.bunny.net/hc/en-us/articles/360027448392-Bunny-Optimizer-Engine-Documentation) |
| Video delivery and processing | Stream and Live Stream | Offer per-site video libraries for sites that need them. Store the video identifier in WordPress and update processing state through verified, deduplicated webhooks. Treat live video as an optional extension of Stream. [Stream webhooks](https://bunny.net/docs/stream/webhooks) |
| Fonts | Bunny Fonts and Bunny Storage | Bunny Fonts can serve catalog fonts when an operator opts in. WordPress Font Library uploads use the site's private Storage zone. [Bunny Fonts](https://fonts.bunny.net/), [Measured upload results](../../docs/results.md#bunny-edge-scripting-media-storage) |
| Static hosting and origin protection | Bunny Sites, Origin Shield, Perma-Cache | Sites can host a separate static export. Evaluate Origin Shield for a measured origin-load problem. Restrict Perma-Cache to eligible public assets with a tested purge path. [Static hosting](https://bunny.net/blog/deploy-static-sites-anywhere-with-the-bunny-net-cli/), [CDN features](https://bunny.net/docs/cdn) |
| Container and sandbox services | Magic Containers and Bunny Sandbox | The production design uses Edge Scripting. Sandbox stays outside the site runtime. [Bunny product documentation](https://github.com/BunnyWay/documentation), [Bunny CLI services](https://bunny.net/blog/you-can-now-manage-bunny-storage-with-the-bunny-net-cli/) |

## Where the deployment needs more evidence

- **Cache policy.** The installer now bypasses CDN caching for WordPress and
  enforces private browser responses in WordPress and the runtime, and
  restores the browser policy with Edge Rules. The live SQLite smoke passed
  guest and logged-in post reads, the dashboard, a guest 404, and a second
  guest read after login. Static content still cached on the separate asset
  zone. Before enabling guest HTML caching, verify cart and checkout,
  publish/update invalidation, and purge across two locations. Keep WordPress
  object-cache consistency in the runtime contract.
  [Cache smoke handoff](HANDOFF.md#verify-the-wordpress-cache-policy), [Live results](../../docs/results.md#bunny-edge-scripting-media-storage)
- **SQLite round trips.** All 30 plugins installed and 26 completed their
  lifecycles. LiteSpeed Cache completed at 516 measured SQL HTTP calls in its
  invocation. Bunny publishes a 50-subrequest limit. Explain the difference on a
  clean deployment before using the observed number for capacity planning.
  Batch known groups of independent operations or transactional statements.
  Keep data-dependent SQL and transaction semantics intact. Bunny's official
  client provides a batch API. A client swap alone leaves per-query network
  trips in place. [Plugin results](plugin-lifecycle-results.md#bunny-database-sqlite), [Script limits](https://bunny.net/docs/scripting/limits), [Database batch API](https://bunny.net/blog/query-bunny-database-with-fetch-and-nothing-else/)
- **MySQL connectivity.** Both checkout paths passed on the disposable Azure
  fixture. Network rules had to cover observed edge egress. Prove the supported
  region set from independent locations, with TLS and a restricted allowlist.
  Reconcile actual egress with the published list before choosing an automated
  firewall setup. Measure connection time, cold start, and concurrent writes.
  [Live connectivity and checkout results](../../docs/results.md#bunny-edge-scripting-media-storage), [Published IPv4 feed](https://api.bunny.net/system/edgeserverlist/plain)
- **Durable jobs and recovery.** Keep the job state with each site. Use an
  authenticated HTTP tick, a database lease, and a SQL mail outbox. The
  [background jobs design](BACKGROUND-JOBS.md) covers the managed wake,
  retry, snapshot, and failure checks.
- **Access and multi-site.** The installer enables Shield Basic and checks
  the POST login limit on the site Pull Zone. An admin identity gate
  would need its own identity provider and verification in the Edge Script.
  Keep the first multi-site model one script, database, and media zone per site.
  Read account quotas before provisioning. Validate release rollback and
  two-site isolation before designing a shared router. [Shield](https://bunny.net/shield/), [Account limits](https://bunny.net/faq/)

## Installation sequence

1. **Unify the research installer.** The example accepts Bunny Database,
   a disposable Azure server, or an operator-owned MySQL schema. All three use
   the resource ledger, artifact digests, and health checks. Verify that a
   second invocation can resume after partial provisioning. Use the system
   hostname for this pass.
2. **Add Terraform and package commands.** The [initial deployment](../../deploy/bunny/README.md)
   manages Storage and the asset Pull Zone in Terraform. The installer manages
   the script, its site policy, and the WordPress fixture. A fresh Storage
   apply passed API readback and the second plan had no changes. Write
   explicit database regions into state when Terraform takes ownership. Import the
   script's generated Pull Zone when needed so one owner manages it. Upload and
   publish versioned artifacts from the operator CLI. Use site credentials in
   scripts and keep the provisioning key out of the data plane. Expose the
   existing install, check, update, rollback, and remove lifecycle through the
   pinned `npx pagefeather` package. Keep user data by default on removal and
   require explicit deletion for Pagefeather-owned data. [Bunny provider](https://registry.terraform.io/providers/BunnyWay/bunnynet/latest/docs), [Provider changes](https://github.com/BunnyWay/terraform-provider-bunnynet/blob/main/CHANGELOG.md), [Existing package lifecycle](../../docs/guide/start-paid.md)
3. **Prove the handoff.** Install from an empty directory in the operator's
   account. Check the live revision, admin login, media and font round trips,
   background jobs, and restore to a fresh site. For MySQL, also read back both
   checkout orders. For SQLite, retain the pinned plugin results and quantify
   the SQL budget on representative writes. Hand off upstream conformance once
   the release freeze lifts and the team has an available test environment.
4. **Add opt-in services after the core path.** Start with custom hostname/TLS,
   Shield, and logs. Add Optimizer and Stream as separately tested features.
   Keep the default deploy small enough for a single WordPress site.
