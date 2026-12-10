// pq1210 (#2099): the probe Worker's entry. The same lean MySQL client the product uses (runtime/mysql-lean.js), so the
// floor is like for like. All logic is in probe.mjs.
import { LeanMysql } from '../../runtime/mysql-lean.js';
import { createProbe } from './probe.mjs';

const probe = createProbe({
	connect: (env) => LeanMysql.connect({
		host: env.HYPERDRIVE.host,
		user: env.HYPERDRIVE.user,
		password: env.HYPERDRIVE.password,
		database: env.HYPERDRIVE.database,
		port: env.HYPERDRIVE.port,
	}),
});

export default {
	fetch: (req, env) => probe.handle(req, env),
};
