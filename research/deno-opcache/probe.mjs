import { createRequire } from 'node:module';
import { join } from 'node:path';
import { boot } from '../../runtime/deno/serve.mjs';
import { openDatabase } from '../../runtime/deno/sqlite.mjs';
import { createLfs, lazyFile } from '../../runtime/index/lazy-fs.mjs';
import { newStats, zipEntries } from '../../runtime/index/pure.mjs';

const require = createRequire(new URL('../../runtime/package.json', import.meta.url));
const { setPhpIniEntries, __private__dont__use } = require('@php-wasm/universal');
const { zipSync } = require('fflate');
const cacheDir = '/internal/shared/opcache';
const blacklist = '/internal/shared/deno-opcache-blacklist.txt';
const denied = new Set(['wp-runtime.php', 'wp-config.php']);
const [mode, data, archive, memory = '48', workload = 'home'] = Deno.args;
if (!['default', 'shared', 'empty', 'prime', 'load', 'stored'].includes(mode) || !data || !archive || Deno.args.length > 5 ||
	!['home', 'mixed'].includes(workload) ||
	!/^\d+$/.test(memory) || Number(memory) < 8 || Number(memory) > 48) {
	throw new Error('Expected a mode, disposable site directory, and scratch archive path');
}

function sourcePath(name) {
	const parts = name.split('/');
	if (parts.length < 3 || !/^[a-f0-9]{32}$/.test(parts[0]) || parts[1] !== 'wordpress' ||
		parts.slice(2).some((part) => !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part)) ||
		!name.endsWith('.php.bin')) return null;
	const source = parts.slice(2).join('/').slice(0, -4);
	if (denied.has(source) || source.startsWith('wp-content/uploads/')) return null;
	return '/wordpress/' + source;
}

const lfs = createLfs(() => ({ FILE_TRACE: 'on' }));
const stats = newStats();
let cacheFiles = 0;
async function configure(php) {
	const fs = php[__private__dont__use].FS;
	fs.mkdirTree(cacheDir);
	php.writeFile(blacklist, '/internal/eval.php\n/wordpress/wp-runtime.php\n/wordpress/wp-config.php\n');
	await setPhpIniEntries(php, {
		'opcache.enable': '1',
		'opcache.enable_cli': '1',
		'opcache.blacklist_filename': blacklist,
		'opcache.file_cache': mode === 'shared' ? '' : cacheDir,
		'opcache.file_update_protection': '0',
		'opcache.validate_timestamps': '0',
		'opcache.file_cache_only': '0',
		'opcache.memory_consumption': memory,
		'opcache.interned_strings_buffer': '4',
		'opcache.max_accelerated_files': '4000',
	});
	if (mode !== 'load' && mode !== 'stored') return;
	for (const entry of zipEntries(await Deno.readFile(archive))) {
		if (!sourcePath(entry.name)) throw new Error('Unexpected entry in the local OPcache archive');
		const destination = cacheDir + '/' + entry.name;
		fs.mkdirTree(destination.slice(0, destination.lastIndexOf('/')));
		lazyFile(fs, destination, entry, 'opcache', lfs, stats);
		cacheFiles++;
	}
	if (!cacheFiles) throw new Error('The OPcache archive is empty');
}

async function saveCache(php) {
	const files = {};
	function walk(dir) {
		for (const name of php.listFiles(dir)) {
			const path = dir + '/' + name;
			if (php.isDir(path)) {
				walk(path);
				continue;
			}
			const entry = path.slice(cacheDir.length + 1);
			const source = sourcePath(entry);
			if (source && php.isFile(source)) files[entry] = php.readFileAsBuffer(path);
		}
	}
	walk(cacheDir);
	cacheFiles = Object.keys(files).length;
	if (!cacheFiles) throw new Error('Deno produced no eligible OPcache files');
	await Deno.writeFile(archive, zipSync(files, { level: 6 }), { createNew: true, mode: 0o600 });
	await Deno.writeFile(archive + '.stored', zipSync(files, { level: 0 }), { createNew: true, mode: 0o600 });
}

const origin = 'http://127.0.0.1:8000';
const salt = await Deno.readTextFile(join(data, 'salt'));
if (!/^[a-f0-9]{64}$/.test(salt)) throw new Error('Expected a disposable site salt');
const database = openDatabase(join(data, 'wordpress.sqlite'));
try {
	const started = performance.now();
	const { php, handler } = await boot(origin, salt, database.message, [], mode === 'default' ? null : configure);
	const bootMs = performance.now() - started;
	const bootRss = Deno.memoryUsage().rss;
	lfs.fileTrace.begin({});
	const requestStart = performance.now();
	const response = await handler.request({ url: origin + '/', method: 'GET' });
	database.endRequest();
	const requestMs = performance.now() - requestStart;
	const pageRss = Deno.memoryUsage().rss;
	const wasmBytes = php[__private__dont__use].HEAPU8.length;
	const reads = lfs.fileTrace.end({}).reads.filter(([path]) => path.startsWith('opcache:'));
	if (response.httpStatusCode !== 200 || !new TextDecoder().decode(response.bytes).includes('Hello world!')) {
		throw new Error('The first home page did not render');
	}
	if (mode === 'prime') await saveCache(php);
	if ((mode === 'load' || mode === 'stored') && !reads.length) throw new Error('PHP did not read the prebuilt cache');
	const warmStart = performance.now();
	const warm = await handler.request({ url: origin + '/', method: 'GET' });
	database.endRequest();
	const warmMs = performance.now() - warmStart;
	if (warm.httpStatusCode !== 200 || !new TextDecoder().decode(warm.bytes).includes('Hello world!')) {
		throw new Error('The warm home page did not render');
	}
	if (workload === 'mixed') {
		for (const [path, marker] of [['/wp-login.php', 'name="log"'], ['/?rest_route=/wp/v2/posts', 'Hello world!']]) {
			const page = await handler.request({ url: origin + path, method: 'GET' });
			database.endRequest();
			if (page.httpStatusCode !== 200 || !new TextDecoder().decode(page.bytes).includes(marker)) {
				throw new Error('The mixed-route probe failed for ' + path);
			}
		}
	}
	const finalWasmBytes = php[__private__dont__use].HEAPU8.length;
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', response.bytes)).toHex();
	const status = JSON.parse((await php.run({ code: `<?php
$status = function_exists('opcache_get_status') ? opcache_get_status(false) : false;
echo json_encode(isset($status['opcache_statistics']['num_cached_scripts'], $status['cache_full']) ? array(
    'cached' => $status['opcache_statistics']['num_cached_scripts'],
    'full' => $status['cache_full'],
) : null);
` })).text);
	console.log(JSON.stringify({
		mode, bootMs, requestMs, warmMs, bootRss, pageRss, wasmBytes, finalWasmBytes,
		cacheFiles, cacheReads: reads.length, digest, status,
	}));
} finally {
	database.close();
}
