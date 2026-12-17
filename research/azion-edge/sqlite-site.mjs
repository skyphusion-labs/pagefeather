import { loadPHPRuntime, PHP, PHPRequestHandler, setPhpIniEntries, __private__dont__use } from '@php-wasm/universal';
import { mountLazyZip, createLfs } from '../../runtime/index/lazy-fs.mjs';
import { newStats } from '../../runtime/index/pure.mjs';
import { refuseSocketsDecorator } from '../../runtime/runtime-guards.mjs';
import { installPhpSelf } from '../../runtime/php-self.mjs';
import { boundedRequestBody } from '../../runtime/deno/request-body.mjs';
import { phpSourcePath, strictIsFile } from '../../runtime/php-source-guard.mjs';
import { authorized, headers } from './probe.mjs';
import { init } from 'pagefeather-probe-loader';
import { config } from 'pagefeather-probe-config';
import { openMysql } from './mysql-session.mjs';

const root = '/wordpress';
const sqlitePath = '/tmp/azion-wordpress.sqlite';
const fixture = {
	mysqlDatabase: 'PROBE_MYSQL_DATABASE',
	mysqlRelay: 'PROBE_MYSQL_RELAY',
	sqlDatabase: 'PROBE_SQL_DATABASE',
	sqlRelay: 'PROBE_SQL_RELAY',
	woo: 'PROBE_WOO_MODE',
};
const sqlEndpoint = 'https://api.azion.com/v6/workspace/sql/databases/';

