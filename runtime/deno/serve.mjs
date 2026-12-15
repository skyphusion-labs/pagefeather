import { createRequire } from 'node:module';
import { join } from 'node:path';
import { adminPathRefusal, handoffUrl, xmlrpcOff } from '../access-gate.mjs';
import { createLfs, mountLazyZip } from '../index/lazy-fs.mjs';
import { newStats } from '../index/pure.mjs';
import { INSTALL } from '../install-wordpress.mjs';
import { stripOperatorHeaders } from '../operator-headers.mjs';
import { installPhpBasicAuth } from '../php-auth.mjs';
import { createPhpLock, PHP_SHED } from '../php-lock.mjs';
import { installPhpSelf } from '../php-self.mjs';
import { phpSourcePath, strictIsFile } from '../php-source-guard.mjs';
import { refuseSocketsDecorator } from '../runtime-guards.mjs';
import { sealTokenHeaders } from '../token-headers.mjs';
import { serveUpload } from '../upload-scope.mjs';
import { publicAssets } from './assets.mjs';
import { connectLocalHttpSql } from './http-sql.mjs';
import { boundedRequestBody } from './request-body.mjs';
import { openDatabase } from './sqlite.mjs';

const require = createRequire(import.meta.url);
// The Emscripten loader uses require when the PHP bridge selects its Node host.
globalThis.require ??= require;
const { loadPHPRuntime, PHP, PHPRequestHandler, __private__dont__use } = require('@php-wasm/universal');
const runtime = new URL('../', import.meta.url);
const DOCROOT = '/wordpress';
const hostname = '127.0.0.1';

export async function boot(origin, salt, message, plugins, configure = null) {
	const loader = await import(new URL('vendor/php_8_3.mjs', runtime).href);
	const wasm = await WebAssembly.compile(await Deno.readFile(new URL('vendor/php_8_3.wasm', runtime)));
	const id = await loadPHPRuntime(loader, {
		ENV: { USE_ZEND_ALLOC: '0' },
		instantiateWasm(imports, done) {
			const instance = new WebAssembly.Instance(wasm, imports);
			done(instance, wasm);
			return instance.exports;
		},
		websocket: { decorator: refuseSocketsDecorator() },
	});
	const php = new PHP(id);
	installPhpBasicAuth(php);
	installPhpSelf(php);
	php.onMessage(message);
	const fs = php[__private__dont__use].FS;
	const site = await Deno.readFile(new URL('build/site.zip', runtime));
	mountLazyZip(fs, '/', site, createLfs(() => ({})), newStats());
	for (const name of plugins) {
		const plugin = await Deno.readFile(new URL('./' + name, import.meta.url));
		php.writeFile(DOCROOT + '/wp-content/mu-plugins/pagefeather-deno-' + name, plugin);
	}
	php.writeFile(DOCROOT + '/wp-runtime.php', `<?php
define( 'WP_HOME', '${origin}' );
define( 'WP_DEBUG', false );
define( 'DISALLOW_FILE_MODS', true );
define( 'JS_REAL_TRANSACTIONS', true );
define( 'R2_UPLOADS', true );
define( 'SKYPHUSION_HTTP_BRIDGE_OFF', true );
define( 'WP_HTTP_BLOCK_EXTERNAL', true );
foreach ( array( 'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT' ) as $key ) {
	define( $key, hash( 'sha256', '${salt}:' . $key ) );
}
unset( $key );
`);
	php.isFile = strictIsFile(fs, php.isFile.bind(php));
	if (configure) await configure(php);
	const handler = new PHPRequestHandler({
		php, documentRoot: DOCROOT, absoluteUrl: origin, cookieStore: false,
		getFileNotFoundAction: () => ({ type: 'internal-redirect', uri: '/index.php' }),
	});
	return { php, handler };
}

async function privateDatabase(path, install) {
	if (install) {
		try {
			const file = await Deno.open(path, { createNew: true, write: true, mode: 0o600 });
			file.close();
		} catch (error) {
			if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
		}
	}
	const file = await Deno.lstat(path);
	if (!file.isFile || file.mode === null) throw new Error('Expected a regular SQLite data file with Unix permissions');
	if ((file.mode & 0o7777) !== 0o600) await Deno.chmod(path, 0o600);
	return openDatabase(path);
}

