// #4368: makes, checks and removes the public certificates of cases G and E. The folder is outside every checkout,
// mode 0700, and holds everything acme.sh writes, so one removal takes every copy of the keys off this machine.
// NOTHING here runs before the change request for the live parts is approved.
//
//   node tools/mysql-l3/certs.mjs make --case g|e --sub-zone <zone> --dir <folder>    (e asks for 1 day, g for 3)
//   node tools/mysql-l3/certs.mjs check --sub-zone <zone> --dir <folder> --out <folder>   writes certs-record.json
//   node tools/mysql-l3/certs.mjs remove --dir <folder>                              revokes G, then removes
// make needs acme.sh, PF_L3_ZONE_ID, PF_L3_ZONE_ACCOUNT, PF_L3_DNS_TOKEN and, the first time, PF_L3_ACME_EMAIL,
// PF_L3_EAB_KID and PF_L3_EAB_HMAC (a Google Trust Services external account key).
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { rootCertificates } from 'node:tls';
import { Refusal, args, checkSubZone, main, need } from './build.mjs';
import { checkZoneEnv } from './dns.mjs';

export const SERVER = 'https://dv.acme-v02.api.pki.goog/directory';
const MARK = '.pf-l3-certs';

function outsideCheckouts(dir) {
	for (let at = resolve(dir); ; at = dirname(at)) {
		need(!existsSync(join(at, '.git')), 'refused: the certificate folder is inside a checkout');
		if (dirname(at) === at) return;
	}
}

function folder(dir) {
	need(dir, 'refused: --dir');
	need(existsSync(join(dir, MARK)), 'refused: that folder was not made by certs.mjs make');
	outsideCheckouts(realpathSync(dir));
	need((statSync(dir).mode & 0o077) === 0, 'refused: the certificate folder is open to others (0700)');
}

// The error of a failed call holds the whole command line, with the external account key. Only this much is passed on.
function acmeSh(step, args, env) {
	try {
		execFileSync('acme.sh', args, { env, stdio: 'inherit' });
	} catch (e) {
		throw new Refusal(`refused: acme.sh ${step} failed (${e.status ?? e.signal ?? e.code})`);
	}
}

export function make({ dir, case: kase, subZone }, env = process.env) {
	need(kase === 'g' || kase === 'e', 'refused: --case g or e');
	checkSubZone(subZone);
	const zone = checkZoneEnv(env);
	need(dir, 'refused: --dir');
	outsideCheckouts(dir);
	if (!existsSync(dir)) {
		mkdirSync(dir, { mode: 0o700 });
		writeFileSync(join(dir, MARK), '');
	} else if (readdirSync(dir).length === 0) {
		chmodSync(dir, 0o700);
		writeFileSync(join(dir, MARK), '');
	}
	folder(dir);
	const home = join(resolve(dir), 'acme');
	const common = ['--config-home', home, '--cert-home', join(home, 'certs'), '--server', SERVER];
	const childEnv = { HOME: env.HOME, PATH: env.PATH, CF_Token: env.PF_L3_DNS_TOKEN, CF_Zone_ID: zone.id };
	if (!existsSync(join(home, 'ca'))) {
		need(env.PF_L3_ACME_EMAIL && env.PF_L3_EAB_KID && env.PF_L3_EAB_HMAC, 'refused: set PF_L3_ACME_EMAIL, PF_L3_EAB_KID and PF_L3_EAB_HMAC');
		acmeSh('register', [...common, '--register-account', '-m', env.PF_L3_ACME_EMAIL, '--eab-kid', env.PF_L3_EAB_KID, '--eab-hmac-key', env.PF_L3_EAB_HMAC], childEnv);
	}
	const key = join(resolve(dir), `${kase}.key`);
	acmeSh('issue', [...common, '--issue', '--dns', 'dns_cf', '-d', `${kase}.${subZone}`, '--key-file', key, '--fullchain-file', join(resolve(dir), `${kase}.pem`), '--keylength', 'ec-384', '--valid-to', kase === 'e' ? '+1d' : '+3d'], childEnv);
	chmodSync(key, 0o600);
}