function hex(bytes) {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function unhex(value) {
	if (typeof value !== 'string' || !/^(?:[0-9A-Fa-f]{2})*$/.test(value)) throw new Error('Invalid stored snapshot');
	return Uint8Array.from(value.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

async function digest(bytes) {
	return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

function json(data, status = 200) {
	return Response.json(data, { status, headers });
}

async function transform(bytes, stream) {
	return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

async function database(env, statement) {
	const token = env.PF_SQL_TOKEN ?? globalThis.Azion?.env?.get('PF_SQL_TOKEN') ?? globalThis.process?.env?.PF_SQL_TOKEN;
	const id = /^\d+$/.test(fixture.sqlDatabase) ? fixture.sqlDatabase : env.PF_SQL_ID;
	if (!token) throw new Error('Missing SQLite secret');
	if (!/^\d+$/.test(id ?? '')) throw new Error('Missing SQLite database id');
	const response = await fetch(sqlEndpoint + id + '/query', {
		method: 'POST',
		body: JSON.stringify({ statements: [statement] }),
		headers: { authorization: 'Token ' + token, 'content-type': 'application/json' },
		redirect: 'error',
		signal: AbortSignal.timeout(10000),
	});
	if (!response.ok) throw new Error('SQLite HTTP ' + response.status);
	const row = (await response.json()).data?.[0];
	if (!row?.results || row.error) throw new Error('SQLite statement failed');
	return row.results.rows;
}

async function pinnedWasm() {
	const response = await fetch(config.wasmUrl, { signal: AbortSignal.timeout(12000) });
	if (!response.ok) throw new Error('Wasm unavailable');
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (await digest(bytes) !== config.wasmHash) throw new Error('Wrong Wasm digest');
	return WebAssembly.compile(bytes);
}

async function pinnedSite() {
	if (!config.siteUrl) return Uint8Array.from(atob(config.siteBase64), (c) => c.charCodeAt(0));
	const response = await fetch(config.siteUrl, { redirect: 'error', signal: AbortSignal.timeout(12000) });
	if (!response.ok) throw new Error('Site archive unavailable');
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (await digest(bytes) !== config.siteHash) throw new Error('Wrong site archive digest');
	return bytes;
}

async function boot(module, site, origin, siteSecret, snapshot, woo, mysqlDatabase) {
	const id = await loadPHPRuntime({ init: (_host, settings) => init('WEB', settings) }, {
		ENV: { USE_ZEND_ALLOC: '0' },
		websocket: { decorator: refuseSocketsDecorator() },
		instantiateWasm(imports, receive) {
			const instance = new WebAssembly.Instance(module, imports);
			receive(instance, module);
			return instance.exports;
		},
	});
	const php = new PHP(id);
	try {
		installPhpSelf(php);
		await setPhpIniEntries(php, { display_errors: "0" });
		const fs = php[__private__dont__use].FS;
		const lfs = createLfs(() => ({}));
		const stats = newStats();
		mountLazyZip(fs, '/', site, lfs, stats);
		if (woo) {
			php.isDir(root + '/wp-content/plugins/sqlite-database-integration');
			const response = await fetch(config.wooUrl, { signal: AbortSignal.timeout(12000) });
			if (!response.ok) throw new Error('WooCommerce archive unavailable');
			const plugin = new Uint8Array(await response.arrayBuffer());
			if (await digest(plugin) !== config.wooHash) throw new Error('Wrong WooCommerce archive digest');
			mountLazyZip(fs, root + '/wp-content/plugins', plugin, lfs, stats);
		}
		if (!mysqlDatabase) {
			php.writeFile(root + '/wp-content/db.php',
				php.readFileAsBuffer(root + '/wp-content/plugins/sqlite-database-integration/db.copy'));
		}
		php.writeFile(root + '/wp-runtime.php', `<?php
define( 'WP_HOME', '${origin}' );
define( 'WP_SITEURL', '${origin}' );
${mysqlDatabase ? `define( 'DB_NAME', '${mysqlDatabase}' );` : `define( 'FQDB', '${sqlitePath}' );`}
define( 'WP_DEBUG', false );
define( 'DISALLOW_FILE_MODS', true );
define( 'WP_HTTP_BLOCK_EXTERNAL', true );
define( 'SKYPHUSION_HTTP_BRIDGE_OFF', true );
foreach ( array( 'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT' ) as $key ) {
	define( $key, hash( 'sha256', '${siteSecret}:' . $key ) );
}
unset( $key );
`);
		if (snapshot?.length) php.writeFile(sqlitePath, snapshot);
		php.isFile = strictIsFile(fs, php.isFile.bind(php));
		const handler = new PHPRequestHandler({
			php, documentRoot: root, absoluteUrl: origin, cookieStore: false,
			getFileNotFoundAction: () => ({ type: 'internal-redirect', uri: '/index.php' }),
		});
		return { php, handler };
	} catch (error) {
		php.exit();
		throw error;
	}
}

const publish = `<?php
require '/wordpress/wp-load.php';
$id = wp_insert_post( array(
	'post_title' => 'Azion persistent WordPress probe',
	'post_content' => 'This post is read back from a different Azion request.',
	'post_status' => 'publish',
), true );
echo wp_json_encode( is_wp_error( $id ) ? array( 'error' => $id->get_error_code() ) : array( 'post' => $id ) );
`;

export default {
	async fetch(request, env = {}) {
		const url = new URL(request.url);
		if (!/^[a-z0-9-]+\.azion\.run$/.test(url.hostname) || !await authorized(request)) {
			return new Response('Not found', { status: 404, headers });
		}
		if (url.pathname === '/_proof/ready' && request.method === 'GET') return json({ ready: true });
		if (phpSourcePath(url.pathname)) return new Response('Not found', { status: 404, headers });
		const probeToken = request.headers.get('x-probe-token');
		const siteSecret = await digest(new TextEncoder().encode('WordPress fixture ' + probeToken));
		let phase = 'read';
		let php;
		let mysql;
		try {
			const mysqlDatabase = fixture.mysqlDatabase || env.PF_MYSQL_DATABASE;
			const sqlRelay = fixture.sqlRelay;
			const relayHeaders = { 'x-probe-token': probeToken, 'user-agent': 'Pagefeather research/1.0' };
			const woo = fixture.woo === '1' || env.PF_WOO === '1';
			let revision;
			let snapshot;
			if (mysqlDatabase) {
				if (!/^[a-z][a-z0-9]{2,31}$/.test(mysqlDatabase)) throw new Error('Invalid MySQL database');
				phase = 'connect';
				mysql = await openMysql({
					PF_MYSQL_RELAY_URL: fixture.mysqlRelay || env.PF_MYSQL_RELAY_URL,
					PF_MYSQL_RELAY_TOKEN: probeToken,
				});
			} else if (sqlRelay) {
				const response = await fetch(sqlRelay, { headers: relayHeaders, redirect: 'error' });
				if (!response.ok) throw new Error('SQLite HTTP ' + response.status);
				revision = Number(response.headers.get('etag'));
				if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid snapshot revision');
				snapshot = new Uint8Array(await response.arrayBuffer());
			} else {
				// Route the snapshot read to the primary. A replica can lag a just-committed write.
				let stored;
				[[revision, stored]] = await database(env, 'UPDATE pf_snapshot SET revision=revision WHERE id=1 RETURNING revision, hex(bytes)');
				if (!Number.isSafeInteger(revision)) throw new Error('Invalid snapshot revision');
				snapshot = stored ? await transform(unhex(stored), new DecompressionStream('gzip')) : new Uint8Array();
				if (!snapshot.length) return json({ phase: 'site setup required' }, 409);
			}
			phase = 'compile';
			const [module, site] = await Promise.all([pinnedWasm(), pinnedSite()]);
			phase = 'boot';
			const runtime = await boot(module, site, url.origin, siteSecret, snapshot, woo, mysqlDatabase);
			php = runtime.php;
			if (mysql) php.onMessage(mysql.message);
			let response;
			phase = 'php';
			if (request.method === 'POST' && url.pathname === '/_proof/publish') {
				response = json(JSON.parse((await php.run({ code: publish })).text));
			} else if (request.method === 'GET' && url.pathname === '/_proof/woo' && woo) {
				const result = await php.run({ code: `<?php require '/wordpress/wp-load.php';
$product = get_page_by_path( 'bunny-woo-probe-product', OBJECT, 'product' );
echo wp_json_encode( array( 'id' => $product ? (int) $product->ID : 0, 'version' => WC_VERSION ) );` });
				response = json(JSON.parse(result.text));
			} else if (request.method === 'GET' && /^\/_proof\/order\/[1-9]\d{0,8}$/.test(url.pathname) && woo) {
				const orderId = Number(url.pathname.split('/').pop());
				const result = await php.run({ code: `<?php require '/wordpress/wp-load.php';
$order = wc_get_order( ${orderId} );
echo wp_json_encode( $order ? array(
	'id' => $order->get_id(), 'payment_method' => $order->get_payment_method(),
	'status' => $order->get_status(),
	'products' => array_values( array_map( static fn( $item ) => $item->get_product_id(), $order->get_items() ) ),
) : null );` });
				response = json(JSON.parse(result.text));
			} else {
				const incoming = Object.fromEntries(request.headers);
				delete incoming['x-probe-token'];
				const body = await boundedRequestBody(request, url);
				if (body === null) return json({ phase: 'request body limit' }, 413);
				const result = await runtime.handler.request({ url: url.href, method: request.method, headers: incoming, body });
				const responseHeaders = new Headers(headers);
				for (const [name, values] of Object.entries(result.headers)) {
					for (const value of values) responseHeaders.append(name, value);
				}
				responseHeaders.set('cache-control', 'private, no-store');
				response = new Response(request.method === 'HEAD' || [204, 205, 304].includes(result.httpStatusCode) ? null : result.bytes, {
					status: result.httpStatusCode, headers: responseHeaders,
				});
			}
			if (mysql) return response;
			phase = 'commit';
			const updated = php.readFileAsBuffer(sqlitePath);
			if (await digest(updated) !== await digest(snapshot)) {
				if (sqlRelay) {
					const save = await fetch(sqlRelay, {
						method: 'PUT', headers: { ...relayHeaders, 'if-match': String(revision), 'content-length': String(updated.byteLength) },
						body: updated, redirect: 'error',
					});
					if (save.status === 412) return json({ phase: 'snapshot conflict' }, 409);
					if (!save.ok) throw new Error('SQLite HTTP ' + save.status);
				} else {
					const compressed = await transform(updated, new CompressionStream('gzip'));
					const rows = await database(env, `UPDATE pf_snapshot SET revision=revision+1, bytes=X'${hex(compressed)}' WHERE id=1 AND revision=${revision} RETURNING revision`);
					if (rows.length !== 1) return json({ phase: 'snapshot conflict' }, 409);
				}
			}
			return response;
		} catch (error) {
			const message = /^(?:Missing SQLite secret|Missing SQLite database id|SQLite HTTP \d{3}|SQLite statement failed|Invalid snapshot revision|Wasm unavailable|Wrong Wasm digest|Site archive unavailable|Wrong site archive digest)$/.test(error.message) ? error.message : error.name;
			console.error('Pagefeather fixture phase:', phase, message);
			return json({ phase, error: message }, 500);
		} finally {
			mysql?.close();
			php?.exit();
		}
	},
};
