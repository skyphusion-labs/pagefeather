import { PHP, PHPRequestHandler, loadPHPRuntime, setPhpIniEntries, __private__dont__use } from 'npm:@php-wasm/universal@3.1.62';
import { Receiver } from 'npm:@upstash/qstash@2.9.0';
import { init } from '../../runtime/vendor/php_8_3.mjs';
import { adminPathRefusal, xmlrpcOff } from '../../runtime/access-gate.mjs';
import { connectBunnyHttpSql } from '../../runtime/deno/http-sql.mjs';
import { boundedRequestBody } from '../../runtime/deno/request-body.mjs';
import { r2op } from '../../runtime/index/r2-ops.mjs';
import { createBunnyStorage, serveBunnyUpload } from './bunny-storage.mjs';
import { createLfs, mountLazyZip } from '../../runtime/index/lazy-fs.mjs';
import { newStats } from '../../runtime/index/pure.mjs';
import { stripOperatorHeaders } from '../../runtime/operator-headers.mjs';
import { installPhpBasicAuth } from '../../runtime/php-auth.mjs';
import { createPhpLock, PHP_SHED } from '../../runtime/php-lock.mjs';
import { installPhpSelf } from '../../runtime/php-self.mjs';
import { phpSourcePath, strictIsFile } from '../../runtime/php-source-guard.mjs';
import { parseMessage, refuseSocketsDecorator } from '../../runtime/runtime-guards.mjs';
import { sealTokenHeaders } from '../../runtime/token-headers.mjs';
import { timingSafeEqualString } from '../../runtime/wp-cli-access.mjs';
import optionPrime from '../../runtime/deno/prime-options.php';
import { createMysqlSession, mysqlConfig } from './mysql.mjs';
import { assetKey, servePublicAsset } from './public-assets.mjs';
import { runWithCronClaim } from './cron-claim.mjs';
import cronSource from './cron-run.php';

const docroot = '/wordpress';
const queue = createPhpLock({ staleAction: 'shed' });
let runtime;
let phase = 'configuration';

function responseJson(value, status = 200) {
	return Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
}

function errorCode(error) {
	const message = String(error?.message ?? '');
	const status = /^SQL endpoint returned HTTP (\d{3})$/.exec(message);
	if (status) return 'sql-http-' + status[1];
	return new Map([
		['Invalid SQL session', 'sql-session-format'],
		['Unexpected SQL session state', 'sql-session-state'],
		['SQL endpoint attempted to move the session to another origin', 'sql-session-origin'],
		['Invalid SQL pipeline response', 'sql-response'],
		['Failed to fetch', 'fetch-failed'],
	]).get(message) ?? error.name;
}

export function config() {
	const origin = new URL(Deno.env.get('PROBE_ORIGIN'));
	const assets = new URL(Deno.env.get('PROBE_ASSETS'));
	const salt = Deno.env.get('WORDPRESS_SALT');
	const backend = Deno.env.get('PROBE_DB') ?? 'sqlite';
	if (origin.protocol !== 'https:' || !/^[a-z0-9-]+\.bunny\.run$/.test(origin.hostname) ||
		assets.protocol !== 'https:' || !/^[a-z0-9-]+\.b-cdn\.net$/.test(assets.hostname) ||
		!/^[a-f0-9]{64}$/.test(salt ?? '') || !['sqlite', 'mysql'].includes(backend)) {
		throw new Error('Invalid probe configuration');
	}
	const endpoint = Deno.env.get('BUNNY_STORAGE_ENDPOINT');
	const accessKey = Deno.env.get('BUNNY_STORAGE_ACCESS_KEY');
	const media = endpoint || accessKey ? createBunnyStorage(endpoint, accessKey) : null;
	const currentSigningKey = Deno.env.get('QSTASH_CURRENT_SIGNING_KEY');
	const nextSigningKey = Deno.env.get('QSTASH_NEXT_SIGNING_KEY');
	const engineOnly = Deno.env.get('PROBE_ENGINE_ONLY') === '1';
	if ((currentSigningKey || nextSigningKey) && (!currentSigningKey || !nextSigningKey || backend !== 'sqlite' || engineOnly)) {
		throw new Error('Bunny cron requires a WordPress SQLite site and both QStash signing keys');
	}
	return {
		origin: origin.origin, assets: assets.origin, salt, media, backend,
		mysql: backend === 'mysql' ? mysqlConfig(Deno.env) : null,
		publicAssets: Deno.env.get('PROBE_PUBLIC_ASSETS') === '1',
		engineOnly, optimized: Deno.env.get('PROBE_OPTIMIZED') === '1',
		cron: currentSigningKey ? { currentSigningKey, nextSigningKey } : null,
	};
}

export async function verifyAsset(bytes, hash) {
	if (!/^[a-f0-9]{64}$/.test(hash ?? '')) throw new Error('Expected an asset digest');
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
	if (digest !== hash) throw new Error('Unexpected asset digest');
	return new Uint8Array(bytes);
}

