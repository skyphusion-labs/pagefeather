// A local test runner connects outward and opens one loopback MySQL session at a time.
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import mysql from '../../runtime/node_modules/mysql2/promise.js';

const [configFile] = process.argv.slice(2);
const settings = JSON.parse(await readFile(configFile, 'utf8'));
if (!/^pfazion[a-f0-9]{10}$/.test(settings.database) || !settings.socketPath ||
	!/^[a-f0-9]{64}$/.test(settings.relayToken) || !/^wss:\/\/[a-z0-9.-]+\.workers\.dev\/runner$/.test(settings.runnerUrl)) {
	throw new Error('Expected scoped disposable MySQL runner settings');
}
let stop = false;
let active;
process.on('SIGINT', () => { stop = true; active?.close(); });
process.on('SIGTERM', () => { stop = true; active?.close(); });

while (!stop) {
	const socket = new WebSocket(settings.runnerUrl);
	active = socket;
	let connection;
	let busy = false;
	let queries = 0;
	socket.addEventListener('open', () => socket.send(settings.relayToken), { once: true });
	const done = new Promise((resolve) => socket.addEventListener('close', resolve, { once: true }));
	socket.addEventListener('message', async ({ data }) => {
		if (busy || typeof data !== 'string' || data.length > 262144) return socket.close();
		busy = true;
		try {
			if (!connection) {
				if (data !== 'open') return socket.close();
				connection = await mysql.createConnection({
					socketPath: settings.socketPath, user: settings.user, password: settings.password,
					database: settings.database, multipleStatements: false,
				});
				if (socket.readyState !== 1) return connection.destroy();
				socket.send('ready');
				return;
			}

			if (++queries > 1200) return socket.close();
			const [rows, fields] = await connection.query({
				sql: data, rowsAsArray: true, typeCast: false, timeout: 12000,
			});
			const result = !Array.isArray(rows)
				? { ok: true, affected: rows.affectedRows, insert_id: rows.insertId }
				: { ok: true, columns: fields.map((field) => field.name),
					rows: rows.map((row) => row.map((value, i) => value === null ? null :
						fields[i].characterSet === 63 ? { $b: Buffer.from(value).toString('base64') } :
							Buffer.from(value).toString('utf8'))) };
			const json = JSON.stringify(result);
			if (json.length > 2097152) return socket.close();
			socket.send(json);
		} catch (error) {
			if (!Number.isInteger(error.errno) || error.fatal || socket.readyState !== 1) return socket.close();
			socket.send(JSON.stringify({ ok: false, error: 'MySQL query failed', errno: error.errno }));
		} finally {
			busy = false;
		}
	});
	await done;
	connection?.destroy();
	if (!stop) await sleep(400);
}
