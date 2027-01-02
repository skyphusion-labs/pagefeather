// write-loss.mjs (#350): a request whose writes failed in an isolate memory reset never answers success.
import { engineModuleSrc, engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resetFailures, writeLossResponse, WRITE_LOSS_BODY, phpCanSetLossHeader, statementFailureResponse, PLATFORM_FAILURE, platformFailures } from '../write-loss.mjs';

const RESET = "Durable Object's isolate exceeded its memory limit and was reset.";
test('THE FDPROBE1112H CASE: the session_tokens UPDATE failed in a reset, so the run has lost writes', () => {
	assert.equal(resetFailures([{ sql: 'UPDATE `wp_usermeta` SET `meta_value` = ...', error: RESET }, { sql: 'UPDATE ...', error: RESET }, { sql: 'UPDATE ...', error: RESET }]), 3);
});
test('other statement failures are not a reset (no replacement for an ordinary SQL error)', () => {
	assert.equal(resetFailures([{ sql: 'x', error: 'no such table: wp_foo' }, { sql: 'y', error: 'UNIQUE constraint failed' }]), 0);
	assert.equal(resetFailures([]), 0);
	assert.equal(resetFailures(undefined), 0);
});
test('a mix counts only the reset failures', () => {
	assert.equal(resetFailures([{ error: 'no such table' }, { error: RESET }]), 1);
});
test('the replacement: 500, no Retry-After, no Set-Cookie, never cached, says changes may be saved', () => {
	const r = writeLossResponse(3);
	assert.equal(r.status, 500, 'not 503: a blind retry can repeat what was saved before the reset');
	const h = Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
	assert.equal(h['retry-after'], undefined);
	assert.equal(h['set-cookie'], undefined);
	assert.equal(h['cache-control'], 'no-store');
	assert.equal(h['x-isolate-reset'], 'memory');
	assert.equal(h['x-write-loss'], '3');
	assert.match(r.body, /may have been saved/);
	assert.equal(r.body, WRITE_LOSS_BODY);
});
test('index.js: the guard returns the replacement BEFORE PHP headers are copied and before PHP answer is built', () => {
	const src = engineSrc();
	const guard = src.indexOf('const lost = resetFailures(d.failures);');
	const replace = src.indexOf('const wl = writeLossResponse(lost', guard);
	const copy = src.indexOf('for (const [k, v] of Object.entries(r.headers))', guard - 2000);
	// The construction of PHP's own answer (#394 (b) builds it before releasing a recycled runtime, then returns it).
	const answer = src.indexOf('new Response(r.bytes, { status: r.httpStatusCode, headers: out })');
	assert.ok(guard > 0 && replace > guard, 'the guard and its replacement are present');
	assert.ok(copy > replace, 'PHP headers (Set-Cookie) are copied only after the guard');
	assert.ok(answer > replace, 'PHP own answer is built only after the guard');
	const lossLog = src.indexOf("'@event': 'write-loss'", replace);
	assert.ok(lossLog > replace, 'the log follows the client status');
	assert.match(src.slice(lossLog, src.indexOf('\n', lossLog)), /failed: lost/, 'a structured log line with the failed count');
});

// The lead's ruling (2026-11-12): API calls get JSON; both reset paths; GET/HEAD keep #349's retry.
import { wantsJson, WRITE_LOSS_CODE, WRITE_LOSS_MESSAGE } from '../write-loss.mjs';
import { mayHaveWritten, shouldRetryObjectError } from '../object-error.mjs';
test('wantsJson: a REST route or a JSON client gets JSON, a page gets text', () => {
	assert.equal(wantsJson('/wp-json/wc/store/v1/checkout', '', ''), true);
	assert.equal(wantsJson('/', '?rest_route=/wc/store/v1/checkout', ''), true);
	assert.equal(wantsJson('/', '?p=1&rest_route=/x', ''), true);
	assert.equal(wantsJson('/wp-login.php', '', 'application/json, text/plain'), true);
	assert.equal(wantsJson('/wp-login.php', '', 'text/html'), false);
	assert.equal(wantsJson('/checkout/', '?a=b', undefined), false);
	assert.equal(wantsJson('/wp-admin/post.php', '', '*/*'), false);
	assert.equal(wantsJson('/index.php/wp-json/wp/v2/settings', '', '*/*'), true);
	assert.equal(wantsJson('/index.php/wp-json/', '', ''), true);
	assert.equal(wantsJson('/index.php/wp-json-backup', '', '*/*'), false);
	const loss = writeLossResponse('unknown', wantsJson('/index.php/wp-json/wp/v2/settings', '', '*/*'));
	assert.match(loss.headers['content-type'], /application\/json/);
	assert.equal(JSON.parse(loss.body).message, WRITE_LOSS_MESSAGE);
});
test('the JSON answer: code and message, parseable, same status and headers', () => {
	const r = writeLossResponse(2, true);
	assert.equal(r.status, 500);
	assert.match(r.headers['content-type'], /application\/json/);
	const d = JSON.parse(r.body);
	assert.equal(d.code, WRITE_LOSS_CODE); assert.equal(d.message, WRITE_LOSS_MESSAGE);
	assert.equal(r.headers['retry-after'], undefined);
});
test('the request-killed path reports the failed count as unknown', () => {
	assert.equal(writeLossResponse('unknown').headers['x-write-loss'], 'unknown');
});
test('mayHaveWritten: every method but GET and HEAD; those keep the #349 retry', () => {
	for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) assert.equal(mayHaveWritten(m), true, m);
	for (const m of ['GET', 'HEAD', 'get']) assert.equal(mayHaveWritten(m), false, m);
	assert.equal(shouldRetryObjectError('memory', rq('GET'), 0), true);
	assert.equal(shouldRetryObjectError('memory', rq('POST'), 0), false);
});
test('index.js toPhpObject: a writing method killed by a reset gets the 500 before the 503 is built', () => {
	const src = engineSrc();
	const branch = src.indexOf("if (objectErrorOutcome(kind, req, res.unsafe === true) === 'write-loss') {");
	const wl = src.indexOf("writeLossResponse('unknown'", branch);
	const h503 = src.indexOf('const headers = objectErrorHeaders(kind, name, OVERLOAD_RETRY_AFTER_S);', branch);
	assert.ok(branch > 0 && wl > branch && h503 > wl, 'the write-loss answer comes before the 503 headers');
	assert.match(src.slice(branch, h503), /'@event': 'write-loss'.*phase: 'request-killed'/s);
});

