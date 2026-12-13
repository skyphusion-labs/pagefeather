import { b64decode } from '../../runtime/index/pure.mjs';

const utf8 = new TextDecoder();

function mysqlLiteral(value) {
	if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
	if (typeof value !== 'string') throw new Error('Invalid job SQL parameter');
	const hex = new Uint8Array(new TextEncoder().encode(value)).toHex();
	return `CONVERT(X'${hex}' USING utf8mb4)`;
}

export async function jobQuery(sql, backend, query, params = []) {
	let payload = { sql: query, params };
	if (backend === 'mysql') {
		const parts = query.split('?');
		if (parts.length !== params.length + 1) throw new Error('Wrong job SQL parameter count');
		payload = { mysql: parts.reduce((text, part, index) => text + (index ? mysqlLiteral(params[index - 1]) : '') + part, '') };
	}
	const result = JSON.parse(await sql.message(JSON.stringify(payload)));
	if (result.ok !== true) throw new Error('Background job SQL statement failed');
	const rows = result.rows ?? [];
	// MySQL tags numeric columns as binary in the wire response. Job queries
	// only use textual and numeric columns, so decode them here.
	return { rows: backend === 'mysql' ? rows.map((row) => row.map((cell) =>
		typeof cell?.$b === 'string' ? utf8.decode(b64decode(cell.$b)) : cell)) : rows,
		changes: result.changes ?? result.affected };
}

// A lost response does not prove PHP stopped. Keep an interrupted claim for
// operator reconciliation until we can verify a safe automatic recovery bound.
export async function runWithCronClaim(sql, owner, run, backend = 'sqlite') {
	const query = (statement, params) => jobQuery(sql, backend, statement, params);
	const mysql = backend === 'mysql';
	let acquired;
	try {
		await query('CREATE TABLE IF NOT EXISTS _pagefeather_cron_claim (id INTEGER PRIMARY KEY, owner VARCHAR(64) NOT NULL, started_at BIGINT NOT NULL)');
		const insert = await query('INSERT INTO _pagefeather_cron_claim (id, owner, started_at) VALUES (1, ?, ?) '
			+ (mysql ? 'ON DUPLICATE KEY UPDATE id = id' : 'ON CONFLICT (id) DO NOTHING'), [owner, Date.now()]);
		acquired = mysql ? +( (await query('SELECT owner FROM _pagefeather_cron_claim WHERE id = 1')).rows[0]?.[0] === owner ) : insert.changes;
	} finally {
		await sql.endRequest();
	}
	if (acquired === 0) return { ran: false };
	if (acquired !== 1) throw new Error('Invalid cron claim result');
	const result = await run();
	try {
		if ((await query('DELETE FROM _pagefeather_cron_claim WHERE id = 1 AND owner = ?', [owner])).changes !== 1) {
			throw new Error('Cron claim ownership changed');
		}
	} finally {
		await sql.endRequest();
	}
	return { ran: true, result };
}
