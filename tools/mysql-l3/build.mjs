// #4368 (revision 2 on #3748, L3a). Two Worker bundles from one clean checkout of a merged main sha: P as merged,
// T the same plus ONE row in the direct MySQL host table. For the bad certificate proof only. T stays in --out;
// this folder is in no package file list.
//
//   node tools/mysql-l3/build.mjs --repo <checkout> --sub-zone <zone> --out <new folder outside the checkout>
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ENDPOINT = 'deploy/provision/mysql-endpoint.mjs';
export const ROW_FROM = "const providers = [{ suffix: '.mysql.database.azure.com', port: 3306 }];";
export const MAIN = 'index-a-lean.js';
export const DRIVER = ['runtime/mysql-lean.js', 'runtime/mysql-transport.mjs', 'runtime/mysql-lean-bridge.js', 'runtime/connector.mjs', `runtime/${MAIN}`];
export const NAME = 'l3-mysql-direct';

export class Refusal extends Error {}
export function need(ok, message) {
	if (!ok) throw new Refusal(message);
}
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// A release or publish run must never make this build.
export function refuseRelease(env) {
	const set = ['NPM_TOKEN', 'NODE_AUTH_TOKEN'].filter((k) => env[k]);
	if ((env.GITHUB_REF ?? '').startsWith('refs/tags/')) set.push('GITHUB_REF');
	if (env.GITHUB_EVENT_NAME === 'release') set.push('GITHUB_EVENT_NAME');
	if (['publish', 'pack'].includes(env.npm_command)) set.push('npm_command');
	if (/^(pre|post)?(publish|pack)/.test(env.npm_lifecycle_event ?? '')) set.push('npm_lifecycle_event');
	need(!set.length, `refused: a release or publish variable is set (${set.join(', ')})`);
}

export function checkSubZone(zone) {
	need(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.){2,}[a-z]{2,}$/.test(zone ?? ''), 'refused: --sub-zone must be a lowercase name with 3 labels or more');
	need(!`.${zone}`.endsWith('.azure.com'), 'refused: the sub-zone must be a zone we own');
	return zone;
}

export const rowTo = (zone) => `const providers = [{ suffix: '.mysql.database.azure.com', port: 3306 }, { suffix: '.${zone}', port: 3306 }];`;

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

export function checkClean(repo, mainRef = 'origin/main') {
	need(git(repo, 'status', '--porcelain', '--untracked-files=all') === '', 'refused: the checkout is not clean');
	const sha = git(repo, 'rev-parse', 'HEAD');
	try {
		git(repo, 'merge-base', '--is-ancestor', sha, mainRef);
	} catch {
		throw new Refusal(`refused: HEAD is not on ${mainRef}`);
	}
	return sha;
}

export function addRow(tree, zone) {
	const path = join(tree, ENDPOINT);
	const text = readFileSync(path, 'utf8');
	need(text.split(ROW_FROM).length === 2, 'refused: the host table line is not the expected one');
	writeFileSync(path, text.replace(ROW_FROM, () => rowTo(zone)));
}

// Every file and link under root, by relative path. Git and wrangler's own scratch are not part of a tree.
function walk(root, rel = '', out = new Map()) {
	for (const name of readdirSync(join(root, rel)).sort()) {
		if (name === '.git' || name === '.wrangler') continue;
		const path = rel ? `${rel}/${name}` : name;
		const stat = lstatSync(join(root, path));
		if (stat.isDirectory()) walk(root, path, out);
		else out.set(path, stat.isSymbolicLink() ? `link:${readlinkSync(join(root, path))}` : 'file');
	}
	return out;
}

// The two text files differ in exactly one line, and that line is the expected pair.
function oneLine(a, b, from, to, what) {
	const x = a.split('\n');
	const y = b.split('\n');
	need(x.length === y.length, `refused: ${what} has another number of lines`);
	const changed = x.map((line, i) => i).filter((i) => x[i] !== y[i]);
	need(changed.length === 1, `refused: ${what} differs in ${changed.length} lines, not 1`);
	need(x[changed[0]] === from && y[changed[0]] === to, `refused: the changed line of ${what} is not the one row`);
}