// The write-loss event logs the statement's verb and table only, never its values (a store's SQL can
// hold an email or an address; Workers Logs is not a data store).
import { sqlShape, setShapeTables } from '../write-loss.mjs';
// #1619: a shape names a table only from the site's real table list; these are the ones the tests use.
const TEST_TABLES = ['wp_posts', 'wp_postmeta', 'wp_options', 'wp_users', 'wp_usermeta', 'wp_wc_orders', 'wp_actionscheduler_actions', 'wp_z', 'wp_x', 'wp_a', 'wp_b', 'wp_c', 'wp_d', 'wp_e', 'wp_f', 'wp_g', 'wp_h', 'wp_i', 'wp_m', 'wp_t', 'wp_p'];
setShapeTables(() => new Map(TEST_TABLES.map((n) => [n, n])));
test('sqlShape keeps the verb and the table only', () => {
	assert.equal(sqlShape("UPDATE `wp_options` SET `option_value` = COALESCE(CAST('6af65f8cad5a47.45896392|1794"), 'UPDATE wp_options');
	assert.equal(sqlShape("INSERT INTO `wp_wc_orders` (`billing_email`) VALUES ('buyer@example.com')"), 'INSERT wp_wc_orders');
	assert.equal(sqlShape('DELETE FROM wp_usermeta WHERE user_id = 7'), 'DELETE wp_usermeta');
	assert.equal(sqlShape("REPLACE INTO wp_options VALUES ('x')"), 'REPLACE wp_options');
	assert.equal(sqlShape("SELECT * FROM `wp_users` WHERE user_email = 'a@b.c'"), 'SELECT wp_users');
	assert.equal(sqlShape('(binary SQL)'), 'OTHER');
	assert.equal(sqlShape(''), 'OTHER');
	assert.ok(!sqlShape("INSERT INTO t VALUES ('buyer@example.com')").includes('@'));
});
test('index.js: the write-loss event logs sqlShape, never the statement text', () => {
	const src = engineSrc();
	assert.ok(src.includes('firstSql: sqlShape(d.failures[0].sql)'));
	assert.ok(!src.includes("firstSql: String(d.failures[0].sql || '').slice(0, 80)"));
});
test('index.js: the dead-letter event logs a recipient count, never an address', () => {
	const src = engineSrc();
	const at = src.indexOf("m: 'email-dead-letter'");
	assert.ok(at > 0);
	const line = src.slice(src.lastIndexOf('\n', at), src.indexOf('\n', at));
	assert.ok(line.includes('recipients:') && !/\bto: Array\.isArray\(to\)/.test(line), line);
});
test('index.js: no log line carries a URL query string (order keys and logins live there)', () => {
	const src = engineSrc();
	const logs = src.split('\n').filter((l) => /console\.(log|error|warn)\(/.test(l));
	assert.ok(logs.length > 20, 'the scan read the log lines');
	assert.deepEqual(logs.filter((l) => /url\.search|url\.href|req\.url/.test(l)), []);
});

// #398: the write-loss answer names the reset that killed the request.
test('writeLossResponse: x-isolate-reset names the kind, memory by default', () => {
	assert.equal(writeLossResponse('unknown').headers['x-isolate-reset'], 'memory');
	assert.equal(writeLossResponse('unknown', false, 'memory').headers['x-isolate-reset'], 'memory');
	const s = writeLossResponse('unknown', true, 'storage');
	assert.equal(s.status, 500);
	assert.equal(s.headers['x-isolate-reset'], 'storage');
	assert.equal(s.headers['x-write-loss'], 'unknown');
	assert.equal(s.headers['retry-after'], undefined);
	assert.equal(JSON.parse(s.body).message, WRITE_LOSS_MESSAGE);
});

// #596: phpStatus is PHP's own status, before the guard. A reader took phpStatus 200 for a success.
// The line must also carry the operator perf id (memIdOf) and answered, the status the client got.
import { perfHeadersAllowed } from '../perf-headers.mjs';
import { rolledBackResponse } from '../write-loss.mjs';
import { objectErrorHeaders } from '../object-error.mjs';

// #1004 review: kind internal is a platform fault, not an isolate reset.
// objectErrorHeaders already marks that fault x-platform-error: internal.
// Counting it as x-isolate-reset: memory would corrupt the memory measurements.
// Memory and storage keep their x-isolate-reset values.
test('#1004: internal write-loss carries x-platform-error and no x-isolate-reset', () => {
	const marker = objectErrorHeaders('internal', 'php-0', '5');
	assert.equal(marker['x-platform-error'], 'internal');
	for (const r of [
		writeLossResponse('unknown', false, 'internal'),
		rolledBackResponse(false, 'internal', 0),
	]) {
		assert.equal(r.headers['x-platform-error'], marker['x-platform-error']);
		assert.ok(!Object.hasOwn(r.headers, 'x-isolate-reset'), JSON.stringify(r.headers));
	}
	assert.equal(writeLossResponse('unknown', false, 'memory').headers['x-isolate-reset'], 'memory');
	assert.equal(writeLossResponse('unknown', false, 'storage').headers['x-isolate-reset'], 'storage');
	assert.equal(rolledBackResponse(false, 'memory', 0).headers['x-isolate-reset'], 'memory');
	assert.equal(rolledBackResponse(false, 'storage', 0).headers['x-isolate-reset'], 'storage');
	assert.ok(!Object.hasOwn(writeLossResponse('unknown', false, 'memory').headers, 'x-platform-error'));
	assert.ok(!Object.hasOwn(writeLossResponse('unknown', false, 'storage').headers, 'x-platform-error'));
	assert.ok(!Object.hasOwn(rolledBackResponse(false, 'memory', 0).headers, 'x-platform-error'));
	assert.ok(!Object.hasOwn(rolledBackResponse(false, 'storage', 0).headers, 'x-platform-error'));
});

test('reader-on overload uncertainty has a platform marker, never a fake memory reset', () => {
	const loss = writeLossResponse('unknown', false, 'overloaded');
	assert.equal(loss.status, 500);
	assert.equal(loss.headers['x-platform-error'], 'overloaded');
	assert.equal(loss.headers['x-write-loss'], 'unknown');
	assert.ok(!Object.hasOwn(loss.headers, 'x-isolate-reset'));
});

const indexSrc = engineSrc();
const memAt = indexSrc.indexOf('async function memIdOf(req, env) {');
const memBody = indexSrc.slice(memAt, indexSrc.indexOf('\n}', memAt) + 2);
const memRe = indexSrc.split('\n').find((l) => l.includes('const MEM_ID_RE = ')).match(/const MEM_ID_RE = (\/.*\/);/);
const MEM_ID_RE = new Function(`return ${memRe[1]};`)();
const memIdOf = new Function('perfHeadersAllowed', 'MEM_ID_RE', memBody + '\nreturn memIdOf;')(perfHeadersAllowed, MEM_ID_RE);

function objectLiteral(line) {
	const at = line.indexOf('JSON.stringify(');
	const start = line.indexOf('{', at);
	let depth = 0;
	for (let i = start; i < line.length; i++) {
		if (line[i] === '{') depth++;
		else if (line[i] === '}' && --depth === 0) return line.slice(start, i + 1);
	}
	throw new Error('no object literal: ' + line);
}
async function logged(line, scope) {
	const names = Object.keys(scope);
	const value = await new Function(...names, 'return (async () => (' + objectLiteral(line) + '))()')(...names.map((k) => scope[k]));
	return JSON.parse(JSON.stringify(value));
}

const PERF_ID = 'm504-woo-97e9cd-8-edit-post';
const TOKEN = 'spike-token-value';
const post = (headers) => new Request('https://shop.example/wp-admin/post.php', { method: 'POST', headers });

test('#596: the write-loss lines carry id for a valid x-perf-id, no id without one, and answered equal to the status returned', async () => {
	const lines = indexSrc.split('\n').filter((l) => l.includes("m: 'write-loss'"));
	assert.equal(lines.length, 4, 'the PHP-answered, overload-unknown, request-killed and second-send lines');
	assert.ok(lines.find((l) => l.includes("phase: 'second-send'")).includes('...(await memIdOf(req, env))'), '#5086: it carries the same ids');
	assert.ok(indexSrc.includes("phase: 'overload-unknown', ...(await memIdOf(req, env))"), 'the reader overload line carries the same ids');
	const phpLine = lines.find((l) => l.includes('phpStatus'));
	const killedLine = lines.find((l) => l.includes("phase: 'request-killed'"));
	assert.ok(phpLine && killedLine);

	const lost = 1;
	const sql = "UPDATE `wp_postmeta` SET `meta_value` = 'secret@example.com'";
	const base = {
		req: post({ 'x-perf-id': PERF_ID, 'x-spike-token': TOKEN }),
		env: { SPIKE_TOKEN: TOKEN },
		url: { pathname: '/wp-admin/post.php' },
		lost,
		r: { httpStatusCode: 200 },
		d: { failures: [{ sql, error: "Durable Object's isolate exceeded its memory limit and was reset. tok3n-in-error" }] },
		sqlShape,
		failedStatements,
		memIdOf,
		kind: 'memory',
		wl: writeLossResponse(lost, wantsJson('/wp-admin/post.php', '', 'text/html')),
		ocForgot: { n: 3, groups: { 'post-queries': 3 } }, // #766
		rolled: null, // #794: no proven rollback in this case
		ctx: null, // #1101: the call id (callTag: ctx.callId, or approach A's run id)
		callTag: () => ({}),
		callId: undefined,
	};
	const withId = await logged(phpLine, base);
	assert.equal(withId.id, PERF_ID, 'a valid x-perf-id is on the line, got ' + JSON.stringify(withId));
	assert.equal(withId.answered, base.wl.status, 'answered is the status the client got');
	assert.equal(withId.answered, 500);
	assert.equal(withId.phpStatus, 200, 'phpStatus stays PHP own status, before the guard');
	assert.equal(withId.failed, lost);
	assert.equal(withId.ocDropped, 3, '#766: the line says how many of the request object-cache writes were dropped');
	assert.deepEqual(withId.ocDroppedGroups, { 'post-queries': 3 }, '#766: and in which groups');
	assert.equal(withId.rolledBack, false, '#794: the line says whether the frame was proven rolled back');
	assert.equal(withId.firstSql, 'UPDATE wp_postmeta');
	// #1619 (ernst RV-1620 finding 2): the event holds EXACTLY these keys, and neither the SQL value nor the error text anywhere in it.
	assert.deepEqual(Object.keys(withId).sort(), ['@event', 'answered', 'call', 'failed', 'failedStmts', 'failedTotal', 'firstSql', 'id', 'm', 'method', 'ocDropped', 'ocDroppedGroups', 'path', 'phpStatus', 'rolledBack'].filter((k) => k !== 'call').sort());
	assert.deepEqual(withId.failedStmts, [{ s: 'UPDATE wp_postmeta', c: 'memory' }]);
	assert.equal(withId.failedTotal, 1);
	assert.ok(!/secret@example|tok3n-in-error/.test(JSON.stringify(withId)), 'no value and no error text anywhere in the event');
	assert.equal(withId['@event'], 'write-loss');
	// 321 is not a real status: it proves the field is wl.status, not a hardcoded 500 and not phpStatus.
	assert.equal((await logged(phpLine, { ...base, wl: { status: 321 } })).answered, 321);

	const noHeader = await logged(phpLine, { ...base, req: post({ 'x-spike-token': TOKEN }) });
	assert.equal(Object.hasOwn(noHeader, 'id'), false, 'no id without x-perf-id, got ' + JSON.stringify(noHeader));
	assert.equal(noHeader.answered, base.wl.status);
	assert.equal(noHeader.phpStatus, 200);

	const visitor = await logged(phpLine, { ...base, req: post({ 'x-perf-id': PERF_ID }), env: { SPIKE_TOKEN: TOKEN } });
	assert.equal(Object.hasOwn(visitor, 'id'), false, 'a visitor id is not logged');
	const unsafe = await logged(phpLine, { ...base, req: post({ 'x-perf-id': 'not a safe id', 'x-spike-token': TOKEN }) });
	assert.equal(Object.hasOwn(unsafe, 'id'), false, 'an id outside MEM_ID_RE is not logged');
	const tooLong = await logged(phpLine, { ...base, req: post({ 'x-perf-id': 'a'.repeat(65), 'x-spike-token': TOKEN }) });
	assert.equal(Object.hasOwn(tooLong, 'id'), false);
	const on = await logged(phpLine, { ...base, req: post({ 'x-perf-id': PERF_ID }), env: { PERF_HEADERS: 'on' } });
	assert.equal(on.id, PERF_ID, 'PERF_HEADERS=on is the other operator path');

	for (const wl of [
		writeLossResponse('unknown', false, 'memory'),
		rolledBackResponse(true, 'storage', 2),
	]) {
		const killed = await logged(killedLine, { ...base, wl, kind: wl.headers['x-isolate-reset'] });
		assert.equal(killed.answered, wl.status, 'the killed line answered matches the response');
		assert.equal(killed.phase, 'request-killed');
		assert.equal(killed.failed, 'unknown');
		assert.equal(Object.hasOwn(killed, 'phpStatus'), false, 'PHP never answered on this path');
		assert.equal((await logged(killedLine, { ...base, wl: { status: 321 } })).answered, 321);
	}
	const killedId = await logged(killedLine, base);
	assert.equal(killedId.id, PERF_ID);
	const killedNone = await logged(killedLine, { ...base, req: post({ 'x-spike-token': TOKEN }) });
	assert.equal(Object.hasOwn(killedNone, 'id'), false);

	const guard = indexSrc.indexOf('const lost = resetFailures(d.failures);');
	const built = indexSrc.indexOf('const wl = writeLossResponse(lost', guard);
	const loggedAt = indexSrc.indexOf("'@event': 'write-loss'", built);
	assert.ok(built > guard && loggedAt > built, 'answered is computed before the PHP-path log line');
	assert.match(indexSrc, /return new Response\(wl\.body, \{ status: wl\.status, headers: wl\.headers \}\)/);

	const doc = readFileSync(new URL('../write-loss.mjs', import.meta.url), 'utf8');
	assert.match(doc, /phpStatus is PHP's own status/);
	assert.match(doc, /not the status the client got/);
});

test('#795 statementFailureResponse: never a plausible wrong answer; retryable only when nothing was saved', () => {
	const a = statementFailureResponse(1, false, false);
	assert.equal(a.status, 503, 'nothing saved: a retryable 503');
	assert.equal(a.headers['retry-after'], '5');
	assert.equal(a.headers['cache-control'], 'no-store');
	assert.equal(a.headers['x-sql-failure'], '1');
	assert.equal(a.headers['x-write-loss'], 'none');
	assert.ok(!('x-isolate-reset' in a.headers), 'it claims no isolate reset: there was none');
	assert.match(a.body, /Nothing was saved/);
	const b = statementFailureResponse(2, true, true);
	assert.equal(b.status, 500, 'a write may have been kept: a 500');
	assert.ok(!('retry-after' in b.headers), 'and no Retry-After: a blind retry could apply a kept write twice');
	assert.equal(b.headers['x-write-loss'], 'unknown');
	const j = JSON.parse(b.body);
	assert.equal(j.data.statementFailure, true);
	assert.equal(j.data.status, 500);
});

test('#3969 only read methods get a retry delay after PHP ran and the site database kept nothing', () => {
	for (const json of [false, true]) {
		for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE', 'CUSTOM']) {
			const retry = ['GET', 'HEAD', 'OPTIONS'].includes(method);
			const req = new Request('https://example.test/', { method });
			const sf = statementFailureResponse(2, json, false, req);
			assert.equal(sf.status, 503);
			assert.equal(sf.headers['retry-after'], retry ? '5' : undefined, method);
			assert.equal(sf.headers['x-write-loss'], 'none');
			assert.equal(sf.headers['cache-control'], 'no-store');
			const message = json ? JSON.parse(sf.body).message : sf.body;
			assert.match(message, /Nothing was saved in the site database/);
			if (retry) {
				assert.doesNotMatch(message, /external services/i);
				assert.match(message, /try again in a few seconds/i);
			} else {
				assert.match(message, /Check external services before you try again/);
			}
			const unknown = statementFailureResponse(2, json, true, req);
			assert.equal(unknown.status, 500);
			assert.equal(unknown.headers['retry-after'], undefined);
		}
	}
	assert.match(engineSrc(), /statementFailureResponse\(d\.failures\.length, [^;]+, saved, req\)/);
});

test('#795 the failure class: platform failures (retryable) against deterministic statement errors (WordPress handles them)', () => {
	const platform = [
		"Durable Object's isolate exceeded its memory limit and was reset.",
		'SQLITE_BUSY: database is locked',
		'SQLITE_NOMEM: out of memory',
		'SQLITE_FULL: database or disk is full',
		'SQLITE_IOERR: disk I/O error',
		'Network connection lost.',
		'the operation timed out',
		'no reply from the Worker',
	];
	const deterministic = [
		'no such table: wp_options: SQLITE_ERROR',
		'near "SELEC": syntax error: SQLITE_ERROR',
		'LIKE or GLOB pattern too complex: SQLITE_ERROR',
		'UNIQUE constraint failed: wp_options.option_name: SQLITE_CONSTRAINT',
		'dialect: unsupported statement',
		'SQLITE_ERROR: injected statement failure (#766, a measurement)',
	];
	for (const e of platform) assert.ok(PLATFORM_FAILURE.test(e), 'platform: ' + e);
	for (const e of deterministic) assert.ok(!PLATFORM_FAILURE.test(e), 'deterministic: ' + e);
	assert.equal(platformFailures([{ error: platform[1] }, { error: deterministic[0] }, { error: platform[0] }]), 2);
});

test('#795 index.js: a PLATFORM failure is answered as a failure (after the reset branch); a deterministic one goes back to WordPress', () => {
	const src = engineSrc();
	const lost = src.indexOf('const lost = resetFailures(d.failures);');
	const any = src.indexOf('const platform = platformFailures(d.failures) > 0;');
	const copy = src.indexOf('for (const [k, v] of Object.entries(r.headers))', lost);
	assert.ok(lost > 0 && any > lost && copy > any, 'after the reset branch, before PHP headers are copied');
	const blk = src.slice(any, copy);
	assert.ok(!/SETUP_PATHS/.test(src), 'no path exclusion: the class decides');
	assert.match(blk, /if \(platform\) \{[\s\S]*if \(readFailed\(d\.failures\) \|\| !\(dbState\.undoLog && dbState\.undoLog\.sentOutside\(\)\)\) \{\s*tried = true;\s*try \{ rb = dbState\.undoLog && dbState\.sqlDb \? undoFrame\(\{ keepOnFailure: !readFailed\(d\.failures\) \}\) : null; if \(rb\?\.then\) rb = await rb; \}/, 'a platform failure rolls the frame back: a failed read always, a failed write when nothing left the request');
	assert.match(src, /const undoFrame = \(options\) => undoOnceMore\([^\n]*=> dbState\.undoLog\.rollbackFrame\(dbState\.sqlDb, dbState\.sqlStorage, \{ \.\.\.options, retry \}\)\);/, 'undoFrame is that rollback, with the options of its caller (#5194)');
	assert.match(blk, /const filesGone = rb \? await deleteFrameR2\(rb\.req, rb\.r2\) : true;[\s\S]*let saved = \(rb \? !\(filesGone && frameProvesRollback\(fr\)\) : wrote \|\| undoFailed \|\| kept \|\| Boolean\(dbState\.undoLog && dbState\.undoLog\.ddlStayed\(\)\)\) \|\| writeOutcomeUnknown\(d\.failures\);/, '"nothing saved" only on the proof AND with its files gone (#1039), or when nothing was written');
	assert.match(blk, /class: 'deterministic'/, 'a deterministic failure is logged and falls through to PHP own answer');
	assert.match(src, /pageCacheHeaders\(req, url, r, out, env, d\.failures\.length\);/, 'and is still never edge-cached (#766)');
});

test('#809 index.js: a stranded frame answers the retryable 503 before PHP runs, and the cron leg is deferred', () => {
	const src = engineSrc();
	const rec = src.indexOf("if (realTxn) await txnRecover(sql, this.ctx.storage, undo, deleteFrameR2);\n\t\t// #4950:");
	const gate = src.indexOf('if (realTxn && undo(env).blocked()) {');
	const php = src.indexOf('res = await handle(req, env, url, spikeOk, maxBody, ctx);');
	assert.ok(rec > 0 && gate > rec && php > gate, 'the fetch path: recover, then the gate, then PHP');
	assert.match(src.slice(gate, php), /const json = wantsJson\(url\.pathname, url\.search, req\.headers\.get\('accept'\)\);/, 'the answer is JSON for a REST request');
	assert.match(src.slice(gate, php), /row === null \|\| frameProvesRollback\(row\) \? statementFailureResponse\(1, json, false\) : writeLossResponse\('unknown'/, 'nothing saved: the 503 with Retry-After; else unknown');
	const cgate = src.indexOf('if (!takeTurn && realTxn && undo().stranded()) {'); // #5250: a leg that waits checks inside its lock turn
	assert.match(engineModuleSrc('cron'), /if \(x\.undo\(frame\.env\)\.stranded\(\)\) \{[\s\S]{0,120}return \{ deferred: 'frame-stranded' \};/, 'that check is cronFrame');
	const cron = src.indexOf('cr = await runCron(', cgate);
	assert.ok(cgate > 0 && cron > cgate && src.slice(cgate, cron).includes("cr = { deferred: 'frame-stranded' };"), 'the alarm: the cron leg deferred, not run');
	assert.ok(src.lastIndexOf('txnRecover(sql, this.ctx.storage, undo, deleteFrameR2);', cgate) > src.lastIndexOf('async alarmRun', cgate), 'the alarm recovers first');
});

test('#809 the stranded refusal is a PLATFORM failure, not the reset: #795 answers it retryable, never write-loss', async () => {
	const { STRANDED_ERROR } = await import('../undo-log.mjs');
	assert.equal(platformFailures([{ error: STRANDED_ERROR }]), 1);
	assert.equal(resetFailures([{ error: STRANDED_ERROR }]), 0);
});

import { sqlRefusal, readRefusal, refusedReadResponse, SQL_REFUSED_CODE, SQL_REFUSED_MESSAGE } from '../write-loss.mjs';
test('#836 sqlRefusal names only the SQLite limits MySQL does not have; MySQL-shared errors are not refusals', () => {
	assert.equal(sqlRefusal('LIKE or GLOB pattern too complex: SQLITE_ERROR'), 'like-pattern');
	assert.equal(sqlRefusal('too many SQL variables: SQLITE_ERROR'), 'too-many-variables');
	assert.equal(sqlRefusal('Expression tree is too large (maximum depth 1000): SQLITE_ERROR'), 'expression-depth');
	assert.equal(sqlRefusal('parser stack overflow'), 'expression-depth');
	assert.equal(sqlRefusal('string or blob too big: SQLITE_TOOBIG'), 'too-big');
	// MySQL raises these too, and WordPress relies on them (no such table is how it finds a site that is not installed)
	for (const e of ['no such table: wp_options: SQLITE_ERROR', 'no such column: foo: SQLITE_ERROR', 'near "SELEC": syntax error: SQLITE_ERROR',
		'UNIQUE constraint failed: wp_options.option_name: SQLITE_CONSTRAINT', 'dialect: unsupported statement', '', undefined, null]) {
		assert.equal(sqlRefusal(e), null, String(e));
	}
});

test('#836 readRefusal: a refusal on a READ (SELECT or WITH) only; a refused write stays on wpdb', () => {
	const like = 'LIKE or GLOB pattern too complex: SQLITE_ERROR';
	assert.equal(readRefusal([{ sql: "SELECT ID FROM wp_users WHERE user_login LIKE '...'", error: like }]), 'like-pattern');
	assert.equal(readRefusal([{ sql: '  with x as (select 1) select * from x', error: 'too many SQL variables' }]), 'too-many-variables');
	assert.equal(readRefusal([{ sql: "DELETE FROM wp_posts WHERE post_content LIKE '...'", error: like }]), null, 'a write');
	assert.equal(readRefusal([{ sql: 'SELECT * FROM wp_nope', error: 'no such table: wp_nope' }]), null, 'not a refusal');
	assert.equal(readRefusal([]), null);
	assert.equal(readRefusal(undefined), null);
	assert.equal(readRefusal([{ sql: 'UPDATE t SET a = 1', error: like }, { sql: 'SELECT 1', error: like }]), 'like-pattern', 'any read in the run');
});

test('#836 refusedReadResponse: a non-retryable 500 naming the refusal; never cached; says whether a write may have been kept', () => {
	const r = refusedReadResponse('like-pattern', false, false);
	assert.equal(r.status, 500);
	assert.equal(r.headers['x-sql-refused'], 'like-pattern');
	assert.equal(r.headers['cache-control'], 'no-store');
	assert.equal(r.headers['retry-after'], undefined, 'not retryable: the same query is refused again');
	assert.equal(r.headers['x-write-loss'], 'none');
	assert.equal(r.body, SQL_REFUSED_MESSAGE + '\n');
	assert.doesNotMatch(SQL_REFUSED_MESSAGE, /try again/i, 'never invites a retry that cannot work');
	const w = refusedReadResponse('like-pattern', true, true);
	assert.equal(w.headers['x-write-loss'], 'unknown', 'it also wrote: the client must check');
	assert.match(w.headers['content-type'], /application\/json/);
	const j = JSON.parse(w.body);
	assert.equal(j.code, SQL_REFUSED_CODE);
	assert.equal(j.data.status, 500);
	assert.equal(j.data.refused, 'like-pattern');
	assert.equal(j.message, WRITE_LOSS_MESSAGE);
});

test('#836 index.js: a deterministic READ refusal answers refusedReadResponse with a structured event; other deterministic errors keep PHP answer', () => {
	const src = engineSrc();
	const any = src.indexOf('const platform = platformFailures(d.failures) > 0;');
	const copy = src.indexOf('for (const [k, v] of Object.entries(r.headers))', any);
	const blk = src.slice(any, copy);
	const refused = blk.indexOf('const refusal = readRefusal(d.failures);');
	const det = blk.indexOf("class: 'deterministic'");
	assert.ok(refused > blk.indexOf('if (platform) {') && refused < det, 'after the platform branch, before the deterministic fall-through');
	assert.match(blk, /if \(refusal\) \{[\s\S]*refusedReadResponse\(refusal, wantsJson\(url\.pathname, url\.search, req\.headers\.get\('accept'\)\), changed\)[\s\S]*'@event': 'sql-refused'[\s\S]*return new Response\(sr\.body, \{ status: sr\.status, headers: sr\.headers \}\);/);
});

test('#1039 index.js: the write-loss answer says "rolled back" only when the frame proof holds AND its files were deleted', () => {
	const src = engineSrc();
	assert.match(src, /const deleting = rb \? deleteFrameR2\(rb\.req, rb\.r2\) : null;[\s\S]*?const filesGone = deleting \? await deleting : true;[\s\S]*?const fr = [\s\S]*?const rolled = filesGone && frameProvesRollback\(fr\) \? rolledBackResponse\(/);
	assert.match(src, /if \(r && r\.r2 && r\.r2\.length && \(await deleteFrameR2\(r\.req, r\.r2\)\)\) undo\(\)\.r2Deleted\(db, r\.req\);/, 'the next isolate recovery deletes the dead request files too');
	assert.match(src, /await r2RecordIfNew\(B, op\.key, state, current, \{ noteFailure \}\);\s*live\(\);\s*await B\.put\(op\.key/, 'a created key is recorded BEFORE its put');
});

test('#1101: both write-loss lines carry the call id when the request has one', async () => {
	const lines = indexSrc.split('\n').filter((l) => l.includes("m: 'write-loss'"));
	const phpLine = lines.find((l) => l.includes('phpStatus'));
	const killedLine = lines.find((l) => l.includes("phase: 'request-killed'"));
	const scope = {
		req: post({}), env: {}, url: { pathname: '/wp-admin/post.php' }, lost: 1, r: { httpStatusCode: 200 },
		d: { failures: [{ sql: 'UPDATE wp_posts SET a = 1' }] }, sqlShape, failedStatements, memIdOf, kind: 'memory',
		wl: writeLossResponse(1, false), ocForgot: { n: 0, groups: {} }, rolled: null,
		ctx: null, callTag: () => ({ call: 'c-1101' }), callId: 'c-1101',
	};
	assert.equal((await logged(phpLine, scope)).call, 'c-1101');
	assert.equal((await logged(killedLine, scope)).call, 'c-1101');
});

// #1178: the lean bridge's connection faults are PLATFORM failures (a 5xx with x-sql-failure), never deterministic.
test('#1178 PLATFORM_FAILURE knows the lean bridge connection faults', async () => {
	const { PLATFORM_FAILURE, writeOutcomeUnknown } = await import('../write-loss.mjs');
	for (const m of ['mysql: socket closed mid-packet', 'mysql: connection lost earlier in this run (in a transaction): not reconnected', 'Network connection lost.', 'Socket closed', 'connection reset by peer']) assert.ok(PLATFORM_FAILURE.test(m), m);
	assert.equal(PLATFORM_FAILURE.test("Table 'd.wp_x' doesn't exist"), false);
	// A write that failed on a connection fault may have been applied: the answer must say check before retrying.
	assert.equal(writeOutcomeUnknown([{ sql: "UPDATE wp_options SET a = 1", error: 'mysql: socket closed mid-packet' }]), true);
	assert.equal(writeOutcomeUnknown([{ sql: "SELECT * FROM wp_users", error: 'mysql: socket closed mid-packet' }]), false);
	assert.equal(writeOutcomeUnknown([{ sql: "INSERT INTO t VALUES (1)", error: "Duplicate entry '1'" }]), false, 'a refused write was not applied');
});
test('#1178 index.js: a platform failure counts a connection-fault write as maybe saved (500, check before retry)', () => {
	const src = engineSrc();
	assert.match(src, /let saved = \(rb \? !\(filesGone && frameProvesRollback\(fr\)\) : wrote \|\| undoFailed \|\| kept \|\| Boolean\(dbState\.undoLog && dbState\.undoLog\.ddlStayed\(\)\)\) \|\| writeOutcomeUnknown\(d\.failures\);/);
});

// #4877: a write that timed out was sent, and MySQL can still apply it. The table of the issue.
test('#4877 a timed-out write is unknown; a timed-out read, a connect timeout and a refused write are not', async () => {
	const { platformFailures, writeOutcomeUnknown, statementFailureResponse } = await import('../write-loss.mjs');
	const { QueryTimeout } = await import('../connector.mjs');
	const timeout = new QueryTimeout(30000).message;
	const post = new Request('https://site.example/wp-admin/', { method: 'POST' });
	for (const [name, sql, error, unknown] of [
		['a timed-out write', 'UPDATE wp_users SET a = 1', timeout, true],
		['a lost write', 'UPDATE wp_users SET a = 1', 'mysql: connection lost', true],
		['a timed-out read', 'SELECT * FROM wp_users', timeout, false],
		['a connect timeout', 'UPDATE wp_users SET a = 1', 'connect timed out after 3000 ms (database connection cap full or unreachable; not retried)', false],
		['a write MySQL refused on a lock wait', 'UPDATE wp_users SET a = 1', 'Lock wait timeout exceeded; try restarting transaction', false],
		// A comment or WITH before the verb does not hide a write.
		['a write behind a comment', '/* plugin */ UPDATE wp_users SET a = 1', timeout, true],
		['a write behind a line comment', '-- plugin\nDELETE FROM wp_users', timeout, true],
		['a write behind a hash comment', '# plugin\n  INSERT INTO wp_users VALUES (1)', timeout, true],
		['an executable comment', '/*! DELETE FROM wp_users */', timeout, true],
		['WITH and DELETE', 'WITH x AS (SELECT 1) DELETE FROM wp_users', timeout, true],
		['WITH and SELECT', "WITH x AS (SELECT 'delete') SELECT * FROM x /* update */", timeout, false],
		['a read behind a comment', '/* plugin */ (SELECT 1)', timeout, false],
		// The first statement of a transaction cannot save a row.
		['BEGIN', 'BEGIN', timeout, false],
		['START TRANSACTION', ' start transaction;', timeout, false],
		['COMMIT', 'COMMIT', timeout, true],
		['two statements', 'BEGIN; DELETE FROM wp_users', timeout, true],
		['text that cannot be classed', 'HANDLER wp_users OPEN', timeout, true],
		['a comment that does not end', '/* UPDATE wp_users', timeout, true],
		['no text', '', timeout, true],
		// A session statement saves nothing; a SET that can commit or changes the server is not one.
		...['SET NAMES utf8mb4', "SET SESSION sql_mode = ''", 'SET @x = 1', 'USE wordpress', 'ROLLBACK', 'ROLLBACK TO SAVEPOINT a',
			'SAVEPOINT a', 'RELEASE SAVEPOINT a'].map((sql) => [sql, sql, timeout, false]),
		...['SET GLOBAL max_connections = 1', 'SET PERSIST max_connections = 1', "SET PASSWORD = 'x'", 'SET autocommit = 1',
			'SET SESSION `autocommit` = 1', 'SET @x = 1, @@global.y = 2', 'SET NAMES utf8mb4, autocommit = 1', 'SET @@global.y = 2',
			'SET foreign_key_checks = 0', 'LOCK TABLES wp_users WRITE', 'UNLOCK TABLES', 'DESC ANALYZE DELETE FROM wp_users',
			'DESCRIBE ANALYZE UPDATE wp_users SET a = 1', "SELECT * FROM wp_users INTO OUTFILE '/x'", "SELECT a INTO DUMPFILE '/x' FROM t",
			('SET @x = ' + '1,'.repeat(300) + 'autocommit = 1').slice(0, 400)].map((sql) => [sql, sql, timeout, true]),
		['DESCRIBE a table', 'DESCRIBE wp_users', timeout, false],
		['a read cut inside a comment', ('SELECT 1 /* ' + 'x'.repeat(500)).slice(0, 400), timeout, false],
		['a WITH read that locks', 'WITH x AS (SELECT 1) SELECT * FROM x FOR UPDATE', timeout, false],
		// The failure list keeps the first 400 characters of a statement.
		['a read cut inside a literal', ("SELECT * FROM wp_options WHERE option_value = 'a:1;" + 'x'.repeat(500)).slice(0, 400), timeout, false],
		['a WITH cut before its verb', ('WITH x AS (SELECT ' + '1,'.repeat(300) + '1) DELETE FROM wp_users').slice(0, 400), timeout, true],
	]) {
		const failures = [{ sql, error }];
		assert.equal(platformFailures(failures), 1, name);
		assert.equal(writeOutcomeUnknown(failures), unknown, name);
		const answer = statementFailureResponse(1, false, writeOutcomeUnknown(failures), post);
		assert.equal(answer.status, unknown ? 500 : 503, name);
		assert.equal(answer.headers['x-write-loss'], unknown ? 'unknown' : 'none', name);
	}
});
test('#4877 control: the b-dosql answers do not change', async () => {
	const { writeOutcomeUnknown } = await import('../write-loss.mjs');
	for (const error of ['SQLITE_BUSY: database is locked', 'query timed out', 'internal error; reference = abc123', 'no reply from the Worker', 'Durable Object storage operation exceeded timeout which caused object to be reset.', "Durable Object's isolate exceeded its memory limit and was reset."]) {
		assert.equal(writeOutcomeUnknown([{ sql: 'UPDATE wp_options SET a = 1', error, src: 'storage' }]), false, error);
	}
	// A storage failure is classed as before: these texts were never writes there.
	for (const sql of ['transaction rollback', 'PRAGMA foreign_keys = 1', 'SELECT 1']) {
		assert.equal(writeOutcomeUnknown([{ sql, error: 'Network connection lost.', src: 'storage' }]), false, sql);
	}
	assert.equal(writeOutcomeUnknown([{ sql: 'UPDATE wp_options SET a = 1', error: 'Network connection lost.', src: 'storage' }]), true);
});

test('#4877 D1: a lost PRAGMA read keeps its answer, and both D1 failure reports are marked', async () => {
	const { writeOutcomeUnknown } = await import('../write-loss.mjs');
	const { routePhpMessage } = await import('../index/php-message.mjs');
	const list = [];
	const lost = () => { throw new Error('Network connection lost.'); };
	const workerState = {
		dbState: {}, fault: {}, stats: { calls: 0, ms: 0, log: [], dbTables: {} }, phpLock: { progress() {} }, noteFailure: (f) => list.push(f), runEpoch: 1,
		ENV: { DB: { prepare: () => ({ bind: () => ({ raw: lost, run: lost }) }) } },
	};
	await routePhpMessage(workerState, JSON.stringify({ sql: 'PRAGMA table_info(t)', params: [] }), 1);
	await routePhpMessage(workerState, JSON.stringify({ report: true, sql: 'PRAGMA table_info(t)', error: 'Network connection lost.' }), 1);
	assert.equal(list.length, 2);
	assert.equal(writeOutcomeUnknown(list), false);
	await routePhpMessage(workerState, JSON.stringify({ sql: 'UPDATE t SET a = 1', params: [] }), 1);
	assert.equal(writeOutcomeUnknown(list), true);
});

test('#4877 a MySQL failure carries to the list that its BEGIN would commit an open transaction', async () => {
	const { writeOutcomeUnknown } = await import('../write-loss.mjs');
	const { routePhpMessage } = await import('../index/php-message.mjs');
	const list = [];
	const workerState = {
		dbState: {}, fault: {}, stats: { calls: 0, ms: 0, log: [], dbTables: {} }, phpLock: { progress() {} }, noteFailure: (f) => list.push(f), runEpoch: 1,
		versionsGuard: { run: async (sql, prefix, send) => ({ reply: await send() }) }, dbClockOff: { time: async (fn) => ({ value: await fn(), dbMs: 0 }) },
		dbHandler: { query: async () => ({ ok: false, error: 'mysql: query timed out after 30000 ms', commits: true }) }, ENV: {},
	};
	await routePhpMessage(workerState, JSON.stringify({ mysql: 'BEGIN' }), 1);
	assert.equal(writeOutcomeUnknown(list), true);
});

// bd1201 (#1578): the classifier fails closed for the storage layer; (#1579): a refused WRITE is found.
import { isPlatformFailure, platformFailures as pf2, writeRefusal as wr2, DETERMINISTIC_FAILURE } from '../write-loss.mjs';
test('#1578: the platform texts the front Worker knows are platform failures inside the object too', () => {
	for (const e of [
		'Internal error in Durable Object storage caused object to be reset; reference = abc123',
		'internal error; reference = k3j2h1',
		'Durable Object reset because its code was updated.',
		"Durable Object's isolate exceeded its memory limit and was reset.",
	]) assert.equal(isPlatformFailure({ error: e }), true, e);
});
test('#1578: a storage-layer failure with a text nobody classed fails CLOSED; a SQLite statement error stays deterministic; a PHP-reported failure is unchanged', () => {
	assert.equal(isPlatformFailure({ error: 'a text nobody has seen', src: 'storage' }), true, 'unknown storage text: platform');
	assert.equal(isPlatformFailure({ error: 'a text nobody has seen' }), false, 'unknown text PHP reported itself: wpdb path as before');
	for (const e of ['no such table: wp_x: SQLITE_ERROR', 'UNIQUE constraint failed: wp_options.option_name: SQLITE_CONSTRAINT', 'near "FROM": syntax error', 'string or blob too big: SQLITE_TOOBIG', 'LIKE or GLOB pattern too complex'])
		assert.equal(isPlatformFailure({ error: e, src: 'storage' }), false, e);
	assert.equal(pf2([{ error: 'x', src: 'storage' }, { error: 'no such table: a: SQLITE_ERROR', src: 'storage' }]), 1);
	assert.ok(DETERMINISTIC_FAILURE.test('SQLITE_ERROR'));
});
test('#1579: writeRefusal finds a refused INSERT or UPDATE and ignores a refused SELECT (that is #836\'s own path)', () => {
	assert.equal(wr2([{ sql: 'UPDATE wp_options SET a = 1', error: 'string or blob too big' }]), 'too-big');
	assert.equal(wr2([{ sql: 'INSERT INTO wp_x VALUES (1)', error: 'too many SQL variables' }]), 'too-many-variables');
	assert.equal(wr2([{ sql: 'SELECT 1 FROM wp_x', error: 'string or blob too big' }]), null);
	assert.equal(wr2([{ sql: 'UPDATE wp_options SET a = 1', error: 'no such table: wp_x' }]), null, 'a statement MySQL refuses too is not a platform refusal');
	assert.equal(wr2([]), null);
});

test('#1578 (ernst R1582 finding 4): a SAVEPOINT that does not exist (MySQL 1305) and the runtime\'s own statement errors are deterministic', () => {
	for (const e of ['SAVEPOINT nope does not exist', 'Wrong number of parameter bindings for SQL query.', 'SQL code did not contain a statement.', 'When executing multiple SQL statements in a single call, only the last statement can have parameters.'])
		assert.equal(isPlatformFailure({ error: e, src: 'storage' }), false, e);
});

// #1619: the write-loss event names the statements that failed: verb and table and the error CLASS, never a value.
import { failedStatements } from '../write-loss.mjs';

/** A request with only what object-error.mjs mayWrite reads (#4037). */
const rq = (method) => ({ method, headers: new Headers(), url: 'https://site.test/' });
test('#1619 failedStatements: verb, table and class; never the SQL values or the error text', () => {
	const f = [
		{ sql: "INSERT INTO wp_posts (post_title) VALUES ('jane@example.com')", error: "Durable Object's isolate exceeded its memory limit and was reset. secret-token-123" },
		{ sql: 'SELECT * FROM wp_posts WHERE ID = 7', error: 'Internal error in Durable Object storage caused object to be reset.' },
		{ sql: 'UPDATE wp_options SET a = 1', error: 'no such table: wp_x' },
	];
	const out = failedStatements(f);
	assert.deepEqual(out, [
		{ s: 'INSERT wp_posts', c: 'memory' },
		{ s: 'SELECT wp_posts', c: 'storage' },
		{ s: 'UPDATE wp_options', c: 'other' },
	]);
	const text = JSON.stringify(out);
	assert.ok(!/jane@example|secret-token|ID = 7/.test(text), 'no value and no error text leaks into the event');
});
test('#1619 failedStatements: capped at 8, tolerant of empty input', () => {
	assert.equal(failedStatements(Array.from({ length: 20 }, () => ({ sql: 'SELECT 1 FROM wp_x', error: 'x' }))).length, 8);
	assert.deepEqual(failedStatements([]), []);
	assert.deepEqual(failedStatements(undefined), []);
	assert.deepEqual(failedStatements([null]), [{ s: 'OTHER', c: 'other' }]);
});
test('#1619: the numeric write-loss event in index.js carries failedStmts and failedTotal', () => {
	const src = engineSrc();
	assert.match(src, /'@event': 'write-loss'[^\n]*failedStmts: failedStatements\(d\.failures\), failedTotal: d\.failures\.length/);
});

// #1619 (ernst RV-1620 r1 and r2): FAIL CLOSED. A table is named only at paren depth 0, after FROM/INTO/UPDATE, and only if it is one
// of the site's real tables; anything else is "VERB ?". No value can become the table unless a table has that name.
test('#1619 sqlShape never takes a table from a string, a comment, a number or a double-quoted value', () => {
	const cases = [
		// r1 leak rows
		["SELECT 'meet jane from SECRETVALUE9 now' AS note FROM wp_posts", 'SELECT wp_posts'],
		["SELECT GET_LOCK('order from Tok3nABCDEF', 0)", 'SELECT ?'],
		['SELECT * FROM "wp_posts" WHERE a = \'from Zed9\'', 'SELECT wp_posts'],
		['SELECT /* from c0mmentleak */ ID FROM wp_posts', 'SELECT wp_posts'],
		["SELECT 'a\nfrom\nLEAKME15' FROM wp_z", 'SELECT wp_z'],
		["INSERT wp_x VALUES ('into LEAKME1')", 'INSERT ?'],
		// r2 finding 1: a double-quoted value after a function's FROM
		['SELECT TRIM(BOTH FROM "jane@example.com secret") AS t FROM wp_users', 'SELECT wp_users'],
		['SELECT TRIM(LEADING \'x\' FROM "LEAKA1 token") FROM wp_a', 'SELECT wp_a'],
		['SELECT EXTRACT(YEAR FROM "LEAKA2") FROM wp_a', 'SELECT wp_a'],
		['SELECT TRIM(TRAILING FROM "LEAKA3")', 'SELECT ?'],
		// r2 finding 2: a backslash before the closing quote (SQLite) and -- with no space (MySQL) fail closed
		["SELECT 'C:\\' AS p, ' from LEAKB1 ' AS q FROM wp_x", 'SELECT ?'],
		['SELECT "C:\\" AS p, " from LEAKB2 " AS q FROM wp_x', 'SELECT ?'],
		["SELECT IF(a>0--5, 'line1\nfoo from LEAKF1 bar', 1) FROM wp_m", 'SELECT ?'],
		["SELECT 'C:\\' AS p, ' from wp_users ' AS q FROM wp_x", 'SELECT ?'],
		['SELECT "C:\\" AS p, " from wp_users " AS q FROM wp_x', 'SELECT ?'],
		// r2 note 4: ernst's four green mutants, each with the guard in the slot
		['SELECT a -- from X\n FROM wp_c', 'SELECT wp_c'],
		['SELECT a # from X\n FROM wp_d', 'SELECT wp_d'],
		["SELECT TRIM(LEADING 'x' FROM 'X') FROM wp_e", 'SELECT wp_e'],
		['SELECT SUBSTRING(a FROM 2) FROM wp_f', 'SELECT wp_f'],
		["SELECT a FROM 'wp_posts'", 'SELECT ?'],
		// the leaked word IS a real table name: only a real guard keeps it out
		["SELECT 'from wp_users' AS n FROM wp_posts", 'SELECT wp_posts'],
		['SELECT a -- from wp_users\n FROM wp_c', 'SELECT wp_c'],
		['SELECT a # from wp_users\n FROM wp_d', 'SELECT wp_d'],
		['SELECT /* from wp_users */ a FROM wp_e', 'SELECT wp_e'],
		['SELECT TRIM(BOTH FROM "wp_users") AS t FROM wp_f', 'SELECT wp_f'],
		["SELECT SUBSTRING(wp_users FROM 2) FROM wp_g", 'SELECT wp_g'],
		["INSERT wp_x VALUES ('into wp_users')", 'INSERT ?'],
		['SELECT a FROM 12345', 'SELECT ?'],
		// the plain statements still name their table
		["UPDATE wp_f SET a = 'x' WHERE b = 'from UPLEAK'", 'UPDATE wp_f'],
		["DELETE FROM wp_g WHERE a = 'from DELLEAK'", 'DELETE wp_g'],
		["REPLACE INTO wp_h VALUES ('into REPLEAK')", 'REPLACE wp_h'],
		['SELECT * FROM `db`.`wp_i` WHERE a = 1', 'SELECT wp_i'],
		['UPDATE `wp_options` SET a = 1', 'UPDATE wp_options'],
		['SELECT * FROM WP_POSTS', 'SELECT wp_posts'],
		['SELECT * FROM wp_unknown_table', 'SELECT ?'],
	];
	for (const [sql, want] of cases) {
		const got = sqlShape(sql);
		assert.equal(got, want, sql);
		assert.ok(!/LEAK|Zed9|Tok3n|SECRETVALUE|london|jane|secret/i.test(got), 'no value word in ' + got);
	}
});
test('#1621 sqlShape leaves an ambiguous double minus statement unnamed', () => {
	assert.equal(sqlShape("SELECT * FROM wp_posts WHERE n = 10--5"), 'SELECT ?');
});

test('#1619 sqlShape: no table list, or a provider that throws, names no table', () => {
	setShapeTables(() => null);
	assert.equal(sqlShape('SELECT * FROM wp_posts'), 'SELECT ?');
	setShapeTables(() => { throw new Error('boom'); });
	assert.equal(sqlShape('UPDATE wp_posts SET a = 1'), 'UPDATE ?');
	assert.equal(sqlShape(''), 'OTHER');
	setShapeTables(() => new Map(TEST_TABLES.map((n) => [n, n])));
});
test('#1619 sqlShape is bounded: a huge statement costs no scan beyond 400 characters', () => {
	const big = 'SELECT a FROM wp_x WHERE id IN (' + '1,'.repeat(1000000) + '1)';
	assert.equal(sqlShape(big), 'SELECT wp_x');
	assert.equal(sqlShape('SELECT ' + '('.repeat(2000000)), 'SELECT ?');
	// pagefeather#4059: no clock (a loaded host is slow). The answer shows what was read: a FROM past the 400th
	// character is not seen, and neither is a quote escape or a double minus, which would leave the table unnamed.
	assert.equal(sqlShape('SELECT ' + ' '.repeat(400) + 'FROM wp_x'), 'SELECT ?');
	assert.equal(sqlShape('SELECT a FROM wp_x' + ' '.repeat(400) + "WHERE b = 'a\\'b'"), 'SELECT wp_x');
	assert.equal(sqlShape('SELECT a FROM wp_x' + ' '.repeat(400) + 'WHERE n = 10--5'), 'SELECT wp_x');
});

test('#1619 index.js registers the table-name provider and reads it once before any failure needs it', () => {
	const src = engineSrc();
	assert.match(src, /const tableNames = \(\) => shapeTableNames\(dbState\);/);
	assert.match(src, /FROM sqlite_master WHERE type = 'table'/);
	assert.ok(src.indexOf('shapeTableNames(dbState); // #1619') > src.indexOf('isolateStart = Date.now(); // #474'), 'warmed at the start of a request');
});

test('PHP cannot set Worker write-loss response headers', () => {
	for (const name of ['X-Write-Loss', 'x-isolate-reset', 'x-sql-refused', 'x-sql-failure', 'x-write-undone', 'x-platform-error']) {
		assert.equal(phpCanSetLossHeader(name), false, name);
	}
	assert.equal(phpCanSetLossHeader('set-cookie'), true);
});

test('the normal PHP response filters Worker labels before appending headers', () => {
	assert.match(engineSrc(), /for \(const \[k, v\] of Object\.entries\(r\.headers\)\) \{\s+if \(!phpCanSetLossHeader\(k\)\) continue;\s+for \(const one of \[\]\.concat\(v\)\) out\.append\(k, one\);/);
});

test('the purge-reset response filters Worker labels before appending PHP headers', () => {
	assert.match(engineSrc(), /for \(const \[k, v\] of Object\.entries\(r\.headers \|\| \{\}\)\) \{\s+if \(!phpCanSetLossHeader\(k\)\) continue;\s+for \(const one of \[\]\.concat\(v\)\) \{\s+try \{ out\.append\(String\(k\), String\(one\)\);/);
});

test('#4019 a REST method override can make a read run a write route', () => {
	for (const method of ['GET', 'HEAD', 'OPTIONS']) {
		for (const req of [
			new Request('https://example.test/wp-json/posts?_method=DELETE', { method }),
			new Request('https://example.test/?rest_route=/posts', { method, headers: { 'X-HTTP-Method-Override': 'POST' } }),
		]) {
			const answer = statementFailureResponse(1, true, false, req);
			assert.equal(answer.status, 503);
			assert.equal(answer.headers['retry-after'], undefined);
			assert.match(JSON.parse(answer.body).message, /Check external services/);
		}
		const read = new Request('https://example.test/?rest_route=/posts', { method });
		assert.equal(statementFailureResponse(1, false, false, read).headers['retry-after'], '5');
	}
});
