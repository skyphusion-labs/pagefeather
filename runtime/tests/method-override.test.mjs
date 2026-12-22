// #4037: WordPress can take a REST method from `_method` or X-HTTP-Method-Override, so a GET can write. One test
// (object-error.mjs mayWrite) decides both the retry and the retry advice.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { toPhpObject } from '../index/object-transport.mjs';
import { objectDeadlineAnswer, ObjectCallDeadlineError } from '../object-deadline.mjs';
import {
	fetchWithMemoryRetry, isPhpMethodName, mayWrite, objectErrorOutcome, shouldRetryObjectDeadline, shouldRetryObjectError,
} from '../object-error.mjs';
import { disconnectAnswer } from '../start-by.mjs';
import { statementFailureResponse } from '../write-loss.mjs';

const SITE = 'https://site.example/wp-json/wp/v2/posts/1';
const RESET = "Durable Object's isolate exceeded its memory limit and was reset.";
const get = (query = '', headers = {}, method = 'GET') => new Request(SITE + query, { method, headers });

// What WordPress reads: isset($_GET['_method']), from the raw query string.
const php = (queries) => JSON.parse(execFileSync('php', ['-r', `
	$out = [];
	foreach (json_decode(stream_get_contents(STDIN)) as $q) { $r = []; parse_str($q, $r); $out[] = isset($r['_method']); }
	echo json_encode($out);`], { input: JSON.stringify(queries), encoding: 'utf8' }));

// Every name of up to three of these parts, before and after "method".
function names() {
	const parts = ['', '_', '.', ' ', '[', ']', '\0', 'x', '+'];
	const around = new Set(['']);
	for (const a of parts) for (const b of parts) around.add(a + b);
	const out = new Set();
	for (const before of around) for (const after of parts) out.add(before + 'method' + after);
	for (const more of ['_method[]', '_method[a]', '_method[0][b]', ' _method', '.method[x]', '_METHOD', '_met hod', '__method']) out.add(more);
	return [...out];
}

test('#4037: the PHP name rule agrees with PHP over a table of names', () => {
	const table = names();
	const got = php(table.map((n) => encodeURIComponent(n) + '=DELETE'));
	table.forEach((name, i) => assert.equal(isPhpMethodName(name), got[i], JSON.stringify(name)));
	assert.ok(got.filter(Boolean).length >= 8, 'the table holds many names that PHP turns into _method');
});

test('#4037: a query string is an override exactly when PHP sets $_GET["_method"]', () => {
	const queries = [
		'_method=DELETE', '.method=DELETE', '+method=DELETE', '%20method=DELETE', '[method=DELETE', '%5Bmethod=DELETE',
		'+_method=DELETE', '%20%20_method=DELETE', '._method=DELETE', '_method[]=DELETE', '_method%5B0%5D=DELETE', '_method[=DELETE',
		'_method', '_method=', '_method=GET', 'a=1&_method=DELETE', '%5F%6Dethod=DELETE', '_method%00x=DELETE', '%00_method=DELETE',
		'method=DELETE', '_methods=DELETE', 'a=_method', 'a;_method=DELETE', '_METHOD=DELETE', '%zz_method=1', '_method%ff=1', '',
	];
	const got = php(queries);
	queries.forEach((q, i) => assert.equal(mayWrite(get('?' + q)), got[i], q));
});

const OVERRIDES = [
	['?_method=DELETE', {}], ['?.method=DELETE', {}], ['?%20_method=DELETE', {}], ['?_method[]=DELETE', {}],
	['', { 'x-http-method-override': 'DELETE' }], ['', { 'X-HTTP-Method-Override': 'DELETE' }],
	// PHP reads every one of these as HTTP_X_HTTP_METHOD_OVERRIDE.
	['', { x_http_method_override: 'DELETE' }], ['', { 'x_http-method_override': 'DELETE' }],
	['', { 'X.HTTP.Method.Override': 'DELETE' }], ['', { 'x-http-method.override': 'DELETE' }],
];

test('#4037: an overridden read is not repeated and gets no retry advice', async () => {
	for (const method of ['GET', 'HEAD', 'OPTIONS']) {
		for (const [query, headers] of OVERRIDES) {
			const req = get(query, headers, method);
			const what = method + ' ' + query + ' ' + Object.keys(headers).join();
			assert.equal(mayWrite(req), true, what);
			assert.equal(shouldRetryObjectError('memory', req, 0), false, what);
			assert.equal(shouldRetryObjectError('storage', req, 0), false, what);
			assert.equal(shouldRetryObjectDeadline(req, 0), false, what);
			let sends = 0;
			const res = await fetchWithMemoryRetry(async () => { sends++; throw new Error(RESET); }, req);
			assert.equal(sends, 1, what);
			assert.equal(objectErrorOutcome(res.kind, req), 'write-loss', what);
			assert.equal(objectErrorOutcome('internal', req), 'write-loss', what);
			assert.equal(objectErrorOutcome('overloaded', req), '503', 'a full queue never ran it: ' + what);
			let late = 0;
			await fetchWithMemoryRetry(async () => { late++; const e = new ObjectCallDeadlineError(5); e.response = new Response(); throw e; }, req);
			assert.equal(late, 1, what);
			for (const answer of [objectDeadlineAnswer({ request: req, objectName: 'php-0', json: false }), disconnectAnswer(req), statementFailureResponse(1, false, false, req)]) {
				assert.equal(new Headers(answer.headers).get('retry-after'), null, what);
			}
			assert.equal(objectDeadlineAnswer({ request: req, objectName: 'php-0', json: false }).status, 500, what);
			assert.equal(disconnectAnswer(req).headers.get('x-write-loss'), 'unknown', what);
		}
	}
});

test('#4037: an ordinary read keeps its one retry and its retry advice', async () => {
	for (const method of ['GET', 'HEAD', 'OPTIONS']) {
		const req = get('?per_page=2&method=DELETE', { 'x-http-method': 'DELETE' }, method);
		assert.equal(mayWrite(req), false, method);
		let sends = 0;
		const res = await fetchWithMemoryRetry(async () => { if (sends++ === 0) throw new Error(RESET); return 'page'; }, req);
		assert.deepEqual(res, { r: 'page', attempts: 2 }, method);
		assert.equal(shouldRetryObjectDeadline(req, 0), true, method);
		assert.equal(objectErrorOutcome('memory', req), '503', method);
		assert.equal(objectDeadlineAnswer({ request: req, objectName: 'php-0', json: false }).status, 503, method);
		assert.equal(disconnectAnswer(req).headers.get('x-write-loss'), 'none', method);
		assert.equal(statementFailureResponse(1, false, false, req).headers['retry-after'], '5', method);
	}
});

test('#4037: the gateway sends an overridden GET to the object once, and an ordinary GET twice', async () => {
	for (const [query, sends, status] of [['?_method=DELETE', 1, 500], ['?.method=DELETE', 1, 500], ['?page=2', 2, 200]]) {
		let calls = 0;
		const env = {
			DB_IN_DO: 'on',
			OBJECT_CALL_DEADLINE_S: 'off',
			PHP_RUNTIME: { idFromName: (name) => name, get: () => ({ async fetch() { if (++calls === 1) throw new Error(RESET); return new Response('from PHP'); } }) },
		};
		const req = get(query);
		const response = await toPhpObject({ siteOrigin: () => 'https://site.example', memIdOf: async () => ({}) }, req, env, new URL(req.url));
		assert.equal(calls, sends, query);
		assert.equal(response.status, status, query);
	}
});
