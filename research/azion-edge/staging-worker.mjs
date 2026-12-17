import { DurableObject } from 'cloudflare:workers';
import { boundedRequestBody } from '../../runtime/deno/request-body.mjs';
import { r2op } from '../../runtime/index/r2-ops.mjs';
import { serveUpload } from '../../runtime/upload-scope.mjs';
import { sendFixture } from '../wasi-edge/mail-worker.mjs';

const encoder = new TextEncoder();
const privateHeaders = { 'cache-control': 'private, no-store' };
const originPattern = /^https:\/\/[a-z0-9-]+\.azion\.run$/;
const cacheKey = /^theme_json\0[0-9a-f]{32}\0[^\0]{1,512}$/u;

const mediaPath = /^(?:uploads|staging)\/[A-Za-z0-9._ /-]*$/;
const mediaFields = new Map([
	['list', ['prefix']],
	['copy', ['from', 'to']],
	['get', ['key']],
	['head', ['key']],
	['put', ['key']],
	['delete', ['key']],
]);

function scopedMedia(op) {
	const fields = mediaFields.get(op?.op);
	return fields && fields.every(name => typeof op[name] === 'string' &&
		mediaPath.test(op[name]) && !op[name].split('/').includes('..'));
}

function stagingResponse(response) {
	const headers = new Headers(response.headers);
	const transport = headers.get('x-pagefeather-wp-cookies');
	headers.delete('x-pagefeather-wp-cookies');
	if (transport) {
		let values;
		try { values = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(transport), char => char.charCodeAt(0)))); }
		catch { return new Response(null, { status: 502, headers: privateHeaders }); }
		if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || /[\r\n]/.test(value))) {
			return new Response(null, { status: 502, headers: privateHeaders });
		}
		for (const value of values) headers.append('set-cookie', value);
	}
	return new Response(response.body, { status: response.status, headers });
}

function matches(received, expected) {
	if (!expected) return false;
	const a = encoder.encode(received ?? '');
	const b = encoder.encode(expected);
	return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}

export class StagingState extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec('CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL)');
		this.sql.exec('CREATE TABLE IF NOT EXISTS mail (digest TEXT PRIMARY KEY, accepted INTEGER NOT NULL)');
		this.sql.exec('CREATE TABLE IF NOT EXISTS delivery (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL, state TEXT NOT NULL, email_id TEXT)');
	}
	async fetch(request) {
		const operation = new URL(request.url).pathname;
		if (operation === '/__pf/session' && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
			return this.session();
		}
		if (request.method !== 'POST') return new Response(null, { status: 405, headers: privateHeaders });
		const body = await boundedRequestBody(request, new URL(request.url), 262144);
		if (body === null) return new Response(null, { status: 413, headers: privateHeaders });
		let data;
		try { data = JSON.parse(new TextDecoder().decode(body)); } catch { return new Response(null, { status: 400, headers: privateHeaders }); }
		if (!data || typeof data !== 'object') return new Response(null, { status: 400, headers: privateHeaders });
		const now = Math.floor(Date.now() / 1000);
		if (operation === '/__pf/cache') {
			const result = this.cache(data, now);
			return Response.json(result, { headers: privateHeaders });
		}
		if (operation === '/__pf/mail' && /^[a-f0-9]{64}$/.test(data.digest ?? '')) {
			this.sql.exec('DELETE FROM mail WHERE accepted < ?', now - 604800);
			const captured = this.sql.exec('SELECT 1 FROM mail WHERE digest=?', data.digest).toArray().length === 1;
			if (data.lookup === true) {
				const delivery = this.sql.exec('SELECT state,email_id FROM delivery WHERE id=1 AND digest=?', data.digest).toArray()[0];
				return Response.json({ captured, delivery }, { headers: privateHeaders });
			}
			if (data.deliver === true) {
				if (!captured || !this.env.PF_MAIL_API_KEY || !this.env.PF_MAIL_FROM || !this.env.PF_MAIL_TO) {
					return new Response(null, { status: 409, headers: privateHeaders });
				}
				const reservation = this.sql.exec("INSERT INTO delivery VALUES (1,?,'reserved',NULL) ON CONFLICT DO NOTHING RETURNING id", data.digest).toArray();
				if (!reservation.length) return new Response(null, { status: 409, headers: privateHeaders });
				const outcome = await sendFixture(this.env, 'The private Azion WordPress staging site ran a scheduled event and captured its test message.',
					'Pagefeather Azion staging email check');
				this.sql.exec('UPDATE delivery SET state=?,email_id=? WHERE id=1', outcome.state, outcome.emailId);
				return Response.json({ state: outcome.state, email_id: outcome.emailId }, { headers: privateHeaders });
			}
			this.sql.exec('INSERT INTO mail VALUES (?,?) ON CONFLICT DO NOTHING', data.digest, now);
			return Response.json({ captured: true }, { headers: privateHeaders });
		}
		return new Response(null, { status: 404, headers: privateHeaders });
	}
	session() {
		const [client, server] = Object.values(new WebSocketPair());
		server.accept();
		let authenticated = false;
		let active = false;
		let count = 0;
		let deadline = setTimeout(() => server.close(1008), 3000);
		server.addEventListener('close', () => clearTimeout(deadline));
		server.addEventListener('message', async ({ data }) => {
			if (typeof data !== 'string' || data.length > 262144 || active || ++count > 120) return server.close(1008);
			if (!authenticated) {
				if (!matches(data, this.env.PF_ORIGIN_TOKEN)) return server.close(1008);
				authenticated = true;
				clearTimeout(deadline);
				deadline = setTimeout(() => server.close(1008), 180000);
				server.send('ready');
				return;
			}
			active = true;
			try {
				const { kind, payload } = JSON.parse(data);
				if (kind === 'media' && this.env.MEDIA) {
					if (!scopedMedia(payload)) {
						server.send('{"ok":false}');
						return;
					}
					const control = { env: { MEDIA: this.env.MEDIA }, dbState: {}, stats: { r2: {} } };
					server.send(JSON.stringify(await r2op(payload, control)));
					return;
				}
				if (kind !== 'cache' && kind !== 'mail') return server.close(1008);
				// This socket is only for PHP capture. Operator mail delivery uses the authenticated HTTP route.
				if (kind === 'mail' && (payload.deliver || payload.lookup)) return server.close(1008);
				const reply = await this.fetch(new Request('https://internal.invalid/__pf/' + kind, {
					method: 'POST', body: JSON.stringify(payload),
				}));
				server.send(await reply.text());
			} catch {
				if (server.readyState < 2) server.close(1011);
			} finally {
				active = false;
			}
		});
		return new Response(null, { status: 101, webSocket: client });
	}
	cache(data, now) {
		if (data.op === 'get' && Array.isArray(data.k) && data.k.length <= 64) {
			return { v: data.k.map(key => typeof key === 'string' && cacheKey.test(key)
				? this.sql.exec('SELECT value FROM cache WHERE key=? AND expires>?', key, now).toArray()[0]?.value ?? null : null) };
		}
		if (data.op === 'set' && typeof data.k === 'string' && cacheKey.test(data.k) &&
			typeof data.v === 'string' && data.v.length <= 65536) {
			const ttl = Number.isSafeInteger(data.ttl) && data.ttl > 0 ? Math.min(data.ttl, 300) : 300;
			this.sql.exec('DELETE FROM cache WHERE expires<=?', now);
			this.sql.exec('INSERT INTO cache VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires=excluded.expires',
				data.k, data.v, now + ttl);
			this.sql.exec('DELETE FROM cache WHERE key IN (SELECT key FROM cache ORDER BY expires DESC, key LIMIT -1 OFFSET 128)');
			return { ok: true };
		}
		if (data.op === 'del' && Array.isArray(data.k) && data.k.length <= 64) {
			let n = 0;
			for (const key of data.k) {
				if (typeof key === 'string' && cacheKey.test(key)) {
					n += this.sql.exec('DELETE FROM cache WHERE key=? RETURNING key', key).toArray().length;
				}
			}
			return { n };
		}
		if (data.op === 'flush' || (data.op === 'flush_group' && data.g === 'theme_json\0')) {
			this.sql.exec('DELETE FROM cache');
			return { ok: true };
		}
		return { ok: false };
	}
}

