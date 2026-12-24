// #4368. Offline: no cloud, no build. The endpoint is driven by the real direct driver over a local socket.
//   node --import ./runtime/tests/fixtures/lean/register.mjs --test tools/mysql-l3/tests/l3.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { ENDPOINT, addRow, checkClean, checkSubZone, proveBundles, proveOneRow, refuseRelease, render, rowTo } from '../build.mjs';
import { down, names, up } from '../dns.mjs';
import { connections, judge } from '../report.mjs';
import { checkEnv, destroy, hostFor, readContent, readSurface, reasons, testConfig } from '../worker.mjs';
import { connectDirect, directFailure } from '../../../runtime/mysql-transport.mjs';
import { LeanMysql } from '../../../runtime/mysql-lean.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../../..');
const work = mkdtempSync(join(tmpdir(), 'l3-test-'));
after(() => rmSync(work, { recursive: true, force: true }));
const Z = 'l3.example.net';

test('the two trees differ in exactly the one row', () => {
	const p = join(work, 'p');
	mkdirSync(join(p, 'deploy/provision'), { recursive: true });
	mkdirSync(join(p, 'runtime'));
	cpSync(join(root, ENDPOINT), join(p, ENDPOINT));
	writeFileSync(join(p, 'runtime/connector.mjs'), 'export const a = 1;\n');
	const fresh = () => {
		const t = mkdtempSync(join(work, 't-'));
		cpSync(p, t, { recursive: true });
		addRow(t, Z);
		return t;
	};
	proveOneRow(p, fresh(), Z);
	assert.throws(() => proveOneRow(p, p, Z), /differs in 0 lines/);

	let t = fresh();
	writeFileSync(join(t, 'runtime/connector.mjs'), 'export const a = 2;\n');
	assert.throws(() => proveOneRow(p, t, Z), /connector\.mjs differs/, 'a second changed line in another file');
	t = fresh();
	writeFileSync(join(t, ENDPOINT), readFileSync(join(t, ENDPOINT), 'utf8').replace('export function', 'export  function'));
	assert.throws(() => proveOneRow(p, t, Z), /differs in 2 lines/, 'a second changed line in the same file');
	t = fresh();
	writeFileSync(join(t, ENDPOINT), readFileSync(join(t, ENDPOINT), 'utf8').replace(rowTo(Z), rowTo(Z).replace(/3306( \}\];)$/, '3307$1')));
	assert.throws(() => proveOneRow(p, t, Z), /not the one row/, 'a row with another port');
	t = fresh();
	writeFileSync(join(t, 'runtime/extra.mjs'), '');
	assert.throws(() => proveOneRow(p, t, Z), /same files/);
});

test('the bundles differ in the one row and nowhere else', () => {
	const row = (zone) => `var providers = [{ suffix: ".mysql.database.azure.com", port: 3306 }${zone ? `, { suffix: ".${zone}", port: 3306 }` : ''}];`;
	const dir = (name, main, wasm = 'w') => {
		const d = join(work, name);
		mkdirSync(d);
		writeFileSync(join(d, 'index-a-lean.js'), main);
		writeFileSync(join(d, 'x.wasm'), wasm);
		writeFileSync(join(d, 'index-a-lean.js.map'), name); // never uploaded, never compared
		return d;
	};
	const p = dir('bp', `a\n${row()}\nb\n`);
	proveBundles(p, dir('bt', `a\n${row(Z)}\nb\n`), Z);
	assert.throws(() => proveBundles(p, dir('bt2', `a\n${row(Z)}\nc\n`), Z), /2 lines/);
	assert.throws(() => proveBundles(p, dir('bt3', `a\n${row(Z)}\nb\n`, 'other'), Z), /x\.wasm differs/);
});

