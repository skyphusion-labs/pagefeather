# Plan limits and cost

The per-plan Cloudflare limits that decide the matrix in the root [README](../../README.md), and the at-rest cost of the reference deployment. Read from the Cloudflare documentation on 2026-11-03 unless a row names a later date. Limits change; check the source before you rely on a number.

**Names on this page.** The built-in database option is `b-dosql` in the engineering docs and commands, and the MySQL option is approach A.

## Plan limits

| Resource | Workers Free | Workers Paid | Source |
| --- | --- | --- | --- |
| Worker requests | 100,000 a day | No limit | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Worker CPU time per HTTP request | 10 ms | 30 s default, up to 5 min | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Worker memory | 128 MB | 128 MB | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Worker size | 64 MiB (uncompressed; measured: 72 MB refused) | 64 MiB | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Subrequests per request | 50 | 10,000 | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Cron Triggers per account | 5 | 250 | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Static asset files per Worker version | 20,000 | 100,000 | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| D1 database size | 500 MB | 10 GB | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| D1 rows read | 5 million a day | 25 billion a month included | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| D1 rows written | 100,000 a day | 50 million a month included | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| D1 queries per Worker invocation | 50 | 1,000 | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| Durable Objects | SQLite storage only, 5 GB per account, 100,000 requests a day | 10 GB per object, no account limit | [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| Hyperdrive queries | 100,000 a day | No limit | [Hyperdrive pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/) |
| Hyperdrive configurations | 10 per account | 25 per account | [Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/) (read 2026-11-22). A `deploy/wfp` kind a site uses one (#1319), so a Paid account holds about 25 approach A sites, minus its other configurations (5 on the reference account, 2026-11-22). |
| Hyperdrive origin connections | About 20 per configuration | About 100 per configuration | [Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/) |
| KV writes to different keys | 1,000 a day | No limit | [KV limits](https://developers.cloudflare.com/kv/platform/limits/) |
| KV reads | 100,000 a day | No limit | [KV limits](https://developers.cloudflare.com/kv/platform/limits/) |
| R2 (free tier, both plans) | 10 GB-month, 1 million Class A and 10 million Class B operations a month | Same free tier, then metered | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |
| Images transformations (binding) | 5,000 unique a month; then new ones fail, no charge | 5,000 unique a month included with Images Paid, then $0.50 per 1,000 | [Images pricing](https://developers.cloudflare.com/images/pricing/) (read 2026-11-04) |
| Workers Cache (page cache in front of a Worker) | Yes. A cache hit runs no Worker code. Every request is billed as a Worker request, also static assets. Purges: 5 a minute, bursts of 25, per account. | Same (purges always have the Free-tier limits) | [Workers Cache](https://developers.cloudflare.com/workers/cache/) (read 2026-11-04) |
| Containers | Not available | 25 GiB-hours memory, 375 vCPU-minutes, 200 GB-hours disk a month included | [Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/) |
| Container instance types | Not available | lite (1/16 vCPU, 256 MiB) to standard-4 (4 vCPU, 12 GiB) | [Containers limits](https://developers.cloudflare.com/containers/platform/limits/) |
| Container snapshots | Not available | 20 GB maximum, kept 30 days from creation or last restore | [Containers limits](https://developers.cloudflare.com/containers/platform/limits/), [snapshots](https://developers.cloudflare.com/containers/guides/snapshots/) |

**Durable Object storage at the limit.** The Durable Objects row above is what Cloudflare documents. We measured on 2026-12-30, on Workers Free, with small test Workers ([method and results](https://github.com/skyphusion-labs/pagefeather/pull/4929#issuecomment-8205667393)): one object held 10 GiB, and the account limit took effect some minutes after the account went over it. No statement gave `SQLITE_FULL`. Cloudflare refused the commit and restarted the object. See [limits.md](limits.md#when-the-site-storage-is-full).

**KV deletes and the object cache.** The persistent object cache is off by default. When it is on, one request can use up to 200 KV deletes, against the 1,000 a day of Workers Free. See [limits.md](limits.md#the-kv-deletes-that-one-request-can-use-4081).

## The MySQL option: the database server

The MySQL option runs on Workers Paid ($5 a month) and needs a MySQL server. Use your own MySQL, or a managed host. We measured Azure Database for MySQL and PlanetScale for approach A ([evidence](../research/approach-a-overview.md#choose-a-database-provider); [onboarding](onboarding.md); [full reference](../../deploy/README.md#variant-a-php-in-the-worker-mysql-through-hyperdrive-workers-paid)).

| Host | What we measured | Bill |
| --- | --- | --- |
| Azure Database for MySQL (Flexible Server, Burstable B1ms, East US), recommended | Approach A. The 2026-12-12 pair ([#2300 pair](https://github.com/skyphusion-labs/pagefeather/issues/2300#issuecomment-7650106841)) ran B1ms with the versions cache on: a mean of 31 statements a request. | A separate Azure bill. About $53.32 a month for the production profile (B2s, 32 GiB), or about $14.71 for the smallest (B1ms, 20 GiB); line items below. One server can hold many sites' databases. |
| PlanetScale (PS-10, billed through Cloudflare) | Approach A on Vitess MySQL, 2026-11-09. A supported, slower option: no triggers, so `OBJECT_CACHE_VERSIONS` is off and a page runs about twice the queries ([#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083), [table #2097](https://github.com/skyphusion-labs/pagefeather/issues/2097); 2026-12-12 pair: a mean of 62 statements a request against 31 on Azure). In return you get one Cloudflare bill. | About $39 a month on the Cloudflare bill ([approach-a2.md](../research/approach-a2.md)) |

**Per site and per account, a month.** One site with `deploy/deploy.sh`: $5 (Workers Paid) plus its MySQL server. The server price depends on the host you choose. For example, with the Azure production profile (B2s, 32 GiB) the total is about $58.32 ($5 plus about $53.32 for the server, read 2026-12-12). With the smallest Azure server (B1ms, 20 GiB) it is about $19.71. With a PlanetScale PS-10 database through Cloudflare it is about $44. Each is a choice, not the price of every site. Many sites on Workers for Platforms: $30 for the account plus each site's database. With Azure, sites can share one server, so it is $30 plus the server cost once: about $83.32 with the B2s production profile, or about $44.71 with B1ms (arithmetic from the figures above, not a measured multi-site bill). With PlanetScale PS-10 that is about $39 each, so $30 plus $39 times the number of sites. The Cloudflare figures were read on 2026-11-06; the PS-10 figure was measured on 2026-11-09. A database bills until it is deleted.

**Azure Database for MySQL line items (pay as you go, East US, read 2026-12-12).** The Azure pricing page ([azure.microsoft.com/pricing/details/mysql](https://azure.microsoft.com/en-us/pricing/details/mysql/)) shows "$-" for every price when fetched without a browser, so the figures below come from Microsoft's public Retail Prices API for the same meters (`https://prices.azure.com/api/retail/prices`, filter: service "Azure Database for MySQL", region `eastus`, type Consumption), read on 2026-12-12. A 730-hour month is our assumption. Two profiles are priced. The production profile is `deploy/azure-mysql/prod.tfvars`: B2s, 32 GiB, high availability off, 14 days of backups. The smallest is B1ms with 20 GiB, the test server (`test.tfvars`) that the 2026-12-12 pair ran on; 20 GiB is the smallest disk the module allows. Prices change, so read them again before you rely on them.

| Item | Rate | Month, B1ms (smallest, test server) | Month, B2s (`prod.tfvars`) |
| --- | --- | --- | --- |
| Compute, Burstable (B1ms: 1 vCore, 2 GiB; B2s: 2 vCore, 4 GiB) | B1ms $0.017 an hour; B2s $0.068 an hour | about $12.41 | about $49.64 |
| Storage, provisioned | $0.115 per GB a month | 20 GiB: $2.30 | 32 GiB: $3.68 |
| Backup storage, LRS | $0.095 per GB a month | $0.00 (no charge up to 100% of provisioned storage, per the pricing page) | $0.00 (same) |
| Total, one server | | about $14.71 | about $53.32 |

High availability, a larger SKU or more storage cost more; the Azure bill is separate from Cloudflare. We did not measure how many sites one B1ms server can carry. Do not rely on one server for many busy sites.

**Smallest PlanetScale MySQL plan (read 2026-12-08, [planetscale.com/pricing](https://planetscale.com/pricing)).** PS-5 exists only for PlanetScale Postgres and does not apply to MySQL; PS-10 is the smallest MySQL plan.

Do not stand up a VPS only for MySQL. A VPS path exists for tests and for a database you already run. It is not a path to start a new site on.

## Cost of a pagefeather Workers for Platforms account

A pagefeather Workers for Platforms account costs $30 a month for two or more sites. That is the Workers for Platforms Paid plan ($25) plus the Workers Paid plan ($5). The reference account runs both. The Workers for Platforms price includes 20 million requests, then $0.30 per million. It includes 60 million CPU ms, then $0.02 per million. It includes 1,000 namespace scripts, then $0.02 each. Another site at rest costs about $0, up to the 1,000 included scripts.

The reference deployment (`deploy/wfp/`, issue #35) hosts each site as a `b-dosql` user Worker in one dispatch namespace, on **Workers for Platforms Paid** and **Workers Paid**. The table uses two sites at rest (no visitor traffic) as the usage example. In that example, every metered amount sits inside an included or free allotment. The figures are the published rates.

| Item | At-rest usage | Rate and allotment | Monthly | Source (read 2026-11-06) |
| --- | --- | --- | --- | --- |
| Workers for Platforms Paid subscription | the plan itself | $25 a month, flat | **$25.00** | [WfP pricing](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/pricing/) |
| Workers Paid subscription | the plan itself | $5 a month, flat | **$5.00** | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| Requests | ~0 at rest (one charge across the dispatch chain) | 20 million included, then $0.30 per million | $0.00 | [WfP pricing](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/pricing/) |
| CPU time | ~0 at rest | 60 million CPU ms included, then $0.02 per million | $0.00 | [WfP pricing](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/pricing/) |
| Namespace scripts | 2 (one user Worker per site) | 1000 included, then $0.02 each | $0.00 | [WfP pricing](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/pricing/) |
| Durable Object storage (each site's SQLite) | two small WordPress databases, well under the allotment | 5 GB-month included, then $0.20 per GB-month | $0.00 | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| R2 (each site's media bucket) | near-empty at rest | 10 GB-month free, no egress fee, first 100,000 buckets included | $0.00 | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |
| KV (the shared site map) | a few small keys | 1 GB and 10 million reads a month included, first 1000 namespaces included | $0.00 | [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/) |
| **Total** | | | **$30 a month** | |

Traffic is extra and metered (requests, CPU, Durable Object rows and duration, R2 and KV operations); the included tiers are per account, shared across all sites, not per site.

**Open:** the per-site dispatcher (`wp-<name>`) and the shared outbound Worker are ordinary Workers, not namespace scripts. Cloudflare's WfP pricing page does not say whether Workers Paid is strictly required, so plan for both.
