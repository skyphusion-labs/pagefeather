async function statement(sql, query, params = []) {
	const result = JSON.parse(await sql.message(JSON.stringify({ sql: query, params })));
	if (result.ok !== true || !Number.isSafeInteger(result.changes)) throw new Error('Cron claim statement failed');
	return result.changes;
}

// A lost response does not prove PHP stopped. Keep an interrupted claim for
// operator reconciliation until we can verify a safe automatic recovery bound.
export async function runWithCronClaim(sql, owner, run) {
	let acquired;
	try {
		await statement(sql, 'CREATE TABLE IF NOT EXISTS _pagefeather_cron_claim (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, started_at INTEGER NOT NULL)');
		acquired = await statement(sql, 'INSERT INTO _pagefeather_cron_claim (id, owner, started_at) VALUES (1, ?, ?) ON CONFLICT (id) DO NOTHING', [owner, Date.now()]);
	} finally {
		await sql.endRequest();
	}
	if (acquired === 0) return { ran: false };
	if (acquired !== 1) throw new Error('Invalid cron claim result');
	const result = await run();
	try {
		if (await statement(sql, 'DELETE FROM _pagefeather_cron_claim WHERE id = 1 AND owner = ?', [owner]) !== 1) {
			throw new Error('Cron claim ownership changed');
		}
	} finally {
		await sql.endRequest();
	}
	return { ran: true, result };
}