async function fetchAsset(origin, path, hash, requests) {
	requests.assets++;
	const response = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(8000) });
	if (!response.ok) throw new Error('Asset unavailable');
	return verifyAsset(await response.arrayBuffer(), hash);
}

export async function boot({ origin, assets, salt, media, backend, mysql, publicAssets, engineOnly, optimized, cron }, requests, { sqlOverride = null, readAsset = fetchAsset } = {}) {
	const start = performance.now();
	phase = 'assets';
	const [module, site] = await Promise.all([
		readAsset(assets, '/php.wasm', Deno.env.get('PHP_WASM_SHA256'), requests).then((wasm) => WebAssembly.compile(wasm)),
		engineOnly ? null : readAsset(assets, '/site.zip', Deno.env.get('SITE_ZIP_SHA256'), requests),
	]);
	phase = 'instantiate';
	const id = await loadPHPRuntime({ init: (_host, settings) => init('WEB', settings) }, {
		ENV: { USE_ZEND_ALLOC: '0' },
		instantiateWasm(imports, done) {
			const instance = new WebAssembly.Instance(module, imports);
			done(instance, module);
			return instance.exports;
		},
		websocket: { decorator: refuseSocketsDecorator() },
	});
	const php = new PHP(id);
	await setPhpIniEntries(php, { display_errors: '0' });
	if (engineOnly) {
		php.onMessage(async (message) => message === 'edge-probe' ? await Promise.resolve('echo-ok') : '');
		return { php, bootMs: Math.round(performance.now() - start) };
	}
	installPhpBasicAuth(php);
	installPhpSelf(php);
	const sql = sqlOverride ?? (backend === 'mysql' ? createMysqlSession(mysql) : connectBunnyHttpSql(Deno.env.get('BUNNY_SQL_URL'), fetch, {
		token: Deno.env.get('BUNNY_SQL_TOKEN'), prefetchSchema: true, prefetchDriverVersion: true,
		startupSchema: optimized ? 'wordpress' : undefined, localSqlMode: optimized, localFoundRows: optimized,
	}));
	const mediaState = { dbState: {}, env: { MEDIA: media }, stats: newStats() };
	php.onMessage((raw) => sql.message(raw, async (message) => {
		const parsed = parseMessage(message);
		if (media && parsed.ok && parsed.m.r2) return JSON.stringify(await r2op(parsed.m.r2, mediaState));
		return '{"ok":false,"error":"Unsupported operation"}';
	}));
	phase = 'mount';
	const fs = php[__private__dont__use].FS;
	mountLazyZip(fs, '/', site, createLfs(() => ({})), newStats());
	if (backend === 'sqlite' && !sqlOverride) php.writeFile(docroot + '/wp-content/mu-plugins/pagefeather-deno-prime-options.php', optionPrime);
	php.writeFile(docroot + '/wp-runtime.php', `<?php
define( 'WP_HOME', '${origin}' );
define( 'WP_SITEURL', '${origin}' );
define( 'WP_DEBUG', false );
define( 'DISALLOW_FILE_MODS', true );
define( 'JS_REAL_TRANSACTIONS', true );
${publicAssets ? "define( 'CONCATENATE_SCRIPTS', false );" : ''}
${media ? "define( 'R2_UPLOADS', true );" : ''}
${backend === 'mysql' ? `define( 'DB_NAME', '${mysql.database}' );` : ''}
define( 'SKYPHUSION_HTTP_BRIDGE_OFF', true );
define( 'WP_HTTP_BLOCK_EXTERNAL', true );
\$_SERVER['HTTPS'] = 'on';
foreach ( array( 'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT' ) as \$key ) {
	define( \$key, hash( 'sha256', '${salt}:' . \$key ) );
}
unset( \$key );
`);
	const isFile = strictIsFile(fs, php.isFile.bind(php));
	php.isFile = cron ? (path) => path !== docroot + '/wp-cron.php' && isFile(path) : isFile;
	const handler = new PHPRequestHandler({
		php, documentRoot: docroot, absoluteUrl: origin, cookieStore: false,
		getFileNotFoundAction: () => ({ type: 'internal-redirect', uri: '/index.php' }),
	});
	return { handler, php, sql, bootMs: Math.round(performance.now() - start) };
}

