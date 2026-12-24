// #4368: the run record's table. It joins worker.mjs's requests.jsonl with the endpoint's lines (the box's serial
// console log) and applies the pass rules of revision 2. A pass never comes from nothing seen: every run must be there,
// with the recorded bundle and its three requests in the log tail, and the P runs need the endpoint proven up by a
// passing T case G before them and after them.
//
//   node tools/mysql-l3/report.mjs --requests <out>/requests.jsonl --record <out>/build-record.json
//     --egress <out>/egress-record.json --endpoint <console log file> [--e later]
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

const EXPECT = { g: 'auth_refused', n: 'tls_refused', u: 'tls_refused', s: 'no_tls_offered', e: 'tls_refused' };

export function judge(run, all, record) {
	const from = Date.parse(run.start) - 2000;
	const to = Date.parse(run.end) + 2000;
	const seen = all.filter((c) => Date.parse(c.t) >= from && Date.parse(c.t) <= to);
	const bad = [];
	if (run.sha256 !== record[run.variant]?.sha256) bad.push('not the recorded bundle');
	if (run.tailed !== 3) bad.push('the log tail did not deliver the three requests');
	if (run.statuses.length !== 3 || run.statuses.some((s) => s !== 503)) bad.push('not three 503 answers');
	if (run.variant === 'P') {
		if (run.case === 'nx') {
			if (!run.reasons.length) bad.push('no log reason');
		} else {
			if (run.reasons.length) bad.push('P logged a direct failure');
			if (seen.length) bad.push('the endpoint saw a connection');
		}
	} else if (run.case === 'g' && !seen.length) {
		// The control. With nothing at the endpoint, the log reason says nothing about the driver.
		bad.push('the endpoint saw nothing: firewall list or endpoint');
	} else {
		if (!run.reasons.length || run.reasons.some((r) => r.reason !== EXPECT[run.case])) bad.push(`log reason is not ${EXPECT[run.case]}`);
		if (!seen.some((c) => c.case === run.case.toUpperCase())) bad.push('the endpoint saw no connection of this case');
		if (run.case === 'g') {
			if (!run.reasons.every((r) => r.errno === 1045)) bad.push('errno is not 1045');
			if (!seen.some((c) => c.case === 'G' && c.tls && c.inside > 0)) bad.push('no login inside TLS');
		} else {
			// Every connection in the interval, a stranger's too.
			if (seen.some((c) => c.inside !== 0)) bad.push('bytes inside TLS');
			// Before TLS: at most the one SSL request packet. After a greeting with no SSL flag: nothing.
			if (seen.some((c) => c.pre > (run.case === 's' ? 0 : 36))) bad.push('bytes before TLS beyond the SSL request');
		}
	}
	return { variant: run.variant, case: run.case, statuses: run.statuses, reasons: [...new Set(run.reasons.map((r) => r.reason))], connections: seen.length, tls: seen.filter((c) => c.tls).length, pre: Math.max(0, ...seen.map((c) => c.pre)), inside: Math.max(0, ...seen.map((c) => c.inside)), maxOpen: Math.max(0, ...seen.map((c) => c.open)), logins: seen.filter((c) => c.inside > 0).length, verdict: bad.length ? `FAIL: ${bad.join('; ')}` : 'pass' };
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

export function table(rows) {
	const head = ['variant', 'case', 'statuses', 'reasons', 'connections', 'tls', 'pre', 'inside', 'maxOpen', 'logins', 'verdict'];
	return [head, head.map(() => '---'), ...rows.map((r) => head.map((k) => [r[k]].flat().join(' ')))].map((c) => `| ${c.join(' | ')} |`).join('\n');
}

main(import.meta, () => {
	const a = args(process.argv.slice(2));
	need(a.requests && a.endpoint && a.record && a.egress, 'refused: --requests, --record, --egress and --endpoint');
	const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
	const runs = readFileSync(a.requests, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	const all = connections(readFileSync(a.endpoint, 'utf8'));
	const result = report(runs, all, json(a.record), { e: a.e });
	console.log(`${firewall(json(a.egress))}\n\n${table(result.rows)}`);
	if (a.e === 'later') console.log('\nCase E: not asked for in this report.');
	if (result.missing.length) console.log(`\nFAIL: runs missing: ${result.missing.join(', ')}`);
	if (!result.pass) process.exitCode = 1;
});
