import { DurableObject } from 'cloudflare:workers';

const encoder = new TextEncoder();
const headers = { 'cache-control': 'private, no-store' };

export class Snapshot extends DurableObject {
	async fetch(request) {
		const sql = this.ctx.storage.sql;
		if (request.method === 'DELETE') {
			await this.ctx.storage.deleteAll();
			return new Response(null, { status: 204, headers });
		}
		sql.exec('CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, bytes BLOB NOT NULL)');
		if (request.method === 'GET') {
			const [row] = sql.exec('SELECT revision, bytes FROM snapshot WHERE id=1').toArray();
			if (!row) return new Response(null, { status: 404, headers });
			return new Response(row.bytes, { headers: { ...headers, etag: String(row.revision) } });
		}
		const match = request.headers.get('if-match') ?? '';
		if (request.method !== 'PUT' || !/^\d{1,9}$/.test(match)) return new Response(null, { status: 400, headers });
		const size = Number(request.headers.get('content-length'));
		if (!Number.isInteger(size) || size < 1 || size > 1900000) return new Response(null, { status: 413, headers });
		const bytes = await request.arrayBuffer();
		if (bytes.byteLength !== size) return new Response(null, { status: 400, headers });
		const [row] = Number(match) === 0
			? sql.exec('INSERT INTO snapshot VALUES (1,1,?) ON CONFLICT DO NOTHING RETURNING revision', bytes).toArray()
			: sql.exec('UPDATE snapshot SET bytes=?, revision=revision+1 WHERE id=1 AND revision=? RETURNING revision',
				bytes, Number(match)).toArray();
		return new Response(null, { status: row ? 204 : 412, headers });
	}
}

export default {
	fetch(request, env) {
		const match = /^\/snapshot\/([a-f0-9]{24})$/.exec(new URL(request.url).pathname);
		const received = encoder.encode(request.headers.get('x-probe-token') ?? '');
		const expected = encoder.encode(env.PF_SQLITE_RELAY_TOKEN ?? '');
		if (!match || !expected.length || received.length !== expected.length ||
			!crypto.subtle.timingSafeEqual(received, expected)) return new Response(null, { status: 404, headers });
		return env.FIXTURE.getByName(match[1]).fetch(request);
	},
};