export function proveOneRow(p, t, zone) {
	const a = walk(p);
	const b = walk(t);
	need(a.size === b.size && [...a.keys()].every((k) => b.has(k)), 'refused: the trees do not hold the same files');
	for (const [path, kind] of a) {
		need(b.get(path) === kind, `refused: ${path} changed type`);
		if (kind !== 'file') continue;
		const x = readFileSync(join(p, path));
		const y = readFileSync(join(t, path));
		if (path === ENDPOINT) oneLine(x.toString(), y.toString(), ROW_FROM, rowTo(zone), path);
		else need(x.equals(y), `refused: ${path} differs`);
	}
	need(a.has(ENDPOINT), `refused: ${ENDPOINT} is missing`);
}

// The modules wrangler uploads. The source map and the README stay on disk and are never uploaded.
export function modules(dir) {
	const names = readdirSync(dir).filter((n) => n !== 'README.md' && !n.endsWith('.map')).sort();
	need(names.includes(MAIN), `refused: no ${MAIN} in ${dir}`);
	return Object.fromEntries(names.map((n) => [n, sha256(readFileSync(join(dir, n)))]));
}
export const bundleHash = (mods) => sha256(Object.entries(mods).sort().map(([n, h]) => `${h}  ${n}\n`).join(''));

// The bundles differ in the same one row, as wrangler's bundler writes it, and nowhere else.
export function proveBundles(pDir, tDir, zone) {
	const p = modules(pDir);
	const t = modules(tDir);
	need(Object.keys(p).join() === Object.keys(t).join(), 'refused: the bundles do not hold the same modules');
	for (const name of Object.keys(p)) if (name !== MAIN) need(p[name] === t[name], `refused: module ${name} differs`);
	const from = 'var providers = [{ suffix: ".mysql.database.azure.com", port: 3306 }];';
	const to = `var providers = [{ suffix: ".mysql.database.azure.com", port: 3306 }, { suffix: ".${zone}", port: 3306 }];`;
	oneLine(readFileSync(join(pDir, MAIN), 'utf8'), readFileSync(join(tDir, MAIN), 'utf8'), from, to, `the bundle ${MAIN}`);
}

// No token and no database variable reaches a build child.
export const buildEnv = (env) => Object.fromEntries(['HOME', 'PATH', 'TMPDIR', 'LANG'].filter((k) => env[k]).map((k) => [k, env[k]]));

// The config deploy/lib/mysql-render.sh writes for a direct MySQL site, from the P tree. The dummy host is never used.
export function render(tree, out, origin, env) {
	const secrets = join(out, 'render-dummy.json');
	writeFileSync(secrets, JSON.stringify({ MYSQL_DIRECT_HOST: 'l3-dummy.mysql.database.azure.com', MYSQL_DIRECT_DATABASE: 'l3db', MYSQL_DIRECT_USER: 'l3user', MYSQL_DIRECT_PASSWORD: 'l3-not-a-password' }), { mode: 0o600 });
	return execFileSync('bash', [join(tree, 'deploy/lib/mysql-render.sh')], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...buildEnv(env), VARIANT: 'a', MYSQL_TRANSPORT: 'direct', MYSQL_DIRECT_SECRETS_FILE: secrets, NAME, SITE_ORIGIN: origin, OC_KV_ID: '0'.repeat(32), PLACEMENT: 'azure:eastus' },
	});
}

function bundle(tree, outDir, env) {
	execFileSync(join(tree, 'deploy/wr'), ['deploy', '--dry-run', '--outdir', outDir, '--config', 'wrangler.l3.toml'], { cwd: join(tree, 'runtime'), env: buildEnv(env), stdio: ['ignore', 'ignore', 'inherit'] });
}

