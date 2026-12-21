# Private eight-product write trial (#3827)

Use a fresh private fixture for each window. Keep this harness out of normal
deployments. The large-store.patch file is the exact rehearsal override.
Apply it in an isolated staged build with
`git apply --unidiff-zero research/replica/large-store.patch`.
It adds per-request cache counters on A, lifts the b-dosql image limits to
24 MiB estimated and 110,000 rows, and excludes only the trial ledger from
the reader image. The ledger is read on the primary.

1. Verify tests/fixtures/sample-store.env, scrub with sample-store-admin.py,
   and run `python3 research/replica/fixture.py https://trial.invalid` with
   the actual isolated origin to emit the fixture changes. Apply them once.
   For SQLite use the WordPress driver for the ledger DDL so its information
   schema records exist. Copy those records too if importing a native dump.
   On A install the cache version table and triggers via runtime/cache-versions.mjs
   and use OBJECT_CACHE_VERSIONS=on and HYPERDRIVE_SQL_MODE set to
   ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION.
2. Add ledger.php as wordpress/wp-content/mu-plugins/pf-ledger.php in site.zip
   before creating remote packs. Wrap index.js (b) or index-a-lean.js (A)
   with store-gate.mjs. Export Pages from the same entry. Only the private b
   entry wraps the base PhpRuntime for the restart probe.

       import {gate} from './store-gate.mjs';
       import site, {PhpRuntime as R} from './runtime/index.js';
       export {Pages} from './runtime/index.js';
       export default gate(site);
       export class PhpRuntime extends R {
         instance = crypto.randomUUID();
         trialIdentity() { return this.instance; }
         trialAbort() { this.ctx.abort('rehearsal restart'); }
       }

3. Use distinct temporary SPIKE_TOKEN and LOAD_KEY secrets. Check anonymous
   access is denied and assets cannot bypass the gate. Use the research
   Wrangler settings with page cache and L2 off and object cache on.
   A uses HYPERDRIVE without query caching, no DO or replica bindings.
   Test WfP through its own dispatcher and site map.
4. POST /audit with the operator bearer. Expect cache true, 2,609 published
   products, 900 orders and no receipts. POST /commit/701/0 with
   x-discard-response set to 1. Expect 504. On b restart the primary and
   compare identities. Retry without the header and require replayed.
   POST /savepoint/702/0 and /abort/703/0. Verify Version702 and Pair702
   via /audit. POST /commit/6/0 and save /audit as initial.json. Warm the
   product routes and check hits.
5. Run load.py on one dedicated client per target with ledger_trial=True,
   plan=[['wide',100,120]], product_ids from fixture.py, product_id=2710
   and reader_count=16 on b or 0 on A. Supply hosts['wide'], key (load
   bearer) and private upload URLs as in the existing client. Stop on quota.
   Save the complete result and the final operator /audit. Run
   `python3 research/replica/reconcile.py b client.json initial.json final.json`
   or substitute a for MySQL. Verify the ledger and product heads after
   primary restart on b or via independent SQL on A. Remove test resources
   and revoke their credentials.

The writer checks the title inside the transaction. Its after field reports
the expected value. The chain of prior versions, independent reads and
final product pairs check persistence. An abort receipt is a separate
write after rollback. Missing receipts remain unresolved. A recovered
reply still fails the strict run. These are synthetic WordPress SQL
updates with Store API reads. Checkout and arbitrary plugin writes need
their own tests.
