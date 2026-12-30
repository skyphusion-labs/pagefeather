// #4368: the test deploy of the bad certificate proof. workers.dev only, dummy secrets, a throwaway account, or Paid
// Test (32ce15b8) inside a window booked on #4039. It uploads a bundle build.mjs made (no second bundle step) and reads the content back.
// NOTHING here runs before the change request for the live parts is approved.
// The one allowed account is named by its full id, and the token must reach that account and no other.
//
//   node tools/mysql-l3/worker.mjs run --out <build folder> --variant P|T --case g|n|u|s|e|nx
//   node tools/mysql-l3/worker.mjs destroy
//   node tools/mysql-l3/worker.mjs clean --out <build folder>      removes T from the build folder, keeps the records
// Environment: PF_L3_ACCOUNT (the account id in the change request) and CLOUDFLARE_API_TOKEN. For Paid Test also
// PF_L3_BOOKING, the link to the booking comment on #4039.
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve4 } from 'node:dns/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAIN, NAME, args, buildEnv, bundleHash, main, modules, need, refuseRelease, render, sha256 } from './build.mjs';

// Accounts by id prefix: the two conformance accounts, and production. Paid Test is the one exception, and only for the
// Worker: named by its full id in PF_L3_ACCOUNT, with a booking. The zone is never on any of the three.
export const BOOKED = '32ce15b8';
const BOOKING = /^https:\/\/github\.com\/skyphusion-labs\/pagefeather\/issues\/4039#issuecomment-\d+$/;
export const CONFORMANCE = ['b7fc7545', '32ce15b8'];
export const PRODUCTION = 'fabcb25d';
const CASES = { P: ['g', 'n', 'u', 's', 'e', 'nx'], T: ['g', 'n', 'u', 's', 'e'] };

export function checkEnv(env) {
	refuseRelease(env);
	const real = Object.keys(env).filter((k) => /^(MYSQL_|HYPERDRIVE|TF_VAR_)|SECRETS_FILE/.test(k));
	need(!real.length, `refused: a real database variable is set (${real.join(', ')})`);
	const account = env.PF_L3_ACCOUNT ?? '';
	need(/^[0-9a-f]{32}$/.test(account) && env.CLOUDFLARE_API_TOKEN, 'refused: set PF_L3_ACCOUNT (the full id in the change request) and CLOUDFLARE_API_TOKEN');
	need(![...CONFORMANCE, PRODUCTION].some((p) => p !== BOOKED && account.startsWith(p)), 'refused: that is production or a conformance account');
	need(!account.startsWith(BOOKED) || BOOKING.test(env.PF_L3_BOOKING ?? ''), 'refused: that conformance account needs PF_L3_BOOKING, the link to its booking comment on #4039');
	need(!env.CLOUDFLARE_ACCOUNT_ID || env.CLOUDFLARE_ACCOUNT_ID === account, 'refused: CLOUDFLARE_ACCOUNT_ID names another account');
	return account;
}

// What the token really reaches, asked of the API: the allowed account and no other.
export async function checkReach(cf, account) {
	const reached = (await cf.json('/accounts?per_page=50')).map((a) => a.id);
	need(reached.length === 1 && reached[0] === account, `refused: the token reaches ${reached.length} account(s), and it must reach the allowed one only`);
}

// What deploy and tail get, and nothing else.
export const childEnv = (env, account) => ({ ...buildEnv(env), CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN });

export function hostFor(variant, kase, zone, random = randomBytes(6).toString('hex')) {
	need(CASES[variant]?.includes(kase), `refused: no case ${kase} for variant ${variant}`);
	// The name that does not exist is under the Azure suffix, and only P gets it.
	const host = kase === 'nx' ? `l3-${random}.mysql.database.azure.com` : `${kase}.${zone}`;
	need(variant !== 'T' || host.endsWith(`.${zone}`), 'refused: T gets a host under the test sub-zone only');
	return host;
}

