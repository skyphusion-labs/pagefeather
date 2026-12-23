// #3748. Direct MySQL is opt-in. Never infer a route from a leftover binding.
import { AsyncLocalStorage } from 'node:async_hooks';
import { directEndpoint } from '../deploy/provision/mysql-endpoint.mjs';
import { CAP_ERRNOS, CONNECT_MS } from './connector.mjs';

const keys = ['MYSQL_DIRECT_HOST', 'MYSQL_DIRECT_DATABASE', 'MYSQL_DIRECT_USER', 'MYSQL_DIRECT_PASSWORD'];
const context = new AsyncLocalStorage();

export function mysqlTransport(env) {
	const mode = 'MYSQL_TRANSPORT' in env ? env.MYSQL_TRANSPORT : 'hyperdrive';
	if (mode === 'hyperdrive') return env.HYPERDRIVE && typeof env.HYPERDRIVE === 'object' && !keys.some(k => k in env) ? mode : null;
	if (mode !== 'direct' || 'HYPERDRIVE' in env) return null;
	if (!keys.every(k => typeof env[k] === 'string' && env[k].trim().length && !env[k].includes('\0'))) return null;
	return directEndpoint(env.MYSQL_DIRECT_HOST) ? mode : null;
}

function refusal(capped) {
	const headers = { 'cache-control': 'no-store' };
	if (capped) headers['retry-after'] = '5';
	return new Response('Database unavailable', { status: 503, headers });
}

// A request may handle a database failure inside PHP or a cache lookup. Never let
// that turn a refused login into a cacheable page. Isolates serve concurrent requests.
export async function guardMysql(env, serve, lean = true) {
	const mode = mysqlTransport(env);
	if (!mode || (mode === 'direct' && !lean)) return refusal(false);
	if (mode === 'hyperdrive') return serve();
	const state = {};
	return context.run(state, async () => {
		let response;
		try { response = await serve(); }
		catch (e) { if (!state.error) throw e; }
		return state.error ? refusal(state.error.capFull) : response;
	});
}

export function directFailure(e) {
	const errno = Number.isInteger(e?.errno) && e.errno >= 0 && e.errno <= 65535 ? e.errno : 0;
	const error = Object.assign(new Error('MYSQL_DIRECT_UNAVAILABLE'), { errno, capFull: CAP_ERRNOS.has(errno), noRetry: true });
	const state = context.getStore();
	if (state && !state.error) state.error = error;
	return error;
}

export async function connectDirect(env, LeanMysql, connect) {
	if (mysqlTransport(env) !== 'direct') throw directFailure();
	if (context.getStore()?.error) throw context.getStore().error;
	let client, timer, tcp;
	try {
		tcp = connect(directEndpoint(env.MYSQL_DIRECT_HOST), { secureTransport: 'starttls' });
		client = new LeanMysql(tcp);
		client.direct = true;
		const handshake = client.handshake(env.MYSQL_DIRECT_USER, env.MYSQL_DIRECT_PASSWORD, env.MYSQL_DIRECT_DATABASE, async () => {
			if (client.closed) throw directFailure();
			client.reader.releaseLock();
			client.writer.releaseLock();
			const tls = tcp.startTls();
			client.socket = tls;
			if (!tls.opened || typeof tls.opened.then !== 'function') throw directFailure();
			await tls.opened;
			if (client.closed) throw directFailure();
			client.inbuf = new Uint8Array(0);
			client.reader = tls.readable.getReader();
			client.writer = tls.writable.getWriter();
			client.verified = true;
		});
		// Close even a socket that never answers. The outer connector alone
		// cannot destroy a client it has not yet received.
		await Promise.race([handshake, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error('MYSQL_DIRECT_TIMEOUT')), CONNECT_MS - 100);
		})]);
		if (!client.verified) throw directFailure();
		return client;
	} catch (e) {
		if (client) client.destroy();
		else if (tcp) { try { tcp.close().catch(() => {}); } catch {} }
		throw directFailure(e);
	} finally { clearTimeout(timer); }
}
