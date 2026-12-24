// #4368: the test sub-zone's records (DNS only, never proxied) and their removal with a read-back.
// NOTHING here runs before the change request for the live parts is approved.
//
//   node tools/mysql-l3/dns.mjs up --zone-id <id> --sub-zone <zone> --ip <address>
//   node tools/mysql-l3/dns.mjs down --zone-id <id> --sub-zone <zone>
// Environment: PF_L3_DNS_TOKEN, a token that edits DNS in that one zone.
import { args, checkSubZone, main, need } from './build.mjs';
import { CONFORMANCE, api } from './worker.mjs';

export const names = (zone) => ['g', 'n', 'u', 's', 'e'].map((c) => `${c}.${zone}`);

async function zoneName(cf, zoneId, subZone) {
	const zone = await cf.json(`/zones/${zoneId}`);
	need(subZone.endsWith(`.${zone.name}`), 'refused: the sub-zone is not in that zone');
	need(!CONFORMANCE.some((p) => zone.account.id.startsWith(p)), 'refused: the zone is on a conformance account');
}

const found = async (cf, zoneId, name) => cf.json(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}`);

export async function up(cf, zoneId, subZone, ip) {
	await zoneName(cf, zoneId, subZone);
	for (const name of names(subZone)) need((await found(cf, zoneId, name)).length === 0, `refused: ${name} already has a record`);
	for (const name of names(subZone)) {
		await cf.json(`/zones/${zoneId}/dns_records`, { method: 'POST', body: JSON.stringify({ type: 'A', name, content: ip, ttl: 60, proxied: false }) });
	}
}

export async function down(cf, zoneId, subZone) {
	await zoneName(cf, zoneId, subZone);
	for (const name of names(subZone)) {
		for (const r of await found(cf, zoneId, name)) await cf.json(`/zones/${zoneId}/dns_records/${r.id}`, { method: 'DELETE' });
	}
	for (const name of names(subZone)) need((await found(cf, zoneId, name)).length === 0, `refused: ${name} is still there`);
}

main(import.meta, async () => {
	const [command, ...rest] = process.argv.slice(2);
	const a = args(rest);
	need(['up', 'down'].includes(command) && a['zone-id'] && process.env.PF_L3_DNS_TOKEN, 'refused: up or down, --zone-id, and PF_L3_DNS_TOKEN');
	const zone = checkSubZone(a['sub-zone']);
	const cf = api({ CLOUDFLARE_API_TOKEN: process.env.PF_L3_DNS_TOKEN });
	if (command === 'up') {
		need(/^(\d{1,3}\.){3}\d{1,3}$/.test(a.ip ?? ''), 'refused: --ip');
		await up(cf, a['zone-id'], zone, a.ip);
	} else await down(cf, a['zone-id'], zone);
	console.log(`read back: ${command === 'up' ? 'made' : 'removed'} ${names(zone).length} names`);
});
