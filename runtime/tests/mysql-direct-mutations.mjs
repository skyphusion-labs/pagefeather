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
const entryTest = 'runtime/tests/mysql-entry.test.mjs';
const full = 'runtime/index-a.js';
const lean = 'runtime/index-a-lean.js';
const bridge = 'runtime/mysql-bridge.js';
const counts = 'runtime/tests/mysql-direct-connections.test.mjs';
const versions = 'runtime/page-versions.mjs';
const intent = 'runtime/upload-intent.mjs';
const tickFile = 'runtime/index/object-request.mjs';
const entries = '#4320 entry fetch guards';
const matrix = '#3748 only one complete transport';
const cases = [
	[policy, " || (mode === 'direct' && !lean)", '', '#4320 full transport matrix'],
	[full, 'guardMysql(env, () => fetchSite(req, env, ctx), false)', 'fetchSite(req, env, ctx)', entries],
	[full, 'guardMysql(this.env, () => super.fetch(req), false)', 'super.fetch(req)', entries],
	[bridge, "mysqlTransport(env) !== 'hyperdrive'", 'false', '#4320 full bridge refuses'],
	[lean, 'guardMysql(env, () => fetchSite(req, env, ctx))', 'fetchSite(req, env, ctx)', entries],
	...['Pages', 'PhpRuntime'].map(name => {
		const prefix = `export class ${name} extends Base${name === 'Pages' ? 'Pages' : 'Runtime'} {\n\tfetch(req) {\n\t\treturn `;
		return [lean, prefix + 'guardMysql(this.env, () => super.fetch(req))', prefix + 'super.fetch(req)', entries];
	}),
	[driver, ' || p.length !== 2', '', '#4320 AuthMoreData length'],
	['runtime/connector.mjs', ' || e.noRetry', '', '#4320 no retry outside a request'],
	[driver, ' && !connection', '', '#4320 class 08'],
	[driver, ' || (this.ending && payload !== this.quitPacket)', '', '#4320 only the pending quit'],
	['runtime/mysql-lean-bridge.js', ' || lostSession.has(e.errno)', '', '#4323 login, lost connection'],
	[policy, 'await tls.opened;', 'void tls.opened.catch(() => {});', '#3748 refuse downgrade'],
	[driver, '!this.tlsStarted && payload !== this.sslRequest', 'false', '#3748 a login cannot'],
	// #4441: the two halves of the old early proof, and the proof in the packet reader.
	[policy, 'client.tlsStarted = true;', 'client.tlsStarted = client.tlsProved = true;', '#4322 direct failures'],
	[policy, 'client.tlsStarted = true;', "client.tlsStarted = true; client.directPhase = 'tcp_refused';", '#4322 direct failures'],
	[driver, 'this.tlsProved = true;', '', '#4322 direct failures'],
	[driver, "this.directPhase = 'tcp_refused'; // from here", "// from here", '#4322 direct failures'],
	[policy, ' && !client?.tlsStarted', '', '#4322 direct failures'],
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
	[versions, " && env.MYSQL_TRANSPORT !== 'direct'", '', '#4321 page versions are off'],
	[intent, 'if (held !== null && clock() - held.since < held.ms) return null;', '', '#4321 a second sweep'],
	[intent, 'if (mine !== null && held === mine) held = null;', '', '#4321 a sweep that throws'],
	[intent, 'clock() - mine.since < SWEEP_ASK_MS ? query(sql)', 'true ? query(sql)', '#4321 a sweep that never settles'],
	[tickFile, 'checkPlace.release(mine);', '', '#4321 the idle check of a tick'],
	['runtime/mysql-lean-bridge.js', 'if (!reported.has(error))', 'if (true)', '#4322 direct failures'],
	['runtime/mysql-fault.mjs', '|mysql: query timed out', '', '#4877 a timed-out write is sent once'],
	[policy, 'refusal(state.error.capFull, state.unknownWrite)', 'refusal(state.error.capFull)', '#4877 direct'],
	['runtime/mysql-lean-bridge.js', ' && (commits || mayHaveSaved(sql))) noteUnknownWrite()', ') noteUnknownWrite()', '#4877 direct'],
	['runtime/mysql-lean-bridge.js', '(commits || mayHaveSaved(sql))', 'mayHaveSaved(sql)', '#4877 a BEGIN that would commit'],
	['runtime/mysql-fault.mjs', "String(sql || '').slice(0, HEAD)", "String(sql || '')", '#4877 direct: a statement of 9 MB'],
	['runtime/mysql-lean-bridge.js', ' && !CAP_ERRNOS.has(e && e.errno)', '', '#4877 direct: the statement'],
];
function run(name, changed) {
	const result = spawnSync(process.execPath, ['--import', './runtime/tests/fixtures/lean/register.mjs',
		'--test', '--test-reporter=tap', '--test-name-pattern=' + name, name.startsWith('#4320') ? entryTest : name.startsWith('#4321') ? counts : test],
		{ cwd: root, encoding: 'utf8', timeout: 30000 });
	const line = result.stdout?.split('\n').find(s => /^(not )?ok /.test(s) && s.includes(name));
	assert.ok(line && !line.includes('# SKIP') && line.startsWith(changed ? 'not ok ' : 'ok ') &&
		result.status === (changed ? 1 : 0), result.stdout + result.stderr);
	console.log(line);
}
try {
	mkdirSync(join(root,'runtime/tests'),{ recursive:true });
	mkdirSync(join(root,'runtime/index'),{ recursive:true });
	for (const dir of ['runtime/php','tests/a2']) mkdirSync(join(root,dir),{ recursive:true });
	for (const path of ['deploy','runtime/tests/fixtures']) symlinkSync(resolve(path),join(root,path),'dir');
	for (const path of [test,entryTest,counts,versions,intent,tickFile,full,lean,bridge,driver,policy,'runtime/package.json','runtime/tests/require-env.mjs',
		'runtime/connector.mjs','runtime/mysql-lean-bridge.js','runtime/mysql-fault.mjs','runtime/versions-guard.mjs',
		'runtime/write-loss.mjs','runtime/object-error.mjs','runtime/undo-log.mjs','runtime/undo-legacy.mjs','runtime/r2-owned-prefix.mjs','runtime/php-header-key.mjs','runtime/php/hyperdrive-db.php',
		'tests/a2/txn-state-cases.json']) {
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
