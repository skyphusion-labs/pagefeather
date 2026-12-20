import { readFile, writeFile, rename } from 'node:fs/promises';
import { parseArgs } from 'node:util';

export const JOB_OPTIONS = {
	ledger: { type: 'string' }, region: { type: 'string' }, cron: { type: 'string' }, snapshot: { type: 'boolean' },
	'max-age-seconds': { type: 'string', default: '900' },
};

export const USAGE = 'usage: pagefeather bunny-jobs <start|check|stop> --ledger FILE [--region us-east-1|eu-central-1] [--cron "*/2 * * * *"] [--snapshot] [--max-age-seconds 900]';
const regions = new Set(['us-east-1', 'eu-central-1']);
// pagefeather#3307: 2 is a refusal before any write; 3 is a run that stopped after a schedule request was sent (it may have made one).
const refuse = (message) => Object.assign(new Error(message), { exitCode: 2 });
function validOrigin(ledger) {
	const system = /^https:\/\/[a-z0-9-]+\.bunny\.run$/;
	if (!system.test(ledger.system_origin ?? ledger.origin ?? '')) return false;
	if (!ledger.hostname) return (ledger.system_origin ?? ledger.origin) === ledger.origin;
	const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
	return hostname.test(ledger.hostname) && ledger.origin === 'https://' + ledger.hostname;
}
const ledgerName = /^pf-edge-[a-f0-9]{16}$/;

export async function manageBunnyJobs(action, ledger, options, fetcher = fetch) {
	const { token, region, cron = '*/2 * * * *', snapshot = false, probeToken } = options;
	if (!validOrigin(ledger) || !ledgerName.test(ledger.name ?? '') || !regions.has(region) || !token) {
		throw refuse('A Bunny fixture ledger, QSTASH_TOKEN, and supported region are required');
	}
	if (snapshot && action === 'start' && ledger.backend !== 'sqlite') throw refuse('Daily Bunny snapshots require the SQLite fixture');
	if (ledger.jobs?.region && ledger.jobs.region !== region) throw refuse('Use the QStash region recorded in the ledger');
	const base = `https://qstash-${region}.upstash.io`;
	const definitions = [{ kind: 'wp-cron', cron }, { kind: 'snapshot', cron: '17 7 * * *' }];
	const schedules = {};
	const request = (method, pathname, headers = {}, body) => fetcher(base + pathname, {
		method, headers: { Authorization: `Bearer ${token}`, ...headers }, body,
		redirect: 'error', signal: AbortSignal.timeout(15000),
	});
	let sent = false; // set just before a request that can make or delete a schedule goes out
	try {
	for (const { kind, cron: cadence } of definitions) {
		const destination = `${ledger.origin}/_jobs/${kind === 'wp-cron' ? 'tick' : 'snapshot'}`;
		const id = `${ledger.name}-${kind}`;
		const path = `/v2/schedules/${id}`;
		async function read() {
			const response = await request('GET', path);
			if (response.status === 404) return null;
			if (!response.ok) throw new Error(`QStash schedule read returned HTTP ${response.status}`);
			const schedule = await response.json();
			if (schedule.destination !== destination) throw new Error('Schedule destination does not match the Bunny ledger');
			return schedule;
		}
		const existing = await read();
		if (action === 'stop') {
			if (existing) {
				sent = true;
				const response = await request('DELETE', path);
				if (!response.ok && response.status !== 404) throw new Error(`QStash schedule delete returned HTTP ${response.status}`);
				if (await read()) throw new Error('QStash schedule still exists');
			}
			continue;
		}
		if (action === 'start' && (kind !== 'snapshot' || snapshot) && (!existing || existing.cron !== cadence)) {
			sent = true;
			const response = await request('POST', `/v2/schedules/${destination}`, {
				'Content-Type': 'application/json', 'Upstash-Schedule-Id': id, 'Upstash-Cron': cadence,
				'Upstash-Retries': '1', 'Upstash-Timeout': '45s',
			}, JSON.stringify({ job: kind }));
			if (!response.ok) throw new Error(`QStash schedule creation returned HTTP ${response.status}`);
			const verified = await read();
			if (!verified || verified.cron !== cadence) throw new Error('QStash schedule readback differs');
			schedules[kind] = { id, cron: cadence };
		} else if (existing) schedules[kind] = { id, cron: existing.cron };
	}
	} catch (error) {
		if (sent && error instanceof Error && error.exitCode === undefined) {
			error.exitCode = 3;
			error.message += ' (this stopped after a schedule request was sent, so a schedule may exist or be gone; run bunny-jobs check or stop with the same ledger to see which)';
		}
		throw error;
	}
	let health;
	if (action === 'check') {
		if (!schedules['wp-cron'] || (ledger.jobs?.snapshot && !schedules.snapshot)) throw new Error('An expected Bunny job schedule is missing');
		if (!probeToken) throw refuse('Set BUNNY_PROBE_TOKEN to check the job heartbeat');
		const response = await fetcher(ledger.origin + '/_jobs/status', {
			headers: { 'X-Pagefeather-Probe': probeToken }, redirect: 'error', signal: AbortSignal.timeout(15000),
		});
		if (!response.ok) throw new Error(`Bunny job status returned HTTP ${response.status}`);
		health = await response.json();
		const scheduleId = schedules['wp-cron'].id;
		const params = new URLSearchParams({ scheduleId, state: 'DELIVERED', count: '1' });
		const deliveryLog = await request('GET', '/v2/logs?' + params);
		if (!deliveryLog.ok) throw new Error(`QStash delivery read returned HTTP ${deliveryLog.status}`);
		const log = await deliveryLog.json();
		const delivered = (log.logs ?? log.events ?? []).find((entry) => entry.state === 'DELIVERED' && entry.scheduleId === scheduleId);
		health.lastScheduledDeliveryAt = delivered?.time ?? null;
	}
	return { region, schedules, ...(health ? { health } : {}) };
}