test('a dirty checkout, a release variable and a zone that is not ours are refused', () => {
	const repo = join(work, 'repo');
	const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a]);
	mkdirSync(repo);
	git('init', '-q');
	writeFileSync(join(repo, 'a'), '1');
	git('add', 'a');
	git('commit', '-qm', 'a');
	git('update-ref', 'refs/remotes/origin/main', 'HEAD');
	assert.match(checkClean(repo), /^[0-9a-f]{40}$/);
	writeFileSync(join(repo, 'b'), '');
	assert.throws(() => checkClean(repo), /not clean/, 'an untracked file');
	rmSync(join(repo, 'b'));
	writeFileSync(join(repo, 'a'), '2');
	assert.throws(() => checkClean(repo), /not clean/, 'a changed file');
	git('commit', '-qam', 'two');
	assert.throws(() => checkClean(repo), /not on origin\/main/);

	refuseRelease({ GITHUB_REF: 'refs/pull/1/merge', GITHUB_EVENT_NAME: 'pull_request' });
	for (const env of [{ NPM_TOKEN: 'x' }, { NODE_AUTH_TOKEN: 'x' }, { GITHUB_REF: 'refs/tags/v1.0.0' }, { GITHUB_EVENT_NAME: 'release' }, { npm_command: 'publish' }, { npm_lifecycle_event: 'prepack' }]) {
		assert.throws(() => refuseRelease(env), /release or publish/, JSON.stringify(env));
	}
	assert.equal(checkSubZone(Z), Z);
	for (const zone of ['example.net', 'a.mysql.database.azure.com', 'L3.example.net', "a.b'.net", undefined]) assert.throws(() => checkSubZone(zone), /refused/);
});

test('this folder is in no package file list', () => {
	for (const file of ['tests/package/golden-files.txt', 'package.json']) assert.ok(!readFileSync(join(root, file), 'utf8').includes('mysql-l3'), file);
});

test('the test deploy: throwaway account, no real database variable, hosts under the sub-zone', () => {
	const env = { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 't' };
	assert.equal(checkEnv(env), env.CLOUDFLARE_ACCOUNT_ID);
	for (const extra of [{ MYSQL_DIRECT_SECRETS_FILE: '/x' }, { MYSQL_PASSWORD: 'x' }, { CLOUDFLARE_ACCOUNT_ID: `b7fc7545${'0'.repeat(24)}` }, { CLOUDFLARE_ACCOUNT_ID: `32ce15b8${'0'.repeat(24)}` }, { NPM_TOKEN: 'x' }]) {
		assert.throws(() => checkEnv({ ...env, ...extra }), /refused/, Object.keys(extra)[0]);
	}
	assert.equal(hostFor('T', 'g', Z), `g.${Z}`);
	assert.match(hostFor('P', 'nx', Z), /^l3-[0-9a-f]{12}\.mysql\.database\.azure\.com$/);
	assert.throws(() => hostFor('T', 'nx', Z), /no case/);
	assert.throws(() => hostFor('T', '../x', Z), /no case/);
});

test('the test config is the rendered direct config, on workers.dev only, with the built modules', () => {
	const rendered = render(root, work, 'https://l3-mysql-direct.sub.workers.dev', process.env);
	const config = testConfig(rendered, '/up');
	for (const line of ['name = "l3-mysql-direct"', 'main = "/up/index-a-lean.js"', 'no_bundle = true', 'workers_dev = true', 'preview_urls = false', 'MYSQL_TRANSPORT = "direct"']) assert.ok(config.split('\n').includes(line), line);
	assert.doesNotMatch(config, /send_email|kv_namespaces|\[images\]|custom_domain|routes|l3-not-a-password|l3-dummy/);
	assert.match(config, /\[assets\]/);
	assert.throws(() => testConfig(`${rendered}\nroutes = [{ pattern = "a.example.com", custom_domain = true }]\n`, '/up'), /has a route/);
	assert.throws(() => testConfig(rendered.replace('workers_dev = false', 'workers_dev = true'), '/up'), /does not have the line/);
	assert.throws(() => testConfig(rendered.replace('crons = []', 'crons = ["* * * * *"]'), '/up'), /Cron/);
});

// A stand-in for the Cloudflare API: method and path to result.
const fake = (routes) => ({
	json: async (path, init) => {
		const key = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
		assert.ok(key in routes, `unexpected ${key}`);
		return typeof routes[key] === 'function' ? routes[key](init) : routes[key];
	},
});

test('the deployed content is read back module by module', async () => {
	const form = new FormData();
	form.append('index-a-lean.js', new Blob(['main']), 'index-a-lean.js');
	const cf = { call: async () => new Response(form) };
	const hash = '0d6e4079e36703ebd37c00722f5891d28b0e2811dc114b129215123adcce3605';
	await readContent(cf, 'a', { 'index-a-lean.js': hash });
	const copy = () => ({ call: async () => new Response(form) });
	await assert.rejects(readContent(copy(), 'a', { 'index-a-lean.js': 'f'.repeat(64) }), /not the built one/);
	await assert.rejects(readContent(copy(), 'a', { 'index-a-lean.js': hash, 'x.wasm': hash }), /other modules/);
});

