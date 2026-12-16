import { PHP, PHPRequestHandler, loadPHPRuntime, setPhpIniEntries, __private__dont__use } from 'npm:@php-wasm/universal@3.1.62';
import { Receiver } from 'npm:@upstash/qstash@2.9.0';
import { init } from '../../runtime/vendor/php_8_3.mjs';
import { adminPathRefusal, xmlrpcOff } from '../../runtime/access-gate.mjs';
import { connectBunnyHttpSql } from '../../runtime/deno/http-sql.mjs';
import { boundedRequestBody } from '../../runtime/deno/request-body.mjs';
import { r2op } from '../../runtime/index/r2-ops.mjs';
import { createBunnyStorage, serveBunnyUpload } from './bunny-storage.mjs';
import { createLfs, mountLazyZip } from '../../runtime/index/lazy-fs.mjs';
import { wpCronState } from '../../runtime/cron-idle.mjs';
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
import { bunnyImageConfig } from './bunny-images.mjs';
import { applyBrowserCachePolicy } from './cache-policy.mjs';
import { assetKey, servePublicAsset } from './public-assets.mjs';
import { jobQuery, runWithCronClaim } from './cron-claim.mjs';
import cronSource from './cron-run.php';
import { pluginSmtp, smtpPluginRelay } from '../../runtime/plugin-smtp.mjs';
import { createDenoSmtpDial } from '../../runtime/deno/smtp.mjs';
import { deadMailCount, drainMail, enqueueMail, mailConfig, prepareOutbox, siteMailId } from './mail-outbox.mjs';
import { uploadSqliteSnapshot } from './sqlite-snapshot.mjs';
import { qstashConfig, qstashJob, wakeCron } from './qstash.mjs';
import { createRedisObjectCache, redisCacheConfig } from './redis-cache.mjs';
import { allowGuestResponse, guestCache, guestHeaders, guestRequest, guestResponse, stripGuestMarker } from './guest-cache.mjs';