export async function main(argv, env, { out }) {
	const [action, ...flags] = argv;
	let values;
	try {
		({ values } = parseArgs({ args: flags, options: JOB_OPTIONS }));
	} catch (error) { throw refuse(error.message); } // a flag it does not know: nothing was run
	if (!['start', 'check', 'stop'].includes(action) || !values.ledger || !/^\d{1,6}$/.test(values['max-age-seconds'])) throw refuse(USAGE);
	let ledger;
	try { ledger = JSON.parse(await readFile(values.ledger, 'utf8')); } catch (error) {
		throw refuse(`the ledger ${values.ledger} cannot be read as JSON (${error.code ?? 'not JSON'}). Nothing was changed.`);
	}
	const region = values.region ?? ledger.jobs?.region ?? 'us-east-1';
	const snapshot = values.snapshot ?? ledger.jobs?.snapshot ?? false;
	// Record the intended region before writes, so stop can recover a partial start.
	if (action === 'start') {
		if (snapshot && ledger.backend !== 'sqlite') throw refuse('Daily Bunny snapshots require the SQLite fixture');
		if (!validOrigin(ledger) || !ledgerName.test(ledger.name ?? '') || !regions.has(region) ||
			!env.QSTASH_TOKEN || (ledger.jobs?.region && region !== ledger.jobs.region)) throw refuse('Invalid Bunny job configuration');
		const temporary = `${values.ledger}.${crypto.randomUUID()}.tmp`;
		ledger.jobs = { region, snapshot };
		await writeFile(temporary, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
		await rename(temporary, values.ledger);
	}
	const result = await manageBunnyJobs(action, ledger, {
		region, snapshot, cron: values.cron, token: env.QSTASH_TOKEN, probeToken: env.BUNNY_PROBE_TOKEN,
	});
	if (action === 'check') {
		const { completedAt, claimStartedAt, deadMail, oldestMailAt, snapshotAt, lastScheduledDeliveryAt } = result.health;
		const bound = Number(values['max-age-seconds']) * 1000;
		const now = Date.now();
		const expired = (at, maxAge = bound) => !at || now - at > maxAge;
		result.failures = [];
		if (expired(lastScheduledDeliveryAt)) result.failures.push('scheduled-delivery');
		if (expired(completedAt)) result.failures.push('heartbeat');
		if (claimStartedAt && expired(claimStartedAt)) result.failures.push('claim');
		if (deadMail || (oldestMailAt && expired(oldestMailAt))) result.failures.push('mail');
		if (ledger.jobs?.snapshot && expired(snapshotAt, 26 * 60 * 60 * 1000)) result.failures.push('snapshot');
	}
	out(JSON.stringify(result));
	return result.failures?.length ? 1 : 0;
}