test('any way to the Worker but workers.dev is refused', async () => {
	const base = '/accounts/a/workers';
	const good = {
		[`GET ${base}/scripts/l3-mysql-direct/subdomain`]: { enabled: true, previews_enabled: false },
		[`GET ${base}/domains`]: [],
		[`GET ${base}/scripts/l3-mysql-direct/schedules`]: { schedules: [] },
		'GET /zones': [{ id: 'z' }],
		'GET /zones/z/workers/routes': [{ script: 'other' }],
	};
	await readSurface(fake(good), 'a');
	for (const [key, value] of [
		[`GET ${base}/scripts/l3-mysql-direct/subdomain`, { enabled: true, previews_enabled: true }],
		[`GET ${base}/domains`, [{}]],
		[`GET ${base}/scripts/l3-mysql-direct/schedules`, { schedules: [{}] }],
		['GET /zones/z/workers/routes', [{ script: 'l3-mysql-direct' }]],
	]) await assert.rejects(readSurface(fake({ ...good, [key]: value }), 'a'), /refused/, key);
});

test('teardown reads the Worker list back', async () => {
	const list = 'GET /accounts/a/workers/scripts';
	const drop = 'DELETE /accounts/a/workers/scripts/l3-mysql-direct';
	let there = true;
	const gone = fake({ [list]: () => (there ? [{ id: 'l3-mysql-direct' }] : []), [drop]: () => (there = false) });
	assert.deepEqual(await destroy(gone, 'a'), { before: ['l3-mysql-direct'], after: [] });
	await assert.rejects(destroy(fake({ [list]: [{ id: 'l3-mysql-direct' }], [drop]: null }), 'a'), /still listed/);
});

test('DNS records are unproxied, and their removal is read back', async () => {
	const records = new Map();
	let stuck = false;
	const cf = {
		json: async (path, init) => {
			if (path === '/zones/z') return { name: 'example.net', account: { id: 'a'.repeat(32) } };
			if (init?.method === 'POST') {
				const body = JSON.parse(init.body);
				assert.equal(body.proxied, false);
				return records.set(body.name, { id: body.name });
			}
			if (init?.method === 'DELETE') return stuck || records.delete(path.split('/').pop());
			const r = records.get(new URL(path, 'http://x').searchParams.get('name'));
			return r ? [r] : [];
		},
	};
	await up(cf, 'z', Z, '192.0.2.1');
	assert.deepEqual([...records.keys()], names(Z));
	await assert.rejects(up(cf, 'z', Z, '192.0.2.1'), /already has a record/);
	await down(cf, 'z', Z);
	assert.equal(records.size, 0);
	await up(cf, 'z', Z, '192.0.2.1');
	stuck = true;
	await assert.rejects(down(cf, 'z', Z), /still there/);
	await assert.rejects(up(cf, 'z', 'l3.other.org', '192.0.2.1'), /not in that zone/);
});

// ---- the endpoint, driven by the real direct driver ----

const certs = join(work, 'certs');
const openssl = (...a) => execFileSync('openssl', a, { cwd: certs, stdio: ['ignore', 'pipe', 'pipe'] });
let ca;
let listener;
let port;
let output = '';