const docroot = '/wordpress';
const release = typeof BUNNY_RELEASE === 'undefined' ? null : BUNNY_RELEASE;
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
	const custom = Deno.env.get('BUNNY_CUSTOM_HOSTNAME');
	const hostname = custom ? origin.hostname === custom && /^[a-z0-9.-]+$/.test(custom)
		: /^[a-z0-9-]+\.bunny\.run$/.test(origin.hostname);
	if (origin.href !== origin.origin + '/' || origin.protocol !== 'https:' || origin.port || !hostname ||
		assets.protocol !== 'https:' || !/^[a-z0-9-]+\.b-cdn\.net$/.test(assets.hostname) ||
		!/^[a-f0-9]{64}$/.test(salt ?? '') || !['sqlite', 'mysql'].includes(backend)) {
		throw new Error('Invalid probe configuration');
	}
	const endpoint = Deno.env.get('BUNNY_STORAGE_ENDPOINT');
	const accessKey = Deno.env.get('BUNNY_STORAGE_ACCESS_KEY');
	const media = endpoint || accessKey ? createBunnyStorage(endpoint, accessKey) : null;
	const engineOnly = Deno.env.get('PROBE_ENGINE_ONLY') === '1';
	const { cron, wake } = qstashConfig(Deno.env, engineOnly);
	const redis = redisCacheConfig(Deno.env);
	if (redis && engineOnly) throw new Error('Bunny Redis cache requires a WordPress site');
	const cachePages = Deno.env.get('BUNNY_GUEST_CACHE') === '1';
	if (cachePages && (!redis || Deno.env.get('BUNNY_PUBLIC_SITE') !== '1')) {
		throw new Error('Bunny guest page caching requires a public WordPress site and Redis');
	}
	const mail = mailConfig(Deno.env);
	const smtpEnv = {
		SMTP_PLUGIN_RELAY: Deno.env.get('SMTP_PLUGIN_RELAY'),
		MAIL_ALLOWED_TO: Deno.env.get('MAIL_ALLOWED_TO'),
		DEMO_LOCK: Deno.env.get('DEMO_LOCK'),
	};
	if (mail && !cron) throw new Error('Bunny mail requires a configured cron runner');
	const snapshots = Deno.env.get('BUNNY_JOB_SNAPSHOTS') === '1';
	if (snapshots && (!cron || !media || backend !== 'sqlite')) {
		throw new Error('Bunny snapshots require signed jobs, SQLite and private Storage');
	}
	return {
		origin: origin.origin, assets: assets.origin + (release?.prefix ?? ''), salt, media, backend,
		publicAssetOrigin: assets.origin + (release?.publicPrefix ?? release?.prefix ?? ''),
		images: bunnyImageConfig(Deno.env, media),
		mysql: backend === 'mysql' ? mysqlConfig(Deno.env) : null,
		publicAssets: release?.publicAssets ?? Deno.env.get('PROBE_PUBLIC_ASSETS') === '1',
		engineOnly, optimized: Deno.env.get('PROBE_OPTIMIZED') === '1',
		cron, wake, redis, cachePages, cacheRelease: release?.id ?? Deno.env.get('SITE_ZIP_SHA256'), mail, smtpEnv,
		backup: snapshots ? createBunnyStorage(endpoint, accessKey, fetch, '_snapshots') : null,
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

function siteSql({ backend, mysql, optimized }) {
	return backend === 'mysql' ? createMysqlSession(mysql) : connectBunnyHttpSql(Deno.env.get('BUNNY_SQL_URL'), fetch, {
		token: Deno.env.get('BUNNY_SQL_TOKEN'), prefetchSchema: true, prefetchDriverVersion: true,
		startupSchema: optimized ? 'wordpress' : undefined, localSqlMode: optimized, localFoundRows: optimized,
	});
}

export async function boot({ origin, assets, salt, media, backend, mysql, publicAssets, engineOnly, optimized, cron, redis, cachePages, mail, smtpEnv, images }, requests, { sqlOverride = null, readAsset = fetchAsset } = {}) {
	const start = performance.now();
	phase = 'assets';
	const siteHash = release?.site ?? Deno.env.get('SITE_ZIP_SHA256');
	const [module, site] = await Promise.all([
		readAsset(assets, '/php.wasm', release?.wasm ?? Deno.env.get('PHP_WASM_SHA256'), requests).then((wasm) => WebAssembly.compile(wasm)),
		engineOnly ? null : readAsset(assets, '/site.zip', siteHash, requests),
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
	const sql = sqlOverride ?? siteSql({ backend, mysql, optimized });
	if (mail) {
		try { await prepareOutbox(sql, backend); }
		finally { await sql.endRequest(); }
	}
	const jobs = { due: false, cronPhase: 'boot', pageDirty: false };
	const smtpDial = smtpPluginRelay(smtpEnv) ? createDenoSmtpDial() : null;
	const mediaState = { dbState: {}, env: { MEDIA: media }, stats: newStats() };
	const beginRedisRequest = redis ? await createRedisObjectCache(redis, [origin, siteHash, salt]) : null;
	let objectCache;
	function beginCacheRequest() { objectCache = beginRedisRequest?.(); }
	php.onMessage((raw) => sql.message(raw, async (message) => {
		const parsed = parseMessage(message);
		if (parsed.ok && parsed.m.pluginSmtp) return JSON.stringify(await pluginSmtp(parsed.m.pluginSmtp, smtpEnv, smtpDial));
		if (objectCache && parsed.ok && parsed.m.oc) return JSON.stringify(await objectCache(parsed.m.oc));
		if (cachePages && parsed.ok && parsed.m.cache === 'purge') {
			jobs.pageDirty = true;
			return '{}';
		}
		if (media && parsed.ok && parsed.m.r2) {
			if (images && parsed.m.r2.op === 'bunnyImage') {
				try { return JSON.stringify(await images(parsed.m.r2)); }
				catch { return '{"ok":false,"error":"Bunny image transform failed"}'; }
			}
			return JSON.stringify(await r2op(parsed.m.r2, mediaState));
		}
		if (cron && parsed.ok && ['loaded', 'action-claim', 'action-run', 'action-release', 'wp-event'].includes(parsed.m.bunnyCronPhase)) {
			jobs.cronPhase = parsed.m.bunnyCronPhase;
			return '{}';
		}
		if (cron && parsed.ok && parsed.m.emailDue) { jobs.due = true; return '{"ok":true}'; }
		if (mail && parsed.ok && parsed.m.email) {
			const email = parsed.m.email;
			try {
				const result = await enqueueMail(sql, backend, mail, email, await siteMailId(origin, email));
				jobs.due ||= Boolean(result.queued);
				return JSON.stringify(result);
			} catch { return '{"ok":false,"error":"Outbox write failed"}'; }
		}
		if (mail && parsed.ok && parsed.m.mailDead) return JSON.stringify({ ok: true, count: await deadMailCount(sql, backend) });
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
${media && images ? "define( 'PAGEFEATHER_BUNNY_IMAGES', true );" : ''}
${backend === 'mysql' ? `define( 'DB_NAME', '${mysql.database}' );` : ''}
${smtpDial ? "define( 'PAGEFEATHER_PLUGIN_SMTP', true );" : ''}
${mail ? "define( 'SKYPHUSION_ASYNC_EMAIL', true );" : ''}
${redis ? "define( 'JS_OBJECT_CACHE', true );\ndefine( 'JS_OBJECT_CACHE_PERSIST_GROUPS', '' );\ndefine( 'JS_THEME_JSON_CACHE', true );" : ''}
define( 'SKYPHUSION_HTTP_BRIDGE_OFF', true );
define( 'PAGEFEATHER_BUNNY_CACHE_POLICY', true );
${cachePages ? "define( 'PAGEFEATHER_BUNNY_GUEST_CACHE', true );" : ''}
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
	return { handler, php, sql, jobs, beginCacheRequest, bootMs: Math.round(performance.now() - start) };
}

async function hasDuePhpWork(sql, backend, now = Date.now()) {
	const query = (statement, params) => jobQuery(sql, backend, statement, params);
	try {
		const cron = await query("SELECT option_value FROM wp_options WHERE option_name = 'cron'");
		if (wpCronState(cron.rows[0]?.[0], Math.floor(now / 1000))?.due !== false) return true;
		const table = backend === 'sqlite'
			? "SELECT 1 FROM sqlite_schema WHERE name = 'wp_actionscheduler_actions'"
			: "SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'wp_actionscheduler_actions'";
		if (!(await query(table)).rows.length) return false;
		const time = new Date(now).toISOString().slice(0, 19).replace('T', ' ');
		return (await query("SELECT 1 FROM wp_actionscheduler_actions WHERE status = 'pending' AND claim_id = 0 AND scheduled_date_gmt <= ? LIMIT 1", [time])).rows.length > 0;
	} catch {
		return true;
	} finally {
		await sql.endRequest();
	}
}

async function invalidateGuestPages(settings, jobs) {
	if (!jobs.pageDirty) return;
	try { await (await guestCache(settings)).invalidate(); }
	catch { console.log(JSON.stringify({ event: 'guest-cache-invalidation-failed' })); }
}

async function recordTick(sql, backend, result) {
	const query = (statement, params) => jobQuery(sql, backend, statement, params);
	await query('CREATE TABLE IF NOT EXISTS _pagefeather_cron_status (id INTEGER PRIMARY KEY, completed_at BIGINT NOT NULL, wp_events INTEGER NOT NULL, actions INTEGER NOT NULL)');
	const update = backend === 'mysql'
		? 'ON DUPLICATE KEY UPDATE completed_at = VALUES(completed_at), wp_events = VALUES(wp_events), actions = VALUES(actions)'
		: 'ON CONFLICT (id) DO UPDATE SET completed_at = excluded.completed_at, wp_events = excluded.wp_events, actions = excluded.actions';
	await query('INSERT INTO _pagefeather_cron_status (id, completed_at, wp_events, actions) VALUES (1, ?, ?, ?) ' + update,
		[Date.now(), result.ran, result.actions]);
}

async function cronStatus(settings) {
	const sql = siteSql(settings);
	try {
		const query = (statement) => jobQuery(sql, settings.backend, statement);
		const status = (await query('SELECT completed_at, wp_events, actions FROM _pagefeather_cron_status WHERE id = 1')).rows[0];
		const claim = (await query('SELECT started_at FROM _pagefeather_cron_claim WHERE id = 1')).rows[0];
		const dead = settings.mail ? await deadMailCount(sql, settings.backend) : 0;
		const oldest = settings.mail ? (await query("SELECT MIN(created_at) FROM _pagefeather_mail_outbox WHERE state = 'pending'")).rows[0]?.[0] : null;
		let snapshotAt = null;
		if (settings.backup) {
			const tables = await query("SELECT name FROM sqlite_schema WHERE name = '_pagefeather_snapshot_status'");
			if (tables.rows.length) snapshotAt = Number((await query('SELECT completed_at FROM _pagefeather_snapshot_status WHERE id = 1')).rows[0]?.[0]) || null;
		}
		return responseJson({ completedAt: status ? Number(status[0]) : null, wpEvents: status ? Number(status[1]) : null,
			actions: status ? Number(status[2]) : null, claimStartedAt: claim ? Number(claim[0]) : null, deadMail: dead, oldestMailAt: oldest === null ? null : Number(oldest), snapshotAt });
	} catch {
		return responseJson({ error: 'job-status-unavailable' }, 503);
	} finally {
		await sql.endRequest().catch(() => {});
	}
}

async function databaseStatus(settings) {
	const sql = siteSql(settings);
	try {
		const result = await jobQuery(sql, settings.backend, 'SELECT 1 FROM wp_options LIMIT 1');
		if (!result.rows.length) return responseJson({ database: settings.backend, status: 'empty' }, 503);
		return responseJson({ database: settings.backend, status: 'ready' });
	} catch (error) {
		const failure = sql.connectionFailure?.();
		const detail = { database: settings.backend, status: 'unavailable', phase: failure?.phase ?? 'query',
			...(failure ? { errno: failure.errno } : { error: errorCode(error) }) };
		console.log(JSON.stringify({ event: 'bunny-database-check-failed', ...detail }));
		return responseJson(detail, 503);
	} finally {
		await sql.endRequest().catch(() => {});
	}
}

async function handleCron(request, url, settings) {
	if (!settings.cron || (url.pathname === '/_jobs/snapshot' && !settings.backup)) {
		return responseJson({ error: 'not-found' }, 404);
	}
	const job = await qstashJob(request, url, settings.origin, (data) => new Receiver(settings.cron).verify(data));
	if (job.error) return responseJson({ error: job.error }, job.status);
	if (job.snapshot) {
		const sql = siteSql(settings);
		try {
			const snapshotClaim = await runWithCronClaim(sql, crypto.randomUUID(), async () => {
				try { return await uploadSqliteSnapshot(sql, settings.backup); }
				catch { return null; }
			}, 'sqlite');
			if (!snapshotClaim.ran) return responseJson({ error: 'cron-claimed' }, 503);
			const saved = snapshotClaim.result;
			if (!saved) return responseJson({ error: 'snapshot-failed' }, 502);
			await jobQuery(sql, 'sqlite', 'CREATE TABLE IF NOT EXISTS _pagefeather_snapshot_status (id INTEGER PRIMARY KEY, completed_at BIGINT NOT NULL, object_key TEXT NOT NULL)');
			await jobQuery(sql, 'sqlite', 'INSERT INTO _pagefeather_snapshot_status VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET completed_at = excluded.completed_at, object_key = excluded.object_key',
				[Date.now(), saved.key]);
			return responseJson(saved);
		} catch {
			return responseJson({ error: 'snapshot-failed' }, 502);
		} finally {
			await sql.endRequest().catch(() => {});
		}
	}
	const tick = await queue.run(async () => {
		const sql = siteSql(settings);
		let jobPhase = 'claim';
		try {
			const claim = await runWithCronClaim(sql, crypto.randomUUID(), async () => {
				jobPhase = 'run';
				const outcome = { ran: 0, actions: 0, mail: 'disabled' };
				if (await hasDuePhpWork(sql, settings.backend)) {
					const requests = { assets: 0 };
					runtime ??= await boot(settings, requests);
					const { php, jobs, sql: phpSql, beginCacheRequest } = runtime;
					jobs.due = false;
					jobs.pageDirty = false;
					jobs.cronPhase = 'boot';
					phpSql.beginRequest('POST');
					beginCacheRequest();
					let result;
					try {
						result = await php.run({ code: cronSource });
					} catch (error) {
						result = error?.response;
						if (!result) throw error;
					} finally {
						try { await phpSql.endRequest(); }
						finally { await invalidateGuestPages(settings, jobs); }
					}
					const ran = /\nPAGEFEATHER_CRON:([01]):([012])\n$/.exec(result.text);
					if (result.exitCode !== 0 || !ran) {
						const diagnostic = /(?:undefined function|undefined method|class .* not found)/i.test(result.errors) ? 'undefined-symbol'
							: /out of memory|Allowed memory size/i.test(result.errors) ? 'memory' : 'incomplete';
						console.log(JSON.stringify({ event: 'cron-php-failed', phase: jobs.cronPhase, exit: result.exitCode, diagnostic }));
						throw new Error('WordPress cron did not complete');
					}
					outcome.ran = Number(ran[1]);
					outcome.actions = Number(ran[2]);
				}

				try {
					try {
						if (settings.mail) {
							await prepareOutbox(sql, settings.backend);
							outcome.mail = await drainMail(sql, settings.backend, settings.mail);
						}
						await recordTick(sql, settings.backend, outcome);
					} finally {
						await sql.endRequest();
					}
				} catch {
					// The PHP leg finished or was skipped. The mail retry has its own durable state.
					sql.beginRequest('GET');
					return { error: 'job-state-unavailable' };
				}
				return outcome;
			}, settings.backend);
			if (!claim.ran) return responseJson({ error: 'cron-claimed' }, 503);
			return responseJson(claim.result, claim.result.error ? 502 : 200);
		} catch {
			const database = sql.connectionFailure?.();
			const failure = { error: 'cron-failed', phase: jobPhase, ...(database ? { database } : {}) };
			console.log(JSON.stringify({ event: 'bunny-cron-failed', ...failure }));
			return responseJson(failure, database ? 503 : 502);
		}
	}, { signal: request.signal, shedMs: 1000, priority: -1 });
	return tick === PHP_SHED ? responseJson({ error: 'busy' }, 503) : tick;
}

export async function handle(request, waitUntil) {
	const url = new URL(request.url);
	if (url.pathname === '/_jobs/tick' || url.pathname === '/_jobs/snapshot') return handleCron(request, url, config());
	const token = Deno.env.get('PROBE_TOKEN');
	const provided = request.headers.get('x-pagefeather-probe');
	const operator = !!(token && provided && await timingSafeEqualString(provided, token));
	const publicSite = token && Deno.env.get('BUNNY_PUBLIC_SITE') === '1' && Deno.env.get('PROBE_ENGINE_ONLY') !== '1';
	if (!operator && !publicSite) {
		return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } });
	}
	const settings = config();
	if (url.origin !== settings.origin) return responseJson({ error: 'unknown-origin' }, 404);
	if (url.pathname.startsWith('/_ops/')) {
		if (operator && request.method === 'GET' && url.pathname === '/_ops/status' && !settings.engineOnly) {
			return databaseStatus(settings);
		}
		return responseJson({ error: 'not-found' }, 404);
	}
	if (url.pathname.startsWith('/_jobs/')) {
		if (operator && url.pathname === '/_jobs/status' && settings.cron && request.method === 'GET') return cronStatus(settings);
		return responseJson({ error: 'not-found' }, 404);
	}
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
		if (key) return servePublicAsset(request, settings.publicAssetOrigin, key).catch(() => responseJson({ error: 'asset-unavailable' }, 502));
	}
	const body = await boundedRequestBody(request, url);
	if (body === null) return new Response('Request too large', { status: 413 });
	let pageCache;
	if (settings.cachePages && !operator && guestRequest(request, url)) {
		try {
			pageCache = await (await guestCache(settings)).lookup(url, request.headers);
			if (pageCache?.response) return guestResponse(pageCache.response, 'hit');
		} catch { console.log(JSON.stringify({ event: 'guest-cache-lookup-failed' })); }
	}
	const result = await queue.run(async () => {
		const requests = { assets: 0 };
		try {
			const cold = !runtime;
			runtime ??= await boot(settings, requests);
			const { handler, php, sql, jobs, bootMs, beginCacheRequest } = runtime;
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
			jobs.due = false;
			jobs.pageDirty = false;
			try {
				const headers = pageCache ? guestHeaders(request.headers) : Object.fromEntries(request.headers);
				delete headers['x-pagefeather-probe'];
				stripOperatorHeaders(headers, false);
				sealTokenHeaders(headers, false);
				sql.beginRequest(request.method);
				beginCacheRequest();
				page = await handler.request({
					url: settings.origin + url.pathname + url.search, method: request.method, headers, body,
				});
			} finally {
				phase = 'sql-cleanup';
				try { calls = await sql.endRequest(); }
				finally { await invalidateGuestPages(settings, jobs); }
			}
			phase = 'response';
			const dialFailure = sql.connectionFailure?.();
			if (dialFailure) {
				console.log(JSON.stringify({ event: 'bunny-mysql-unavailable', ...dialFailure }));
				return responseJson({ error: 'mysql-unavailable', ...(operator ? dialFailure : {}) }, 503);
			}
			if (jobs.due && settings.wake && page.httpStatusCode < 500 && waitUntil) {
				try { waitUntil(wakeCron(settings)); }
				catch { console.log(JSON.stringify({ event: 'cron-wake-unavailable' })); }
			}
			const headers = new Headers();
			for (const [name, values] of Object.entries(page.headers)) {
				for (const value of values) headers.append(name, value);
			}
			applyBrowserCachePolicy(request, page.httpStatusCode, headers);
			const cacheable = pageCache && !jobs.pageDirty && allowGuestResponse(page.httpStatusCode, headers, page.bytes.length);
			stripGuestMarker(headers);
			if (cacheable) {
				try {
					if (await pageCache.store(headers, page.bytes)) {
						return guestResponse(new Response(page.bytes, { headers }), 'miss');
					}
				} catch { console.log(JSON.stringify({ event: 'guest-cache-store-failed' })); }
			}
			if (operator) {
				headers.set('x-pagefeather-probe-cold', cold ? '1' : '0');
				if (release) headers.set('x-pagefeather-release', release.id);
				headers.set('x-pagefeather-boot-ms', String(cold ? bootMs : 0));
				headers.set('x-pagefeather-wasm-bytes', String(php[__private__dont__use].HEAPU8.length));
				headers.set('x-pagefeather-sql-requests', String(calls));
				headers.set('x-pagefeather-asset-requests', String(requests.assets));
			}
			const empty = request.method === 'HEAD' || [204, 205, 304].includes(page.httpStatusCode);
			return new Response(empty ? null : page.bytes, { status: page.httpStatusCode, headers });
		} catch (error) {
			return operator ? responseJson({ phase, error: errorCode(error) }, 502)
				: new Response(null, { status: 502, headers: { 'cache-control': 'no-store' } });
		}
	}, { signal: request.signal, shedMs: 30000 });
	return result === PHP_SHED ? responseJson({ error: 'busy' }, 503) : result;
}
