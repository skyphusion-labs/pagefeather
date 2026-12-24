// #3828. Separate throwaway Worker, one SQLite Durable Object per cohort.
// Keep every arrival. A duplicate is evidence, even if the store rolled back.
const headers = { 'cache-control': 'no-store' };
const reject = status => new Response(null, { status, headers });

function allowed(key, supplied) {
	if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) || supplied?.length !== 64) return false;
	let diff = 0;
	for (let i = 0; i < 64; i++) diff |= key.charCodeAt(i) ^ supplied.charCodeAt(i);
	return diff === 0;
}

export default {
	async fetch(request, env) {
		if (!allowed(env.WOO_KEY, request.headers.get('X-PF-Woo-Key'))) return reject(403);
		const url = new URL(request.url);
		const match = /^\/v1\/([0-9a-f]{16})(\/(payment|notification|job|kill|reserve-get|reserve-post)\/[1-9]\d{0,2}\/[1-9]\d{0,12})?$/.exec(url.pathname);
		if (!match || url.search || url.protocol !== 'https:') return reject(400);
		const [, run, path, kind] = match;
		if (request.method !== (!path || kind === 'reserve-get' ? 'GET' : 'POST')) return reject(400);
		// Do not forward the key or any user input besides the validated event.
		const object = env.LEDGER.get(env.LEDGER.idFromName(run));
		return object.fetch(new Request('https://ledger.invalid' + (path || '/'), { method: request.method }));
	}
};

export class WooLedger {
	constructor(state) {
		this.sql = state.storage.sql;
		this.sql.exec('CREATE TABLE IF NOT EXISTS events(kind TEXT, intent INTEGER, oid INTEGER)');
	}

	async fetch(request) {
		const path = new URL(request.url).pathname;
		if (path === '/') {
			const rows = Array.from(this.sql.exec('SELECT kind, intent, oid AS "order" FROM events ORDER BY rowid'));
			return Response.json(rows, { headers });
		}
		const [, kind, intent, order] = path.split('/');
		const firstKill = kind === 'kill' && !Array.from(this.sql.exec("SELECT 1 FROM events WHERE kind = 'kill' LIMIT 1")).length;
		this.sql.exec('INSERT INTO events VALUES (?, ?, ?)', kind, Number(intent), Number(order));
		return reject(firstKill ? 205 : 204);
	}
}
