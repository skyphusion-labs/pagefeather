import { loadPHPRuntime, PHP, PHPRequestHandler, setPhpIniEntries, __private__dont__use } from '@php-wasm/universal';
import { mountLazyZip, createLfs } from '../../runtime/index/lazy-fs.mjs';
import { b64encode, newStats } from '../../runtime/index/pure.mjs';
import { refuseSocketsDecorator } from '../../runtime/runtime-guards.mjs';
import { installPhpSelf } from '../../runtime/php-self.mjs';
import { boundedRequestBody } from '../../runtime/deno/request-body.mjs';
import { phpSourcePath, strictIsFile } from '../../runtime/php-source-guard.mjs';
import { authorized, headers } from './probe.mjs';
import { init } from 'pagefeather-probe-loader';
import { config } from 'pagefeather-probe-config';
import { openMysql, openRelay } from './mysql-session.mjs';
import stagingPlugin from './staging-ops.php';
import cronProgram from '../bunny-edge/cron-run.php';

const root = '/wordpress';
const sqlitePath = '/tmp/azion-wordpress.sqlite';
const fixture = {
	mysqlDatabase: 'PROBE_MYSQL_DATABASE',
	mysqlRelay: 'PROBE_MYSQL_RELAY',
	sqlDatabase: 'PROBE_SQL_DATABASE',
	sqlRelay: 'PROBE_SQL_RELAY',
	woo: 'PROBE_WOO_MODE',
	staging: 'PROBE_STAGE_BASE',
	services: 'PROBE_STAGE_SERVICES',
	media: 'PROBE_STAGE_MEDIA',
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

async function boot(module, site, origin, siteSecret, snapshot, woo, mysqlDatabase, staging) {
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
		if (staging) php.writeFile(root + '/wp-content/mu-plugins/pagefeather-azion-staging.php', stagingPlugin);
		php.writeFile(root + '/wp-runtime.php', `<?php
define( 'WP_HOME', '${origin}' );
define( 'WP_SITEURL', '${origin}' );
${mysqlDatabase ? `define( 'DB_NAME', '${mysqlDatabase}' );` : `define( 'FQDB', '${sqlitePath}' );\ndefine( 'SQLITE_JOURNAL_MODE', 'DELETE' );`}
define( 'WP_DEBUG', false );
define( 'DISALLOW_FILE_MODS', true );
define( 'WP_HTTP_BLOCK_EXTERNAL', true );
define( 'SKYPHUSION_HTTP_BRIDGE_OFF', true );
${staging ? "define( 'DISABLE_WP_CRON', true );\ndefine( 'PAGEFEATHER_CRON_MAX_EVENTS', 4 );\ndefine( 'SKYPHUSION_ASYNC_EMAIL', true );\ndefine( 'JS_OBJECT_CACHE', true );\ndefine( 'JS_OBJECT_CACHE_PERSIST_GROUPS', '' );\ndefine( 'JS_THEME_JSON_CACHE', true );" : ''}
${staging && fixture.media === '1' ? "define( 'R2_UPLOADS', true );\nif ( ! function_exists( 'skyphusion_worker_call' ) ) { function skyphusion_worker_call( $message ) { return post_message_to_js( $message ); } }" : ''}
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
		const staging = /^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(fixture.staging) ? fixture.staging : '';
		const services = /^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(fixture.services) ? fixture.services : staging;
		const origin = staging || url.origin;
		const siteSecret = await digest(new TextEncoder().encode('WordPress fixture ' + probeToken));
		let phase = 'read';
		let php;
		let mysql;
		let opsRelay;
		let serviceFailure;
		const cronHooks = new Set();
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
			const runtime = await boot(module, site, origin, siteSecret, snapshot, woo, mysqlDatabase, staging);
			php = runtime.php;
			if (staging) {
				const endpoint = new URL(services + '/__pf/session');
				endpoint.protocol = 'wss:';
				try { opsRelay = await openRelay(endpoint, probeToken); }
				catch { serviceFailure = 'connect'; }
			}
			if (mysql || staging) php.onMessage(async (raw) => {
				const message = JSON.parse(raw);
				if (mysql && typeof message.mysql === 'string') return mysql.message(raw);
				if (!staging) return '{}';
				if (typeof message.cronHook === 'string') cronHooks.add(message.cronHook);
				const service = async (path, data) => {
					if (!opsRelay) throw new Error('Staging relay is unavailable');
					return JSON.parse(await opsRelay.message(JSON.stringify({ kind: path, payload: data })));
				};
				if (message.oc) {
					const themeKey = (key) => typeof key === 'string' && /^theme_json\0[0-9a-f]{32}\0/.test(key);
					const op = message.oc;
					if (op.op === 'get' && !op.k?.some?.(themeKey)) return '{"v":[]}';
					if (op.op === 'set' && !themeKey(op.k)) return '{}';
					if (op.op === 'del' && !op.k?.some?.(themeKey)) return '{"n":0}';
					if (op.op === 'flush_group' && op.g !== 'theme_json\0') return '{"ok":true}';
					if (!['get', 'set', 'del', 'flush', 'flush_group'].includes(op.op)) return '{}';
					try { return JSON.stringify(await service('cache', message.oc)); }
					catch (error) { serviceFailure ??= error.name; return '{}'; }
				}
				if (message.email) {
					const key = await digest(new TextEncoder().encode(message.email.subject + '\0' + message.email.message));
					try { return JSON.stringify({ ok: (await service('mail', { digest: key })).captured === true }); }
					catch { return '{"ok":false,"error":"capture unavailable"}'; }
				}
				if (fixture.media === '1' && message.r2) {
					try { return JSON.stringify(await service('media', message.r2)); }
					catch (error) { serviceFailure ??= error.name; return '{"ok":false}'; }
				}
				return '{}';
			});
			let response;
			phase = 'php';
			const ops = staging && /^\/_proof\/ops\/([a-f0-9]{24})$/.exec(url.pathname);
			const media = staging && fixture.media === '1' && /^\/_proof\/media\/([a-f0-9]{24})$/.exec(url.pathname);
			if (staging && url.pathname === '/_proof/cron' && request.method === 'POST') {
				const result = await php.run({ code: cronProgram });
				const tick = /PAGEFEATHER_CRON:(\d+):(\d+)/.exec(result.text);
				if (!tick) throw new Error('WordPress cron did not finish');
				response = json({ events: Number(tick[1]), actions: Number(tick[2]), hooks: [...cronHooks] });
			} else if (media && request.method === 'POST') {
				const result = await php.run({ code: `<?php require '/wordpress/wp-load.php';
$result = wp_upload_bits( 'azion-staging-${media[1]}.txt', null, '${media[1]}' );
echo wp_json_encode( array( 'url' => $result['url'] ?? '', 'saved' => empty( $result['error'] ) ) );` });
				response = json(JSON.parse(result.text));
			} else if (ops && ['GET', 'POST'].includes(request.method)) {
				const result = await php.run({ code: `<?php require '/wordpress/wp-load.php';
echo wp_json_encode( pf_azion_ops_fixture( '${ops[1]}', ${request.method === 'POST' ? 'true' : 'false'} ) );` });
				response = json(JSON.parse(result.text));
			} else if (request.method === 'POST' && url.pathname === '/_proof/publish') {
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
				delete incoming.host;
				const body = await boundedRequestBody(request, url);
				if (body === null) return json({ phase: 'request body limit' }, 413);
				const target = new URL(url.href);
				if (staging) target.host = new URL(staging).host;
				const result = await runtime.handler.request({ url: target.href, method: request.method, headers: incoming, body });
				const responseHeaders = new Headers(headers);
				for (const [name, values] of Object.entries(result.headers)) {
					if (staging && name.toLowerCase() === 'set-cookie') {
						responseHeaders.set('x-pagefeather-wp-cookies', b64encode(new TextEncoder().encode(JSON.stringify(values))));
						continue;
					}
					for (const value of values) responseHeaders.append(name, value);
				}
				responseHeaders.set('cache-control', 'private, no-store');
				response = new Response(request.method === 'HEAD' || [204, 205, 304].includes(result.httpStatusCode) ? null : result.bytes, {
					status: result.httpStatusCode, headers: responseHeaders,
				});
			}
			if (staging && serviceFailure) response.headers.set('x-pagefeather-service-error', serviceFailure);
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
			opsRelay?.close();
			php?.exit();
		}
	},
};