export function build({ repo, zone, out }, env = process.env) {
	refuseRelease(env);
	checkSubZone(zone);
	need(repo && out, 'refused: --repo and --out are required');
	const root = realpathSync(repo);
	need(!existsSync(out), 'refused: --out must not exist');
	need(!`${resolve(out)}${sep}`.startsWith(`${root}${sep}`), 'refused: --out must be outside the checkout');
	const sha = checkClean(root);
	mkdirSync(out, { recursive: true, mode: 0o700 });
	const dir = realpathSync(out);
	const p = join(dir, 'p');
	const t = join(dir, 't');
	execFileSync('git', ['clone', '--quiet', '--no-hardlinks', root, p]);
	git(p, 'checkout', '--quiet', '--detach', sha);
	// The production build of a variant a lean site (deploy.sh step 2).
	execFileSync('bash', [join(dirname(new URL(import.meta.url).pathname), 'build-tree.sh'), p], { env: buildEnv(env), stdio: 'inherit' });
	writeFileSync(join(p, 'runtime/wrangler.l3.toml'), render(p, dir, `https://${NAME}.example.workers.dev`, env));
	execFileSync('python3', ['-I', join(p, 'deploy/wfp/remote_assets_check.py'), join(p, 'runtime/wrangler.l3.toml'), join(p, 'runtime')], { env: buildEnv(env), stdio: 'inherit' });
	// The copy is made BEFORE the first bundle, so both bundles come from equal trees.
	cpSync(p, t, { recursive: true, verbatimSymlinks: true });
	addRow(t, zone);
	proveOneRow(p, t, zone);
	bundle(p, join(dir, 'bundle-p'), env);
	bundle(p, join(dir, 'bundle-p-again'), env);
	bundle(t, join(dir, 'bundle-t'), env);
	proveBundles(join(dir, 'bundle-p'), join(dir, 'bundle-t'), zone);
	const driver = Object.fromEntries(DRIVER.map((f) => [f, sha256(readFileSync(join(p, f)))]));
	need(DRIVER.every((f) => sha256(readFileSync(join(t, f))) === driver[f]), 'refused: a driver file differs between the trees');
	const pm = modules(join(dir, 'bundle-p'));
	const tm = modules(join(dir, 'bundle-t'));
	const version = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', env: buildEnv(env) }).trim().split('\n').pop();
	const record = {
		sha,
		subZone: zone,
		tools: { node: process.version, npm: version('npm', '--version'), wrangler: version(join(p, 'deploy/wr'), '--version'), python3: version('python3', '--version'), engine: readFileSync(join(p, 'runtime/vendor/engine.mjs'), 'utf8').trim() },
		driver,
		P: { sha256: bundleHash(pm), modules: pm },
		T: { sha256: bundleHash(tm), modules: tm },
		reproducible: bundleHash(pm) === bundleHash(modules(join(dir, 'bundle-p-again'))),
	};
	writeFileSync(join(dir, 'build-record.json'), JSON.stringify(record, null, 2) + '\n');
	return record;
}

export function args(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 2) {
		need(argv[i]?.startsWith('--') && argv[i + 1] !== undefined, `refused: bad argument ${argv[i]}`);
		out[argv[i].slice(2)] = argv[i + 1];
	}
	return out;
}

export function main(meta, run) {
	if (meta.url !== pathToFileURL(process.argv[1] ?? '').href) return;
	Promise.resolve()
		.then(run)
		.catch((e) => {
			console.error(e instanceof Refusal ? e.message : e);
			process.exitCode = 1;
		});
}

main(import.meta, () => {
	const a = args(process.argv.slice(2));
	const record = build({ repo: a.repo, zone: a['sub-zone'], out: a.out });
	console.log(JSON.stringify({ sha: record.sha, P: record.P.sha256, T: record.T.sha256, reproducible: record.reproducible }));
});
