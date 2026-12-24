// #4368: the run record's table. It joins worker.mjs's requests.jsonl with the endpoint's lines (the box's serial
// console log) and applies the pass rules of revision 2.
//
//   node tools/mysql-l3/report.mjs --requests <build folder>/requests.jsonl --endpoint <console log file>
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

export function judge(run, all) {
	const from = Date.parse(run.start) - 2000;
	const to = Date.parse(run.end) + 2000;
	const seen = all.filter((c) => Date.parse(c.t) >= from && Date.parse(c.t) <= to);
	const bad = [];
	if (run.statuses.length !== 3 || run.statuses.some((s) => s !== 503)) bad.push('not three 503 answers');
	if (run.variant === 'P') {
		if (run.case === 'nx') {
			if (!run.reasons.length) bad.push('no log reason');
		} else {
			if (run.reasons.length) bad.push('P logged a direct failure');
			if (seen.length) bad.push('the endpoint saw a connection');
		}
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

export function table(rows) {
	const head = ['variant', 'case', 'statuses', 'reasons', 'connections', 'tls', 'pre', 'inside', 'maxOpen', 'logins', 'verdict'];
	return [head, head.map(() => '---'), ...rows.map((r) => head.map((k) => [r[k]].flat().join(' ')))].map((c) => `| ${c.join(' | ')} |`).join('\n');
}

main(import.meta, () => {
	const a = args(process.argv.slice(2));
	need(a.requests && a.endpoint, 'refused: --requests and --endpoint');
	const runs = readFileSync(a.requests, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	const all = connections(readFileSync(a.endpoint, 'utf8'));
	const rows = runs.map((r) => judge(r, all));
	console.log(table(rows));
	if (rows.some((r) => r.verdict !== 'pass')) process.exitCode = 1;
});
