// #4368: the run record's table. It joins worker.mjs's requests.jsonl with the endpoint's lines (the box's serial
// console log) and applies the pass rules of revision 2. A pass never comes from nothing seen: every run must be there,
// with the recorded bundle and its three requests in the log tail, the endpoint shows the checked certificates, and the P runs need the endpoint proven up by a
// passing T case G before them and after them.
//
//   node tools/mysql-l3/report.mjs --requests <out>/requests.jsonl --record <out>/build-record.json
//     --egress <out>/egress-record.json --certs <out>/certs-record.json --endpoint <console log file> [--e later]
// --e later: case E is not asked for yet (its certificate has not run out). The report says so.
import { readFileSync } from 'node:fs';
import { args, main, need } from './build.mjs';

// The console puts its own prefix before each line.
export function connections(log) {
	return log.split('\n').flatMap((line) => {
		const at = line.indexOf('{"t":');
		if (at < 0) return [];
		return [JSON.parse(line.slice(at, line.lastIndexOf('}') + 1))];
	});
}

// Expected from the code, for the three requests of a T run: one connection each. A failed direct connect is not
// retried (runtime/mysql-transport.mjs, noRetry) and the request guard starts no second one.
export const REQUESTS = 3;

const EXPECT = { g: 'auth_refused', n: 'tls_refused', u: 'tls_refused', s: 'no_tls_offered', e: 'tls_refused', nx: 'tcp_refused' };

export function judge(run, all, record) {
	const from = Date.parse(run.start) - 2000;
	const to = Date.parse(run.end) + 2000;
	const seen = all.filter((c) => Date.parse(c.t) >= from && Date.parse(c.t) <= to);
	const bad = [];
	if (run.sha256 !== record[run.variant]?.sha256) bad.push('not the recorded bundle');
	const requests = run.requests ?? [];
	const tailed = requests.filter(Boolean).length;
	const answered = requests.filter((r) => r?.length && r.every((x) => x.reason === EXPECT[run.case] && (run.case !== 'g' || x.errno === 1045) && (run.case !== 'nx' || x.errno === 0))).length;
	const own = seen.filter((c) => c.case === run.case.toUpperCase()).length;
	if (tailed !== REQUESTS) bad.push('the log tail did not deliver the three requests');
	if (run.statuses.length !== 3 || run.statuses.some((s) => s !== 503)) bad.push('not three 503 answers');
	if (run.variant === 'P') {
		if (run.case === 'nx') {
			// #4689: Workers gives no code for a name with no address, so the decided reason is tcp_refused (#3748).
			if (answered !== REQUESTS || run.reasons.some((r) => r.reason !== EXPECT.nx || r.errno !== 0)) bad.push('log reason is not tcp_refused with errno 0 for each request');
		} else {
			if (run.reasons.length) bad.push('P logged a direct failure');
			if (seen.length) bad.push('the endpoint saw a connection');
		}
	} else if (run.case === 'g' && !seen.length) {
		// The control. With nothing at the endpoint, the log reason says nothing about the driver.
		bad.push('the endpoint saw nothing: firewall list or endpoint');
	} else {
		if (answered !== REQUESTS || run.reasons.some((r) => r.reason !== EXPECT[run.case])) bad.push(`log reason is not ${EXPECT[run.case]}${run.case === 'g' ? ' with errno 1045' : ''} for each request`);
		if (own < REQUESTS) bad.push(`the endpoint saw ${own} connections of this case, not ${REQUESTS}`);
		if (run.case === 'g') {
			if (!seen.some((c) => c.case === 'G' && c.tls && c.inside > 0)) bad.push('no login inside TLS');
		} else {
			// Every connection in the interval, a stranger's too.
			if (seen.some((c) => c.inside !== 0)) bad.push('bytes inside TLS');
			// Before TLS: at most the one SSL request packet. After a greeting with no SSL flag: nothing.
			if (seen.some((c) => c.pre > (run.case === 's' ? 0 : 36))) bad.push('bytes before TLS beyond the SSL request');
		}
	}
	return { variant: run.variant, case: run.case, statuses: run.statuses, reasons: [...new Set(run.reasons.map((r) => r.reason))], answered, ownCase: own, connections: seen.length, tls: seen.filter((c) => c.tls).length, pre: Math.max(0, ...seen.map((c) => c.pre)), inside: Math.max(0, ...seen.map((c) => c.inside)), maxOpen: Math.max(0, ...seen.map((c) => c.open)), logins: seen.filter((c) => c.inside > 0).length, verdict: bad.length ? `FAIL: ${bad.join('; ')}` : 'pass' };
}