// The rendered direct MySQL config, made into the test deploy's: the built bundle as it is, workers.dev only,
// no binding the proof does not use. A line that is not there, or a route, stops it.
export function testConfig(toml, upload) {
	need(!/^\s*(routes?|custom_domain)\s*=|^\[\[?routes?\]\]?/m.test(toml), 'refused: the config has a route');
	let text = toml;
	const swap = (from, to) => {
		need(text.split('\n').filter((l) => l === from).length === 1, `refused: the config does not have the line ${from}`);
		text = text.split('\n').flatMap((l) => (l === from ? to : [l])).join('\n');
	};
	swap(`name = "${NAME}"`, [`name = "${NAME}"`]);
	swap(`main = "${MAIN}"`, [`main = ${JSON.stringify(join(upload, MAIN))}`, 'no_bundle = true', 'find_additional_modules = true']);
	swap('workers_dev = false', ['workers_dev = true']);
	swap('preview_urls = false', ['preview_urls = false']);
	swap('rules = [{ type = "Data", globs = ["**/*.zip"], fallthrough = false }]', [
		'rules = [{ type = "Data", globs = ["**/*.zip"], fallthrough = false }, { type = "CompiledWasm", globs = ["**/*.wasm"], fallthrough = false }]',
	]);
	swap('send_email = [{ name = "EMAIL" }]', []);
	// Drop whole tables.
	const drop = new Set(['[images]', '[[kv_namespaces]]']);
	let skip = false;
	text = text.split('\n').filter((l) => {
		if (l.startsWith('[')) skip = drop.has(l);
		return !skip;
	}).join('\n');
	need(!/^crons = \[.*".*\]$/m.test(text), 'refused: the config has a Cron Trigger');
	return text;
}

export function api(env, fetcher = fetch) {
	const base = 'https://api.cloudflare.com/client/v4';
	const call = async (path, init = {}) => fetcher(base + path, { ...init, headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` }, signal: AbortSignal.timeout(60000) });
	const json = async (path, init) => {
		const res = await call(path, init);
		need(res.ok, `refused: Cloudflare ${init?.method ?? 'GET'} ${path.split('?')[0].replace(/[0-9a-f]{32}/g, '<id>')} answered ${res.status}`);
		const body = await res.json();
		need(body.success !== false, 'refused: Cloudflare answered success false');
		return body.result;
	};
	return { call, json };
}

export const scripts = async (cf, account) => (await cf.json(`/accounts/${account}/workers/scripts`)).map((s) => s.id).sort();

// The content the account serves is the content that was built: every module, and no other.
export async function readContent(cf, account, want) {
	const res = await cf.call(`/accounts/${account}/workers/scripts/${NAME}/content/v2`);
	need(res.ok, `refused: the script content read answered ${res.status}`);
	const got = {};
	for (const [name, part] of await res.formData()) got[name] = sha256(typeof part === 'string' ? part : Buffer.from(await part.arrayBuffer()));
	const names = Object.keys(want).sort();
	need(Object.keys(got).sort().join() === names.join(), `refused: the account serves other modules: ${Object.keys(got).sort().join(', ')}`);
	for (const n of names) need(got[n] === want[n], `refused: the served module ${n} is not the built one`);
}

// workers.dev and nothing else.
export async function readSurface(cf, account) {
	const base = `/accounts/${account}/workers`;
	const sub = await cf.json(`${base}/scripts/${NAME}/subdomain`);
	need(sub.enabled === true && sub.previews_enabled === false, 'refused: workers.dev is off or preview URLs are on');
	const domains = await cf.json(`${base}/domains?service=${NAME}`);
	need(domains.length === 0, 'refused: the Worker has a custom domain');
	const cron = await cf.json(`${base}/scripts/${NAME}/schedules`);
	need(cron.schedules.length === 0, 'refused: the Worker has a Cron Trigger');
	const zones = await cf.json(`/zones?account.id=${account}&per_page=50`);
	need(zones.length < 50, 'refused: 50 zones or more, so not every route can be read');
	for (const zone of zones) {
		const routes = await cf.json(`/zones/${zone.id}/workers/routes`);
		need(!routes.some((r) => r.script === NAME), 'refused: the Worker has a route');
	}
}

export const reasons = (tail) => [...tail.matchAll(/mysql-direct-failure\\?",\\?"reason\\?":\\?"([a-z_]+)\\?",\\?"errno\\?":(\d+)/g)].map((m) => ({ reason: m[1], errno: Number(m[2]) }));

// The events of `wrangler tail --format json`: JSON objects one after another, on many lines.
export function events(text) {
	const out = [];
	let depth = 0;
	let start = 0;
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quoted) {
			if (c === '\\') i++;
			else if (c === '"') quoted = false;
		} else if (c === '"' && depth) quoted = true;
		else if (c === '{') {
			if (!depth++) start = i;
		} else if (c === '}' && depth && !--depth) {
			try {
				out.push(JSON.parse(text.slice(start, i + 1)));
			} catch {
				// not an event
			}
		}
	}
	return out;
}

// For each request of the run: the reasons its own events logged, or null when the tail delivered no event of it.
export function perRequest(text, marks) {
	const all = events(text);
	return marks.map((mark) => {
		const own = all.filter((e) => e.event?.request?.url?.includes(`l3=${mark}`));
		return own.length ? reasons(JSON.stringify(own.map((e) => e.logs))) : null;
	});
}

// T is only in the build folder for the proof. The records stay.
export function clean(out) {
	need(out && existsSync(join(out, 'build-record.json')), 'refused: --out is not a build folder');
	const gone = ['t', 'bundle-t', 'up-T', 'dummy-secrets.json'].map((name) => join(out, name));
	for (const path of gone) rmSync(path, { recursive: true, force: true });
	need(!gone.some((path) => existsSync(path)), 'refused: T is still in the build folder');
}

function record(out) {
	return JSON.parse(readFileSync(join(out, 'build-record.json'), 'utf8'));
}

async function run({ out, variant, case: kase }, env = process.env) {
	const account = checkEnv(env);
	const built = record(out);
	const host = hostFor(variant, kase, built.subZone);
	if (kase === 'nx') {
		const found = await resolve4(host).catch((e) => (e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? [] : Promise.reject(e)));
		need(found.length === 0, 'refused: the name that must not exist has an address');
	}
	const bundle = join(out, `bundle-${variant.toLowerCase()}`);
	const want = modules(bundle);
	need(bundleHash(want) === built[variant].sha256, 'refused: the bundle is not the recorded one');
	const cf = api(env);
	await checkReach(cf, account);
	const before = await scripts(cf, account);
	const subdomain = (await cf.json(`/accounts/${account}/workers/subdomain`)).subdomain;
	const origin = `https://${NAME}.${subdomain}.workers.dev`;
	const upload = join(out, `up-${variant}`);
	rmSync(upload, { recursive: true, force: true });
	mkdirSync(upload, { recursive: true });
	for (const name of Object.keys(want)) copyFileSync(join(bundle, name), join(upload, name));
	const tree = join(out, 'p'); // the config and the assets are the same for both
	const conf = join(tree, 'runtime/wrangler.l3-live.toml');
	writeFileSync(conf, testConfig(render(tree, out, origin, env), upload));
	const secrets = join(out, 'dummy-secrets.json');
	const dummy = () => randomBytes(24).toString('hex');
	writeFileSync(secrets, JSON.stringify({ MYSQL_DIRECT_HOST: host, MYSQL_DIRECT_DATABASE: 'l3db', MYSQL_DIRECT_USER: 'l3user', MYSQL_DIRECT_PASSWORD: dummy(), WP_SALT: dummy(), SPIKE_TOKEN: dummy() }), { mode: 0o600 });
	const forChild = childEnv(env, account);
	const wr = join(tree, 'deploy/wr');
	try {
		execFileSync(wr, ['deploy', '--config', conf, '--secrets-file', secrets], { env: forChild, stdio: 'inherit' });
	} finally {
		rmSync(secrets, { force: true });
	}
	await readContent(cf, account, want);
	await readSurface(cf, account);
	// The new version and its secrets take a moment to serve everywhere. The case's own server name shows a stale one.
	await sleep(30000);
	// This tool starts a live tail itself, 10 s before its first request, and stops it after the last one. This test
	// Worker is variant a: PHP runs in the Worker. On a site with PHP in a Durable Object, a start or a stop of a tail
	// can replace the object (deploy/README.md, "Before you start wrangler tail"): do not copy this into a test of one.
	const tail = spawn(wr, ['tail', NAME, '--format', 'json'], { env: forChild, stdio: ['ignore', 'pipe', 'inherit'] });
	let text = '';
	tail.stdout.on('data', (d) => (text += d));
	const statuses = [];
	const marks = [];
	const start = new Date().toISOString();
	try {
		await sleep(10000);
		for (let i = 0; i < 3; i++) {
			marks.push(randomBytes(6).toString('hex'));
			const res = await fetch(`${origin}/?l3=${marks[i]}`, { redirect: 'manual', signal: AbortSignal.timeout(60000) });
			statuses.push(res.status);
			await res.arrayBuffer();
		}
		await sleep(15000);
	} finally {
		tail.kill('SIGINT');
	}
	const result = { variant, case: kase, booking: env.PF_L3_BOOKING, start, end: new Date().toISOString(), statuses, requests: perRequest(text, marks), reasons: reasons(text), sha256: built[variant].sha256, workersBefore: before, workersAfter: await scripts(cf, account) };
	appendFileSync(join(out, 'requests.jsonl'), JSON.stringify(result) + '\n');
	console.log(JSON.stringify(result));
}

export async function destroy(cf, account) {
	await checkReach(cf, account);
	const before = await scripts(cf, account);
	if (before.includes(NAME)) await cf.json(`/accounts/${account}/workers/scripts/${NAME}?force=true`, { method: 'DELETE' });
	const after = await scripts(cf, account);
	need(!after.includes(NAME), 'refused: the test Worker is still listed');
	return { before, after };
}

main(import.meta, async () => {
	const [command, ...rest] = process.argv.slice(2);
	if (command === 'run') {
		return run(args(rest)).catch((e) => {
			console.error('A test Worker may be deployed: worker.mjs destroy is still owed.');
			throw e;
		});
	}
	if (command === 'clean') {
		clean(args(rest).out);
		return console.log('read back: no T in the build folder');
	}
	need(command === 'destroy', 'refused: run, destroy or clean');
	const account = checkEnv(process.env);
	console.log(JSON.stringify(await destroy(api(process.env), account)));
});