const within = (cert, at) => Date.parse(cert.validFrom) <= at && at <= Date.parse(cert.validTo);

// The leaf chains to one of the roots, through certificates of the file, and every one of them is valid at that time.
export function chains(certs, roots, at) {
	let cert = certs[0];
	for (let depth = 0; depth < 6 && within(cert, at); depth++) {
		const issued = (ca) => cert.checkIssued(ca) && cert.verify(ca.publicKey);
		if (roots.some((root) => within(root, at) && issued(root))) return true;
		cert = certs.find((ca) => ca !== cert && ca.ca && issued(ca));
		if (!cert) return false;
	}
	return false;
}

// G is good now. E has run out and was good in all other ways inside its life, or it would only be a second U.
export function check({ dir, subZone }, { now = Date.now(), roots = rootCertificates } = {}) {
	checkSubZone(subZone);
	folder(dir);
	const trusted = roots.map((pem) => new X509Certificate(pem));
	const record = {};
	for (const kase of ['g', 'e']) {
		const pem = join(dir, `${kase}.pem`);
		if (kase === 'e' && !existsSync(pem)) continue;
		const keyFile = join(dir, `${kase}.key`);
		need((statSync(keyFile).mode & 0o077) === 0, `refused: ${kase}.key is open to others (0600)`);
		const certs = readFileSync(pem, 'utf8').match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g)?.map((c) => new X509Certificate(c)) ?? [];
		need(certs.length, `refused: ${kase}.pem holds no certificate`);
		const [leaf] = certs;
		need(leaf.subjectAltName === `DNS:${kase}.${subZone}`, `refused: ${kase}.pem is not for ${kase}.${subZone} only`);
		need(leaf.checkPrivateKey(createPrivateKey(readFileSync(keyFile))), `refused: ${kase}.key does not belong to ${kase}.pem`);
		if (kase === 'g') need(chains(certs, trusted, now), 'refused: g.pem does not verify against the public roots now');
		else {
			need(Date.parse(leaf.validTo) < now, 'refused: e.pem has not run out yet');
			need(chains(certs, trusted, (Date.parse(leaf.validFrom) + Date.parse(leaf.validTo)) / 2), 'refused: e.pem did not verify against the public roots inside its life');
		}
		record[kase] = { fingerprint256: leaf.fingerprint256, notAfter: new Date(leaf.validTo).toISOString() };
	}
	return record;
}

// G is revoked first: its key was in instance metadata, and a copy of it is then worth nothing. E has run out.
export function remove({ dir }, env = process.env) {
	// Without this a link goes and the folder it points to stays.
	need(dir && !(existsSync(dir) && lstatSync(resolve(dir)).isSymbolicLink()), 'refused: --dir is missing or a symbolic link');
	folder(dir);
	const pem = join(dir, 'g.pem');
	if (existsSync(pem)) {
		const home = join(resolve(dir), 'acme');
		const domain = new X509Certificate(readFileSync(pem)).subjectAltName.replace(/^DNS:/, '');
		acmeSh('revoke', ['--config-home', home, '--cert-home', join(home, 'certs'), '--server', SERVER, '--revoke', '-d', domain, '--ecc'], { HOME: env.HOME, PATH: env.PATH });
	}
	rmSync(dir, { recursive: true });
	need(!existsSync(dir), 'refused: the certificate folder is still there');
}

main(import.meta, () => {
	const [command, ...rest] = process.argv.slice(2);
	const a = args(rest);
	const opts = { dir: a.dir, case: a.case, subZone: a['sub-zone'] };
	if (command === 'make') return make(opts);
	if (command === 'remove') {
		remove(opts);
		return console.log('read back: no certificate folder');
	}
	need(command === 'check' && a.out, 'refused: make, check (with --out) or remove');
	const record = check(opts);
	writeFileSync(join(a.out, 'certs-record.json'), JSON.stringify(record) + '\n');
	console.log(`certs: ${Object.keys(record).join(' and ')} checked`);
});
