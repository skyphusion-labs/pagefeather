import { readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import {
	AZURE_SSLMODE, buildOrigin, createHyperdriveConfig, ensureAzureCa, getHyperdriveConfig, listHyperdriveConfigs,
} from '../../deploy/onboard/hyperdrive.mjs';

const [configPath, databasePath] = process.argv.slice(2);
if (!configPath || !databasePath) throw new Error('Pass the staging configuration and per-site database credential files');
const spec = JSON.parse(await readFile(configPath, 'utf8'));
const database = JSON.parse(await readFile(databasePath, 'utf8'));
if (spec.backend !== 'mysql' || !/^pf-azion-[a-z0-9-]{3,34}$/.test(spec.name) ||
	!/^[a-f0-9]{32}$/.test(spec.account_id) || spec.database !== database.database ||
	!/^[a-z][a-z0-9]{2,31}$/.test(database.database) ||
	!/^pf-azion-[a-z0-9-]+\.mysql\.database\.azure\.com$/.test(database.host)) {
	throw new Error('Expected a dedicated Azion staging schema on a dedicated Azure server');
}
const ctx = { acct: spec.account_id, token: process.env.CLOUDFLARE_API_TOKEN };
if (!ctx.token) throw new Error('Missing Cloudflare token');
const name = spec.name + '-origin';
const ca = await ensureAzureCa(ctx);
let binding;
if (spec.hyperdrive_id) {
	binding = await getHyperdriveConfig(ctx, spec.hyperdrive_id);
} else {
	const matches = (await listHyperdriveConfigs(ctx)).filter(entry => entry.name === name);
	if (matches.length > 1) throw new Error('More than one staging Hyperdrive config has this name');
	binding = matches[0] ?? await createHyperdriveConfig(ctx, { name, origin: buildOrigin(database),
		mtls: { ca_certificate_id: ca.id, sslmode: AZURE_SSLMODE }, originConnectionLimit: 20 });
	binding = await getHyperdriveConfig(ctx, binding.id);
}
if (binding.name !== name || binding.origin?.host !== database.host ||
	binding.origin?.user !== database.user || binding.origin?.database !== database.database ||
	binding.caching?.disabled !== true || binding.mtls?.sslmode !== AZURE_SSLMODE ||
	binding.mtls?.ca_certificate_id !== ca.id) {
	throw new Error('Hyperdrive did not match the dedicated schema, verified TLS, and cache settings');
}
spec.hyperdrive_id = binding.id;
const temp = configPath + '.' + randomBytes(6).toString('hex');
await writeFile(temp, JSON.stringify(spec, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
await rename(temp, configPath);
console.log('Hyperdrive origin, database, and VERIFY_IDENTITY readback passed.');
