// pagefeather#4962: what code-lock-e2e.sh prints when a check fails. No server and no network:
// `curl` is a stub on PATH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = fileURLToPath(new URL('./code-lock-why.sh', import.meta.url));

function run(script, { body = '', log = '', http = '200' } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'code-lock-why.'));
	try {
		writeFileSync(join(dir, 'body'), body);
		writeFileSync(join(dir, 'log'), log);
		writeFileSync(join(dir, 'curl'), `#!/bin/sh\nprintf ${http}\n`);
		chmodSync(join(dir, 'curl'), 0o755);
		return execFileSync('bash', ['-c', `. "$0"; ${script}`, lib], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const report = (opts) => run('code_lock_report 500 body log', opts);
const cause = (opts, status = 500) => run(`code_lock_cause ${status} body`, opts);
const rest = (code) => JSON.stringify({ code, message: 'm', data: { status: 500 } });

test('a REST error prints its status, code and message, also after PHP output', () => {
	const out = report({ body: '<b>Warning</b>: x in y\n{"code":"download_failed","message":"Download failed. <a href=\\"https://x.test/a?k=v\\">x</a>","data":{"status":500}}' });
	assert.match(out, /status: 500/);
	assert.match(out, /answer: before the JSON: Warning : x in y/);
	assert.match(out, /answer: code=download_failed message=Download failed\. x/);
});

test('a page body prints its text, with no script and no attribute', () => {
	const out = report({ body: '<html><script>var n={"nonce":"abc123"};</script><input value="def456"><p>There has been a critical error</p></html>' });
	assert.match(out, /answer: There has been a critical error/);
	assert.doesNotMatch(out, /abc123|def456/);
});

test('dev.log error lines are printed, without build warnings, credentials or URL queries', () => {
	const out = report({
		log: [
			'▲ [WARNING] a build failed to be quiet',
			'{"m":"php-run-threw","wasmMiB":128}',
			'Error: fetch failed https://x.test/a?sig=abc',
			'error cookie: wordpress_logged_in=abc',
			'GET /ok 200',
		].join('\n'),
	});
	assert.match(out, /dev\.log: \{"m":"php-run-threw"/);
	assert.match(out, /dev\.log: Error: fetch failed https:\/\/x\.test\/a\?\.\.\./);
	assert.doesNotMatch(out, /WARNING|sig=|wordpress_logged_in|GET \/ok/);
});

test('a log with no error line says so', () => {
	assert.match(report({ log: 'GET / 200\n' }), /dev\.log: no error line/);
});

test('the control names wordpress.org only when this host gets no answer from it', () => {
	assert.match(cause({ body: rest('download_failed'), http: '000' }), /cause: wordpress\.org did not answer this host/);
	assert.match(cause({ body: rest('download_failed') }), /cause: the engine did not download/);
	assert.match(cause({ body: rest('plugins_api_failed') }), /cause: the engine got no answer from api\.wordpress\.org/);
	assert.match(cause({ body: rest('copy_failed_pclzip') }), /cause: the package arrived; unzip or write failed/);
	assert.match(cause({ body: rest('fs_unavailable') }), /cause: the engine gave WordPress no writable filesystem/);
	assert.match(cause({ body: 'internal error' }), /cause: a PHP run threw/);
	assert.match(cause({ body: 'x' }, 503), /cause: the Worker refused the request/);
	assert.match(cause({ body: 'x' }), /cause: not known/);
});

test('the end-to-end script prints the reason for every failed check', () => {
	const e2e = readFileSync(new URL('./code-lock-e2e.sh', import.meta.url), 'utf8');
	assert.match(e2e, /\. tests\/code-lock-why\.sh/);
	assert.match(e2e, /code_lock_report "\$\{3:-\}"/);
	assert.match(e2e, /code_lock_cause "\$T"/);
});
