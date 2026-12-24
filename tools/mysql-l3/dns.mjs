// #4368: the test sub-zone's records (DNS only, never proxied) and their removal with a read-back.
// NOTHING here runs before the change request for the live parts is approved.
//
//   node tools/mysql-l3/dns.mjs up --sub-zone <zone> --mark <run mark> --ip <address>
//   node tools/mysql-l3/dns.mjs down --sub-zone <zone> --mark <run mark>
// Environment: PF_L3_ZONE_ID and PF_L3_ZONE_ACCOUNT (the zone and its account in the change request) and
// PF_L3_DNS_TOKEN, a token that edits DNS in that one zone. up writes the run mark in each record's comment, and down
// deletes only records that carry it.
import { args, checkSubZone, main, need } from './build.mjs';
import { CONFORMANCE, api } from './worker.mjs';

export const names = (zone) => ['g', 'n', 'u', 's', 'e'].map((c) => `${c}.${zone}`);
export const challenges = (zone) => ['g', 'e'].map((c) => `_acme-challenge.${c}.${zone}`);
const comment = (mark) => `pf-l3 ${mark}`;

export function checkZoneEnv(env) {
	const id = env.PF_L3_ZONE_ID ?? '';
	const account = env.PF_L3_ZONE_ACCOUNT ?? '';
	need(/^[0-9a-f]{32}$/.test(id) && /^[0-9a-f]{32}$/.test(account) && env.PF_L3_DNS_TOKEN, 'refused: set PF_L3_ZONE_ID, PF_L3_ZONE_ACCOUNT and PF_L3_DNS_TOKEN');
	need(!CONFORMANCE.some((p) => account.startsWith(p)), 'refused: the zone is on a conformance account');
	return { id, account };
}

// The zone the API serves under that id is on the named account, and it holds the sub-zone.
async function checkZone(cf, { id, account }, subZone, mark) {
	need(/^[a-z0-9-]{4,40}$/.test(mark ?? ''), 'refused: --mark takes 4 to 40 of a-z, 0-9 and -');
	const zone = await cf.json(`/zones/${id}`);
	need(zone.account?.id === account, 'refused: the zone is on another account than the allowed one');
	need(subZone.endsWith(`.${zone.name}`), 'refused: the sub-zone is not in that zone');
}

const found = async (cf, zoneId, name) => cf.json(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}`);

export async function up(cf, zone, subZone, ip, mark) {
	await checkZone(cf, zone, subZone, mark);
	for (const name of names(subZone)) need((await found(cf, zone.id, name)).length === 0, `refused: ${name} already has a record`);
	for (const name of names(subZone)) {
		await cf.json(`/zones/${zone.id}/dns_records`, { method: 'POST', body: JSON.stringify({ type: 'A', name, content: ip, ttl: 60, proxied: false, comment: comment(mark) }) });
	}
}

export async function down(cf, zone, subZone, mark) {
	await checkZone(cf, zone, subZone, mark);
	const records = [];
	for (const name of names(subZone)) records.push(...(await found(cf, zone.id, name)));
	// Look at all of them before the first delete.
	const foreign = records.filter((r) => r.comment !== comment(mark)).map((r) => r.name);
	need(!foreign.length, `refused: nothing was deleted, these records do not carry this run's mark: ${foreign.join(', ')}`);
	for (const r of records) await cf.json(`/zones/${zone.id}/dns_records/${r.id}`, { method: 'DELETE' });
	for (const name of names(subZone)) need((await found(cf, zone.id, name)).length === 0, `refused: ${name} is still there`);
	// The certificate proofs of G and E. acme.sh removes its own; this reads that it did.
	for (const name of challenges(subZone)) need((await found(cf, zone.id, name)).length === 0, `refused: ${name} is still there, remove it by hand and run down again`);
}

main(import.meta, async () => {
	const [command, ...rest] = process.argv.slice(2);
	const a = args(rest);
	need(['up', 'down'].includes(command), 'refused: up or down');
	const zone = checkZoneEnv(process.env);
	const subZone = checkSubZone(a['sub-zone']);
	const cf = api({ CLOUDFLARE_API_TOKEN: process.env.PF_L3_DNS_TOKEN });
	if (command === 'up') {
		need(/^(\d{1,3}\.){3}\d{1,3}$/.test(a.ip ?? ''), 'refused: --ip');
		await up(cf, zone, subZone, a.ip, a.mark);
	} else await down(cf, zone, subZone, a.mark);
	console.log(`read back: ${command === 'up' ? 'made' : 'removed'} the records of ${names(subZone).length} names${command === 'down' ? ', and no certificate proof record' : ''}`);
});