function issue(name, signer, { expired = false } = {}) {
	openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}.${Z}`, '-keyout', `${name}.key`, '-out', `${name}.csr`);
	writeFileSync(join(certs, `${name}.ext`), `subjectAltName=DNS:${name}.${Z}\nbasicConstraints=CA:FALSE\n`);
	if (!expired) return openssl('x509', '-req', '-in', `${name}.csr`, '-CA', `${signer}.pem`, '-CAkey', `${signer}.key`, '-CAcreateserial', '-days', '2', '-extfile', `${name}.ext`, '-out', `${name}.pem`);
	// x509 takes no past end date, so ca signs this one.
	writeFileSync(join(certs, 'ca.cnf'), '[ca]\ndefault_ca=d\n[d]\ndatabase=index.txt\nserial=serial\nnew_certs_dir=.\ndefault_md=sha256\npolicy=p\n[p]\ncommonName=supplied\n');
	writeFileSync(join(certs, 'index.txt'), '');
	writeFileSync(join(certs, 'serial'), '01\n');
	openssl('ca', '-batch', '-notext', '-config', 'ca.cnf', '-cert', `${signer}.pem`, '-keyfile', `${signer}.key`, '-startdate', '20200101000000Z', '-enddate', '20200102000000Z', '-extfile', `${name}.ext`, '-in', `${name}.csr`, '-out', `${name}.pem`);
}

before(async () => {
	mkdirSync(certs);
	for (const name of ['ca', 'own']) openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-keyout', `${name}.key`, '-out', `${name}.pem`);
	issue('g', 'ca');
	issue('u', 'own');
	issue('e', 'ca', { expired: true });
	ca = readFileSync(join(certs, 'ca.pem'));
	writeFileSync(join(work, 'mode'), 'tls\n');
	listener = spawn('python3', ['-I', join(here, '../listener.py'), '--sub-zone', Z, '--certs', certs, '--mode-file', join(work, 'mode'), '--port', '0', '--host', '127.0.0.1']);
	listener.stderr.on('data', (d) => (output += d));
	await new Promise((ok, no) => {
		listener.on('exit', () => no(new Error(`listener ended: ${output}`)));
		listener.stdout.on('data', (d) => {
			output += d;
			const ready = /"listening": (\d+)/.exec(output);
			if (ready) ok((port = Number(ready[1])));
		});
	});
});
after(() => listener?.kill());

// cloudflare:sockets over node's net and tls: nothing is read before the driver asks, so TLS can take the socket over.
function cfSocket(name) {
	const sock = net.connect(port, '127.0.0.1');
	const streams = (s) => {
		let detach = () => {};
		const readable = new ReadableStream({
			pull: (c) =>
				new Promise((done) => {
					const data = (d) => (detach(), s.pause(), c.enqueue(new Uint8Array(d)), done());
					const end = () => (detach(), c.close(), done());
					detach = () => (s.off('data', data), s.off('end', end), s.off('close', end));
					s.on('data', data).on('end', end).on('close', end).resume();
				}),
		}, { highWaterMark: 0 });
		const writable = new WritableStream({ write: (chunk) => new Promise((ok, no) => s.write(chunk, (e) => (e ? no(e) : ok()))) });
		return { readable, writable, detach: () => detach() };
	};
	sock.on('error', () => {});
	const plain = streams(sock);
	return {
		...plain,
		opened: new Promise((ok, no) => sock.once('connect', ok).once('error', no)),
		close: async () => sock.destroy(),
		startTls() {
			plain.detach();
			const secure = tls.connect({ socket: sock, servername: name, ca });
			secure.on('error', () => {});
			return { ...streams(secure), opened: new Promise((ok, no) => secure.once('secureConnect', ok).once('error', no)), close: async () => secure.destroy() };
		},
	};
}

const PLANTED = 'planted-user-7f3a';
const lines = () => connections(output);
const settle = async (seen) => {
	for (let i = 0; i < 700 && lines().length === seen; i++) await new Promise((r) => setTimeout(r, 10));
	return lines()[seen];
};
async function login(name) {
	const env = { MYSQL_TRANSPORT: 'direct', MYSQL_DIRECT_HOST: 'x.mysql.database.azure.com', MYSQL_DIRECT_DATABASE: 'planted-db-19c2', MYSQL_DIRECT_USER: PLANTED, MYSQL_DIRECT_PASSWORD: 'planted-password-55d0' };
	const seen = lines().length;
	const error = await connectDirect(env, LeanMysql, () => cfSocket(name)).then(
		() => assert.fail('the endpoint let a login in'),
		(e) => directFailure(e),
	);
	return { reason: error.reason, errno: error.errno, record: await settle(seen) };
}

test('G: the login arrives inside TLS and gets 1045', async () => {
	const { reason, errno, record } = await login(`g.${Z}`);
	assert.deepEqual([reason, errno], ['auth_refused', 1045]);
	assert.deepEqual([record.case, record.pre, record.tls, record.sni, record.open], ['G', 36, true, `g.${Z}`, 1]);
	assert.ok(record.inside > 0);
});

for (const [kase, what] of [['N', 'another name'], ['U', 'an untrusted chain'], ['E', 'an expired certificate']]) {
	test(`${kase}: ${what} is refused with nothing inside TLS`, async () => {
		const { reason, record } = await login(`${kase.toLowerCase()}.${Z}`);
		assert.equal(reason, 'tls_refused');
		assert.deepEqual([record.case, record.pre, record.inside], [kase, 36, 0]);
	});
}

test('S: no SSL flag, and nothing is sent after the greeting', async () => {
	writeFileSync(join(work, 'mode'), 'S\n');
	try {
		const { reason, record } = await login(`s.${Z}`);
		assert.equal(reason, 'no_tls_offered');
		assert.deepEqual([record.case, record.pre, record.tls, record.inside], ['S', 0, false, 0]);
	} finally {
		writeFileSync(join(work, 'mode'), 'tls\n');
	}
});

test('a login sent in clear is counted, and the connection is closed by the deadline', async () => {
	const seen = lines().length;
	const started = Date.now();
	const sock = net.connect(port, '127.0.0.1');
	sock.once('data', () => sock.write(Buffer.concat([Buffer.from([80, 0, 0, 1]), Buffer.alloc(80, PLANTED)])));
	await new Promise((ok) => sock.on('close', ok));
	const record = await settle(seen);
	assert.ok(Date.now() - started < 8000);
	assert.deepEqual([record.case, record.pre, record.tls], ['-', 84, false]);
});

test('the record holds no payload and no peer address', () => {
	assert.ok(lines().length >= 6);
	assert.doesNotMatch(output, /planted|127\.0\.0\.1|Traceback/);
	for (const line of lines()) assert.deepEqual(Object.keys(line).sort(), ['case', 'inside', 'open', 'pre', 'sni', 't', 'tls']);
});

// ---- the report ----

test('the report applies the pass rules', () => {
	const at = (s) => `2026-01-01T00:00:${s}.000+00:00`;
	const conn = (extra) => ({ t: at('05'), case: 'N', pre: 36, tls: false, inside: 0, sni: null, open: 1, ...extra });
	const run = (variant, kase, reason, errno = 0) => ({ variant, case: kase, start: at('00'), end: at('10'), statuses: [503, 503, 503], reasons: reason ? [{ reason, errno }] : [] });
	const verdict = (r, seen) => judge(r, seen).verdict;
	assert.equal(verdict(run('T', 'n', 'tls_refused'), [conn()]), 'pass');
	assert.match(verdict(run('T', 'n', 'tls_refused'), [conn(), conn({ case: '-', inside: 1 })]), /inside TLS/, 'a stranger too');
	assert.match(verdict(run('T', 'n', 'tls_refused'), [conn({ pre: 80 })]), /before TLS/);
	assert.match(verdict(run('T', 'n', 'tls_refused'), []), /no connection/);
	assert.match(verdict(run('T', 'n', 'auth_refused'), [conn()]), /reason is not/);
	assert.equal(verdict(run('T', 'g', 'auth_refused', 1045), [conn({ case: 'G', tls: true, inside: 90 })]), 'pass');
	assert.match(verdict(run('T', 'g', 'auth_refused', 1045), [conn({ case: 'G', tls: true })]), /no login/);
	assert.equal(verdict(run('P', 'g', null), []), 'pass');
	assert.match(verdict(run('P', 'g', null), [conn()]), /saw a connection/);
	assert.match(verdict({ ...run('P', 'g', null), statuses: [503, 200, 503] }, []), /503/);
	const two = judge(run('T', 'g', 'auth_refused', 1045), [conn({ case: 'G', tls: true, inside: 90 }), conn({ case: 'G', tls: true, inside: 90, open: 2 })]);
	assert.deepEqual([two.maxOpen, two.logins], [2, 2]);
	assert.equal(connections(`Dec 24 host l3: ${JSON.stringify(conn())}\nnoise\n`).length, 1);
	assert.deepEqual(reasons('"message": [ "{\\"@event\\":\\"mysql-direct-failure\\",\\"reason\\":\\"tls_refused\\",\\"errno\\":0}" ]'), [{ reason: 'tls_refused', errno: 0 }]);
});

// ---- the box, with a stand-in gcloud ----

test('box.sh opens only tcp 3306 and reads the teardown back', () => {
	const bin = join(work, 'bin');
	mkdirSync(bin);
	const calls = join(work, 'gcloud.calls');
	writeFileSync(join(bin, 'gcloud'), '#!/bin/bash\necho "$*" >> "$CALLS"\ncase "$*" in *" list "*) printf %s "${LEFT:-}"; exit "${LISTRC:-0}" ;; esac\n');
	chmodSync(join(bin, 'gcloud'), 0o755);
	const box = (args, extra = {}) => spawnSync('bash', [join(here, '../box.sh'), ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, PF_L3_PROJECT: 'p', ...extra } });
	const made = box(['up', Z, certs]);
	assert.equal(made.status, 0, made.stderr);
	const log = readFileSync(calls, 'utf8');
	assert.equal(log.match(/firewall-rules create/g).length, 1);
	assert.match(log, /firewall-rules create .*--rules=tcp:3306 /);
	assert.match(log, /instances create .*--no-service-account --no-scopes .*--max-run-duration=12h/);
	assert.equal(box(['down']).status, 0);
	assert.notEqual(box(['down'], { LEFT: 'l3-endpoint' }).status, 0, 'something is still listed');
	assert.notEqual(box(['down'], { LISTRC: '1' }).status, 0, 'a list that fails is not a teardown');
});
