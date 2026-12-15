// bq1211 (#2202): the probe Worker's entry. The same lean MySQL client the product uses (runtime/mysql-lean.js), so the
// floor is like for like. All logic is in probe.mjs.
import { connect } from 'cloudflare:sockets';
import { LeanMysql } from '../../runtime/mysql-lean.js';
import { createProbe } from './probe.mjs';

const hex = () => {
	const b = new Uint8Array(4);
	crypto.getRandomValues(b); // inside a request, never in the global scope
	return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
};

const probe = createProbe({
	connect: (env) => LeanMysql.connect({
		host: env.HYPERDRIVE.host,
		user: env.HYPERDRIVE.user,
		password: env.HYPERDRIVE.password,
		database: env.HYPERDRIVE.database,
		port: env.HYPERDRIVE.port,
	}, connect),
	randomId: hex,
});

export default {
	fetch: (req, env) => probe.handle(req, env),
};