async function run() {
	const flags = new Set(['--no-option-prime', '--no-schema-prefetch', '--prime-rest-terms', '--prefetch-driver-version', '--local-sql-mode']);
	const args = Deno.args.filter((arg) => !flags.has(arg));
	const [command, dataDir, portArg = '8000', sqlUrl] = args;
	const port = Number(portArg);
	if (args.length > 4 || !['install', 'serve'].includes(command) || !dataDir || !/^\d+$/.test(portArg) || port < 1 || port > 65535) {
		throw new Error('Usage: serve.mjs <install|serve> <data-directory> [port] [local-sql-url] ' + [...flags].map((flag) => '[' + flag + ']').join(' '));
	}
	const sqlToken = sqlUrl ? Deno.env.get('PAGEFEATHER_DENO_SQL_TOKEN') : undefined;
	if (sqlUrl && !/^[a-f0-9]{64}$/.test(sqlToken ?? '')) throw new Error('A local SQL fixture token is required');
	const httpSql = sqlUrl ? connectLocalHttpSql(sqlUrl, fetch, {
		prefetchSchema: command === 'serve' && !Deno.args.includes('--no-schema-prefetch'),
		prefetchDriverVersion: command === 'serve' && Deno.args.includes('--prefetch-driver-version'),
		localSqlMode: command === 'serve' && Deno.args.includes('--local-sql-mode'),
		token: sqlToken,
	}) : null;
	const plugins = [];
	if (command === 'serve' && httpSql) {
		if (!Deno.args.includes('--no-option-prime')) plugins.push('prime-options.php');
		if (Deno.args.includes('--prime-rest-terms')) plugins.push('prime-rest-terms.php');
	}
	const password = command === 'install' ? Deno.env.get('PAGEFEATHER_ADMIN_PASSWORD')?.trim() : undefined;
	if (command === 'install' && (!password || password.length < 12)) {
		throw new Error('Set PAGEFEATHER_ADMIN_PASSWORD to an admin password of at least 12 characters');
	}
	await Deno.mkdir(dataDir, { recursive: true, mode: 0o700 });
	const directory = await Deno.lstat(dataDir);
	if (!directory.isDirectory || directory.mode === null || (directory.mode & 0o077) !== 0) {
		throw new Error('The site data directory must be a directory with no group or other permissions (0700)');
	}
	const lock = await Deno.open(join(dataDir, 'site.lock'), { create: true, write: true, mode: 0o600 });
	try {
		await lock.lock(true);
		const saltPath = join(dataDir, 'salt');
		if (command === 'install') {
			const salt = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
			try {
				await Deno.writeTextFile(saltPath, salt, { createNew: true, mode: 0o600 });
			} catch (error) {
				if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
			}
		}
		const salt = await Deno.readTextFile(saltPath);
		if (!/^[0-9a-f]{64}$/.test(salt)) throw new Error('Invalid salt file in the site data directory');
		const origin = new URL(`http://${hostname}:${port}`).origin;
		const database = await privateDatabase(join(dataDir, 'wordpress.sqlite'), command === 'install');
		try {
			const message = httpSql ? (raw) => httpSql.message(raw, database.message) : database.message;
			const { php, handler } = await boot(origin, salt, message, plugins);
			const endRequest = async () => {
				try {
					return await httpSql?.endRequest();
				} finally {
					database.endRequest();
				}
			};
			if (command === 'install') {
				php.writeFile('/tmp/admin-password', password);
				php.writeFile('/tmp/admin-email', Deno.env.get('PAGEFEATHER_ADMIN_EMAIL') || 'admin@example.com');
				php.writeFile('/tmp/site-title', Deno.env.get('PAGEFEATHER_SITE_TITLE') || 'Pagefeather');
				php.writeFile('/tmp/site-timezone', 'UTC');
				const result = await php.run({ code: INSTALL }).finally(endRequest);
				const { installed } = JSON.parse(result.text);
				if (installed !== true && installed !== 'already') throw new Error('WordPress installation failed');
				console.log(installed === true ? 'WordPress installed.' : 'WordPress is already installed.');
				return;
			}
			const servePublicFile = await publicAssets(new URL('build/public/', runtime));
			const queue = createPhpLock({ staleAction: 'shed' });
			const server = Deno.serve({ hostname, port }, async (request) => {
				const url = new URL(request.url);
				const refused = adminPathRefusal(request.url);
				if (refused) return refused;
				if (url.origin !== origin || phpSourcePath(url.pathname) || xmlrpcOff(request.url)) {
					return new Response('Not Found', { status: 404 });
				}
				const asset = await servePublicFile(request, url.pathname);
				if (asset) return asset;
				const body = await boundedRequestBody(request, url);
				if (body === null) return new Response('request body too large', { status: 413 });
				const result = await queue.run(async () => {
					let response;
					try {
						if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith('/wp-content/uploads/')) {
							return await serveUpload(request, { MEDIA: database.media }, url);
						}
						const headers = Object.fromEntries(request.headers);
						stripOperatorHeaders(headers, false);
						sealTokenHeaders(headers, false);
						const rendered = await handler.request({
							url: handoffUrl(origin, url.pathname, url.search), method: request.method,
							headers, body,
						});
						const outgoing = new Headers();
						for (const [name, values] of Object.entries(rendered.headers)) {
							for (const value of values) outgoing.append(name, value);
						}
						const withoutBody = request.method === 'HEAD' || [204, 205, 304].includes(rendered.httpStatusCode);
						response = new Response(withoutBody ? null : rendered.bytes, {
							status: rendered.httpStatusCode, headers: outgoing,
						});
					} finally {
						const calls = await endRequest();
						if (httpSql && response) response.headers.set('x-pagefeather-sql-requests', String(calls));
					}
					return response;
				}, { signal: request.signal, shedMs: 30000 });
				return result === PHP_SHED ? new Response('Site busy', { status: 503 }) : result;
			});
			await server.finished;
		} finally {
			database.close();
		}
	} finally {
		lock.close();
	}
}

if (import.meta.main) await run();