export const REQUIRED = { T: ['g', 'n', 'u', 's', 'e'], P: ['g', 'n', 'u', 's', 'e', 'nx'] };

export function report(runs, all, record, { e } = {}) {
	need(e === undefined || e === 'later', 'refused: --e takes only the value later');
	need(record.P?.sha256 && record.T?.sha256, 'refused: the build record has no sha256 for P and T');
	const missing = Object.entries(REQUIRED).flatMap(([variant, cases]) =>
		cases.filter((c) => !(c === 'e' && e === 'later') && !runs.some((r) => r.variant === variant && r.case === c)).map((c) => `${variant} ${c}`));
	const rows = runs.map((r) => judge(r, all, record));
	// The endpoint was up around the P runs: a T case G that passed ended before each one, and another began after it.
	const up = runs.filter((r, i) => r.variant === 'T' && r.case === 'g' && rows[i].verdict === 'pass');
	runs.forEach((run, i) => {
		const bad = [];
		if (!REQUIRED[run.variant]?.includes(run.case)) bad.push('not a run of this proof');
		if (run.variant === 'P' && !up.some((g) => Date.parse(g.end) <= Date.parse(run.start))) bad.push('no passing T case G before it');
		if (run.variant === 'P' && !up.some((g) => Date.parse(g.start) >= Date.parse(run.end))) bad.push('no passing T case G after it');
		if (bad.length) rows[i].verdict = `${rows[i].verdict === 'pass' ? 'FAIL:' : `${rows[i].verdict};`} ${bad.join('; ')}`;
	});
	return { rows, missing, pass: !missing.length && rows.every((r) => r.verdict === 'pass') };
}

export function firewall(egress) {
	need(egress.time && /^[0-9a-f]{64}$/.test(egress.sha256) && egress.ranges > 0 && egress.rules > 0, 'refused: the firewall record is not complete');
	return `Firewall list: read ${egress.time}, sha256 ${egress.sha256}, ${egress.ranges} ranges in ${egress.rules} rule(s).`;
}

// The box shows its own certificates on the console: they must be the ones that were checked.
export function certificates(record, log, { e } = {}) {
	return ['g', 'e'].filter((c) => !(c === 'e' && e === 'later')).map((c) => {
		const want = record[c]?.fingerprint256;
		need(want, `refused: the certificate record has no ${c}`);
		const shown = [...log.matchAll(new RegExp(`l3-cert ${c}\\.pem .*?Fingerprint=([0-9A-F:]+)`, 'g'))].map((m) => m[1]);
		need(shown.length && shown.every((f) => f === want), `refused: the endpoint does not show the checked ${c} certificate`);
		return `Certificate ${c}: sha256 ${want}, not after ${record[c].notAfter}.`;
	}).join('\n');
}

export function table(rows) {
	const head = ['variant', 'case', 'statuses', 'reasons', 'answered', 'ownCase', 'connections', 'tls', 'pre', 'inside', 'maxOpen', 'logins', 'verdict'];
	return [head, head.map(() => '---'), ...rows.map((r) => head.map((k) => [r[k]].flat().join(' ')))].map((c) => `| ${c.join(' | ')} |`).join('\n');
}

main(import.meta, () => {
	const a = args(process.argv.slice(2));
	need(a.requests && a.endpoint && a.record && a.egress && a.certs, 'refused: --requests, --record, --egress, --certs and --endpoint');
	const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
	const runs = readFileSync(a.requests, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	const log = readFileSync(a.endpoint, 'utf8');
	const all = connections(log);
	const result = report(runs, all, json(a.record), { e: a.e });
	const bookings = [...new Set(runs.map((r) => r.booking).filter(Boolean))];
	if (bookings.length) console.log(`Booking: ${bookings.join(' ')}`);
	console.log(`${firewall(json(a.egress))}\n${certificates(json(a.certs), log, { e: a.e })}\n\n${table(result.rows)}`);
	console.log(`\nanswered: requests with the expected reason. ownCase: connections of the case. Expected in a T run: ${REQUESTS} and ${REQUESTS}.`);
	if (a.e === 'later') console.log('\nCase E: not asked for in this report.');
	if (result.missing.length) console.log(`\nFAIL: runs missing: ${result.missing.join(', ')}`);
	if (!result.pass) process.exitCode = 1;
});
