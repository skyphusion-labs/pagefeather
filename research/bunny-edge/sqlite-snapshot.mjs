import { quoteId } from '../../runtime/index/pure.mjs';

const maxBytes = 6 * 1024 * 1024;
const rowsPerTable = 500;
const bytesPerTable = 200000;

function dumpRows(name, columns) {
	const values = columns.map((column) => {
		const id = quoteId(column);
		return `CASE WHEN typeof(${id}) = 'text' THEN 'CAST(X''' || hex(${id}) || ''' AS TEXT)' ELSE quote(${id}) END`;
	});
	const prefix = `INSERT INTO ${quoteId(name)} (${columns.map(quoteId).join(',')}) VALUES (`;
	const sqlString = (value) => "'" + value.replaceAll("'", "''") + "'";
	return `WITH lines AS (SELECT ${sqlString(prefix)} || ${values.join(" || ',' || ")} || ');' AS line `
		+ `FROM ${quoteId(name)} LIMIT ${rowsPerTable + 1}) `
		+ `SELECT CASE WHEN sum(length(CAST(line AS BLOB))) OVER () <= ${bytesPerTable} THEN line ELSE NULL END FROM lines`;
}

export async function uploadSqliteSnapshot(sql, storage, date = new Date()) {
	const encode = new TextEncoder();
	const chunks = [];
	let size = 0;
	function append(line) {
		const chunk = encode.encode(line + '\n');
		size += chunk.length;
		if (size > maxBytes) throw new Error('SQLite snapshot exceeds the export limit');
		chunks.push(chunk);
	}
	try {
		const [, schema, columnInfo, sequence] = await sql.batchStatements([
			'BEGIN',
			"SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND substr(name, 1, 7) <> 'sqlite_' ORDER BY type, name",
			"SELECT s.name, p.name FROM sqlite_schema s JOIN pragma_table_xinfo(s.name) p WHERE s.type = 'table' AND p.hidden = 0 ORDER BY s.name, p.cid",
			"SELECT COUNT(*) FROM sqlite_schema WHERE name = 'sqlite_sequence'",
		]);
		const tables = schema.rows.filter(([type]) => type === 'table');
		if (!tables.length || tables.length > 40 || tables.some(([, , ddl]) => /^CREATE VIRTUAL TABLE/i.test(ddl))) {
			throw new Error('SQLite snapshot requires at most 40 ordinary tables');
		}
		append('PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;');
		for (const [, , ddl] of tables) append(ddl + ';');
		const names = tables.map(([, name]) => name).filter((name) => name !== '_pagefeather_cron_claim');
		if (Number(sequence.rows[0][0])) names.push('sqlite_sequence');
		for (let index = 0; index < names.length; index += 3) {
			const group = names.slice(index, index + 3).map((name) => {
				const columns = columnInfo.rows.filter(([table]) => table === name).map(([, column]) => column);
				if (!columns.length) throw new Error('SQLite snapshot could not read table columns');
				return dumpRows(name, columns);
			});
			const results = await sql.batchStatements(group);
			for (const [offset, result] of results.entries()) {
				if (names[index + offset] === 'sqlite_sequence') append('DELETE FROM sqlite_sequence;');
				if (result.rows.length > rowsPerTable || result.rows.some(([line]) => typeof line !== 'string')) {
					throw new Error('SQLite snapshot table exceeds the export limit');
				}
				for (const [line] of result.rows) append(line);
			}
		}
		for (const [type, , ddl] of schema.rows) if (type !== 'table') append(ddl + ';');
		append('COMMIT;');
		await sql.batchStatements(['ROLLBACK']);
	} finally {
		await sql.endRequest();
	}
	const source = new Blob(chunks).stream().pipeThrough(new CompressionStream('gzip'));
	const bytes = new Uint8Array(await new Response(source).arrayBuffer());
	const key = `_snapshots/${date.toISOString().slice(0,10)}-${crypto.randomUUID()}.sql.gz`;
	await storage.put(key, bytes, { httpMetadata: { contentType: 'application/gzip' } });
	const saved = await storage.get(key);
	if (!saved || saved.size !== bytes.length) throw new Error('SQLite snapshot size readback differs');
	const digest = async (data) => new Uint8Array(await crypto.subtle.digest('SHA-256', data)).toHex();
	if (await digest(await saved.arrayBuffer()) !== await digest(bytes)) throw new Error('SQLite snapshot checksum readback differs');
	return { key, bytes: bytes.length };
}