async function handleCron(request, url, settings) {
	if (!settings.cron || request.method !== 'POST' || url.href !== settings.origin + '/_jobs/tick') {
		return responseJson({ error: 'not-found' }, 404);
	}
	const signature = request.headers.get('upstash-signature');
	if (!signature || signature.length > 2048) return responseJson({ error: 'invalid-signature' }, 401);
	const bytes = await boundedRequestBody(request, url, 1024);
	if (bytes === null) return responseJson({ error: 'body-too-large' }, 413);
	let body;
	try {
		body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		if (!(await new Receiver(settings.cron).verify({ signature, body, url: url.href }))) {
			return responseJson({ error: 'invalid-signature' }, 401);
		}
	} catch {
		return responseJson({ error: 'invalid-signature' }, 401);
	}
	try {
		const job = JSON.parse(body);
		if (job?.job !== 'wp-cron' || Object.keys(job).length !== 1) {
			return responseJson({ error: 'invalid-job' }, 400);
		}
	} catch {
		return responseJson({ error: 'invalid-job' }, 400);
	}
	const tick = await queue.run(async () => {
		try {
			const requests = { assets: 0 };
			runtime ??= await boot(settings, requests);
			const { php, sql } = runtime;
			const claim = await runWithCronClaim(sql, crypto.randomUUID(), async () => {
				sql.beginRequest('POST');
				const result = await php.run({ code: cronSource }).finally(() => sql.endRequest());
				const ran = /\nPAGEFEATHER_CRON:([01])\n$/.exec(result.text);
				if (result.exitCode !== 0 || !ran) throw new Error('WordPress cron did not complete');
				return Number(ran[1]);
			});
			return claim.ran ? responseJson({ ran: claim.result }) : responseJson({ error: 'cron-claimed' }, 503);
		} catch {
			return responseJson({ error: 'cron-failed' }, 502);
		}
	}, { signal: request.signal, shedMs: 1000, priority: -1 });
	return tick === PHP_SHED ? responseJson({ error: 'busy' }, 503) : tick;
}

export async function handle(request) {
	const url = new URL(request.url);
	if (url.pathname === '/_jobs/tick') return handleCron(request, url, config());
	const token = Deno.env.get('PROBE_TOKEN');
	const provided = request.headers.get('x-pagefeather-probe');
	if (!token || !provided || !(await timingSafeEqualString(provided, token))) {
		return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } });
	}
	const settings = config();
	if (url.origin !== settings.origin) return responseJson({ error: 'unknown-origin' }, 404);
	if (settings.cron && url.pathname === '/wp-cron.php') return responseJson({ error: 'not-found' }, 404);
	const refused = adminPathRefusal(url.href);
	if (refused) return refused;
	if (phpSourcePath(url.pathname) || xmlrpcOff(url.href)) return new Response('Not Found', { status: 404 });
	if (settings.media && ['GET', 'HEAD'].includes(request.method) && url.pathname.startsWith('/wp-content/uploads/')) {
		const response = await serveBunnyUpload(request, settings.media, url);
		response.headers.set('cache-control', 'no-store');
		return response;
	}
	if (settings.publicAssets && ['GET', 'HEAD'].includes(request.method)) {
		const key = assetKey(url.pathname);
		if (key) return servePublicAsset(request, settings.assets, key).catch(() => responseJson({ error: 'asset-unavailable' }, 502));
	}
	const body = await boundedRequestBody(request, url);
	if (body === null) return new Response('Request too large', { status: 413 });
	const result = await queue.run(async () => {
		const requests = { assets: 0 };
		try {
			const cold = !runtime;
			runtime ??= await boot(settings, requests);
			const { handler, php, sql, bootMs } = runtime;
			phase = 'php';
			if (settings.engineOnly) {
				const start = performance.now();
				const result = await php.run({ code: '<?php echo PHP_VERSION, ":", post_message_to_js("edge-probe");' });
				const phpMs = Math.round(performance.now() - start);
				return responseJson({
					result: result.text, cold, bootMs: cold ? bootMs : 0, phpMs,
					wasmBytes: php[__private__dont__use].HEAPU8.length, requests,
				}, result.text.endsWith(':echo-ok') ? 200 : 502);
			}
			let page;
			let calls;
			try {
				const headers = Object.fromEntries(request.headers);
				delete headers['x-pagefeather-probe'];
				stripOperatorHeaders(headers, false);
				sealTokenHeaders(headers, false);
				sql.beginRequest(request.method);
				page = await handler.request({
					url: settings.origin + url.pathname + url.search, method: request.method, headers, body,
				});
			} finally {
				phase = 'sql-cleanup';
				calls = await sql.endRequest();
			}
			phase = 'response';
			const dialFailure = sql.connectionFailure?.();
			if (dialFailure) return responseJson({ error: 'mysql-unavailable', ...dialFailure }, 503);
			const headers = new Headers();
			for (const [name, values] of Object.entries(page.headers)) {
				for (const value of values) headers.append(name, value);
			}
			headers.set('x-pagefeather-probe-cold', cold ? '1' : '0');
			headers.set('x-pagefeather-boot-ms', String(cold ? bootMs : 0));
			headers.set('x-pagefeather-wasm-bytes', String(php[__private__dont__use].HEAPU8.length));
			headers.set('x-pagefeather-sql-requests', String(calls));
			headers.set('x-pagefeather-asset-requests', String(requests.assets));
			const empty = request.method === 'HEAD' || [204, 205, 304].includes(page.httpStatusCode);
			return new Response(empty ? null : page.bytes, { status: page.httpStatusCode, headers });
		} catch (error) {
			return responseJson({ phase, error: errorCode(error) }, 502);
		}
	}, { signal: request.signal, shedMs: 30000 });
	return result === PHP_SHED ? responseJson({ error: 'busy' }, 503) : result;
}
