import { boundedQuery } from '../../runtime/connector.mjs';
import { LeanMysql } from '../../runtime/mysql-lean.js';
import { b64encode } from '../../runtime/index/base64.mjs';
import { parseMessage } from '../../runtime/runtime-guards.mjs';

const decoder = new TextDecoder();
const CONNECT_MS = 6000;
const QUERY_MS = 30000;

export function mysqlConfig(env) {
	const host = env.get('BUNNY_MYSQL_HOST');
	const port = Number(env.get('BUNNY_MYSQL_PORT') ?? 3306);
	const user = env.get('BUNNY_MYSQL_USER');
	let password = env.get('BUNNY_MYSQL_PASSWORD');
	const encodedPassword = env.get('BUNNY_MYSQL_PASSWORD_B64');
	if (encodedPassword !== undefined) {
		if (password !== undefined) throw new Error('Use one Bunny MySQL password setting');
		try {
			password = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
				.decode(Uint8Array.from(atob(encodedPassword), (byte) => byte.charCodeAt(0)));
		} catch {
			throw new Error('Invalid encoded Bunny MySQL password');
		}
	}
	const database = env.get('BUNNY_MYSQL_DATABASE');
	if (!host || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host) || !Number.isInteger(port) ||
		port < 1 || port > 65535 || !user || !password || password.includes('\x00') || !database || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(database)) {
		throw new Error('Invalid Bunny MySQL configuration');
	}
	const encoded = [1, 2, 3, 4].map((part) => env.get('BUNNY_MYSQL_CA_' + part) ?? '').join('');
	const caCerts = encoded && atob(encoded).match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
	if (encoded && !caCerts?.length) throw new Error('Invalid Bunny MySQL certificate bundle');
	return { host, port, user, password, database, caCerts: caCerts || undefined };
}

export async function openMysql(settings, deno = Deno, connectMs = CONNECT_MS) {
	const { host, port, user, password, database, caCerts } = settings;
	let socket;
	let expired = false;
	let timer;
	let phase = 'tcp';
	const close = () => {
		try { socket?.close(); } catch { /* Already closed or upgraded. */ }
	};

	async function connect() {
		socket = await deno.connect({ hostname: host, port });
		if (expired) throw new Error('MySQL TCP connection exceeded its deadline');
		phase = 'greeting';
		const transport = {
			readable: { getReader: () => ({
				async read() {
					const bytes = new Uint8Array(8192);
					const length = await socket.read(bytes);
					return length === null ? { done: true } : { done: false, value: bytes.subarray(0, length) };
				},
			}) },
			writable: { getWriter: () => ({
				async write(bytes) {
					let offset = 0;
					while (offset < bytes.length) {
						const written = await socket.write(bytes.subarray(offset));
						if (written === 0) throw new Error('mysql: socket stopped accepting data');
						offset += written;
					}
				},
			}) },
			close,
		};
		const client = new LeanMysql(transport);
		await client.handshake(user, password, database, async () => {
			phase = 'tls';
			socket = await deno.startTls(socket, { hostname: host, caCerts });
			if (expired) throw new Error('MySQL TLS upgrade exceeded its deadline');
			await socket.handshake();
			phase = 'authentication';
		});
		phase = 'session';
		await client.query("SET SESSION sql_mode = 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
		return client;
	}

	const deadline = new Promise((_, reject) => {
		timer = setTimeout(() => {
			expired = true;
			close();
			reject(new Error('MySQL connection exceeded its deadline'));
		}, connectMs);
	});
	try {
		return await Promise.race([connect().catch((error) => { close(); throw error; }), deadline]);
	} catch (error) {
		throw Object.assign(error, { mysqlPhase: phase });
	} finally {
		clearTimeout(timer);
	}
}

function queryReply(result) {
	if (result.kind === 'ok') return { ok: true, affected: result.affectedRows, insert_id: result.insertId };
	const binary = result.columns.map((column) => column.characterSet === 63);
	return {
		ok: true,
		columns: result.columns.map((column) => column.name),
		rows: result.rows.map((row) => row.map((value, index) =>
			value === null ? null : binary[index] ? { $b: b64encode(value) } : decoder.decode(value))),
	};
}

export function createMysqlSession(settings, dial = openMysql) {
	let connection;
	let failed;
	let dialFailure;
	let calls = 0;
	return {
		beginRequest() {
			calls = 0;
			failed = null;
			dialFailure = null;
		},
		connectionFailure() {
			return dialFailure;
		},
		async message(raw, fallback) {
			const parsed = parseMessage(raw);
			if (!parsed.ok) return JSON.stringify(parsed);
			const message = parsed.m;
			if (typeof message.mysql !== 'string' || message.mysql_b64 !== undefined) return fallback(raw);
			if (failed) return failed;
			try {
				connection ??= await dial(settings);
				calls++;
				return JSON.stringify(queryReply(await boundedQuery(connection.query(message.mysql), QUERY_MS)));
			} catch (error) {
				const failure = JSON.stringify({ ok: false, error: String(error.message), errno: error.errno });
				// A failed dial can look like missing tables to WordPress during boot.
				if (!connection) dialFailure = {
					errno: Number.isInteger(error.errno) ? error.errno : null,
					...(error.mysqlPhase ? { phase: error.mysqlPhase } : {}),
				};
				// Server statement errors can be handled by WordPress. A transport loss ends this run's session.
				if (dialFailure || !error.errno || error.timedOut || error.errno === 2013 || error.errno === 2006) {
					connection?.destroy();
					connection = undefined;
					failed = failure;
				}
				return failure;
			}
		},
		async endRequest() {
			connection?.destroy();
			connection = undefined;
			return calls;
		},
	};
}
