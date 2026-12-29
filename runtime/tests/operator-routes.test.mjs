// node --test runtime/tests/operator-routes.test.mjs (#1521, threat T1)
// One event per destructive operator call, no SQL or cookie or body in it, and a switch that turns the data routes
// off. The wiring in index.js is checked as shipped source (index.js cannot be imported: cloudflare:workers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineSrc } from './engine-src.mjs';
import { operatorGate, operatorKind, dataRoutesOff, DATA_ROUTES } from '../operator-routes.mjs';

const src = engineSrc();
const call = (method, path, env = {}, headers = {}, body) => {
	const lines = [];
	const url = new URL('https://site.example' + path);
	const res = operatorGate(new Request(url, { method, headers, body }), url, env, (l) => lines.push(l));
	return { res, lines };
};
const events = (lines) => lines.filter((l) => l.startsWith('@event operator-call ')).map((l) => JSON.parse(l.slice('@event operator-call '.length)));

test('each destructive call writes exactly one event, with the route, method, flags and outcome', () => {
	const cases = [
		['GET', '/_dbexport', 'export'],
		['GET', '/_mysqlexport?table=wp_posts', 'export'],
		['POST', '/_dbimport?replace=1', 'import'],
		['POST', '/_dbimport?append=1', 'import'],
		['POST', '/_sqlimport?replace=1', 'import'],
	];
	for (const [m, p, kind] of cases) {
		const { res, lines } = call(m, p);
		assert.equal(res, null, m + ' ' + p + ' goes on when the routes are on');
		const ev = events(lines);
		assert.equal(ev.length, 1, m + ' ' + p + ' writes one event');
		assert.equal(ev[0].kind, kind);
		assert.equal(ev[0].outcome, 'allowed');
		assert.equal(ev[0].method, m);
		assert.equal(ev[0].route, new URL('https://s' + p).pathname);
	}
	assert.equal(events(call('POST', '/_dbimport?replace=1').lines)[0].replace, true);
	assert.equal(events(call('POST', '/_dbimport?append=1').lines)[0].append, true);
});

test('the event holds no SQL, cookie, header or body, and no address', () => {
	const body = JSON.stringify({ sql: "INSERT INTO wp_users VALUES ('secret-hash')" });
	const { lines } = call('POST', '/_sqlimport?replace=1&token=abc', {}, { cookie: 'wordpress_logged_in_x=session-secret', 'x-spike-token': 'tok-secret', 'cf-connecting-ip': '203.0.113.9' }, body);
	const line = lines.join('\n');
	for (const s of ['secret-hash', 'INSERT', 'session-secret', 'tok-secret', '203.0.113.9', 'token=abc']) assert.ok(!line.includes(s), 'the event must not contain ' + s);
	assert.deepEqual(Object.keys(events(lines)[0]).sort(), ['append', 'kind', 'method', 'outcome', 'replace', 'route']);
});

test('reads that are not destructive and other routes write no event and are never refused', () => {
	for (const [m, p] of [['GET', '/_sqlimport?info=1'], ['GET', '/_dbcounts'], ['GET', '/_build'], ['GET', '/wp-json/'], ['POST', '/_activate']]) {
		const on = call(m, p);
		assert.equal(on.res, null);
		if (p.startsWith('/_sqlimport')) assert.equal(events(on.lines).length, 0, 'a metadata read is not a destructive call');
		else assert.equal(on.lines.length, 0);
		const off = call(m, p, { OPERATOR_DATA_ROUTES: 'off' });
		if (p.startsWith('/_sqlimport')) assert.equal(off.res.status, 403, 'off refuses every method of a data route');
		else assert.equal(off.res, null, p + ' is not a data route');
	}
});

test('the switch: unset and on leave the routes; off and any other value refuse with 403, and the refusal is logged once', async () => {
	for (const v of [undefined, '', 'on']) assert.equal(dataRoutesOff({ OPERATOR_DATA_ROUTES: v }), false, String(v));
	for (const v of ['off', 'OFF', 'no', '0', 'false']) assert.equal(dataRoutesOff({ OPERATOR_DATA_ROUTES: v }), true, v + ' fails closed');
	for (const [m, p] of [['GET', '/_dbexport'], ['GET', '/_mysqlexport'], ['POST', '/_dbimport'], ['POST', '/_sqlimport?replace=1'], ['GET', '/_sqlimport?counts=1']]) {
		const { res, lines } = call(m, p, { OPERATOR_DATA_ROUTES: 'off' });
		assert.equal(res.status, 403, m + ' ' + p);
		assert.equal((await res.json()).error, 'operator-data-routes-off');
		const ev = events(lines);
		assert.equal(ev.length, 1);
		assert.equal(ev[0].outcome, 'refused');
	}
});

// The gate must be a plain statement pair straight after the token check: the refusal is RETURNED, and nothing (an if
// (false), a dropped return, a discarded result) stands between. ernst C1: both of those mutants stayed green.
const SPIKE_CHECK = "if (url.pathname.startsWith('/_') && !spikeOk) return new Response('forbidden', { status: 403 });";
function afterSpike(from) {
	const at = src.indexOf(SPIKE_CHECK, from);
	assert.ok(at > 0, 'the token check is there');
	const rest = src.slice(at + SPIKE_CHECK.length);
	// drop whole comment lines, then the next statement must be the gate
	return rest.replace(/^(\s*\/\/[^\n]*\n)+/, '\n').replace(/^\s*\n/, '');
}
test('index.js runs the gate after the token check in the object and on the worker path that handles the data routes', () => {
	assert.match(src, /import \{ operatorGate \} from '\.\/operator-routes\.mjs';/);
	assert.ok(src.includes("import { operatorGate } from '../operator-routes.mjs';"));
	const obj = src.indexOf('async function fetchRuntimeObject(workerState, raw) {');
	assert.ok(obj > 0);
	const objAfter = afterSpike(obj);
	assert.ok(objAfter.startsWith('\tconst operatorRefused = operatorGate(req, url, env);\n\tif (operatorRefused) return operatorRefused;\n'), 'object: the gate result is returned, as the next statements after the token check: ' + JSON.stringify(objAfter.slice(0, 120)));
	const w = src.indexOf('async serve(req, env, ctx)');
	const wAfter = afterSpike(w);
	assert.ok(wAfter.startsWith("\t\tif (env.PHP_IN_DO !== 'on') {\n\t\t\tconst operatorRefused = operatorGate(req, url, env);\n\t\t\tif (operatorRefused) return operatorRefused;\n\t\t}\n"), 'worker: the gate result is returned, logged only when PHP does not run in the object (with PHP_IN_DO=on the object logs it: one event): ' + JSON.stringify(wAfter.slice(0, 160)));
	const objRoute = src.indexOf("url.pathname === '/_sqlimport'", obj);
	assert.ok(src.indexOf('operatorGate(', obj) < objRoute, 'object: the gate comes before the routes');
});

test('the routes the gate guards are the ones index.js serves', () => {
	for (const r of DATA_ROUTES) assert.ok(src.includes(`'${r}'`), r + ' is a route in index.js');
	assert.equal(operatorKind('GET', '/_dbexport'), 'export');
	assert.equal(operatorKind('POST', '/_dbexport'), null);
});
