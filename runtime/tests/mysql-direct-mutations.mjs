// CI only. Each change must break the named real bridge test. Never edit the checkout.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = mkdtempSync(join(tmpdir(), 'pf-mysql-direct-'));
const driver = 'runtime/mysql-lean.js';
const policy = 'runtime/mysql-transport.mjs';
const test = 'runtime/tests/mysql-lean-bridge.test.mjs';
const matrix = '#3748 only one complete transport';
const cases = [
	[policy, 'await tls.opened;', 'void tls.opened.catch(() => {});', '#3748 refuse downgrade'],
	[driver, '!this.verified && payload !== this.sslRequest', 'false', '#3748 a login cannot'],
	[policy, "'MYSQL_TRANSPORT' in env", 'false', matrix],
	[policy, "env.MYSQL_TRANSPORT : 'hyperdrive'", "env.MYSQL_TRANSPORT : 'direct'", matrix],
	[policy, "mode !== 'direct'", 'false', matrix],
	[policy, "'HYPERDRIVE' in env", 'false', matrix],
	[policy, "env.HYPERDRIVE && typeof env.HYPERDRIVE === 'object'", 'true', matrix],
	[policy, '!keys.some(k => k in env)', 'true', matrix],
	[policy, 'keys.every(k =>', 'keys.some(k =>', matrix],
	[policy, 'env[k].trim().length', 'true', matrix],
	[policy, 'directEndpoint(env.MYSQL_DIRECT_HOST) ? mode', 'true ? mode', matrix],
	[policy, "if (!probeCodes.has(reason)) reason = 'tcp_refused';", '', '#4322 configuration and closed reason set'],
	[policy, 'if (!failures.has(e)) return unavailable;', '', '#4322 direct failures'],
	[driver, 'greetingSeq === 0 && ', '', '#4322 direct failures'],
	['runtime/mysql-lean-bridge.js', 'if (!reported.has(error))', 'if (true)', '#4322 direct failures'],
];
function run(name, changed) {
	const result = spawnSync(process.execPath, ['--import', './runtime/tests/fixtures/lean/register.mjs',
		'--test', '--test-reporter=tap', '--test-name-pattern=' + name, test],
		{ cwd: root, encoding: 'utf8', timeout: 30000 });
	const line = result.stdout?.split('\n').find(s => /^(not )?ok /.test(s) && s.includes(name));
	assert.ok(line && !line.includes('# SKIP') && line.startsWith(changed ? 'not ok ' : 'ok ') &&
		result.status === (changed ? 1 : 0), result.stdout + result.stderr);
	console.log(line);
}
try {
	mkdirSync(join(root,'runtime/tests'),{ recursive:true });
	for (const path of ['deploy','runtime/tests/fixtures']) symlinkSync(resolve(path),join(root,path),'dir');
	for (const path of [test,driver,policy,'runtime/package.json','runtime/tests/require-env.mjs',
		'runtime/connector.mjs','runtime/mysql-lean-bridge.js','runtime/mysql-fault.mjs','runtime/versions-guard.mjs']) {
		copyFileSync(path,join(root,path));
	}
	for (const name of new Set(cases.map(c => c[3]))) run(name,false);
	for (const [file, from, to, name] of cases) {
		const source = readFileSync(file,'utf8');
		assert.equal(source.split(from).length,2,from);
		writeFileSync(join(root,file),source.replace(from,to));
		run(name,true);
		writeFileSync(join(root,file),source);
	}
} finally {
	rmSync(root,{ recursive:true, force:true });
}
