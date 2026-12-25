// #4368. Offline: no cloud, no build. The endpoint is driven by the real direct driver over a local socket.
//   node --import ./runtime/tests/fixtures/lean/register.mjs --test tools/mysql-l3/tests/l3.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { ENDPOINT, Refusal, addRow, checkClean, checkSubZone, proveBundles, proveOneRow, refuseRelease, render, rowTo } from '../build.mjs';
import { checkZoneEnv, down, names, up } from '../dns.mjs';
import { certificates, connections, firewall, judge, report } from '../report.mjs';
import { chains, check, make, remove } from '../certs.mjs';
import { checkEnv, checkReach, childEnv, clean, destroy, events, perRequest, hostFor, readContent, readSurface, reasons, testConfig } from '../worker.mjs';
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

test('the test deploy: the one named account, no real database variable, hosts under the sub-zone', () => {
	const env = { PF_L3_ACCOUNT: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 't' };
	assert.equal(checkEnv(env), env.PF_L3_ACCOUNT);
	for (const extra of [
		{ MYSQL_DIRECT_SECRETS_FILE: '/x' }, { MYSQL_PASSWORD: 'x' }, { NPM_TOKEN: 'x' },
		{ PF_L3_ACCOUNT: `fabcb25d${'0'.repeat(24)}` }, { PF_L3_ACCOUNT: `b7fc7545${'0'.repeat(24)}` },
		{ PF_L3_ACCOUNT: 'aaaaaaaa' }, { CLOUDFLARE_ACCOUNT_ID: 'b'.repeat(32) },
	]) {
		assert.throws(() => checkEnv({ ...env, ...extra }), /refused/, JSON.stringify(extra));
	}
	const booking = 'https://github.com/skyphusion-labs/pagefeather/issues/4039#issuecomment-1234';
	const paid = `32ce15b8${'0'.repeat(24)}`;
	assert.equal(checkEnv({ ...env, PF_L3_ACCOUNT: paid, PF_L3_BOOKING: booking }), paid);
	for (const extra of [{}, { PF_L3_BOOKING: '' }, { PF_L3_BOOKING: booking.replace('4039', '4040') }]) assert.throws(() => checkEnv({ ...env, PF_L3_ACCOUNT: paid, ...extra }), /PF_L3_BOOKING/);
	assert.throws(() => checkEnv({ CLOUDFLARE_ACCOUNT_ID: paid, CLOUDFLARE_API_TOKEN: 't', PF_L3_BOOKING: booking }), /PF_L3_ACCOUNT/);
	assert.throws(() => checkEnv({ ...env, PF_L3_ACCOUNT: '32ce15b8', PF_L3_BOOKING: booking }), /full id/);
	for (const other of ['b7fc7545', 'fabcb25d']) assert.throws(() => checkEnv({ ...env, PF_L3_ACCOUNT: `${other}${'0'.repeat(24)}`, PF_L3_BOOKING: booking }), /production or a conformance/, other);
	for (const name of ['HYPERDRIVE_ID', 'TF_VAR_password', 'AZURE_SECRETS_FILE']) assert.throws(() => checkEnv({ ...env, [name]: 'x' }), /real database variable/, name);
	const child = childEnv({ ...env, HOME: '/h', PATH: '/p', TMPDIR: '/t', LANG: 'C', NPM_TOKEN: 'x', MYSQL_PASSWORD: 'x' }, env.PF_L3_ACCOUNT);
	assert.deepEqual(Object.keys(child).sort(), ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'HOME', 'LANG', 'PATH', 'TMPDIR']);
	assert.throws(() => checkEnv({ CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 't' }), /PF_L3_ACCOUNT/, 'the account is named apart');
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

const reach = (...ids) => ({ 'GET /accounts': ids.map((id) => ({ id })) });

test('a token that reaches another account is refused, and nothing is deleted', async () => {
	await checkReach(fake(reach('a')), 'a');
	for (const ids of [['b'], ['a', 'b'], []]) {
		await assert.rejects(checkReach(fake(reach(...ids)), 'a'), /must reach the allowed one only/, ids.join());
		await assert.rejects(destroy(fake(reach(...ids)), 'a'), /must reach the allowed one only/, ids.join());
	}
});

test('teardown reads the Worker list back', async () => {
	const list = 'GET /accounts/a/workers/scripts';
	const drop = 'DELETE /accounts/a/workers/scripts/l3-mysql-direct';
	let there = true;
	const gone = fake({ ...reach('a'), [list]: () => (there ? [{ id: 'l3-mysql-direct' }] : []), [drop]: () => (there = false) });
	assert.deepEqual(await destroy(gone, 'a'), { before: ['l3-mysql-direct'], after: [] });
	await assert.rejects(destroy(fake({ ...reach('a'), [list]: [{ id: 'l3-mysql-direct' }], [drop]: null }), 'a'), /still listed/);
});

test('DNS: the named zone, unproxied records with the run mark, and only those are deleted', async () => {
	const env = { PF_L3_ZONE_ID: 'c'.repeat(32), PF_L3_ZONE_ACCOUNT: 'a'.repeat(32), PF_L3_DNS_TOKEN: 't' };
	const zone = checkZoneEnv(env);
	for (const extra of [{ PF_L3_ZONE_ID: '' }, { PF_L3_ZONE_ACCOUNT: '' }, { PF_L3_ZONE_ACCOUNT: `32ce15b8${'0'.repeat(24)}` }]) {
		assert.throws(() => checkZoneEnv({ ...env, ...extra }), /refused/, JSON.stringify(extra));
	}
	const records = new Map();
	let stuck = false;
	let owner = zone.account;
	const cf = {
		json: async (path, init) => {
			if (path === `/zones/${zone.id}`) return { name: 'example.net', account: { id: owner } };
			if (init?.method === 'POST') {
				const body = JSON.parse(init.body);
				assert.equal(body.proxied, false);
				return records.set(body.name, { id: body.name, name: body.name, comment: body.comment });
			}
			if (init?.method === 'DELETE') return stuck || records.delete(path.split('/').pop());
			const r = records.get(new URL(path, 'http://x').searchParams.get('name'));
			return r ? [r] : [];
		},
	};
	for (const name of [`_acme-challenge.g.${Z}`, `_acme-challenge.e.${Z}`]) {
		records.set(name, { id: name, name });
		await assert.rejects(down(cf, zone, Z, 'run-1'), /is still there, remove it by hand/, name);
		records.delete(name);
	}
	await up(cf, zone, Z, '192.0.2.1', 'run-1');
	assert.deepEqual([...records.keys()], names(Z));
	assert.equal(records.get(`g.${Z}`).comment, 'pf-l3 run-1');
	await assert.rejects(up(cf, zone, Z, '192.0.2.1', 'run-1'), /already has a record/);
	await assert.rejects(down(cf, zone, Z, 'run-2'), /nothing was deleted/);
	records.get(`e.${Z}`).comment = null;
	await assert.rejects(down(cf, zone, Z, 'run-1'), (e) => e.message.includes(`do not carry this run's mark: e.${Z}`));
	assert.equal(records.size, 5, 'one unmarked record stops the whole removal');
	records.get(`e.${Z}`).comment = 'pf-l3 run-1';
	await assert.rejects(down(cf, zone, Z, undefined), /--mark/);
	await down(cf, zone, Z, 'run-1');
	assert.equal(records.size, 0);
	await up(cf, zone, Z, '192.0.2.1', 'run-1');
	stuck = true;
	await assert.rejects(down(cf, zone, Z, 'run-1'), /still there/);
	await assert.rejects(up(cf, zone, 'l3.other.org', '192.0.2.1', 'run-1'), /not in that zone/);
	owner = 'd'.repeat(32);
	await assert.rejects(down(cf, zone, Z, 'run-1'), /another account/);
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
	writeFileSync(join(certs, 'ca.cnf'), '[ca]\ndefault_ca=d\n[d]\ndatabase=index.txt\nserial=serial\nnew_certs_dir=.\ndefault_md=sha256\npolicy=p\nunique_subject=no\n[p]\ncommonName=supplied\n');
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
	// `platform`: the order of the socket from startTls() on Workers (#4687). A write resolves at once,
	// and a refused certificate gives no error: the read just ends.
	const streams = (s, platform = false) => {
		let detach = () => {};
		const readable = new ReadableStream({
			pull: (c) =>
				new Promise((done) => {
					if (platform && (s.destroyed || s.readableEnded)) return (c.close(), done());
					const data = (d) => (detach(), s.pause(), c.enqueue(new Uint8Array(d)), done());
					const end = () => (detach(), c.close(), done());
					detach = () => (s.off('data', data), s.off('end', end), s.off('close', end));
					s.on('data', data).on('end', end).on('close', end).resume();
				}),
		}, { highWaterMark: 0 });
		const writable = new WritableStream({ write: (chunk) => (platform ? void s.write(chunk, () => {})
			: new Promise((ok, no) => s.write(chunk, (e) => (e ? no(e) : ok())))) });
		return { readable, writable, detach: () => detach() };
	};
	sock.on('error', () => {});
	const plain = streams(sock);
	let endPlain;
	return {
		...plain,
		closed: new Promise((ok) => { endPlain = ok; }),
		opened: new Promise((ok, no) => sock.once('connect', ok).once('error', no)),
		close: async () => sock.destroy(),
		startTls() {
			plain.detach();
			const secure = tls.connect({ socket: sock, servername: name, ca });
			secure.on('error', () => {});
			endPlain();
			// opened does not wait for the certificate, as measured on Workers (#4687).
			return { ...streams(secure, true), opened: Promise.resolve({}),
				closed: new Promise((ok) => secure.once('close', () => ok())), close: async () => secure.destroy() };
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
	assert.match(record.tlsv, /^TLSv1\.[23]$/);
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
	for (const line of lines()) assert.deepEqual(Object.keys(line).sort(), ['case', 'inside', 'open', 'pre', 'sni', 't', 'tls', 'tlsv']);
});

// ---- the report ----

const rec = { P: { sha256: 'p'.repeat(64) }, T: { sha256: 't'.repeat(64) } };
const at = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const conn = (extra) => ({ t: at(5), case: 'N', pre: 36, tls: false, inside: 0, sni: null, open: 1, ...extra });
const run = (variant, kase, reason, errno = 0, from = 0) => {
	const one = reason ? [{ reason, errno }] : [];
	return { variant, case: kase, start: at(from), end: at(from + 10), statuses: [503, 503, 503], requests: [one, one, one], sha256: rec[variant].sha256, reasons: [...one, ...one, ...one] };
};
const three = (c) => [c, c, c];

test('the report applies the pass rules', () => {
	const verdict = (r, seen) => judge(r, seen, rec).verdict;
	assert.equal(verdict(run('T', 'n', 'tls_refused'), three(conn())), 'pass');
	assert.match(verdict(run('T', 'n', 'tls_refused'), [conn(), conn()]), /saw 2 connections of this case, not 3/);
	const silent = run('T', 'n', 'tls_refused');
	silent.requests = [silent.requests[0], silent.requests[1], []];
	assert.match(verdict(silent, three(conn())), /for each request/);
	assert.equal(judge(silent, three(conn()), rec).answered, 2);
	const nx = run('P', 'nx', 'tcp_refused');
	assert.equal(verdict(nx, []), 'pass');
	const wrongNx = /not tcp_refused with errno 0 for each request/;
	for (const bad of [run('P', 'nx', 'name_not_found'), run('P', 'nx', 'connect_timeout'), run('P', 'nx', 'tcp_refused', 1045), run('P', 'nx', null),
		{ ...nx, requests: [nx.requests[0], nx.requests[1], []] }, { ...nx, requests: [nx.requests[0], nx.requests[1], null] },
		{ ...nx, reasons: [...nx.reasons, { reason: 'query_failed', errno: 0 }] }]) {
		assert.match(verdict(bad, []), wrongNx);
	}
	assert.match(verdict(run('T', 'n', 'tls_refused'), [...three(conn()), conn({ case: '-', inside: 1 })]), /inside TLS/, 'a stranger too');
	assert.match(verdict(run('T', 'n', 'tls_refused'), three(conn({ pre: 80 }))), /before TLS/);
	assert.match(verdict(run('T', 'n', 'tls_refused'), []), /saw 0 connections/);
	assert.match(verdict(run('T', 'n', 'auth_refused'), [conn()]), /reason is not/);
	assert.equal(verdict(run('T', 'g', 'auth_refused', 1045), three(conn({ case: 'G', tls: true, inside: 90 }))), 'pass');
	assert.match(verdict(run('T', 'g', 'auth_refused', 1045), three(conn({ case: 'G', tls: true }))), /no login/);
	assert.equal(verdict(run('T', 'g', 'connect_timeout'), []), 'FAIL: the endpoint saw nothing: firewall list or endpoint');
	assert.equal(verdict(run('P', 'g', null), []), 'pass');
	assert.match(verdict(run('P', 'g', null), [conn()]), /saw a connection/);
	assert.match(verdict({ ...run('P', 'g', null), statuses: [503, 200, 503] }, []), /503/);
	assert.match(verdict({ ...run('P', 'g', null), requests: [null, [], []] }, []), /log tail/);
	assert.match(verdict({ ...run('P', 'g', null), sha256: rec.T.sha256 }, []), /recorded bundle/);
	const two = judge(run('T', 'g', 'auth_refused', 1045), [conn({ case: 'G', tls: true, inside: 90 }), conn({ case: 'G', tls: true, inside: 90, open: 2 })], rec);
	assert.deepEqual([two.maxOpen, two.logins, two.ownCase], [2, 2, 2]);
	assert.equal(connections(`Dec 24 host l3: ${JSON.stringify(conn())}\nnoise\n`).length, 1);
	assert.deepEqual(reasons('"message": [ "{\\"@event\\":\\"mysql-direct-failure\\",\\"reason\\":\\"tls_refused\\",\\"errno\\":0}" ]'), [{ reason: 'tls_refused', errno: 0 }]);
	// The tail's own shape: indented objects one after another, a brace inside a string, and text around them.
	const event = (mark, message) => JSON.stringify({ event: { request: { url: `https://x.workers.dev/?l3=${mark}` } }, logs: [{ message: [message] }] }, null, 2);
	const tail = `Connected {\n${event('aa11', JSON.stringify({ '@event': 'mysql-direct-failure', reason: 'tls_refused', errno: 0 }))}\n${event('bb22', 'a } brace')}\n`;
	assert.equal(events(tail.slice('Connected {'.length)).length, 2);
	assert.deepEqual(perRequest(tail.slice('Connected {'.length), ['aa11', 'bb22', 'cc33']), [[{ reason: 'tls_refused', errno: 0 }], [], null]);
	const seenCerts = { g: { fingerprint256: 'AA:01', notAfter: at(0) }, e: { fingerprint256: 'BB:02', notAfter: at(0) } };
	const shown = 'x l3-cert e.pem notAfter=Jan  1 2026 GMT sha256 Fingerprint=BB:02 \nl3-cert g.pem notAfter=Jan  1 2026 GMT SHA256 Fingerprint=AA:01 \n';
	assert.match(certificates(seenCerts, shown), /Certificate g: sha256 AA:01/);
	assert.throws(() => certificates(seenCerts, shown.replace('AA:01', 'AA:09')), /does not show the checked g/);
	assert.throws(() => certificates(seenCerts, ''), /does not show/);
	assert.match(certificates({ g: seenCerts.g }, shown, { e: 'later' }), /Certificate g/);
	assert.throws(() => certificates({ g: seenCerts.g }, shown), /has no e/);
	const egress = { time: at(0), sha256: 'e'.repeat(64), ranges: 198, rules: 1 };
	assert.match(firewall(egress), /198 ranges in 1 rule/);
	assert.throws(() => firewall({ ...egress, ranges: 0 }), /not complete/);
});

test('the report passes only a whole run list, with the endpoint proven up around the P runs', () => {
	const runs = [];
	const seen = [];
	let s = 0;
	const add = (variant, kase) => {
		const reason = variant === 'P' ? (kase === 'nx' ? 'tcp_refused' : null) : { g: 'auth_refused', n: 'tls_refused', u: 'tls_refused', s: 'no_tls_offered', e: 'tls_refused' }[kase];
		runs.push(run(variant, kase, reason, kase === 'g' ? 1045 : 0, s));
		if (variant === 'T') for (let i = 0; i < 3; i++) seen.push(conn({ t: at(s + 5), case: kase.toUpperCase(), pre: kase === 's' ? 0 : 36, tls: kase === 'g', inside: kase === 'g' ? 90 : 0 }));
		s += 60;
	};
	for (const c of ['g', 'n', 'u', 's', 'e']) add('T', c);
	for (const c of ['g', 'n', 'u', 's', 'e', 'nx']) add('P', c);
	const early = [...runs];
	add('T', 'g');
	assert.equal(report(runs, seen, rec).pass, true, JSON.stringify(report(runs, seen, rec)));

	assert.deepEqual([report([], seen, rec).pass, report([], seen, rec).missing.length], [false, 11], 'an empty requests file');
	const partial = runs.filter((r) => !(r.variant === 'P' && r.case === 'u'));
	assert.deepEqual([report(partial, seen, rec).pass, report(partial, seen, rec).missing], [false, ['P u']]);
	const noE = runs.filter((r) => r.case !== 'e');
	assert.equal(report(noE, seen, rec).pass, false);
	assert.equal(report(noE, seen, rec, { e: 'later' }).pass, true);
	assert.throws(() => report(runs, seen, {}), /no sha256/);
	assert.match(report(early, seen, rec).rows.at(-1).verdict, /no passing T case G after it/);
	assert.match(report(runs.slice(1), seen, rec).rows.find((r) => r.variant === 'P').verdict, /no passing T case G before it/);
	assert.equal(report(runs, seen.slice(0, -3), rec).pass, false, 'the last G saw nothing: it proves nothing for P');
});

test('the certificate check: G good now, E run out but good inside its life, keys private and outside a checkout', () => {
	const dir = join(work, 'public-certs');
	mkdirSync(dir, { mode: 0o700 });
	writeFileSync(join(dir, '.pf-l3-certs'), '');
	const day = (n) => new Date(Date.now() + n * 86400000).toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
	const leaf = (name, from, to, ca = 'ca') => {
		openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}`, '-keyout', join(dir, `${name}.key`), '-out', `pub-${name}.csr`);
		writeFileSync(join(certs, `pub-${name}.ext`), `subjectAltName=DNS:${name}.${Z}\nbasicConstraints=CA:FALSE\n`);
		openssl('ca', '-batch', '-config', 'ca.cnf', '-cert', `${ca}.pem`, '-keyfile', `${ca}.key`, '-startdate', day(from), '-enddate', day(to), '-extfile', `pub-${name}.ext`, '-in', `pub-${name}.csr`, '-out', `pub-${name}.pem`, '-notext');
		cpSync(join(certs, `pub-${name}.pem`), join(dir, `${name}.pem`));
		chmodSync(join(dir, `${name}.key`), 0o600);
	};
	// A root of this test, valid long enough on both sides, stands for the public roots.
	openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=l3 test root', '-keyout', 'root.key', '-out', 'root.csr');
	writeFileSync(join(certs, 'root.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=keyCertSign\n');
	openssl('ca', '-batch', '-config', 'ca.cnf', '-selfsign', '-keyfile', 'root.key', '-startdate', day(-30), '-enddate', day(30), '-extfile', 'root.ext', '-in', 'root.csr', '-out', 'root.pem', '-notext');
	const roots = [readFileSync(join(certs, 'root.pem'), 'utf8')];
	const opts = { dir, subZone: Z };
	const run1 = () => check(opts, { roots });
	leaf('g', -2, 10, 'root');
	leaf('e', -5, -1, 'root');
	const record = run1();
	assert.match(record.g.fingerprint256, /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/);
	assert.ok(Date.parse(record.e.notAfter) < Date.now());
	assert.throws(() => check(opts), /public roots/, 'the real public roots do not hold this chain');

	leaf('e', -5, 5, 'root');
	assert.throws(run1, /has not run out/);
	// Run out, but never good: the same as case U.
	leaf('e', -5, -1, 'ca');
	assert.throws(run1, /inside its life/);
	leaf('e', -5, -1, 'root');
	leaf('g', -5, -1, 'root');
	assert.throws(run1, /g\.pem does not verify/);
	leaf('g', -2, 10, 'root');
	cpSync(join(dir, 'e.pem'), join(dir, 'g.pem'));
	assert.throws(run1, /is not for g\./);
	leaf('g', -2, 10, 'root');
	cpSync(join(dir, 'e.key'), join(dir, 'g.key'));
	assert.throws(run1, /does not belong/);
	leaf('g', -2, 10, 'root');
	chmodSync(join(dir, 'g.key'), 0o644);
	assert.throws(run1, /g\.key is open/);
	chmodSync(join(dir, 'g.key'), 0o600);
	chmodSync(dir, 0o755);
	assert.throws(run1, /open to others/);
	chmodSync(dir, 0o700);
	assert.equal(chains([new X509Certificate(readFileSync(join(dir, 'g.pem')))], [], Date.now()), false);

	mkdirSync(join(work, 'co', '.git'), { recursive: true });
	assert.throws(() => make({ dir: join(work, 'co', 'certs'), case: 'g', subZone: Z }, { PF_L3_ZONE_ID: 'c'.repeat(32), PF_L3_ZONE_ACCOUNT: 'a'.repeat(32), PF_L3_DNS_TOKEN: 't' }), /inside a checkout/);
	assert.throws(() => remove({ dir: work }), /not made by certs/);
	const bin = join(work, 'revokebin');
	mkdirSync(bin);
	const revokes = join(work, 'revoke.calls');
	writeFileSync(join(bin, 'acme.sh'), `#!/bin/sh\n[ -z "$FAIL" ] || exit 1\necho "$*" >> ${revokes}\n`);
	chmodSync(join(bin, 'acme.sh'), 0o755);
	const env = { HOME: work, PATH: `${bin}:${process.env.PATH}` };
	const link = join(work, 'certs-link');
	symlinkSync(dir, link);
	for (const path of [link, `${link}/`]) assert.throws(() => remove({ dir: path }, env), /symbolic link/);
	assert.ok(existsSync(dir) && !existsSync(revokes));
	assert.throws(() => remove({ dir }, { ...env, PATH: join(work, 'nowhere') }), /ENOENT/);
	assert.ok(existsSync(dir), 'no revoke, no removal');
	remove({ dir }, env);
	assert.ok(readFileSync(revokes, 'utf8').includes(`--revoke -d g.${Z} --ecc`));
	assert.ok(!existsSync(dir));
});

test('make asks for both names through the DNS proof, and E for one day, with every file inside the folder', () => {
	const bin = join(work, 'acmebin');
	mkdirSync(bin);
	const calls = join(work, 'acme.calls');
	writeFileSync(join(bin, 'acme.sh'), [
		'#!/bin/bash',
		`echo "$*" >> ${calls}`,
		'while [ $# -gt 0 ]; do',
		'  case "$1" in --config-home) mkdir -p "$2/ca" ;; --key-file) : > "$2" ;; esac',
		'  shift',
		'done',
		'',
	].join('\n'));
	chmodSync(join(bin, 'acme.sh'), 0o755);
	const dir = join(work, 'made');
	const env = { HOME: work, PATH: `${bin}:${process.env.PATH}`, PF_L3_ZONE_ID: 'c'.repeat(32), PF_L3_ZONE_ACCOUNT: 'a'.repeat(32), PF_L3_DNS_TOKEN: 't' };
	assert.throws(() => make({ dir, case: 'e', subZone: Z }, env), /PF_L3_EAB_KID/);
	const full = { ...env, PF_L3_ACME_EMAIL: 'a@example.org', PF_L3_EAB_KID: 'k', PF_L3_EAB_HMAC: 'h' };
	make({ dir, case: 'e', subZone: Z }, full);
	make({ dir, case: 'g', subZone: Z }, env);
	const lines = readFileSync(calls, 'utf8').trim().split('\n');
	assert.equal(lines.length, 3, 'one registration, two certificates');
	assert.ok(lines.every((l) => l.includes(`--config-home ${dir}/acme --cert-home ${dir}/acme/certs --server https://dv.acme-v02.api.pki.goog/directory`)));
	assert.ok(lines[1].includes(`--issue --dns dns_cf -d e.${Z} `));
	assert.match(lines[1], /--valid-to \+1d/);
	assert.match(lines[2], /--keylength ec-384 --valid-to \+3d/);
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	assert.equal(statSync(join(dir, 'g.key')).mode & 0o777, 0o600);
});

test('a failed acme.sh call reports the step and the exit status, and no argument', () => {
	const bin = join(work, 'failbin');
	mkdirSync(bin);
	writeFileSync(join(bin, 'acme.sh'), '#!/bin/sh\nexit 7\n');
	chmodSync(join(bin, 'acme.sh'), 0o755);
	const env = { HOME: work, PATH: `${bin}:${process.env.PATH}`, PF_L3_ZONE_ID: 'c'.repeat(32), PF_L3_ZONE_ACCOUNT: 'a'.repeat(32), PF_L3_DNS_TOKEN: 'fake-dns-token', PF_L3_ACME_EMAIL: 'a@example.org', PF_L3_EAB_KID: 'fake-kid', PF_L3_EAB_HMAC: 'fake-hmac' };
	assert.throws(() => make({ dir: join(work, 'failed'), case: 'g', subZone: Z }, env), (e) => {
		assert.ok(e instanceof Refusal);
		assert.equal(e.message, 'refused: acme.sh register failed (7)');
		// What an uncaught error would print: the message, the stack and every property.
		assert.doesNotMatch(inspect(e, { depth: 5 }), /fake-hmac|fake-kid|fake-dns-token/);
		return true;
	});
});

test('clean takes T out of the build folder and keeps the records', () => {
	const out = join(work, 'built');
	for (const name of ['t', 'bundle-t', 'up-T', 'bundle-p']) mkdirSync(join(out, name), { recursive: true });
	assert.throws(() => clean(out), /not a build folder/);
	writeFileSync(join(out, 'build-record.json'), '{}');
	clean(out);
	assert.deepEqual(readdirSync(out).sort(), ['build-record.json', 'bundle-p']);
});

// ---- the box, with a stand-in gcloud and a stand-in range generator ----

test('box.sh opens tcp 3306 to the Cloudflare lists only and reads the teardown back', () => {
	const bin = join(work, 'bin');
	const state = join(work, 'rules');
	for (const dir of [bin, state]) mkdirSync(dir);
	const calls = join(work, 'gcloud.calls');
	writeFileSync(join(bin, 'gcloud'), [
		'#!/bin/bash',
		'echo "$*" >> "$CALLS"',
		'case "$*" in',
		'  *" ${HELD:-nothing} list "*) echo held ;;',
		'  *"firewall-rules create "*) : > "$STATE/$7" ;;',
		'  *"firewall-rules delete "*) [ -n "${STUCK:-}" ] || rm "$STATE/$7" ;;',
		'  *"firewall-rules list "*) ls "$STATE"; exit "${LISTRC:-0}" ;;',
		'  *" list "*) exit "${LISTRC:-0}" ;;',
		'esac',
		'',
	].join('\n'));
	chmodSync(join(bin, 'gcloud'), 0o755);
	// The script in a tree of its own, with a range generator that answers from the environment.
	const tree = join(work, 'boxtree');
	mkdirSync(join(tree, 'tools/mysql-l3'), { recursive: true });
	mkdirSync(join(tree, 'deploy/lib'), { recursive: true });
	for (const f of ['box.sh', 'box-start.sh', 'listener.py', 'egress.py']) cpSync(join(here, '..', f), join(tree, 'tools/mysql-l3', f));
	// The certificate check has its own test: here only that box.sh stops when it fails.
	writeFileSync(join(tree, 'tools/mysql-l3/certs.mjs'), 'process.exit(process.env.BADCERTS ? 1 : 0);\n');
	writeFileSync(join(tree, 'deploy/lib/edge_egress.py'), [
		'import json, os, sys',
		'source, out = sys.argv[1], sys.argv[sys.argv.index("--output") + 1]',
		'assert source in ("cloudflare-hyperdrive", "cloudflare-direct")',
		'standard = source == "cloudflare-hyperdrive"',
		'value = os.environ.get("STANDARD" if standard else "DIRECT", "173.245.48.0/20,103.21.244.0/22" if standard else "8.8.8.0/24")',
		'if value == "fail": sys.exit(1)',
		'ranges = ["8.8.4.0/24"] * int(value[5:]) if value.startswith("many:") else [v for v in value.split(",") if v]',
		'json.dump({"ipv4": ranges}, open(out, "w"))',
	].join('\n'));
	const out = join(work, 'boxout');
	mkdirSync(out);
	const box = (args, extra = {}) => spawnSync('bash', [join(tree, 'tools/mysql-l3/box.sh'), ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, STATE: state, PF_L3_PROJECT: 'pf-l3-test', ...extra } });
	const up1 = (extra) => box(['up', Z, certs, out], extra);

	// An unusable feed stops it before anything is made.
	for (const extra of [{ STANDARD: '' }, { DIRECT: '' }, { DIRECT: 'fail' }, { DIRECT: '0.0.0.0/0' }, { DIRECT: '192.168.0.0/16' }]) {
		writeFileSync(calls, '');
		assert.notEqual(up1(extra).status, 0, JSON.stringify(extra));
		assert.equal(readFileSync(calls, 'utf8'), '', 'no gcloud call');
	}

	writeFileSync(calls, '');
	for (const extra of [{ PF_L3_PROJECT: 'production' }, { BADCERTS: '1' }]) assert.notEqual(up1(extra).status, 0, JSON.stringify(extra));
	assert.equal(readFileSync(calls, 'utf8'), '', 'no gcloud call');
	for (const HELD of ['instances', 'addresses', 'disks', 'firewall-rules', 'networks']) {
		writeFileSync(calls, '');
		assert.notEqual(up1({ HELD }).status, 0, HELD);
		assert.doesNotMatch(readFileSync(calls, 'utf8'), / create /, HELD);
		rmSync(join(out, 'egress-ranges.txt'), { force: true });
	}

	writeFileSync(calls, '');
	const made = up1();
	assert.equal(made.status, 0, made.stderr);
	const log = readFileSync(calls, 'utf8');
	assert.equal(log.match(/firewall-rules create/g).length, 1);
	assert.match(log, /firewall-rules create .*--rules=tcp:3306 --source-ranges=173\.245\.48\.0\/20,103\.21\.244\.0\/22,8\.8\.8\.0\/24$/m);
	assert.match(log, /instances create .*--no-service-account --no-scopes .*--max-run-duration=12h/);
	const list = readFileSync(join(out, 'egress-ranges.txt'), 'utf8');
	const record = JSON.parse(readFileSync(join(out, 'egress-record.json'), 'utf8'));
	assert.deepEqual([record.ranges, record.rules, record.sha256], [3, 1, createHash('sha256').update(list).digest('hex')]);
	assert.doesNotMatch(JSON.stringify(record), /173\.245/, 'the record holds no range');
	assert.notEqual(up1().status, 0, 'the list of a box that was not torn down is kept');

	assert.notEqual(box(['down', out], { STUCK: '1' }).status, 0, 'a rule is still listed');
	assert.ok(existsSync(join(out, 'egress-ranges.txt')), 'the list stays until the teardown is read back');
	assert.notEqual(box(['down', out], { LISTRC: '1' }).status, 0, 'a list that fails is not a teardown');
	assert.equal(box(['down', out]).status, 0);
	assert.ok(!existsSync(join(out, 'egress-ranges.txt')) && existsSync(join(out, 'egress-record.json')));

	// More ranges than one rule takes: more rules, and the teardown covers all of them.
	writeFileSync(calls, '');
	assert.equal(up1({ DIRECT: 'many:5000' }).status, 0);
	assert.deepEqual(readdirSync(state).sort(), ['l3-endpoint', 'l3-endpoint-2']);
	assert.equal(box(['down', out]).status, 0);
	assert.deepEqual(readdirSync(state), []);
});
