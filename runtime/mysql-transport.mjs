// #3748. Direct MySQL is opt-in. Never infer a route from a leftover binding.
import { AsyncLocalStorage } from 'node:async_hooks';
import { directEndpoint } from '../deploy/provision/mysql-endpoint.mjs';
import { CAP_ERRNOS, CONNECT_MS, QueryTimeout } from './connector.mjs';
import { statementFailureResponse } from './write-loss.mjs';

const keys = ['MYSQL_DIRECT_HOST', 'MYSQL_DIRECT_DATABASE', 'MYSQL_DIRECT_USER', 'MYSQL_DIRECT_PASSWORD'];
const context = new AsyncLocalStorage();

export function mysqlTransport(env) {
	const mode = 'MYSQL_TRANSPORT' in env ? env.MYSQL_TRANSPORT : 'hyperdrive';
	if (mode === 'hyperdrive') return env.HYPERDRIVE && typeof env.HYPERDRIVE === 'object' && !keys.some(k => k in env) ? mode : null;
	if (mode !== 'direct' || 'HYPERDRIVE' in env) return null;
	if (!keys.every(k => typeof env[k] === 'string' && env[k].trim().length && !env[k].includes('\0'))) return null;
	return directEndpoint(env.MYSQL_DIRECT_HOST) ? mode : null;
}

// #4877: a write was sent and no answer came, so MySQL may have applied it.
export function noteUnknownWrite() {
	const state = context.getStore();
	if (state) state.unknownWrite = true;
}

function refusal(capped, unknownWrite) {
	if (unknownWrite) {
		const answer = statementFailureResponse(1, false, true);
		return new Response(answer.body, { status: answer.status, headers: answer.headers });
	}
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
		return state.error ? refusal(state.error.capFull, state.unknownWrite) : response;
	});
}

// #4322, C12/C18. Only our own phase constants cross the boundary. The
// TLS step cannot distinguish a certificate refusal from another failure
// during upgrade. An ordinary connection refusal is not proof of a firewall.
const unavailable = 'db_tcp_refused_or_timeout';
const probeCodes = new Map([
	['name_not_found', 'db_name_not_found'],
	['tcp_refused', unavailable],
	['greeting_invalid', unavailable],
	['greeting_refused', unavailable],
	['no_tls_offered', 'db_no_tls_offered'],
	['tls_refused', 'db_tls_refused'],
	['plugin_refused', 'db_auth_refused'],
	['auth_refused', 'db_auth_refused'],
	['connect_timeout', unavailable],
	['query_timeout', unavailable],
	['query_failed', unavailable],
	['config_invalid', unavailable],
]);
// #4364. Neither a plaintext greeting nor a reason alone proves that
// a server with proved TLS answered a login. No Azure firewall code is proven.
const loginRefusals = new WeakSet();
const failures = new WeakSet();
export function directProbeCode(e) {
	if (!failures.has(e)) return unavailable;
	if ((e.reason === 'plugin_refused' || e.reason === 'auth_refused') && !loginRefusals.has(e)) return unavailable;
	return probeCodes.get(e.reason) ?? unavailable;
}

export function directFailure(e, reason = 'config_invalid') {
	if (failures.has(e)) return e;
	if (!probeCodes.has(reason)) reason = 'tcp_refused';
	if (e instanceof QueryTimeout) reason = 'query_timeout';
	const errno = Number.isInteger(e?.errno) && e.errno >= 0 && e.errno <= 65535 ? e.errno : 0;
	const error = Object.freeze(Object.assign(new Error('MYSQL_DIRECT_UNAVAILABLE'), { reason, errno, capFull: CAP_ERRNOS.has(errno), noRetry: true }));
	failures.add(error);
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
		client.directPhase = 'tcp_refused';
		const handshake = client.handshake(env.MYSQL_DIRECT_USER, env.MYSQL_DIRECT_PASSWORD, env.MYSQL_DIRECT_DATABASE, async () => {
			if (client.closed) throw directFailure(null, 'tls_refused');
			client.reader.releaseLock();
			client.writer.releaseLock();
			const tls = tcp.startTls();
			client.socket = tls;
			if (!tls.opened || typeof tls.opened.then !== 'function') throw directFailure(null, 'tls_refused');
			await tls.opened;
			if (client.closed) throw directFailure(null, 'tls_refused');
			client.inbuf = new Uint8Array(0);
			client.reader = tls.readable.getReader();
			client.writer = tls.writable.getWriter();
			// #4687. TLS is started here, not proved. `opened` resolves before the platform checks the
			// certificate, and a refused one gives no error: writes resolve, then the read ends. So the
			// phase stays tls_refused until readPacket reads the first bytes through this socket. The login
			// is therefore given to the TLS stream before the certificate is proved, and it is the platform
			// that keeps it off the wire (measured: no login bytes at the endpoint for a wrong name, an
			// untrusted chain or an expired certificate). MySQL sends nothing first after TLS, so there is
			// no proof to wait for.
			client.tlsStarted = true;
		});
		// Close even a socket that never answers. The outer connector alone
		// cannot destroy a client it has not yet received.
		// A resolver error may reach opened while the packet read still waits.
		await Promise.race([Promise.all([tcp.opened, handshake]), new Promise((_, reject) => {
			timer = setTimeout(() => reject(directFailure(null, 'connect_timeout')), CONNECT_MS - 100);
		})]);
		if (!client.tlsProved) throw directFailure(null, 'tls_refused');
		return client;
	} catch (e) {
		if (client) client.destroy();
		else if (tcp) { try { tcp.close().catch(() => {}); } catch {} }
		const phase = client?.directPhase ?? 'tcp_refused';
		// #4689. Measured on Workers, 25 December 2026: a name with no address gives a plain Error
		// with no code, so the probe returns the generic code. The message does not name DNS and is not
		// read. The branch stays for a platform that gives ENOTFOUND.
		const dns = phase === 'tcp_refused' && !client?.tlsStarted && e?.code === 'ENOTFOUND';
		const failure = directFailure(e, dns ? 'name_not_found' : phase);
		if (client?.tlsProved && client.loginSent) loginRefusals.add(failure);
		throw failure;
	} finally { clearTimeout(timer); }
}
