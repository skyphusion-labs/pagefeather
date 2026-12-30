// Approach A entry, lean variant: identical to index-a.js but the database
// bridge is mysql-lean-bridge.js (the hand-rolled MySQL client) instead of
// mysql2. Nothing else differs, so wp-a-lean and wp-a-paid compare the MySQL
// CLIENT and nothing else: the test of whether dropping mysql2's JS heap lets
// an approach-A WooCommerce write fit under the 128 MiB isolate cap (#218).
// mysql2 is never imported here, so it is absent from this bundle entirely.
import { guardMysql } from './mysql-transport.mjs';
import worker, { setDbHandler, Pages as BasePages, PhpRuntime as BaseRuntime } from './index.js';
import { mysqlQuery, mysqlEnd, mysqlReset, mysqlAbandon, mysqlOneShot, mysqlConnStats, mysqlOpenAux, mysqlSettle } from './mysql-lean-bridge.js';

// oneShot: one query on its own connection (the #296 page version read in the gateway). openAux: a connection of its own for the
// boot prefetch (skyphusion-labs/pagefeather#2201, boot-prefetch.mjs; off unless BOOT_SQL_PREFETCH=on).
setDbHandler({ query: mysqlQuery, end: mysqlEnd, reset: mysqlReset, abandon: mysqlAbandon, oneShot: mysqlOneShot, connStats: mysqlConnStats, openAux: mysqlOpenAux, settle: mysqlSettle });

// Keep the shared engine, including its site lock and queue handlers. Guard
// each fetch entrypoint before a cached response or a database call.
const fetchSite = worker.fetch.bind(worker);
worker.fetch = (req, env, ctx) => guardMysql(env, () => fetchSite(req, env, ctx));
export default worker;

export class Pages extends BasePages {
	fetch(req) {
		return guardMysql(this.env, () => super.fetch(req));
	}
}

export class PhpRuntime extends BaseRuntime {
	fetch(req) {
		return guardMysql(this.env, () => super.fetch(req));
	}
}