function azionHeaders(env, source = {}) {
	const headers = new Headers(source);
	for (const name of ['host', 'x-stage-key', 'x-probe-token', 'forwarded', 'x-forwarded-host']) headers.delete(name);
	headers.set('x-probe-token', env.PF_ORIGIN_TOKEN);
	return headers;
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname.startsWith('/__pf/')) {
			if (url.pathname === '/__pf/session' && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
				return env.PF_STATE.getByName('site').fetch(request);
			}
			if (!matches(request.headers.get('x-probe-token'), env.PF_ORIGIN_TOKEN)) {
				return new Response(null, { status: 404, headers: privateHeaders });
			}
			return env.PF_STATE.getByName('site').fetch(request);
		}
		const explicit = matches(request.headers.get('x-stage-key'), env.PF_STAGE_KEY);
		const basic = matches(request.headers.get('authorization'),
			env.PF_STAGE_KEY ? 'Basic ' + btoa('staging:' + env.PF_STAGE_KEY) : '');
		if (!explicit && !basic) {
			return new Response('Staging authentication required', {
				status: 401, headers: { ...privateHeaders, 'www-authenticate': 'Basic realm="Pagefeather staging"' },
			});
		}
		if (env.MEDIA && ['GET', 'HEAD'].includes(request.method) && url.pathname.startsWith('/wp-content/uploads/')) {
			const media = await serveUpload(request, env, url);
			media.headers.set('cache-control', 'private, no-store');
			return media;
		}
		if (!originPattern.test(env.PF_ORIGIN) || !env.PF_ORIGIN_TOKEN) return new Response(null, { status: 503, headers: privateHeaders });
		const outgoing = azionHeaders(env, request.headers);
		if (!explicit) outgoing.delete('authorization');
		const target = new URL(env.PF_ORIGIN);
		target.pathname = url.pathname;
		target.search = url.search;
		return stagingResponse(await fetch(target, { method: request.method, headers: outgoing, body: request.body, redirect: 'manual' }));
	},
	async scheduled(_event, env) {
		if (!originPattern.test(env.PF_ORIGIN) || !env.PF_ORIGIN_TOKEN) throw new Error('Invalid staging origin');
		const reply = await fetch(env.PF_ORIGIN + '/_proof/cron', { method: 'POST', headers: azionHeaders(env), redirect: 'manual' });
		await reply.body?.cancel();
		if (!reply.ok) throw new Error('Staging cron returned HTTP ' + reply.status);
	},
};
