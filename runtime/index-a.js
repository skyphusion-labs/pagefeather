// Approach A entry: the approach B Worker (index.js), with WordPress's
// database on MySQL through Hyperdrive instead of D1. Same PHP build, same
// OPcache, same page cache, same R2 media: only the database differs, so A and
// B compare the database and nothing else. mysql2 is bundled only here, so the
// B bundle does not grow (the plugin suite runs B near the 64 MiB limit).
import { guardMysql } from './mysql-transport.mjs';
import worker, { setDbHandler, Pages as BasePages } from './index.js';
import { mysqlQuery, mysqlEnd, mysqlReset, mysqlAbandon, mysqlSettle } from './mysql-bridge.js';

setDbHandler({ query: mysqlQuery, end: mysqlEnd, reset: mysqlReset, abandon: mysqlAbandon, settle: mysqlSettle });

// Keep the shared engine, including its site lock and queue handlers. Guard
// each fetch entrypoint before a cached response or a database call.
const fetchSite = worker.fetch.bind(worker);
worker.fetch = (req, env, ctx) => guardMysql(env, () => fetchSite(req, env, ctx), false);
export default worker;

export class Pages extends BasePages {
	fetch(req) {
		return guardMysql(this.env, () => super.fetch(req), false);
	}
}
