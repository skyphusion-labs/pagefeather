import { connect } from 'cloudflare:sockets';
import { LeanMysql } from '../../runtime/mysql-lean.js';
import { boundedQuery } from '../../runtime/connector.mjs';
import { b64encode } from '../../runtime/index/pure.mjs';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function reply(result) {
	if (result.kind === 'ok') return { ok: true, affected: result.affectedRows, insert_id: result.insertId };
	return {
		ok: true,
		columns: result.columns.map((column) => column.name),
		rows: result.rows.map((row) => row.map((value, index) => {
			if (value === null) return null;
			return result.columns[index].characterSet === 63 ? { $b: b64encode(value) } : decoder.decode(value);
		})),
	};
}

export default {
	async fetch(request, env) {
		if (new URL(request.url).pathname !== '/mysql' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
			return new Response(null, { status: 404 });
		}
		const [client, server] = Object.values(new WebSocketPair());
		server.accept();
		let connection;
		let authenticated = false;
		let closed = false;
		let busy = false;
		let queries = 0;
		const deadline = setTimeout(() => close(1008), 180000);
		function close(code) {
			if (closed) return;
			closed = true;
			clearTimeout(deadline);
			connection?.destroy();
			if (server.readyState < 2) server.close(code);
		}
		server.addEventListener('close', () => close(1000));
		server.addEventListener('error', () => close(1011));
		server.addEventListener('message', async ({ data }) => {
			if (closed || busy || typeof data !== 'string' || data.length > 262144) return close(1008);
			busy = true;
			try {
				if (!authenticated) {
					const given = encoder.encode(data);
					const expected = encoder.encode(env.PF_MYSQL_RELAY_TOKEN ?? '');
					if (!expected.length || given.length !== expected.length ||
						!crypto.subtle.timingSafeEqual(given, expected)) return close(1008);
					connection = await LeanMysql.connect(env.MYSQL, connect);
					if (closed) return connection.destroy();
					authenticated = true;
					server.send('ready');
				} else {
					if (++queries > 1200) return close(1008);
					try {
						const result = JSON.stringify(reply(await boundedQuery(connection.query(data), 12000)));
						if (result.length > 2097152) return close(1009);
						server.send(result);
					} catch (error) {
						if (!Number.isInteger(error.errno)) return close(1011);
						server.send(JSON.stringify({ ok: false, error: 'MySQL statement error', errno: error.errno }));
					}
				}
			} catch {
				close(1011);
			} finally {
				busy = false;
			}
		});
		return new Response(null, { status: 101, webSocket: client });
	},
};
