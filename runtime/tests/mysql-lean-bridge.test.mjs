import { readFileSync } from 'node:fs';
// node --import ./runtime/tests/fixtures/lean/register.mjs --test runtime/tests/mysql-lean-bridge.test.mjs
// #1101: approach A deploys the LEAN client by default (deploy/a-settings.sh a_main: index-a-lean.js, mysql-lean-bridge.js).
// #1102 fixed mysql-bridge.js (mysql2, only with A_CLIENT=mysql2), so the default path kept both defects:
//   - mysqlEnd awaited LeanMysql.end() unbounded, and end() awaits a COM_QUIT write and socket.close(), which never settle on
//     a dead socket: the post-response ctx.waitUntil(end()) hung (cf759hx, both hung add-to-carts);
//   - a rejected connect was cached and failed every later statement of the run (x-sql-failure 17).
// mysqlOneShot (the page-version read, the idle cron gate, the upload sweep) awaited its connect and end() unbounded too.
// The bridge now uses connector.mjs (retry once; connect bounded 3 s, end 2 s; destroy on timeout), and LeanMysql gains
// destroy(): it closes the socket without awaiting anything.
import { DatabaseSync } from 'node:sqlite';
import { createUndoLog } from '../undo-log.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyGate, needLeanLoader } from './require-env.mjs';

const leanGate = await needLeanLoader();
const lean = (globalThis.__lean ??= { connect: null });
let RealLean;
let bridge;
if (!leanGate) {
	({ LeanMysql: RealLean } = await import('../mysql-lean.js'));
	bridge = await import('../mysql-lean-bridge.js?fake');
}
// Tests that drive the loader. Source checks below stay on test() and run either way.
function live(name, fn) {
	test(name, async (t) => {
		if (applyGate(t, leanGate)) return;
		return fn(t);
	});
}
const ENV = { HYPERDRIVE: { host: 'h', user: 'u', password: 'p', database: 'd', port: 3306 } };
const never = () => new Promise(() => {});
const okConn = (extra = {}) => ({ query: async () => ({ kind: 'ok', affectedRows: 1, insertId: 0 }), end: async () => {}, destroy: () => {}, ...extra });

live('the shipped bridge passes Hyperdrive to the socket factory and runs a query with the real client', async () => {
	const realBridge = await import('../mysql-lean-bridge.js');
	const greeting = Buffer.concat([
		Buffer.from('\x0a8.0.0\x00'), Buffer.from([1, 0, 0, 0]), Buffer.from('abcdefgh\x00'),
		Buffer.from([0x09, 0x82, 45, 2, 0, 8, 0, 21]), Buffer.alloc(10),
		Buffer.from('123456789012\x00mysql_native_password\x00'),
	]);
	const ok = Buffer.from([0, 1, 0, 2, 0, 0, 0]);
	const packets = [[0, greeting], [2, ok], [1, ok]].map(([seq, payload]) =>
		Buffer.concat([Buffer.from([payload.length, 0, 0, seq]), payload]));
	const sent = [];
	let closed = 0;
	globalThis.__leanSocket = (address) => {
		assert.deepEqual(address, { hostname: 'h', port: 3306 });
		return {
			readable: new ReadableStream({ start(controller) {
				for (const packet of packets) controller.enqueue(packet);
				controller.close();
			} }),
			writable: new WritableStream({ write: (packet) => { sent.push(packet); } }),
			close: () => { closed++; },
		};
	};
	try {
		assert.deepEqual(await realBridge.mysqlQuery(ENV, { mysql: 'UPDATE t SET a = 1' }),
			{ ok: true, affected: 1, insert_id: 0 });
		assert.equal(sent[1][4], 0x03);
		assert.equal(Buffer.from(sent[1].subarray(5)).toString(), 'UPDATE t SET a = 1');
	} finally {
		await realBridge.mysqlEnd();
		delete globalThis.__leanSocket;
	}
	assert.equal(closed, 1);
});

live('LeanMysql.destroy() closes the socket at once, even when a write would never settle', () => {
	let closed = 0;
	const socket = { writable: { getWriter: () => ({ write: never, releaseLock: () => {} }) }, readable: { getReader: () => ({ read: never, releaseLock: () => {} }) }, close: () => { closed++; return never(); } };
	const c = new RealLean(socket);
	const t0 = Date.now();
	c.destroy();
	assert.ok(Date.now() - t0 < 50, 'synchronous: nothing awaited');
	assert.equal(closed, 1);
	assert.equal(c.closed, true);
	c.destroy();
	assert.equal(closed, 1, 'once');
});
live('RED-then-GREEN: mysqlEnd on a connection whose end() never settles returns within the bound and destroys it', async () => {
	let destroyed = 0;
	lean.connect = async () => okConn({ end: never, destroy: () => { destroyed++; } });
	bridge.mysqlReset();
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'UPDATE t SET a = 1' })).ok, true);
	const t0 = Date.now();
	await bridge.mysqlEnd();
	assert.ok(Date.now() - t0 < 3500, 'bounded (END_MS 2 s), not hung: ' + (Date.now() - t0) + ' ms');
	assert.equal(destroyed, 1);
});
live('a transient connect failure is retried once, and the run proceeds (not 17 failed statements)', async () => {
	let calls = 0;
	lean.connect = async () => { calls++; if (calls === 1) throw new Error('Network connection lost.'); return okConn(); };
	bridge.mysqlReset();
	for (let i = 0; i < 17; i++) assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' })).ok, true);
	assert.equal(calls, 2);
	await bridge.mysqlEnd();
});
for (const setting of ['SET autocommit=0', 'SET autocommit=OFF', 'SET SESSION autocommit = 0']) {
	live(`manual transactions prevent retry and reconnect: ${setting}`, async () => {
		let opens = 0;
		const sent = [];
		lean.connect = async () => {
			opens++;
			return okConn({ query: async (sql) => {
				sent.push(sql);
				if (sql === 'SELECT 1' && opens === 1) throw new Error('Network connection lost.');
				return { kind: 'ok' };
			} });
		};
		bridge.mysqlReset();
		try {
			assert.equal((await bridge.mysqlQuery(ENV, { mysql: setting })).ok, true);
			assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' })).ok, false);
			assert.match((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 2' })).error, /not reconnected/);
			assert.deepEqual(sent, [setting, 'SELECT 1']);
			assert.equal(opens, 1);
		} finally {
			await bridge.mysqlEnd();
		}
	});
}
live('reenabling autocommit restores the standalone read retry', async () => {
	let opens = 0;
	lean.connect = async () => {
		opens++;
		return okConn({ query: async (sql) => {
			if (sql === 'SELECT 1' && opens === 1) throw new Error('Network connection lost.');
			return { kind: 'ok' };
		} });
	};
	bridge.mysqlReset();
	try {
		for (const sql of ['SET autocommit=0', 'SET SESSION autocommit=ON', 'SELECT 1']) {
			assert.equal((await bridge.mysqlQuery(ENV, { mysql: sql })).ok, true);
		}
		assert.equal(opens, 2);
	} finally {
		await bridge.mysqlEnd();
	}
});

live('mysqlOneShot is bounded: an end() that never settles still returns its answer within the bound', async () => {
	lean.connect = async () => okConn({ end: never });
	const t0 = Date.now();
	const r = await bridge.mysqlOneShot(ENV, 'SELECT 1');
	assert.equal(r.ok, true);
	assert.ok(Date.now() - t0 < 3500, 'bounded: ' + (Date.now() - t0) + ' ms');
});
live('mysqlOneShot: a connect that never settles answers ok:false within the connect bound (one attempt, #2583)', async () => {
	lean.connect = never;
	const t0 = Date.now();
	const r = await bridge.mysqlOneShot(ENV, 'SELECT 1');
	assert.equal(r.ok, false);
	assert.match(r.error, /connect timed out/);
	assert.ok(Date.now() - t0 < 4500, 'one bounded attempt: ' + (Date.now() - t0) + ' ms');
});

// The lead's guard against #1101's miss (#1102 fixed the mysql2 bridge, which the default deploy does not load). The DEFAULT
// approach A path is pinned end to end, so a fix in the unused bridge, or a switch of the default, goes red here:
// deploy/a-settings.sh a_main -> index-a-lean.js (unless A_CLIENT=mysql2) -> mysql-lean-bridge.js -> connector.mjs.
import { execFileSync } from 'node:child_process';
test('DEFAULT PATH: a_main renders index-a-lean.js unless A_CLIENT=mysql2', () => {
	const root = new URL('../../', import.meta.url).pathname;
	const run = (env) => execFileSync('bash', ['-c', '. deploy/a-settings.sh && a_main'], { cwd: root, env: { PATH: process.env.PATH, ...env } }).toString().trim();
	assert.equal(run({}), 'index-a-lean.js', 'the default');
	assert.equal(run({ A_CLIENT: 'lean' }), 'index-a-lean.js');
	assert.equal(run({ A_CLIENT: 'mysql2' }), 'index-a.js', 'mysql2 only when asked');
});
test('DEFAULT PATH: index-a-lean.js registers mysql-lean-bridge.js, which uses connector.mjs (the #1101 fix is on the loaded bridge)', () => {
	const entry = readFileSync(new URL('../index-a-lean.js', import.meta.url), 'utf8');
	assert.match(entry, /from '\.\/mysql-lean-bridge\.js';/);
	assert.match(entry, /setDbHandler\(\{ query: mysqlQuery, end: mysqlEnd, reset: mysqlReset, abandon: mysqlAbandon, oneShot: mysqlOneShot(, connStats: mysqlConnStats)?(, openAux: mysqlOpenAux)?(, settle: mysqlSettle)? \}\);/); // #1169: plus the connect counts; #2201: and the boot prefetch's own connection
	assert.doesNotMatch(entry, /mysql-bridge\.js/, 'not the mysql2 bridge');
	const bridge = readFileSync(new URL('../mysql-lean-bridge.js', import.meta.url), 'utf8');
	assert.match(bridge, /import \{ createConnector(, [A-Za-z_, ]+)? \} from '\.\/connector\.mjs';/); // #1359: plus the query bound's names
	assert.match(bridge, /const connector = createConnector\(/);
	assert.match(bridge, /const one = createConnector\(openLean\(env\), \{ log \}\);/, 'oneShot is bounded too');
	assert.match(bridge, /export async function mysqlEnd\(\) \{\n(\t((inTx|manualCommit|lostInTx|clean|directFailed|unknownTempTable|owned) = false|tempTables\.clear\(\));\n)*\tawait connector\.end\(\);\n\}/); // #1178: the run's transaction state is cleared first
});

// #1101 arm 4 instruments (strummer, the lead): the counts of connect-timeout and db-end-timeout mean something only if a
// bounded connect or end() through THIS bridge is logged. Positive controls: each bound, hit through the lean bridge,
// prints its event line on console.log (the Workers Logs channel); a healthy run prints none.
async function eventsDuring(fn) {
	const lines = [];
	const orig = console.log;
	console.log = (...a) => { lines.push(a.join(' ')); };
	try { await fn(); } finally { console.log = orig; }
	return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((o) => o && o.m);
}
const named = (ev, m) => ev.filter((o) => o.m === m && o['@event'] === m);
live('EVENT: a run connect that never settles logs connect-timeout for its one attempt (#2583)', async () => {
	lean.connect = never;
	bridge.mysqlReset();
	const ev = await eventsDuring(async () => { assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' })).ok, false); });
	assert.deepEqual(named(ev, 'connect-timeout').map((o) => o.attempt), [1], JSON.stringify(ev));
	await bridge.mysqlEnd();
});
live('EVENT: a run end() that never settles logs db-end-timeout after end', async () => {
	lean.connect = async () => okConn({ end: never });
	bridge.mysqlReset();
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' })).ok, true);
	const ev = await eventsDuring(() => bridge.mysqlEnd());
	assert.deepEqual(named(ev, 'db-end-timeout').map((o) => o.after), ['end'], JSON.stringify(ev));
});
live('EVENT: an end() while the connect is still pending logs db-end-timeout after pending-connect', async () => {
	lean.connect = never;
	bridge.mysqlReset();
	const ev = await eventsDuring(async () => {
		const q = bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' });
		await new Promise((r) => setTimeout(r, 50));
		await bridge.mysqlEnd();
		await q;
	});
	assert.ok(named(ev, 'db-end-timeout').some((o) => o.after === 'pending-connect'), JSON.stringify(ev));
});
live('EVENT: mysqlOneShot logs connect-timeout through its own connector too', async () => {
	lean.connect = never;
	const ev = await eventsDuring(async () => { assert.equal((await bridge.mysqlOneShot(ENV, 'SELECT 1')).ok, false); });
	assert.deepEqual(named(ev, 'connect-timeout').map((o) => o.attempt), [1], JSON.stringify(ev));
});
live('EVENT: a healthy run logs neither event (so a zero count is a real zero)', async () => {
	lean.connect = async () => okConn();
	bridge.mysqlReset();
	const ev = await eventsDuring(async () => {
		for (let i = 0; i < 3; i++) assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' })).ok, true);
		await bridge.mysqlEnd();
		assert.equal((await bridge.mysqlOneShot(ENV, 'SELECT 1')).ok, true);
	});
	assert.equal(named(ev, 'connect-timeout').length + named(ev, 'db-end-timeout').length, 0, JSON.stringify(ev));
});

// #1178 (joan, cf759hl): a warm isolate's lean socket closed MID-PACKET. The connector kept the dead connection, so 5
// statements of the run failed (wp_users among them), all classed "deterministic", and the request answered a confident
// 401 "Unknown username". A connection fault is not the statement's fault:
// - a read that fails that way gets a NEW connection and ONE retry;
// - a write is never retried blind (it may have been applied), but later statements get a new connection;
// - inside a transaction nothing reconnects: the rest of the run fails, so no write lands outside its transaction.
const MID = 'mysql: socket closed mid-packet';
function scripted(answers) { // each connection answers from its own list; every connect is counted
	const st = { connects: 0, destroyed: 0, queries: [] };
	lean.connect = async () => {
		const n = st.connects++;
		const list = answers[n] || answers[answers.length - 1];
		let i = 0;
		return { query: async (sql) => { st.queries.push([n, sql]); const a = list[Math.min(i++, list.length - 1)]; if (a instanceof Error) throw a; return a; }, end: async () => {}, destroy: () => { st.destroyed++; } };
	};
	bridge.mysqlReset();
	return st;
}
const rows = { kind: 'rows', columns: [{ name: 'ID', characterSet: 33 }], rows: [[Buffer.from('1')]] };
const okw = { kind: 'ok', affectedRows: 1, insertId: 0 };
live('#1178 a SELECT whose socket closes mid-packet is retried ONCE on a new connection, with the right answer', async () => {
	const st = scripted([[new Error(MID)], [rows]]);
	const r = await bridge.mysqlQuery(ENV, { mysql: "SELECT ID FROM wp_users WHERE user_login = 'admin'" });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.deepEqual(r.rows, [['1']]);
	assert.equal(st.connects, 2);
	assert.ok(st.destroyed >= 1, 'the dead connection is torn down');
	await bridge.mysqlEnd();
});
live('#1178 a write whose socket closes mid-packet is NOT retried, and the next statement gets a new connection', async () => {
	const st = scripted([[new Error(MID)], [rows]]);
	const w = await bridge.mysqlQuery(ENV, { mysql: "UPDATE wp_options SET option_value = 'x' WHERE option_name = 'y'" });
	assert.equal(w.ok, false);
	assert.match(w.error, /mid-packet/);
	assert.equal(st.queries.filter(([, q]) => /^UPDATE/.test(q)).length, 1, 'sent once, never twice');
	const r = await bridge.mysqlQuery(ENV, { mysql: 'SELECT ID FROM wp_users' });
	assert.equal(r.ok, true, 'no cascade: the dead connection is not reused');
	assert.equal(st.connects, 2);
	await bridge.mysqlEnd();
});
// #4899: the same statement forms as the PHP side. Open: a lost connection fails the rest of the run. Closed: the read
// is sent again on a new connection.
const TXN = JSON.parse(readFileSync(new URL('../../tests/a2/txn-state-cases.json', import.meta.url), 'utf8'));
for (const [name, statements, open] of [
	...TXN.begins.map((sql) => [JSON.stringify(sql), [sql], true]),
	...TXN.keeps.map((c) => [c.name, ['BEGIN', ...c.sql], true]),
	...TXN.unsure.map((c) => [c.name, c.sql, true]),
	...TXN.closes.map((c) => [c.name, c.steps.map(([, sql]) => sql), false]),
]) {
	live(`#4899 ${name}: the bridge says the transaction is ${open ? 'open' : 'closed'}`, async () => {
		const st = scripted([[...statements.map(() => okw), new Error(MID)], [rows]]);
		for (const sql of statements) assert.equal((await bridge.mysqlQuery(ENV, { mysql: sql })).ok, true, sql);
		const read = { mysql: "SELECT ID FROM wp_users WHERE user_login = 'admin'" };
		const lost = await bridge.mysqlQuery(ENV, read);
		if (open) {
			assert.equal(lost.ok, false, 'not sent again');
			assert.match((await bridge.mysqlQuery(ENV, read)).error, /not reconnected/);
			assert.equal(st.connects, 1);
		} else {
			assert.equal(lost.ok, true, JSON.stringify(lost));
			assert.equal(st.connects, 2);
		}
		await bridge.mysqlEnd();
	});
}
live('#1178 inside a transaction a connection fault is not retried, and the rest of the run fails until its end', async () => {
	const st = scripted([[okw, new Error(MID)], [okw]]);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'START TRANSACTION' })).ok, true);
	const r = await bridge.mysqlQuery(ENV, { mysql: 'SELECT ID FROM wp_posts' });
	assert.equal(r.ok, false);
	const w = await bridge.mysqlQuery(ENV, { mysql: "INSERT INTO wp_posts (post_title) VALUES ('x')" });
	assert.equal(w.ok, false, 'never written outside the lost transaction');
	assert.equal(st.connects, 1, 'no reconnect inside the run');
	await bridge.mysqlEnd();
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' })).ok, true, 'the next run starts clean');
	await bridge.mysqlEnd();
});
live('#1178 a statement error (the SQL itself) is never retried', async () => {
	const e = Object.assign(new Error("Table 'd.wp_x' doesn't exist"), { errno: 1146 });
	const st = scripted([[e], [rows]]);
	const r = await bridge.mysqlQuery(ENV, { mysql: 'SELECT * FROM wp_x' });
	assert.equal(r.ok, false);
	assert.equal(st.connects, 1);
	await bridge.mysqlEnd();
});
live('#1178 session-state reads are never retried on a new connection (FOUND_ROWS, LAST_INSERT_ID, GET_LOCK, FOR UPDATE)', async () => {
	for (const q of ['SELECT FOUND_ROWS()', 'SELECT LAST_INSERT_ID()', "SELECT GET_LOCK('x', 0)", 'SELECT * FROM wp_posts WHERE ID = 1 FOR UPDATE']) {
		const st = scripted([[new Error(MID)], [rows]]);
		assert.equal((await bridge.mysqlQuery(ENV, { mysql: q })).ok, false, q);
		assert.equal(st.queries.filter(([, s]) => s === q).length, 1, q + ' sent once');
		await bridge.mysqlEnd();
	}
});

// #1179 review (the lead): a retried read runs on a NEW connection. Does it get the same session? On approach A:
// - Hyperdrive resets the session after EVERY statement (measured, tests/a2 probe E1; php/hyperdrive-db.php), so no
//   per-connection SET holds even on the old connection: set_charset() and set_sql_mode() are deliberate no-ops;
// - the charset (utf8mb4, collation 45) is in the connect HANDSHAKE, so every connection has it;
// - a strict server's sql_mode rides inside each statement (hyperdrive-sql-mode.php), so the retry, the same SQL
//   text, carries it;
// - the only session SETs (the DDL path, the SQL import) run inside BEGIN ... COMMIT, where nothing reconnects;
// - nothing sets time_zone.
// User @variables and TEMPORARY tables are excluded from the retry anyway.
live('#1179 review: the retry sends the byte-identical statement (a per-statement sql_mode hint comes along)', async () => {
	const st = scripted([[new Error(MID)], [rows]]);
	const q = "SELECT /*+ SET_VAR(sql_mode='NO_ENGINE_SUBSTITUTION') */ ID FROM wp_users"; // the form wpdb sends (#1810: the exact hint only)
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: q })).ok, true);
	assert.deepEqual(st.queries.map(([, s]) => s), [q, q]);
	await bridge.mysqlEnd();
});
test('#1179 review: the session setup is in the handshake, never a per-connection SET a reconnect could miss', () => {
	const lean = readFileSync(new URL('../mysql-lean.js', import.meta.url), 'utf8');
	assert.match(lean, /const CHARSET_UTF8MB4 = 45;/);
	assert.match(lean, /head\[8\] = CHARSET_UTF8MB4;/, 'every connect sends utf8mb4 in its handshake response');
	const br = readFileSync(new URL('../mysql-lean-bridge.js', import.meta.url), 'utf8');
	for (const s of [lean, br]) assert.doesNotMatch(s, /SET\s+(NAMES|SESSION|CHARACTER|time_zone|@)/i, 'no session SET on connect');
	const db = readFileSync(new URL('../php/hyperdrive-db.php', import.meta.url), 'utf8');
	assert.match(db, /public function set_charset\( \$dbh, \$charset = null, \$collate = null \) \{\}/, 'WordPress sets no charset per connection');
	assert.match(db, /public function set_sql_mode\( \$modes = array\(\) \) \{\}/, 'nor sql_mode');
	assert.match(db, /skyphusion_hd_call\( 'BEGIN' \);[\s\S]*SET SESSION sql_mode/, 'the DDL path SETs only inside a transaction (never retried)');
});
live('#1179 review: reads using @user variables are never retried', async () => {
	for (const q of ['SELECT @pf_x', 'SELECT ID FROM wp_posts WHERE ID > @last']) {
		const st = scripted([[new Error(MID)], [rows]]);
		assert.equal((await bridge.mysqlQuery(ENV, { mysql: q })).ok, false, q);
		assert.equal(st.queries.length, 1, q);
		await bridge.mysqlEnd();
	}
	const st = scripted([[new Error(MID)], [rows]]);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: "SELECT ID FROM wp_users WHERE user_email = 'a@b.example'" })).ok, true, 'an @ inside a string literal is not a variable');
	await bridge.mysqlEnd();
});
live('#1179 review: reads of a TEMPORARY table this run created are never retried', async () => {
	const st = scripted([[okw, new Error(MID)], [rows]]);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'CREATE TEMPORARY TABLE IF NOT EXISTS `pf_tmp` (id INT)' })).ok, true);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT id FROM pf_tmp' })).ok, false);
	assert.equal(st.connects, 1);
	await bridge.mysqlEnd();
});

live('#1938 an unclassified temporary table disables replay for the rest of the run', async () => {
	const st = scripted([[okw, new Error(MID)], [rows]]);
	const create = 'CREATE /* fixture */ TEMPORARY TABLE scratch (id INT)';
	const select = 'SELECT id FROM scratch';
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: create })).ok, true);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: select })).ok, false);
	assert.deepEqual(st.queries.map(([, sql]) => sql), [create, select]);
	await bridge.mysqlEnd();

	const next = scripted([[new Error(MID)], [rows]]);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' })).ok, true);
	assert.equal(next.connects, 2);
	await bridge.mysqlEnd();
});

// #1179 CodeQL (incomplete string escaping): the temp-table check built a RegExp from a table name, escaping only $.
// Names are now compared as identifier TOKENS, never as a pattern, and a backtick-quoted name may hold any character.
test('#1179 temp-table names with regex metacharacters are matched exactly, as tokens', async () => {
	const { retryableRead, sqlIdentifiers } = await import('../mysql-fault.mjs');
	const t = new Set(['pf.tmp+(1)[x]\\y']);
	assert.equal(retryableRead('SELECT id FROM `pf.tmp+(1)[x]\\y`', t), false, 'the same name: not retried');
	assert.equal(retryableRead('SELECT id FROM pfXtmp', t), true, 'a . in the name is not a wildcard');
	assert.equal(retryableRead('SELECT id FROM `pf.tmp+(1)[x]\\yz`', t), true, 'a longer name is another table');
	assert.equal(retryableRead('SELECT id FROM PF_TMP', new Set(['pf_tmp'])), false, 'case-insensitive, as MySQL on this server');
	assert.equal(retryableRead('SELECT pf_tmp_count FROM wp_x', new Set(['pf_tmp'])), true, 'a token, not a substring');
	assert.deepEqual(sqlIdentifiers("SELECT a.`b c` FROM `t` WHERE x = 'pf_tmp'"), ['select', 'a', 'b c', 'from', 't', 'where', 'x'], 'literals are not identifiers');
});
live('#1179 a backtick-quoted temp table with metacharacters is tracked, and its reads are not retried', async () => {
	const st = scripted([[okw, new Error(MID)], [rows]]);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'CREATE TEMPORARY TABLE `pf.t+1` (id INT)' })).ok, true);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT id FROM `pf.t+1`' })).ok, false);
	assert.equal(st.connects, 1);
	await bridge.mysqlEnd();
});

live('#1169 the lean bridge counts its connects (n and ms) for the perf line; index-a-lean.js registers them', async () => {
	const s0 = bridge.mysqlConnStats();
	scripted([[rows]]);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' })).ok, true);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 2' })).ok, true);
	const s1 = bridge.mysqlConnStats();
	assert.equal(s1.n - s0.n, 1, 'one connect for the run');
	assert.ok(s1.ms - s0.ms >= 0);
	await bridge.mysqlEnd();
	const entry = readFileSync(new URL('../index-a-lean.js', import.meta.url), 'utf8');
	assert.match(entry, /setDbHandler\(\{ query: mysqlQuery, end: mysqlEnd, reset: mysqlReset, abandon: mysqlAbandon, oneShot: mysqlOneShot, connStats: mysqlConnStats, openAux: mysqlOpenAux, settle: mysqlSettle \}\);/);
});

// #1359 (a): a query is bounded. mysqlQuery awaited c.query() with no timeout (connect and end were bounded, #1101). A query
// that never settles held the PHP run, and with it the isolate's lock: every later request on the isolate was shed (cf759hl,
// #1277 arm (b): 7 isolates, one for 56 minutes). On the bound: the connection is destroyed and never reused, the statement
// fails as a lost connection (errno 2013, so PHP gets a database error, not a hang), it is never retried, and inside a
// transaction the run fails (no reconnect).
const QENV = { ...ENV, DB_QUERY_TIMEOUT_MS: '200' };
// A hung bridge call must FAIL these tests, not block the run: on the old code a never-settling query never answers.
const hungGuard = (p, ms = 3000) => Promise.race([p, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('HUNG: no answer within ' + ms + ' ms')), ms); if (t.unref) t.unref(); })]);
async function captureLog(fn) {
	const orig = console.log; const out = [];
	console.log = (s) => { try { out.push(JSON.parse(s)); } catch { out.push(s); } };
	try { return { r: await fn(), out }; } finally { console.log = orig; }
}
live('#1359 a query that never settles fails at the bound (errno 2013), its connection destroyed and not reused', async () => {
	let connects = 0; let destroyed = 0;
	lean.connect = async () => { connects++; return connects === 1 ? okConn({ query: never, destroy: () => { destroyed++; } }) : okConn(); };
	bridge.mysqlReset();
	const t0 = Date.now();
	const { r, out } = await hungGuard(captureLog(() => bridge.mysqlQuery(QENV, { mysql: 'SELECT * FROM t' })));
	const ms = Date.now() - t0;
	assert.equal(r.ok, false);
	assert.equal(r.errno, 2013);
	assert.match(r.error, /timed out after 200 ms/);
	assert.ok(ms >= 190 && ms < 1500, 'at the bound, not hung: ' + ms + ' ms');
	assert.equal(destroyed, 1, 'destroyed');
	assert.equal(connects, 1, 'a timed-out read is NOT retried (it could wait the bound again)');
	assert.ok(out.some((o) => o && o['@event'] === 'query-timeout' && o.ms === 200), 'a named query-timeout line');
	assert.equal((await bridge.mysqlQuery(QENV, { mysql: 'SELECT 1' })).ok, true, 'the next statement runs');
	assert.equal(connects, 2, 'on a NEW connection (the dead one is never reused)');
});
live('#1359 a timeout inside a transaction fails the run: no reconnect', async () => {
	let connects = 0; let n = 0;
	lean.connect = async () => { connects++; return okConn({ query: async () => (++n === 2 ? never() : { kind: 'ok', affectedRows: 0, insertId: 0 }) }); };
	bridge.mysqlReset();
	assert.equal((await bridge.mysqlQuery(QENV, { mysql: 'START TRANSACTION' })).ok, true);
	const r = await hungGuard(bridge.mysqlQuery(QENV, { mysql: 'UPDATE t SET a = 1' }));
	assert.equal(r.errno, 2013);
	const after = await bridge.mysqlQuery(QENV, { mysql: 'SELECT 1' });
	assert.equal(after.ok, false, 'later statements of the run fail');
	assert.match(after.error, /connection lost earlier in this run/);
	assert.equal(connects, 1, 'no reconnect inside the run');
});
live('#1359 the one-shot query is bounded too', async () => {
	lean.connect = async () => okConn({ query: never });
	const t0 = Date.now();
	const r = await hungGuard(bridge.mysqlOneShot(QENV, 'SELECT 1'), 6000);
	assert.equal(r.ok, false);
	assert.equal(r.errno, 2013);
	assert.ok(Date.now() - t0 < 4000, 'bounded');
});

// #1810: the retry decision fails CLOSED. Rule 1: any statement is sent again only when the client proves the packet never
// reached writer.write(). Rule 2: otherwise only a pure read, by allow lists on the first word, every reserved word and every
// called function. Nothing comes from the error text, and a comment is code.
import { retryVerdict, tempTableName } from '../mysql-fault.mjs';

test('CREATE TEMPORARY TABLE records the unqualified table name', () => {
	assert.equal(tempTableName('CREATE TEMPORARY TABLE "Scratch" (x INT)'), 'scratch');
	assert.equal(tempTableName('CREATE TEMPORARY TABLE IF NOT EXISTS db.`Scratch` (x INT)'), 'scratch');
	assert.equal(tempTableName('CREATE TEMPORARY TABLE "db"."Scratch" (x INT)'), 'scratch');
	assert.equal(tempTableName('CREATE TEMPORARY TABLE db.'), null);
});

test('qualified dialect words are refused even when quoted', () => {
	assert.equal(retryVerdict('SELECT t.`nextval` FROM t').reason, 'keyword:nextval');
	assert.equal(retryVerdict('SELECT t."nextval" FROM t').reason, 'keyword:nextval');
	assert.equal(retryVerdict('SELECT `nextval` FROM t').ok, true);
});
const MODES = 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const HINT = `SELECT /*+ SET_VAR(sql_mode='${MODES}') */ `; // as wpdb sends it (php/hyperdrive-sql-mode.php skyphusion_hd_hint)
const NOT_RETRIED = [
	// the issue's table (the lead, 2026-12-06)
	'WITH s AS (SELECT 1 AS n) UPDATE wp_postmeta SET meta_value = meta_value - 1 WHERE meta_id = 7',
	'WITH old AS (SELECT option_id FROM wp_options) DELETE FROM wp_options WHERE option_id IN (SELECT option_id FROM old)',
	'SELECT RELEASE_ALL_LOCKS()',
	'SELECT wp_bump_counter(1)',
	'SELECT SLEEP(5)',
	// ernst's rows (TM-WS1208-ERNST)
	'EXPLAIN ANALYZE DELETE a, b FROM a JOIN b ON a.id = b.id',
	'SELECT NEXTVAL(s)',
	'SELECT @@session.sql_mode',
	'SHOW WARNINGS',
	'SELECT 1; UPDATE wp_options SET option_value = 1',
	// the old deny list's rows stay out, now by the allow lists
	'SELECT FOUND_ROWS()', 'SELECT LAST_INSERT_ID()', "SELECT GET_LOCK('x', 0)", 'SELECT * FROM wp_posts WHERE ID = 1 FOR UPDATE',
	'SELECT * FROM wp_posts WHERE ID = 1 FOR SHARE', 'SELECT * FROM wp_posts WHERE ID = 1 LOCK IN SHARE MODE', "SELECT 1 INTO OUTFILE '/tmp/x'",
	'SELECT @pf_x', 'SELECT ID FROM wp_posts WHERE ID > @last', 'SELECT @a := 1',
	// other statements, other session state, the first word
	'UPDATE wp_options SET option_value = 1', "INSERT INTO wp_options (option_name) VALUES ('x')", 'DELETE FROM wp_options', 'REPLACE INTO wp_options VALUES (1)',
	'CALL p()', 'DO SLEEP(1)', 'SET @a = 1', 'TABLE wp_options', 'VALUES ROW(1)', 'HANDLER wp_options OPEN', 'SHOW VARIABLES LIKE \'sql_mode\'', 'SHOW STATUS', 'SHOW PROCESSLIST',
	'SELECT DATABASE()', 'SELECT USER()', 'SELECT CONNECTION_ID()', 'SELECT ROW_COUNT()', 'SELECT CURRENT_USER', 'SELECT BENCHMARK(1000000, MD5(1))', 'SELECT LOAD_FILE(\'/etc/passwd\')',
	// a called function: a quoted name, a schema, a space, an upper and lower case, a name that is also a word
	'SELECT `SLEEP`(5)', 'SELECT `wp_bump_counter` (1)', 'SELECT wp.wp_bump_counter(1)', 'SELECT wp.COUNT(1)', 'SELECT `d`.`count`(1)', 'SELECT sleep (5)', 'SELECT SlEeP(5)',
	// a comment is code: not stripped, not skipped
	'SELECT /* x */ 1', 'SELECT 1 /* UPDATE */', 'SELECT 1 -- x', "SELECT 1 -- '\nUPDATE wp_options SET option_value = 1 -- '", 'SELECT 1 # x', 'SELECT /*! SLEEP(5) */ 1',
	'SELECT /*+ SET_VAR(sql_mode=\'NO_ENGINE_SUBSTITUTION\') */ 1 /* a */', // the hint only right after the first keyword, and nothing else
	"SELECT /*+ SET_VAR(sql_mode = 'NO_ENGINE_SUBSTITUTION') */ 1", // not wpdb's form
	"SELECT /*+ SET_VAR(sql_mode='NOT_A_MODE') */ 1", "SELECT /*+ SET_VAR(sql_mode='NO_ENGINE_SUBSTITUTION') SLEEP(5) */ 1",
	"SELECT /*+ MAX_EXECUTION_TIME(1) SET_VAR(sql_mode='NO_ENGINE_SUBSTITUTION') */ 1", "SELECT /*+ SET_VAR(sql_mode='NO_ENGINE_SUBSTITUTION') */ /*+ x */ 1",
	'WITH RECURSIVE s AS (SELECT 1) SELECT * FROM s', 'SELECT 1 FROM wp_posts GROUP BY ID WITH ROLLUP',
	// quoting traps: an escaped quote must not hide the code after it; an unterminated quote refuses
	"SELECT 'a", 'SELECT "a', 'SELECT `a',
	'SELECT 1\u00a0FROM wp_posts', 'SELECT 1 \\N',
];
const RETRIED = [
	'SELECT 1', "SELECT ID FROM wp_users WHERE user_login = 'admin'", HINT + "ID FROM wp_users WHERE user_login = 'admin' LIMIT 1",
	HINT + 'COUNT(*) FROM wp_posts WHERE post_type = \'post\' AND post_status IN (\'publish\',\'draft\')',
	HINT + "option_value FROM wp_options WHERE option_name = '_transient_x' LIMIT 1",
	HINT + 'post_id, meta_key, meta_value FROM wp_postmeta WHERE post_id IN (1,2,3) ORDER BY meta_id ASC',
	HINT + "wp_posts.ID FROM wp_posts WHERE 1=1 AND wp_posts.post_type = 'page' AND ((wp_posts.post_status = 'publish')) ORDER BY wp_posts.post_date DESC LIMIT 0, 10",
	HINT + "SQL_CALC_FOUND_ROWS wp_posts.ID FROM wp_posts WHERE (post_title LIKE '%a--b%' OR post_content LIKE '%x#y%') LIMIT 0, 10", // -- and # inside a literal
	HINT + "option_name FROM wp_options WHERE option_name = 'a\\'b' LIMIT 1", // an escaped quote inside a literal
	"SELECT ID FROM wp_users WHERE user_email = 'a@b.example'", // an @ inside a literal is not a variable
	HINT + 'MAX(meta_id), MIN(meta_id), SUM(meta_value), DATE_FORMAT(post_date, \'%Y\'), CONCAT(a, b), COALESCE(a, b) FROM wp_postmeta',
	'SELECT t.id FROM wp_terms AS t INNER JOIN wp_term_taxonomy AS tt ON ( t.term_id = tt.term_id ) WHERE tt.taxonomy IN (\'category\') ORDER BY t.name ASC',
	'WITH s AS (SELECT 1 AS n) SELECT n FROM s', '(SELECT 1) UNION (SELECT 2)', 'SHOW TABLES LIKE \'wp_options\'', 'SHOW FULL COLUMNS FROM wp_posts', 'SHOW INDEX FROM wp_posts',
	'SHOW CREATE TABLE wp_posts', 'SHOW TABLE STATUS LIKE \'wp_posts\'', 'SHOW COLLATION', 'DESCRIBE wp_posts', 'DESC wp_posts', 'EXPLAIN SELECT 1', 'EXPLAIN FORMAT=JSON SELECT 1',
	'select count (*) from wp_posts',
	"SELECT 'a\\' ; UPDATE wp_options SET option_value = 1 -- '", // ONE literal (the backslash escapes the quote), so a read
];
test('#1810 retryVerdict: every statement that writes, changes session state, calls an unlisted function or carries a comment is refused', () => {
	for (const q of NOT_RETRIED) assert.equal(retryVerdict(q).ok, false, 'must refuse: ' + q);
});
test('#1810 retryVerdict: the WordPress and WooCommerce reads wpdb sends, WITH its SET_VAR hint, stay retryable', () => {
	for (const q of RETRIED) assert.equal(retryVerdict(q).ok, true, 'must retry: ' + q + ' (' + retryVerdict(q).reason + ')');
});
test('#1810 retryVerdict: the reason names the rule that refused', () => {
	const r = (q, t) => retryVerdict(q, t).reason;
	assert.equal(r('WITH s AS (SELECT 1) UPDATE t SET a = 1'), 'keyword:update');
	assert.equal(r('SELECT SLEEP(5)'), 'function:sleep');
	assert.equal(r('SELECT `count`(1)'), 'quoted-function');
	assert.equal(r('SELECT @@session.sql_mode'), 'user-variable');
	assert.equal(r('SELECT 1; SELECT 2'), 'multi-statement');
	assert.equal(r('SELECT /* x */ 1'), 'comment');
	assert.equal(r('SHOW WARNINGS'), 'show-kind');
	assert.equal(r('EXPLAIN ANALYZE SELECT 1'), 'explain-form');
	assert.equal(r('UPDATE t SET a = 1'), 'statement:update');
	assert.equal(r('SELECT id FROM pf_tmp', new Set(['pf_tmp'])), 'temp-table');
});
test('#1810 the allow lists hold no write: no reserved word that changes data, and no function that is not a plain read', () => {
	const src = readFileSync(new URL('../mysql-fault.mjs', import.meta.url), 'utf8');
	const list = (name) => new Set(new RegExp('const ' + name + ' = new Set\\(`([^`]*)`', 's').exec(src)[1].split(/\s+/).filter(Boolean));
	const clause = list('CLAUSE_WORDS');
	const funcs = list('FUNCTIONS');
	for (const w of ['insert', 'update', 'delete', 'replace', 'create', 'drop', 'alter', 'truncate', 'set', 'call', 'do', 'load', 'lock', 'unlock', 'for', 'into', 'analyze', 'with', 'table', 'values', 'procedure', 'outfile', 'handler', 'grant', 'revoke', 'kill', 'use', 'force', 'recursive']) assert.equal(clause.has(w), false, w);
	for (const f of ['sleep', 'benchmark', 'get_lock', 'release_lock', 'release_all_locks', 'is_free_lock', 'nextval', 'lastval', 'setval', 'last_insert_id', 'found_rows', 'row_count', 'database', 'schema', 'user', 'current_user', 'session_user', 'system_user', 'connection_id', 'load_file', 'uuid', 'master_pos_wait', 'sys_exec', 'sys_eval']) assert.equal(funcs.has(f), false, f);
	assert.ok(clause.size > 20 && funcs.size > 20);
});

// Rule 1: the client's flag. querySent is false until query() hands the packet to writer.write(), and true BEFORE the call.
live('#1810 LeanMysql.query sets querySent before it calls writer.write(), so a rejected write() is not proof of an unsent query', async () => {
	let seen = null;
	let c;
	const socket = { writable: { getWriter: () => ({ write: async () => { seen = c.querySent; throw new Error('boom: write failed'); }, releaseLock: () => {} }) }, readable: { getReader: () => ({ read: never, releaseLock: () => {} }) }, close: async () => {} };
	c = new RealLean(socket);
	assert.equal(c.querySent, false, 'a new connection has sent nothing');
	await assert.rejects(c.query('UPDATE t SET a = 1'), /boom/);
	assert.equal(seen, true, 'true when write() was entered');
	assert.equal(c.querySent, true, 'a rejected write() still counts as handed over');
});
live('#1810 LeanMysql.query resets querySent for each query', async () => {
	let n = 0;
	const socket = { writable: { getWriter: () => ({ write: async () => { if (++n === 2) throw new Error('boom'); }, releaseLock: () => {} }) }, readable: { getReader: () => ({ read: async () => ({ value: Uint8Array.from([7, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0]), done: false }), releaseLock: () => {} }) }, close: async () => {} };
	const c = new RealLean(socket);
	assert.equal((await c.query('UPDATE t SET a = 1')).kind, 'ok');
	assert.equal(c.querySent, true);
	await assert.rejects(c.query('UPDATE t SET a = 2'), /boom/);
	assert.equal(c.querySent, true);
});
// Bridge: a connection that proves "unsent" retries ANY statement, once. A connection with the flag true, or with no flag, never does.
function flagged(sentFlag, answers) {
	const st = { connects: 0, queries: [] };
	lean.connect = async () => {
		const n = st.connects++;
		const list = answers[n] || answers[answers.length - 1];
		let i = 0;
		const conn = { query: async (sql) => { st.queries.push([n, sql]); const a = list[Math.min(i++, list.length - 1)]; if (a instanceof Error) throw a; return a; }, end: async () => {}, destroy: () => {} };
		if (sentFlag !== undefined) conn.querySent = sentFlag;
		return conn;
	};
	bridge.mysqlReset();
	return st;
}
live('#1810 RULE 1: a fault proved BEFORE the write retries a statement that is not a read, once, and says reason unsent', async () => {
	const st = flagged(false, [[new Error(MID)], [okw]]);
	const { r, out } = await captureLog(() => bridge.mysqlQuery(ENV, { mysql: 'UPDATE wp_options SET option_value = 1' }));
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(st.queries.length, 2);
	const ev = out.filter((o) => o && o['@event'] === 'db-connection-fault');
	assert.deepEqual(ev.map((o) => [o.action, o.reason]), [['retried', 'unsent']], JSON.stringify(ev));
	await bridge.mysqlEnd();
});
live('#1810 RULE 1: a connect that fails (no connection, no packet) retries a write: the server never saw it', async () => {
	let calls = 0;
	const st = { queries: [] };
	lean.connect = async () => { calls++; if (calls <= 2) throw new Error('Network connection lost.'); return { query: async (sql) => { st.queries.push(sql); return okw; }, end: async () => {}, destroy: () => {} }; };
	bridge.mysqlReset();
	const r = await bridge.mysqlQuery(ENV, { mysql: 'UPDATE wp_options SET option_value = 1' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.deepEqual(st.queries, ['UPDATE wp_options SET option_value = 1'], 'sent once');
	await bridge.mysqlEnd();
});
live('#1810 RULE 1 never reads the error text: the same text with the packet written is not retried (a write)', async () => {
	for (const flag of [true, undefined]) {
		const st = flagged(flag, [[new Error(MID)], [okw]]);
		const { r, out } = await captureLog(() => bridge.mysqlQuery(ENV, { mysql: 'UPDATE wp_options SET option_value = 1' }));
		assert.equal(r.ok, false, 'flag ' + flag);
		assert.equal(st.queries.length, 1, 'flag ' + flag + ': sent once');
		const ev = out.filter((o) => o && o['@event'] === 'db-connection-fault');
		assert.deepEqual(ev.map((o) => [o.action, o.reason]), [['not-retried', 'statement:update']], JSON.stringify(ev));
		await bridge.mysqlEnd();
	}
});
live('#1810 RULE 1 with the packet written, a WITH ... UPDATE is sent once and the event says which rule refused', async () => {
	const st = flagged(true, [[new Error(MID)], [okw]]);
	const q = 'WITH s AS (SELECT 1 AS n) UPDATE wp_postmeta SET meta_value = meta_value - 1 WHERE meta_id = 7';
	const { r, out } = await captureLog(() => bridge.mysqlQuery(ENV, { mysql: q }));
	assert.equal(r.ok, false);
	assert.equal(st.queries.length, 1);
	assert.deepEqual(out.filter((o) => o && o['@event'] === 'db-connection-fault').map((o) => [o.action, o.reason]), [['not-retried', 'keyword:update']]);
	await bridge.mysqlEnd();
});
live('#1810 a pure read whose packet was written is still retried (rule 2), reason pure-read, the db-connection-fault event kept', async () => {
	const st = flagged(true, [[new Error(MID)], [rows]]);
	const q = HINT + "ID FROM wp_users WHERE user_login = 'admin' LIMIT 1";
	const { r, out } = await captureLog(() => bridge.mysqlQuery(ENV, { mysql: q }));
	assert.equal(r.ok, true);
	assert.deepEqual(st.queries.map(([, s]) => s), [q, q]);
	assert.deepEqual(out.filter((o) => o && o['@event'] === 'db-connection-fault').map((o) => [o.action, o.reason]), [['retried', 'pure-read']]);
	await bridge.mysqlEnd();
});
live('#1810 inside a transaction nothing retries, even a statement proved unsent', async () => {
	const st = flagged(false, [[okw, new Error(MID)], [okw]]);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'START TRANSACTION' })).ok, true);
	const r = await bridge.mysqlQuery(ENV, { mysql: 'UPDATE wp_options SET option_value = 1' });
	assert.equal(r.ok, false);
	assert.equal(st.connects, 1);
	await bridge.mysqlEnd();
});

// #1810 retry rate: the WordPress + WooCommerce log (fixtures/retry, README.md says where it comes from), WITH the hint wpdb sends.
// A fail-closed classifier that refused every hinted SELECT would be green on the matrix above and dead in production.
import { count, loadLog, hinted } from './fixtures/retry/retry-rate.mjs';
test('#1810 retry-rate: the hinted WordPress and WooCommerce reads stay retryable; session state and writes do not', async () => {
	const { retryableRead } = await import('../mysql-fault.mjs');
	const log = loadLog();
	const r = count(retryableRead, log);
	assert.equal(r.total, 75);
	assert.equal(r.retryable, 59, 'the log held 59 retryable reads at the fix (old classifier: 61, the 2 more were SHOW VARIABLES and @@session.sql_mode)');
	for (const q of log) {
		const pure = /^SELECT/i.test(q) && !/\bFOUND_ROWS\(|GET_LOCK|RELEASE_LOCK|LAST_INSERT_ID|FOR UPDATE|@@/i.test(q);
		assert.equal(retryableRead(hinted(q)), pure || /^SHOW (TABLES|FULL|INDEX|CREATE|TABLE STATUS)/i.test(q), q);
		if (/^(INSERT|UPDATE|DELETE|START|COMMIT)/i.test(q)) assert.equal(retryableRead(hinted(q)), false, q);
	}
});

// #1810 review (ernst): tighter classification.
test('#1810 review: the first TOKEN must be the first word; a literal or anything else before SELECT refuses', () => {
	for (const q of ["'x' SELECT 1", '"x" SELECT 1', '`x` SELECT 1', '1 SELECT 1', ", SELECT 1", "'x' (SELECT 1)"]) assert.equal(retryVerdict(q).ok, false, q);
});
test('#1810 review: a string token before "(" is never a function name; a double-quoted name counts for the temp-table check', () => {
	for (const q of ['SELECT "sleep"(1)', 'SELECT "sleep" (1)', "SELECT 'a'(1)", "SELECT 'a' (1)", "SELECT 'a' \n (1)"]) assert.equal(retryVerdict(q).ok, false, q);
	assert.equal(retryVerdict('SELECT "sleep"(1)').reason, 'string-call');
	const t = new Set(['pf_tmp']);
	assert.equal(retryVerdict('SELECT id FROM "pf_tmp"', t).ok, false, 'under ANSI_QUOTES a "name" is a table');
	assert.equal(retryVerdict('SELECT id FROM "PF_TMP"', t).ok, false);
	assert.equal(retryVerdict("SELECT id FROM wp_x WHERE a = 'pf_tmp'", t).ok, true, 'a single-quoted literal is only a value');
	assert.equal(retryVerdict("SELECT id FROM wp_x WHERE a = 'pf_tmp'").ok, true);
});
test('#1810 review: dialect sequence and lookahead words refuse (MariaDB NEXT VALUE FOR, Oracle-style s.nextval)', () => {
	for (const q of ['SELECT NEXT VALUE FROM user_seq', 'SELECT s.nextval', 'SELECT s.NEXTVAL FROM dual', 'SELECT lastval', 'SELECT PREVIOUS VALUE FOR s', 'SELECT s.currval', 'SELECT setval FROM t']) assert.equal(retryVerdict(q).ok, false, q);
	assert.equal(retryVerdict('SELECT s.nextval').reason, 'keyword:nextval');
	assert.equal(retryVerdict('SELECT `next` FROM t').ok, true, 'a backtick name is an identifier');
});
test('#1810 review: the reserved word list is pinned (a dropped word goes red)', async () => {
	const { RESERVED_WORDS, DIALECT_WORDS } = await import('../mysql-fault.mjs');
	assert.equal(RESERVED_WORDS.size, 264, 'MySQL 8.0 manual: 262 reserved words, plus current_role and returning (MariaDB)');
	for (const w of ['accessible', 'select', 'update', 'delete', 'insert', 'replace', 'for', 'into', 'analyze', 'with', 'lock', 'table', 'values', 'procedure', 'outfile', 'current_role', 'returning', 'zerofill', 'window', 'recursive']) assert.ok(RESERVED_WORDS.has(w), w);
	for (const w of ['next', 'nextval', 'lastval', 'previous']) assert.ok(DIALECT_WORDS.has(w), w);
	assert.equal(retryVerdict('SELECT 1 FROM wp_x WHERE a = ACCESSIBLE').ok, false);
});

// skyphusion-labs/pagefeather#2201: the boot prefetch's connection (mysqlOpenAux). Its answer has exactly the shape of a live one, it never
// touches the run's connection, and a failure is an answer, not a throw.
live('#2201 mysqlOpenAux answers the same shape as mysqlQuery (text, binary and NULL columns; an OK packet), on a connection of its own', async () => {
	const mixed = { kind: 'rows', columns: [{ name: 'a', characterSet: 33 }, { name: 'b', characterSet: 63 }, { name: 'c', characterSet: 33 }], rows: [[Buffer.from('x'), Buffer.from([1, 2, 255]), null]] };
	const st = scripted([[mixed, okw]]);
	const live1 = await bridge.mysqlQuery(ENV, { mysql: 'SELECT a, b, c FROM t' });
	const live2 = await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' });
	await bridge.mysqlEnd();
	const st2 = scripted([[mixed, okw]]);
	const aux = await bridge.mysqlOpenAux(ENV);
	assert.deepEqual(await aux.query('SELECT a, b, c FROM t'), live1);
	assert.deepEqual(await aux.query('SELECT 1'), live2);
	assert.equal(st2.connects, 1, 'one connection for the aux session');
	await aux.end();
	await aux.end();
	assert.equal(st2.connects, 1);
	assert.ok(st.connects >= 1);
});
live('#2201 mysqlOpenAux: a failing query is an answer { ok: false }, never a throw; a connect failure rejects (the caller falls back)', async () => {
	scripted([[new Error('boom')]]);
	const aux = await bridge.mysqlOpenAux(ENV);
	const r = await aux.query('SELECT 1');
	assert.equal(r.ok, false);
	assert.match(r.error, /boom/);
	await aux.end();
	lean.connect = async () => { throw new Error('no route'); };
	bridge.mysqlReset();
	await assert.rejects(() => bridge.mysqlOpenAux(ENV), /no route/);
});
live('#2201 mysqlOpenAux does not use or change the run connection: the run keeps its own', async () => {
	const st = scripted([[rows]]);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 1' })).ok, true);
	const aux = await bridge.mysqlOpenAux(ENV);
	assert.equal((await aux.query('SELECT 2')).ok, true);
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 3' })).ok, true);
	assert.equal(st.connects, 2, 'the run connection and the aux one, two in all');
	assert.deepEqual(st.queries.map(([n, q]) => [n, q]), [[0, 'SELECT 1'], [1, 'SELECT 2'], [0, 'SELECT 3']]);
	await aux.end();
	await bridge.mysqlEnd();
});

const directSite = {
	MYSQL_TRANSPORT: 'direct', MYSQL_DIRECT_HOST: 'sample.mysql.database.azure.com',
	MYSQL_DIRECT_USER: 'synthetic-user', MYSQL_DIRECT_PASSWORD: 'synthetic-marker:%',
	MYSQL_DIRECT_DATABASE: 'synthetic-db',
};

live('#3748 only one complete transport, with the exact DNS suffix', async () => {
	const { mysqlTransport, guardMysql } = await import('../mysql-transport.mjs');
	for (const mode of [undefined, null, '', 'direct', 'hyperdrive', 'Direct']) {
		for (let mask = 0; mask < 32; mask++) {
			const env = mode === undefined ? {} : { MYSQL_TRANSPORT: mode };
			Object.keys(directSite).slice(1).forEach((key, i) => {
				if (mask & (1 << i)) env[key] = directSite[key];
			});
			if (mask & 16) Object.assign(env, ENV);
			const want = mode === 'direct' && mask === 15 ? 'direct' :
				(mode === undefined || mode === 'hyperdrive') && mask === 16 ? 'hyperdrive' : null;
			assert.equal(mysqlTransport(env), want);
			const response = await guardMysql(env, () => new Response('ok'));
			assert.equal(response.status, want ? 200 : 503);
		}
	}
	for (const name of Object.keys(directSite).slice(1)) {
		assert.equal(mysqlTransport({ ...directSite, [name]: '' }), null);
		assert.equal(mysqlTransport({ ...ENV, [name]: '' }), null);
	}
	for (const host of ['127.0.0.1', '::1', '[::1]', '2130706433', 'Sample.mysql.database.azure.com', 'sample.mysql.database.azure.com.', 'sample.mysql.database.azure.com.evil', 'a.b.mysql.database.azure.com', '-a.mysql.database.azure.com', 'a.mysql.database.azure.com\n']) {
		assert.equal(mysqlTransport({ ...directSite, MYSQL_DIRECT_HOST: host }), null);
	}
});

function wire(payload, seq = 0) {
	return Buffer.concat([Buffer.from([payload.length, 0, 0, seq]), Buffer.from(payload)]);
}
function hello(plugin = 'caching_sha2_password', capabilities = 0x8a) {
	return wire(Buffer.concat([Buffer.from('\x0a8.0.0\x00'), Buffer.alloc(4), Buffer.from('abcdefgh\x00'),
		Buffer.from([9, capabilities, 45, 2, 0, 8, 0, 21]), Buffer.alloc(10),
		Buffer.from('123456789012\0' + plugin + '\0')]));
}
// The platform order for a refused certificate, measured live on 25 December (#4687): the plain socket's
// `closed` resolves at startTls(), `opened` resolves, the first write resolves, and only then `closed`
// resolves and the read gives done=true. No step gives an error. A server that completes TLS and closes
// with no answer looks the same.
const REFUSED_CERTIFICATE = Symbol('refused certificate');
// `readError` errors the TLS reader after the replies.
// `hang` leaves the TLS reader open after the replies: the next read never settles.
function fakeDirect(greeting, replies = [], opened = async () => ({}), loginFailure, readError, hang) {
	const plain = [], secure = [], attempts = [], order = [];
	let closed = 0;
	function refusedTls() {
		let reader, end;
		const ended = new Promise(resolve => { end = resolve; });
		return {
			readable: new ReadableStream({ start(ctrl) { reader = ctrl; } }),
			writable: new WritableStream({ write(packet) {
				secure.push(Buffer.from(packet));
				order.push('write resolves');
				setTimeout(() => {
					order.push('closed resolves, read is done');
					try { reader.close(); } catch {} // the client may have cancelled it
					end();
				}, 5);
			} }),
			opened: Promise.resolve({}).then(value => { order.push('opened resolves'); return value; }),
			closed: ended,
			close() { closed++; },
		};
	}
	function socket(parts, sink) {
		return {
			readable: new ReadableStream({
				start(ctrl) { for (const part of parts) ctrl.enqueue(part); if (!(sink === secure && (readError || hang))) ctrl.close(); },
				// An error in start() would drop the queued replies. Fail on the read after them.
				pull(ctrl) { if (sink === secure && readError) ctrl.error(readError); },
			}, { highWaterMark: 0 }),
			writable: new WritableStream({ write(packet) {
				if (sink === secure && loginFailure) throw loginFailure;
				sink.push(Buffer.from(packet));
			} }),
			close() { closed++; },
		};
	}
	globalThis.__leanSocket = (destination, options) => {
		attempts.push({destination, options});
		let endPlain;
		return { ...socket([greeting], plain), closed: new Promise(resolve => { endPlain = resolve; }), startTls: () => {
			order.push('plain closed resolves');
			endPlain();
			return replies === REFUSED_CERTIFICATE ? refusedTls() : { ...socket(replies, secure), opened: opened() };
		} };
	};
	return { plain, secure, attempts, order, closed: () => closed };
}

live('#3748 refuse downgrade, extra bytes, unsupported plugins, failed TLS and saturation before login', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	for (const [greeting, ssl, cap] of [
		[hello(undefined, 0x82)], [wire([9])], [Buffer.concat([hello(), wire([0])])],
		[hello('unknown')], [hello('mysql_clear_password')], [hello(), true],
		...[1040,1203,1226].map(n => [wire([255,n & 255,n >> 8,...Buffer.from('marker\n::error::')]), false, true]),
	]) {
		const rec = fakeDirect(greeting, [], async () => { throw new Error('marker'); });
		try {
			const res = await guardMysql(directSite, async () => {
				for (let n = 0; n < 2; n++) {
					const reply = await real.mysqlQuery(directSite,{ mysql:'SELECT 1' });
					assert.equal(reply.ok,false);
					assert.doesNotMatch(JSON.stringify(reply),/marker|synthetic/);
				}
				return new Response('unexpected');
			});
			assert.equal(res.status,503);
			assert.equal(res.headers.get('retry-after'),cap ? '5' : null);
			assert.doesNotMatch(await res.text(), /marker|synthetic/);
			assert.equal(rec.attempts.length,1);
			assert.equal(rec.closed(),1);
			assert.deepEqual(rec.secure,[]);
			assert.deepEqual(rec.plain,ssl ? [wire([13,170,8,0,0,0,0,1,45,...Array(23).fill(0)],1)] : []);
		} finally { await real.mysqlEnd(); delete globalThis.__leanSocket; }
	}
});

live('#3748 authenticated socket only, no key exchange or repeated auth switch', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const ok = wire([0,1,0,2,0,0,0],3);
	const change = wire([254,...Buffer.from('mysql_native_password\0abcdefghijklmnopqrst\0')],3);
	for (const [replies, count, allowed] of [
		[[ok,ok],2,true], [[wire([1,4]),ok,ok],3,true], [[wire([1, ...Buffer.from('PUBLIC KEY')])],1,false],
		[[change,change],2,false], [[wire([254,...Buffer.from('unknown\0')])],1,false],
	]) {
		const rec = fakeDirect(hello(),replies);
		try {
			const res = await guardMysql(directSite,async () => {
				const answer = await real.mysqlQuery(directSite,{mysql:'SELECT 1',host:'ignored'});
				assert.equal(answer.ok,allowed);
				return new Response('ok');
			});
			assert.equal(res.status,allowed ? 200 : 503);
			assert.deepEqual(rec.attempts,[{destination:{hostname:directSite.MYSQL_DIRECT_HOST,port:3306},options:{secureTransport:'starttls'}}]);
			assert.equal(rec.plain.length,1);
			assert.equal(rec.secure.length,count);
			assert.equal(rec.secure.some(packet => packet.includes(directSite.MYSQL_DIRECT_PASSWORD)),allowed && count===3);
		} finally { await real.mysqlEnd(); delete globalThis.__leanSocket; }
	}
});

live('#3748 a login cannot be written on an unverified connection, even with an upgrade callback', async () => {
	const rec = fakeDirect(hello());
	const c = new RealLean(globalThis.__leanSocket());
	c.direct = true;
	try {
		await assert.rejects(c.handshake('synthetic-user','synthetic-marker','synthetic-db',async () => {}), /MYSQL_DIRECT_UNVERIFIED/);
		assert.equal(rec.plain.length,1);
		assert.equal(rec.plain[0].length,36);
	} finally { c.destroy(); delete globalThis.__leanSocket; }
});

live('#4687 a refused certificate in the platform order is tls_refused, and the login stays in the TLS stream', async () => {
	const { connectDirect, directProbeCode } = await import('../mysql-transport.mjs');
	const rec = fakeDirect(hello(), REFUSED_CERTIFICATE);
	try {
		await assert.rejects(connectDirect(directSite, RealLean, globalThis.__leanSocket), e => {
			assert.equal(e.reason, 'tls_refused');
			assert.equal(directProbeCode(e), 'db_tls_refused');
			return true;
		});
		assert.deepEqual(rec.order, ['plain closed resolves', 'opened resolves', 'write resolves', 'closed resolves, read is done']);
		assert.equal(rec.plain.length, 1);
		assert.equal(rec.plain[0].length, 36); // the SSLRequest only
		assert.equal(rec.secure.length, 1); // given to the TLS stream before the certificate is proved
	} finally { delete globalThis.__leanSocket; }
});

// #4877: direct gives PHP one generic text for every failure, so the request answer must carry the unknown write.
live('#4877 direct: a sent write with no answer is 500 and unknown; a read and a connect timeout stay 503', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const ok = wire([0,1,0,2,0,0,0],3);
	const env = { ...directSite, DB_QUERY_TIMEOUT_MS: '30' };
	for (const [name, sql, hang, unknown] of [
		['a timed-out write', 'UPDATE t SET a = 1', true, true],
		['a write on a socket that closed', 'UPDATE t SET a = 1', false, true],
		['a timed-out read', 'SELECT 1', true, false],
	]) {
		const rec = fakeDirect(hello(), [ok], undefined, undefined, undefined, hang);
		try {
			const res = await guardMysql(env, async () => {
				assert.equal((await real.mysqlQuery(env, { mysql: sql })).error, 'MYSQL_DIRECT_UNAVAILABLE', name);
				assert.equal((await real.mysqlQuery(env, { mysql: sql })).ok, false, name);
				return new Response('unexpected');
			});
			assert.equal(rec.secure.filter(packet => packet.includes(sql)).length, 1, name + ': sent once');
			assert.equal(res.status, unknown ? 500 : 503, name);
			assert.equal(res.headers.get('x-write-loss'), unknown ? 'unknown' : null, name);
			assert.equal(res.headers.get('cache-control'), 'no-store', name);
			assert.equal(res.headers.get('retry-after'), null, name);
			assert.doesNotMatch(await res.text(), /synthetic|UPDATE/, name);
		} finally { await real.mysqlEnd(); real.mysqlReset(); delete globalThis.__leanSocket; }
	}
	// Nothing was sent: the login never gets an answer.
	const opened = Promise.withResolvers();
	fakeDirect(hello(), [], () => opened.promise);
	try {
		const res = await guardMysql(env, async () => {
			await real.mysqlQuery(env, { mysql: 'UPDATE t SET a = 1' });
			return new Response('unexpected');
		});
		assert.equal(res.status, 503);
		assert.equal(res.headers.get('x-write-loss'), null);
	} finally { opened.resolve({}); await real.mysqlEnd(); real.mysqlReset(); delete globalThis.__leanSocket; }
});

live('#4877 direct: the statement decides what may be saved, and a refused write keeps Retry-After', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const env = { ...directSite, DB_QUERY_TIMEOUT_MS: '30' };
	// [statement, the server's answer to it (none: the query times out), status, x-write-loss, retry-after]
	for (const [sql, replies, status, loss, retry] of [
		['/* plugin */ UPDATE t SET a = 1', [], 500, 'unknown', null],
		['-- plugin\nUPDATE t SET a = 1', [], 500, 'unknown', null],
		['WITH x AS (SELECT 1) DELETE FROM t', [], 500, 'unknown', null],
		['WITH x AS (SELECT 1) SELECT * FROM x', [], 503, null, null],
		['BEGIN', [], 503, null, null],
		['START TRANSACTION', [], 503, null, null],
		['COMMIT', [], 500, 'unknown', null],
		['HANDLER t OPEN', [], 500, 'unknown', null],
		['UPDATE t SET a = 1', [directErr(1226, '42000')], 503, null, '5'],
		['UPDATE t SET a = 1', [directErr(1203, '42000')], 503, null, '5'],
		['UPDATE t SET a = 1', [directErr(2013, 'HY000')], 500, 'unknown', null],
	]) {
		const rec = fakeDirect(hello(), [wire([0,1,0,2,0,0,0],3), ...replies], undefined, undefined, undefined, replies.length === 0);
		try {
			const res = await guardMysql(env, async () => {
				assert.equal((await real.mysqlQuery(env, { mysql: sql })).ok, false, sql);
				return new Response('unexpected');
			});
			assert.equal(rec.secure.filter(packet => packet.includes(sql)).length, 1, sql + ': sent once');
			assert.deepEqual([res.status, res.headers.get('x-write-loss'), res.headers.get('retry-after')], [status, loss, retry], sql);
		} finally { await real.mysqlEnd(); real.mysqlReset(); delete globalThis.__leanSocket; }
	}
});

live('#4877 direct: a statement of 9 MB with no answer is classed, answered and its connection closed', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const { mayHaveSaved } = await import('../mysql-fault.mjs');
	assert.equal(mayHaveSaved({ toString() { throw new RangeError('injected'); } }), true);
	const env = { ...directSite, DB_QUERY_TIMEOUT_MS: '30' };
	const literal = "'" + 'a'.repeat(9_000_000) + "'";
	for (const [sql, status, loss] of [['UPDATE t SET a = ' + literal, 500, 'unknown'], ['SELECT ' + literal, 503, null]]) {
		const rec = fakeDirect(hello(), [wire([0,1,0,2,0,0,0],3)], undefined, undefined, undefined, true);
		try {
			const res = await guardMysql(env, async () => {
				assert.equal((await real.mysqlQuery(env, { mysql: sql })).ok, false);
				assert.equal((await real.mysqlQuery(env, { mysql: 'SELECT 1' })).error, 'MYSQL_DIRECT_UNAVAILABLE');
				return new Response('unexpected');
			});
			assert.deepEqual([res.status, res.headers.get('x-write-loss'), rec.closed()], [status, loss, 1], sql.slice(0, 20));
		} finally { await real.mysqlEnd(); real.mysqlReset(); delete globalThis.__leanSocket; }
	}
});

live('#4877 a BEGIN that would commit an open transaction and gets no answer is unknown', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const env = { ...directSite, DB_QUERY_TIMEOUT_MS: '30' };
	const ok = (seq) => wire([0,0,0,2,0,0,0], seq);
	for (const [open, sql] of [['BEGIN', 'BEGIN'], ['START TRANSACTION', '/* x */ START TRANSACTION'], ['SET autocommit = 0', 'BEGIN']]) {
		fakeDirect(hello(), [wire([0,1,0,2,0,0,0],3), ok(1)], undefined, undefined, undefined, true);
		try {
			const res = await guardMysql(env, async () => {
				assert.equal((await real.mysqlQuery(env, { mysql: open })).ok, true, open);
				assert.equal((await real.mysqlQuery(env, { mysql: sql })).ok, false, sql);
				return new Response('unexpected');
			});
			assert.deepEqual([res.status, res.headers.get('x-write-loss')], [500, 'unknown'], open + '; ' + sql);
		} finally { await real.mysqlEnd(); real.mysqlReset(); delete globalThis.__leanSocket; }
	}
	const hyper = { ...ENV, DB_QUERY_TIMEOUT_MS: '30' };
	let sent = 0;
	lean.connect = async () => okConn({ query: (sql) => (sql === 'BEGIN' && sent++ ? never() : Promise.resolve({ kind: 'ok' })) });
	try {
		bridge.mysqlReset();
		assert.equal((await bridge.mysqlQuery(hyper, { mysql: 'BEGIN' })).ok, true);
		assert.equal((await bridge.mysqlQuery(hyper, { mysql: 'BEGIN' })).commits, true);
	} finally { lean.connect = null; await bridge.mysqlEnd(); bridge.mysqlReset(); }
});

live('#4877 a timed-out write is sent once; a retried read that times out drops its connection', async () => {
	const { isConnectionFault } = await import('../mysql-fault.mjs');
	const env = { ...ENV, DB_QUERY_TIMEOUT_MS: '30' };
	const sent = [];
	let destroyed = 0;
	let lostFirst = false;
	lean.connect = async () => okConn({
		query: (sql) => {
			sent.push(sql);
			if (lostFirst) { lostFirst = false; return Promise.reject(new Error('mysql: socket closed mid-packet')); }
			return never();
		},
		destroy: () => { destroyed++; },
	});
	try {
		bridge.mysqlReset();
		const reply = await bridge.mysqlQuery(env, { mysql: 'UPDATE t SET a = 1' });
		assert.equal(reply.ok, false);
		assert.equal(isConnectionFault(reply.error), true, reply.error);
		assert.deepEqual(sent, ['UPDATE t SET a = 1']);
		assert.equal(destroyed, 1);
		sent.length = 0;
		destroyed = 0;
		lostFirst = true;
		assert.equal((await bridge.mysqlQuery(env, { mysql: 'SELECT 1' })).ok, false);
		assert.deepEqual(sent, ['SELECT 1', 'SELECT 1']);
		assert.equal(destroyed, 2, 'the connection of the retried read is destroyed too');
	} finally { lean.connect = null; await bridge.mysqlEnd(); }
});

live('#3748 late TLS cannot send a login and direct has no auxiliary socket', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const opened = Promise.withResolvers();
	const rec = fakeDirect(hello(), [], () => opened.promise);
	try {
		await assert.rejects(real.mysqlOpenAux(directSite),/MYSQL_AUX_UNAVAILABLE/);
		const { r: response, out } = await captureLog(() => guardMysql(directSite, async () => {
			await real.mysqlOneShot(directSite,'SELECT 1');
			return new Response('unexpected');
		}));
		assert.deepEqual(out, [{ '@event':'mysql-direct-failure', reason:'connect_timeout', errno:0 }]);
		assert.equal(response.status,503);
		assert.equal(rec.closed(),1);
		opened.resolve({});
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(rec.attempts.length,1);
		assert.equal(rec.secure.length,0);
	} finally { delete globalThis.__leanSocket; }
});

live('#3748 mixed bindings refuse each bridge call without a socket', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const env = {...directSite,...ENV};
	const rec = fakeDirect(hello());
	try {
		assert.equal((await real.mysqlOneShot(env,'SELECT 1')).ok,false);
		assert.equal((await real.mysqlQuery(env,{mysql:'SELECT 1'})).ok,false);
		await assert.rejects(real.mysqlOpenAux(env),/MYSQL_AUX_UNAVAILABLE/);
		assert.equal(rec.attempts.length,0);
	} finally { await real.mysqlEnd(); delete globalThis.__leanSocket; }
});

test('#3748 direct transport has no TLS bypass or diagnostic peer bytes', () => {
	const src = readFileSync(new URL('../mysql-transport.mjs',import.meta.url),'utf8');
	assert.doesNotMatch(src,/LAT_PREFLIGHT|expectedServerHostname|rejectUnauthorized|env\.\w*(?:SSL|TLS)|console\.|e\.message/);
	assert.match(src,/secureTransport: 'starttls'/);
});

live('#3748 peer and login markers stay out of errors, responses and logs', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const marker = 'fake-peer-marker\n::error::';
	const bytes = Buffer.from(marker + directSite.MYSQL_DIRECT_USER + directSite.MYSQL_DIRECT_PASSWORD);
	const rec = fakeDirect(hello(),[wire([0,1,0],3),wire([255,16,4,...bytes],1)]);
	const output = [];
	const log = console.log;
	console.log = (...args) => output.push(args);
	try {
		const response = await guardMysql(directSite,async () => {
			const r = await real.mysqlQuery(directSite,{mysql:'SELECT 1'});
			assert.equal(r.errno,1040);
			output.push(r);
			return new Response('unexpected');
		});
		assert.equal(response.status,503);
		assert.equal(response.headers.get('retry-after'),'5');
		output.push(await response.text());
		assert.equal(rec.attempts.length,1);
		for (const value of ['fake-peer-marker',directSite.MYSQL_DIRECT_USER,directSite.MYSQL_DIRECT_PASSWORD]) {
			for (const form of [value,encodeURIComponent(value),Buffer.from(value).toString('base64')]) {
				assert.equal(JSON.stringify(output).includes(form),false);
			}
		}
	} finally {
		console.log = log;
		await real.mysqlEnd();
		delete globalThis.__leanSocket;
	}
});

function directErr(errno, state = '42S02') {
	return wire([255, errno & 255, errno >> 8, ...Buffer.from('#' + state + 'fake-peer-marker\n::error::')], 1);
}
const directOk = wire([0, 1, 0, 2, 0, 0, 0], 1);

live('#4323 DESCRIBE returns a safe errno and the next query uses the same connection', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	for (const transaction of [false, true]) {
		const rec = fakeDirect(hello(), [directOk, ...(transaction ? [directOk] : []), directErr(1146), directOk, directOk]);
		const sql = mysql => real.mysqlQuery(directSite, { mysql });
		try {
			const response = await guardMysql(directSite, async () => {
				if (transaction) assert.equal((await sql('START TRANSACTION')).ok, true);
				assert.deepEqual(await sql('DESCRIBE wp_options'), { ok: false, error: 'MYSQL_STATEMENT_ERROR (errno 1146)', errno: 1146 });
				assert.equal((await sql('SELECT 1')).ok, true);
				if (transaction) assert.equal((await sql('ROLLBACK')).ok, true);
				return new Response('ok');
			});
			assert.equal(response.status, 200);
			assert.equal(rec.attempts.length, 1);
			assert.equal(rec.closed(), 0);
		} finally { await real.mysqlEnd(); delete globalThis.__leanSocket; }
	}
});

live('#4323 a one-shot missing table is recognizable by cron without leaking peer text', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const rec = fakeDirect(hello(), [directOk, directErr(1146)]);
	try {
		const response = await guardMysql(directSite, async () => {
			const answer = await real.mysqlOneShot(directSite, 'SELECT 1 FROM wp_actionscheduler_actions');
			assert.deepEqual(answer, { ok: false, error: 'MYSQL_STATEMENT_ERROR (errno 1146)', errno: 1146 });
			return new Response('ok');
		});
		assert.equal(response.status, 200);
		assert.equal(rec.closed(), 1);
	} finally { delete globalThis.__leanSocket; }
});

live('#4323 login, lost connection, capacity and broken packets still refuse the whole request', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	for (const replies of [[directErr(1146)], [directOk], [directOk, wire([255])], [directOk, directErr(2013)],
		[directOk, directErr(1040)], [directOk, directErr(1203)], [directOk, directErr(1226)], [directOk, directErr(1159, '08S01')]]) {
		const rec = fakeDirect(hello(), replies);
		try {
			const response = await guardMysql(directSite, async () => {
				for (let i = 0; i < 2; i++) {
					const result = await real.mysqlQuery(directSite, { mysql:'SELECT 1' });
					assert.equal(result.error, 'MYSQL_DIRECT_UNAVAILABLE');
				}
				return new Response('unexpected');
			});
			assert.equal(response.status, 503);
			assert.equal(rec.attempts.length, 1);
			assert.equal(rec.closed(), 1);
			assert.ok(!rec.secure.some(packet => packet.equals(wire([1]))));
		} finally { await real.mysqlEnd(); delete globalThis.__leanSocket; }
	}
});

live('#4316 a clean direct run sends COM_QUIT exactly once, before closing', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const rec = fakeDirect(hello(), [directOk, directOk]);
	try {
		assert.equal((await real.mysqlQuery(directSite, { mysql:'SELECT 1' })).ok, true);
		await real.mysqlEnd();
		await real.mysqlEnd();
		assert.deepEqual(rec.secure.slice(2), [wire([1])]);
		assert.equal(rec.closed(), 1);
	} finally { await real.mysqlEnd(); delete globalThis.__leanSocket; }
});

live('#4316 no duplicate quit or late writes, even during a stalled shutdown', async () => {
	const pending = Promise.withResolvers();
	const sent = [];
	let closed = 0;
	const c = new RealLean({
		writable: new WritableStream({ write(packet) { sent.push(Buffer.from(packet)); return pending.promise; } }),
		readable: new ReadableStream(),
		close() { closed++; },
	});
	c.direct = true;
	c.tlsStarted = true;
	const end = c.end();
	await c.end();
	await assert.rejects(c.query('SELECT 1'), /MYSQL_DIRECT_UNVERIFIED/);
	c.destroy();
	pending.resolve();
	await end;
	await assert.rejects(c.query('SELECT 1'), /MYSQL_DIRECT_UNVERIFIED/);
	assert.deepEqual(sent, [wire([1])]);
	assert.equal(closed, 1);
});

live('#4323 a query timeout still destroys the direct connection and refuses the response', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const rec = fakeDirect(hello(), [directOk]);
	const open = globalThis.__leanSocket;
	globalThis.__leanSocket = (...args) => {
		const tcp = open(...args);
		const secure = tcp.startTls();
		secure.readable = new ReadableStream({ start(ctrl) { ctrl.enqueue(directOk); } });
		return { ...tcp, startTls: () => secure };
	};
	const env = { ...directSite, DB_QUERY_TIMEOUT_MS: '20' };
	try {
		for (const oneShot of [false, true]) {
			const { r: response, out } = await captureLog(() => guardMysql(env, async () => {
				const r = oneShot ? await real.mysqlOneShot(env,'SELECT 1') : await real.mysqlQuery(env, {mysql:'SELECT 1'});
				assert.deepEqual(r, {ok:false, error:'MYSQL_DIRECT_UNAVAILABLE', errno:2013});
				return new Response('unexpected');
			}));
			assert.equal(response.status, 503);
			assert.deepEqual(out, [{ '@event':'mysql-direct-failure', reason:'query_timeout', errno:2013 }]);
		}
		assert.equal(rec.closed(), 2);
		assert.equal(rec.attempts.length, 2);
	} finally { await real.mysqlEnd(); delete globalThis.__leanSocket; }
});

live('#4322 direct failures emit one closed event and the probe gets only a C18 code', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql, connectDirect, directProbeCode, directFailure } = await import('../mysql-transport.mjs');
	const marker = 'peer-marker\n::error::synthetic-user';
	const refused = (code) => Object.assign(new Error(marker), { code, reason: marker, ms: marker });
	const greetErr = n => wire([255, n & 255, n >> 8, ...Buffer.from(marker)]);
	const tcp = 'db_tcp_refused_or_timeout';
	for (const [reason, errno, code, install] of [
		['name_not_found', 0, 'db_name_not_found', () => { globalThis.__leanSocket = () => { throw refused('ENOTFOUND'); }; }],
		['name_not_found', 0, 'db_name_not_found', () => {
			globalThis.__leanSocket = () => ({
				readable:new ReadableStream(), writable:new WritableStream(), close() {},
				opened:Promise.reject(refused('ENOTFOUND')),
			});
		}],
		['tcp_refused', 0, tcp, () => { globalThis.__leanSocket = () => { throw refused(marker); }; }],
		['greeting_invalid', 1045, tcp, () => fakeDirect(directErr(1045))], // wrong sequence
		['greeting_refused', 1130, tcp, () => fakeDirect(greetErr(1130))],
		['greeting_refused', 1045, tcp, () => fakeDirect(greetErr(1045))],
		['no_tls_offered', 0, 'db_no_tls_offered', () => fakeDirect(hello(undefined, 0x82))],
		['plugin_refused', 0, tcp, () => fakeDirect(hello(marker))],
		['plugin_refused', 0, 'db_auth_refused', () => fakeDirect(hello(), [wire([254, ...Buffer.from(marker), 0])])],
		// #4687. TLS started and no byte was read through it: the certificate is not proved.
		['tls_refused', 0, 'db_tls_refused', () => fakeDirect(hello(), REFUSED_CERTIFICATE)], // or no login answer
		['tls_refused', 0, 'db_tls_refused', () => fakeDirect(hello(), [], undefined, refused('ENOTFOUND'))], // login write failed
		['tls_refused', 0, 'db_tls_refused', () => fakeDirect(hello(), [], undefined, undefined, refused('ENOTFOUND'))], // read failed
		// Bytes came through TLS, then the connection failed: not a TLS refusal, and not a DNS one.
		['tcp_refused', 0, tcp, () => fakeDirect(hello(), [wire([0, 1, 0, 2, 0, 0, 0], 3).subarray(0, 6)])], // part of a packet
		['tcp_refused', 0, tcp, () => fakeDirect(hello(), [wire([1, 4], 3)])],
		['tcp_refused', 0, tcp, () => fakeDirect(hello(), [wire([1, 3], 3)], undefined, undefined, refused('ENOTFOUND'))],
		['tls_refused', 0, 'db_tls_refused', () => fakeDirect(hello(), [], async () => { throw refused('ENOTFOUND'); })],
		['auth_refused', 1045, 'db_auth_refused', () => fakeDirect(hello(), [directErr(1045)])],
		['query_failed', 2013, tcp, () => fakeDirect(hello(), [directOk, directErr(2013)])],
	]) {
		const output = [];
		const saved = console.log;
		console.log = (...args) => output.push(args);
		try {
			const rec = install();
			const response = await guardMysql(directSite, async () => {
				const reply = await real.mysqlQuery(directSite, { mysql:'SELECT 1' });
				assert.deepEqual(reply, { ok:false, error:'MYSQL_DIRECT_UNAVAILABLE', errno });
				await real.mysqlOneShot(directSite,'SELECT 2'); // the same failed request
				return new Response('unexpected');
			});
			assert.equal(response.status, 503);
			assert.equal(await response.text(), 'Database unavailable');
			assert.deepEqual(output, [[JSON.stringify({ '@event':'mysql-direct-failure', reason, errno })]]);
			if (['greeting_refused', 'plugin_refused', 'auth_refused'].includes(reason)) {
				assert.equal(rec.secure.length, code === 'db_auth_refused' ? 1 : 0);
			}
			if (reason !== 'query_failed') {
				await assert.rejects(connectDirect(directSite, RealLean, globalThis.__leanSocket), e => {
					assert.equal(e.message, 'MYSQL_DIRECT_UNAVAILABLE');
					assert.equal(e.reason, reason);
					assert.equal(directProbeCode(e), code);
					return true;
				});
			}
			assert.equal(output.length, 1);
		} finally {
			console.log = saved;
			await real.mysqlEnd();
			delete globalThis.__leanSocket;
		}
	}
	for (const reason of ['greeting_refused', 'no_tls_offered', 'tls_refused', 'name_not_found']) {
		assert.equal(directProbeCode({ reason, errno:1045 }), tcp);
	}
	for (const reason of ['plugin_refused', 'auth_refused']) {
		assert.equal(directProbeCode(directFailure({ errno:1045 }, reason)), tcp);
	}
});

live('#4322 configuration and closed reason set use the generic probe code', async () => {
	const { connectDirect, directFailure, directProbeCode } = await import('../mysql-transport.mjs');
	const unavailable = 'db_tcp_refused_or_timeout';
	let opened = false;
	await assert.rejects(connectDirect({ ...directSite, MYSQL_DIRECT_HOST:'' }, RealLean, () => { opened = true; }), e => {
		assert.equal(e.reason, 'config_invalid');
		assert.equal(directProbeCode(e), unavailable);
		return true;
	});
	assert.equal(opened, false);
	const unknown = directFailure(null, 'peer-marker\n::error::');
	assert.equal(unknown.reason, 'tcp_refused');
	assert.equal(directProbeCode(unknown), unavailable);
});

// #1359: the lock ended a run while its COMMIT was in flight. The result of that COMMIT is unknown: it is not sent again and
// not reported as done, its connection is destroyed, and the next run's connection and transaction state are not touched.
live('#1359: a run ended during COMMIT: sent once, not retried, and only its own connection is destroyed', async () => {
	const sent = [];
	const destroyed = [];
	let failCommit;
	let n = 0;
	lean.connect = async () => {
		const id = ++n;
		return okConn({
			query: (sql) => {
				sent.push(id + ':' + sql);
				if (sql === 'COMMIT') return new Promise((ok, no) => { failCommit = () => no(new Error('mysql: socket closed mid-packet')); });
				return Promise.resolve({ kind: 'ok', affectedRows: 1, insertId: 0 });
			},
			destroy: () => { destroyed.push(id); },
		});
	};
	bridge.mysqlReset();
	await bridge.mysqlQuery(ENV, { mysql: 'START TRANSACTION' });
	const commit = bridge.mysqlQuery(ENV, { mysql: 'COMMIT' });
	await new Promise((r) => setTimeout(r, 10));
	bridge.mysqlAbandon();
	assert.deepEqual(destroyed, [1]);
	bridge.mysqlReset(); // the next run
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 2' })).ok, true);
	failCommit();
	assert.equal((await commit).ok, false, 'never reported as done');
	assert.equal((await bridge.mysqlQuery(ENV, { mysql: 'SELECT 3' })).ok, true);
	assert.deepEqual(sent, ['1:START TRANSACTION', '1:COMMIT', '2:SELECT 2', '2:SELECT 3']);
	assert.deepEqual(destroyed, [1]);
	await bridge.mysqlEnd();
});

live('#1359: a statement of a run ended while its connect was pending is never sent', async () => {
	const sent = [];
	let land;
	lean.connect = () => new Promise((r) => { land = () => r(okConn({ query: async (sql) => { sent.push(sql); return { kind: 'ok' }; } })); });
	bridge.mysqlReset();
	const late = bridge.mysqlQuery(ENV, { mysql: 'UPDATE t SET a = 1' });
	await new Promise((r) => setTimeout(r, 10));
	bridge.mysqlAbandon();
	land();
	assert.equal((await late).ok, false);
	assert.deepEqual(sent, []);
});

// #4899: the state is read from text the server has not checked here, so no text may hold the isolate.
test('#4899 a statement built to make the parser backtrack is read in bounded time', async () => {
	const { txnAfter } = await import('../mysql-fault.mjs');
	const inputs = {
		'repeated definers': 'DROP ' + 'DEFINER=current_user '.repeat(28) + '!',
		'definers joined by comments': 'DROP ' + 'definer=x/**/'.repeat(40) + '!',
		'an unterminated string of escaped quotes': "SET a='" + "\\'".repeat(100000),
		'an unterminated double quoted string': 'SET a="' + '\\"'.repeat(100000),
		'unterminated comments': 'SET a=1 ' + '/*'.repeat(100000),
		'deep parentheses': 'SET a=' + '('.repeat(100000) + ')'.repeat(100000),
	};
	for (const [name, sql] of Object.entries(inputs)) {
		const at = performance.now();
		assert.equal(txnAfter(sql, { open: true, manual: false }).open, true, name);
		const took = performance.now() - at;
		assert.ok(took < 1000, `${name}: ${Math.round(took)} ms`);
	}
});

// MySQL 8.4 refuses the unquoted form, so it cannot be a case in the shared file.
test('#4899 the definer forms still read as a form that commits', async () => {
	const { txnAfter } = await import('../mysql-fault.mjs');
	for (const definer of ['current_user', 'CURRENT_USER()', 'current_user ( )', 'current_user@localhost', 'current_users@h', "'a'@'%'"]) {
		assert.equal(txnAfter(`CREATE DEFINER=${definer} VIEW v AS SELECT 1`, { open: true, manual: false }).open, false, definer);
	}
});

// #4879: a statement that was sent and got no MySQL answer is of unknown result, whatever the text of the socket error.
// The real client on a fake socket, the real bridge, and the request's own answer (php-message.mjs, php-request.mjs).
const packet = (payload, seq) => {
	const p = Buffer.from(payload);
	return Buffer.concat([Buffer.from([p.length & 0xff, (p.length >> 8) & 0xff, 0, seq]), p]);
};
const GREETING = packet(Buffer.concat([
	Buffer.from('\x0a8.0.0\x00'), Buffer.from([1, 0, 0, 0]), Buffer.from('abcdefgh\x00'),
	Buffer.from([0x09, 0x82, 45, 2, 0, 8, 0, 21]), Buffer.alloc(10),
	Buffer.from('123456789012\x00mysql_native_password\x00'),
]), 0);
const OKAY = [0, 1, 0, 2, 0, 0, 0];
const serverError = (errno, text) => packet([0xff, errno & 0xff, errno >> 8, ...Buffer.from('#23000' + text)], 1);
// One step per statement, in send order over all connections: {ok}, {err: errno}, {lost: text} (the read after the send
// fails; {errno} puts an errno on that socket exception), {cut: text} (a result set breaks after its first packet),
// {write: text} (writer.write() rejects) or {big} (the header of a packet of 16 MiB or more).
function fakeMysql(steps, connectError) {
	const seen = { connects: 0, sent: [] };
	globalThis.__leanSocket = () => {
		seen.connects++;
		const refused = typeof connectError === 'function' ? connectError(seen.connects) : connectError;
		if (refused) throw new Error(refused);
		let out;
		let login = true;
		return {
			readable: new ReadableStream({ start(c) { out = c; c.enqueue(GREETING); } }),
			writable: new WritableStream({ write(sent) {
				if (login) { login = false; out.enqueue(packet(OKAY, 2)); return; }
				if (sent[4] !== 0x03) return; // COM_QUIT
				seen.sent.push(Buffer.from(sent.subarray(5)).toString());
				const step = steps.shift() ?? { ok: true };
				if (step.ok) out.enqueue(packet(OKAY, 1));
				else if (step.err) out.enqueue(serverError(step.err, step.text || "Duplicate entry 'x'"));
				else if (step.lost) out.error(Object.assign(new Error(step.lost), step.errno ? { errno: step.errno } : {}));
				else if (step.big) out.enqueue(Buffer.from([0xff, 0xff, 0xff, 1]));
				else if (step.cut) { out.enqueue(packet([1], 1)); setTimeout(() => out.error(new Error(step.cut)), 1); }
				else if (step.write) throw new Error(step.write);
			} }),
			close: () => {},
		};
	};
	return seen;
}

// One POST in which PHP runs `statements` one after another and then answers 200, whatever each of them returned.
// A statement is SQL text for MySQL, or the whole message PHP sends ({mysql, ours}, or {sql} for the object's SQLite).
async function requestOf(t, statements, bridgePath = '../mysql-lean-bridge.js', sqlDb, { method = 'POST', undoLog, sqlStorage } = {}) {
	const real = await import(bridgePath);
	const { handleInner } = await import('../index/php-request.mjs');
	const { routePhpMessage } = await import('../index/php-message.mjs');
	const { createLfs } = await import('../index/lazy-fs.mjs');
	const { __private__dont__use } = await import('@php-wasm/universal');
	const { createDbClock } = await import('../db-clock.mjs');
	const origin = 'https://shop.example';
	const logs = [];
	t.mock.method(console, 'log', (line) => logs.push(String(line)));
	const stats = { calls: 0, ms: 0, failures: [], log: [], dbTables: {}, ocGroups: {}, inflates: 0, inflateBytes: 0, reinflates: 0, r2: {}, rowsRead: 0, rowsWritten: 0, txnOps: 0, undoRows: 0 };
	const env = { ...ENV };
	const dbState = sqlDb ? { sqlDb, ...(undoLog ? { undoLog, sqlStorage } : {}) } : {};
	let seq = 0;
	const state = {
		dbState, stats, fault: {}, rt: {}, runEpoch: 0, runtimeDrops: 0, ENV: env,
		dbHandler: { query: real.mysqlQuery, end: real.mysqlEnd, reset: real.mysqlReset, abandon: real.mysqlAbandon, settle: real.mysqlSettle },
		oc: { objectCache: new Map(), objectCacheBytes: 0 },
		httpContext: { stats, dbState, env, oc: {}, isolateId: 'i', runCallId: 'c', ovHeld: 0 },
		dbClockOff: createDbClock(),
		versionsGuard: { absent: () => false, run: async (sql, prefix, query) => ({ reply: await query() }) },
		sqlMeter: { reset() {} }, packs: { storage: null, segFiles: new Map() }, lfs: createLfs(() => env), purge: {},
		mailState: { pendingEmails: [] },
		phpLock: { progress() {}, configure() {} },
		r2State: { dbState, stats, env, reserveTableReady: true, uploadRun: null },
		noteFailure: (f) => { f.seq = ++seq; stats.failures.push(f); },
		siteOrigin: () => origin, trimStats() {}, dropRuntime() {}, dropRuntimeIdle() {},
		reuseActive: () => false, ledgerLog() {}, ledgerSnapshot: () => ({}), opcacheMark() {}, opcacheStats: () => null, heapSnap: () => null,
		memIdOf: async () => ({}), callTag: () => ({}), deleteFrameR2: async () => true,
	};
	const replies = [];
	const handler = {
		request: async () => {
			for (const m of statements) replies.push(JSON.parse(await routePhpMessage(state, JSON.stringify(typeof m === 'string' ? { mysql: m } : m), 0)));
			return { httpStatusCode: 200, exitCode: 0, headers: {}, bytes: new TextEncoder().encode('done') };
		},
	};
	state.rt = { bootOrigin: origin, bootPromise: Promise.resolve({ php: { [__private__dont__use]: { HEAPU8: { length: 0 } } }, handler, bootMs: 0 }) };
	real.mysqlReset();
	const req = new Request(origin + '/wp-admin/post.php', { method });
	const res = await handleInner(state, req, env, new URL(req.url), false, 1e6, { inObject: true, waitUntil() {} });
	const body = await res.text();
	await real.mysqlEnd();
	delete globalThis.__leanSocket;
	return { status: res.status, loss: res.headers.get('x-write-loss'), retry: res.headers.get('retry-after'), body, replies, logs };
}

const UNLISTED = ['internal error; reference = abc', 'ETIMEDOUT'];
const W = "UPDATE wp_options SET option_value = 'x' WHERE option_id = 1";
const R = 'SELECT option_value FROM wp_options WHERE option_id = 1';
const LOST = { ok: false, error: 'mysql: connection lost after the statement was sent', errno: 2013 };
// [name, statements, steps for an error text, x-write-loss, statements that reach the server]
const SENT_CASES = [
	['a plain write', [W], (e) => [{ lost: e }], 'unknown', 1],
	['a write whose write() rejects (part of it may have gone)', [W], (e) => [{ write: e }], 'unknown', 1],
	['a write in a transaction', ['BEGIN', W, W], (e) => [{ ok: true }, { lost: e }], 'unknown', 2],
	['the COMMIT itself', ['BEGIN', W, 'COMMIT'], (e) => [{ ok: true }, { ok: true }, { lost: e }], 'unknown', 3],
	['a write after an acknowledged write', [W, W], (e) => [{ ok: true }, { lost: e }], 'unknown', 2],
	['a read alone', [R], (e) => [{ lost: e }], 'none', 1],
	['a result set cut in the middle', [R], (e) => [{ cut: e }], 'none', 1],
	['a result set cut after an acknowledged write', [W, R], (e) => [{ ok: true }, { cut: e }], 'unknown', 2],
	['a lost write, then a lost read', [W, R], (e) => [{ lost: e }, { lost: e }], 'unknown', 2],
];
for (const text of UNLISTED) {
	for (const [name, statements, steps, loss, sends] of SENT_CASES) {
		live(`#4879 ${name}, "${text}": x-write-loss ${loss}, sent once`, async (t) => {
			const seen = fakeMysql(steps(text));
			const r = await requestOf(t, statements);
			assert.equal(r.loss, loss);
			assert.equal(r.status, loss === 'unknown' ? 500 : 503);
			assert.equal(seen.sent.length, sends, JSON.stringify(seen.sent));
			assert.ok(!r.body.includes(text), r.body);
			assert.deepEqual(r.replies.find((x) => !x.ok), LOST);
		});
	}
}

live('#4879 after an unlisted error the dead connection is dropped: the next statement uses a new one', async (t) => {
	const seen = fakeMysql([{ lost: 'ETIMEDOUT' }]);
	const r = await requestOf(t, [W, R]);
	assert.deepEqual([r.replies[1].ok, seen.connects, seen.sent.length], [true, 2, 2]);
});
live('#4879 an unlisted error does not add a retry of a read', async (t) => {
	const seen = fakeMysql([{ lost: 'ETIMEDOUT' }]);
	await requestOf(t, [R]);
	assert.equal(seen.sent.length, 1);
});
live('#4879 a listed error keeps its one retry of a read', async (t) => {
	const seen = fakeMysql([{ lost: 'Network connection lost.' }]);
	const r = await requestOf(t, [R]);
	assert.deepEqual([r.status, r.loss, seen.sent.length, seen.connects], [200, null, 2, 2]);
});
live('#4879 an ERR packet with an errno is a statement error: PHP gets the server text, and the connection stays', async (t) => {
	const seen = fakeMysql([{ err: 1062 }]);
	const r = await requestOf(t, [W, R]);
	assert.deepEqual([r.status, r.loss, r.replies[0].errno, r.replies[0].error, seen.connects], [200, null, 1062, "Duplicate entry 'x'", 1]);
});
live('#4879 a failure before the statement went out is not an unknown write', async (t) => {
	for (const text of UNLISTED) {
		const seen = fakeMysql([], text);
		const r = await requestOf(t, [W]);
		assert.deepEqual([r.status, r.loss], [503, 'none'], text);
		assert.equal(seen.sent.length, 0);
	}
});
// #5064: no connection is known by the bridge's flag, so a text that no list knows does not answer PHP's 200.
live('#5064 a failed connect with an unlisted text answers 503', async (t) => {
	for (const text of UNLISTED) {
		const seen = fakeMysql([], text);
		const r = await requestOf(t, [R, W]);
		assert.deepEqual([r.status, r.loss, r.retry, seen.sent.length], [503, 'none', null, 0], text);
		assert.equal(r.replies[1].error, text);
	}
});
live('#5064 the reconnect of a lost read fails and a later write is saved: 500 unknown', async (t) => {
	// Connects 2 and 3 are the two tries of the retry. The write connects again.
	const seen = fakeMysql([{ lost: 'Network connection lost.' }], (n) => (n === 2 || n === 3 ? 'ETIMEDOUT' : undefined));
	const r = await requestOf(t, [R, W]);
	assert.deepEqual([r.status, r.loss, r.replies.map((x) => x.ok)], [500, 'unknown', [false, true]]);
	assert.deepEqual(seen.sent, [R, W]);
});

// The mysql2 bridge (A_CLIENT=mysql2). mysql2 is faked: it does not say how much of a statement went out, so every
// statement it was handed counts as sent.
for (const text of UNLISTED) {
	for (const [name, statements, lost, loss] of [['a write', [W], 1, 'unknown'], ['the COMMIT', ['BEGIN', W, 'COMMIT'], 3, 'unknown'], ['a read', [R], 1, 'none']]) {
		live(`#4879 mysql2: ${name}, "${text}": x-write-loss ${loss}, sent once`, async (t) => {
			const sent = [];
			globalThis.__mysql2 = () => ({
				query: async ({ sql }) => {
					sent.push(sql);
					if (sent.length === lost) throw Object.assign(new Error(text), { errno: -110 });
					return [{ affectedRows: 1, insertId: 0 }, undefined];
				},
				end: async () => {}, destroy: () => {},
			});
			const r = await requestOf(t, statements, '../mysql-bridge.js?fake');
			assert.deepEqual([r.loss, r.status, sent.length], [loss, loss === 'unknown' ? 500 : 503, lost]);
			assert.ok(!r.body.includes(text), r.body);
			assert.deepEqual(r.replies.find((x) => !x.ok), LOST);
		});
	}
}
live('#4879 mysql2: a server error keeps its text and errno; a failed connect is not a sent statement', async (t) => {
	globalThis.__mysql2 = () => ({ query: async () => { throw Object.assign(new Error('Duplicate entry'), { errno: 1062, sqlMessage: 'Duplicate entry' }); }, end: async () => {}, destroy: () => {} });
	const refused = await requestOf(t, [W], '../mysql-bridge.js?fake');
	assert.deepEqual([refused.status, refused.loss, refused.replies[0].errno, refused.replies[0].error], [200, null, 1062, 'Duplicate entry']);
	globalThis.__mysql2 = () => { throw new Error('ETIMEDOUT'); };
	const r = await requestOf(t, [W], '../mysql-bridge.js?fake');
	assert.deepEqual([r.status, r.loss, r.replies[0].error], [503, 'none', 'ETIMEDOUT']);
});

// The review of #4879. An acknowledged statement that can have saved something counts, whatever its first word, and it
// is read from the whole statement: the failure answer then says "unknown", never "nothing was saved".
const LONG = '/* ' + 'x'.repeat(600) + ' */ ';
const SAVES = [
	'CREATE TABLE wp_x (a int)', 'ALTER TABLE wp_x ADD b int', 'TRUNCATE TABLE wp_x', 'DROP TABLE wp_x', 'CALL wp_p()',
	'/* c */ ' + W, '-- c\n' + W, 'WITH c AS (SELECT 1) UPDATE wp_options SET option_value = 2', LONG + W,
	"WITH c AS (SELECT '" + 'y'.repeat(600) + "') DELETE FROM wp_options", '/*!40000 ALTER TABLE wp_x DISABLE KEYS */',
	'SET GLOBAL max_connections = 10',
	// A quoted name right after a word, an executable comment that is not in front, INTO OUTFILE after WITH or VALUES.
	'WITH c AS (SELECT 1) UPDATE`t` SET a = 1', 'SELECT 1 /*!, f() */', 'SET @a = 1 /*M! , GLOBAL x = 1 */',
	"WITH c AS (SELECT 1) SELECT * INTO OUTFILE '/tmp/f' FROM c", "VALUES ROW(1) INTO/**/OUTFILE '/tmp/f'",
];
const SAVES_NOTHING = [
	R, '/* c */ ' + R, 'SHOW TABLES', 'BEGIN', 'START TRANSACTION', 'SAVEPOINT s1', 'SET SESSION sql_mode = \'\'',
	'SET NAMES utf8mb4', 'SET autocommit = 0', 'SET foreign_key_checks = 0', 'COMMIT', 'ROLLBACK',
	'WITH c AS (SELECT 1) SELECT * FROM c FOR UPDATE',
	"WITH c AS (SELECT INSERT('ab', 1, 1, 'b'), REPLACE ('a', 'a', 'b')) SELECT * FROM c", 'SET CHARSET utf8mb4',
	"SET NAMES'utf8mb4'", "SET @'r'=0", "SELECT 'into outfile'", "SELECT '/*! UPDATE */'", 'SET `autocommit` = 0',
	"SET @@SESSION.`sql_mode` = ''",
];
for (const [list, loss, status] of [[SAVES, 'unknown', 500], [SAVES_NOTHING, 'none', 503]]) {
	for (const sql of list) {
		live(`#4879 an acknowledged ${JSON.stringify(sql.slice(0, 60))} (${sql.length}), then a lost read: x-write-loss ${loss}`, async (t) => {
			fakeMysql([{ ok: true }, { lost: 'ETIMEDOUT' }]);
			const r = await requestOf(t, [sql, R]);
			assert.deepEqual([r.status, r.loss], [status, loss]);
		});
	}
}
live('#4879 a refused COMMIT after an acknowledged CALL does not say that nothing was saved', async (t) => {
	fakeMysql([{ ok: true }, { ok: true }, { err: 1213 }]);
	const r = await requestOf(t, [{ mysql: 'START TRANSACTION', ours: true }, 'CALL wp_p()']);
	assert.deepEqual([r.status, r.loss], [500, 'unknown']);
});
// The object's SQLite (b-dosql, paid-dosql) goes through the same four answers.
const fakeSqlDb = (fails) => ({
	exec(sql) {
		if (fails.test(sql)) throw new Error('Network connection lost.');
		return { rowsRead: 0, rowsWritten: 0, columnNames: [], toArray: () => [], one: () => ({ n: 0, c: 0 }), raw: () => [[0]][Symbol.iterator]() };
	},
});
for (const [sql, loss, status] of [['CREATE TABLE wp_x (a)', 'unknown', 500], ['/* c */ UPDATE wp_options SET option_value = 2', 'unknown', 500], ['PRAGMA table_info(wp_x)', 'none', 503], ['SELECT 1', 'none', 503]]) {
	live(`#4879 the object's SQLite, no frame: an acknowledged "${sql}", then a failed read: x-write-loss ${loss}`, async (t) => {
		const r = await requestOf(t, [{ sql }, { sql: 'SELECT * FROM wp_lost' }], '../mysql-lean-bridge.js', fakeSqlDb(/wp_lost/));
		assert.deepEqual([r.status, r.loss], [status, loss], r.logs.join('\n'));
	});
}

// An ERR packet with a lost-session code is no answer, on Hyperdrive as on the direct path.
for (const errno of [1053, 2013, 4031]) {
	for (const [name, statements, loss, status] of [['a write', [W], 'unknown', 500], ['a read', [R], 'none', 503]]) {
		live(`#4879 ERR ${errno} on ${name} is no answer: x-write-loss ${loss}, sent once`, async (t) => {
			const seen = fakeMysql([{ err: errno }]);
			const r = await requestOf(t, statements);
			assert.deepEqual([r.status, r.loss, seen.sent.length, r.replies[0].errno], [status, loss, 1, 2013]);
		});
	}
}
// An errno on a socket exception is not a server answer.
live('#4879 a socket exception with an errno above 0 on a write: x-write-loss unknown', async (t) => {
	const seen = fakeMysql([{ lost: 'write EPROTO', errno: 71 }]);
	const r = await requestOf(t, [W]);
	assert.deepEqual([r.status, r.loss, seen.sent.length, r.replies[0]], [500, 'unknown', 1, LOST]);
});
live('#4879 mysql2: an exception with an errno above 0 and no ERR packet on a write: x-write-loss unknown', async (t) => {
	globalThis.__mysql2 = () => ({ query: async () => { throw Object.assign(new Error('write EPROTO'), { errno: 71 }); }, end: async () => {}, destroy: () => {} });
	const r = await requestOf(t, [W], '../mysql-bridge.js?fake');
	assert.deepEqual([r.status, r.loss, r.replies[0]], [500, 'unknown', LOST]);
});

// mysql2: the server answered a CALL, then the bridge could not map the result. That is not a lost connection.
const CALL_REPLY = [[[[Buffer.from('1')], { affectedRows: 0 }]], [[{ name: 'a', characterSet: 45 }], undefined]];
live('#4879 mysql2: an error after the server answered a CALL is not a lost connection', async (t) => {
	globalThis.__mysql2 = () => ({ query: async () => [[CALL_REPLY[0][0][0], { affectedRows: 0 }], CALL_REPLY[1]], end: async () => {}, destroy: () => {} });
	const r = await requestOf(t, ['CALL wp_p()'], '../mysql-bridge.js?fake');
	assert.deepEqual([r.status, r.loss, r.replies[0].ok], [200, null, false]);
	assert.doesNotMatch(r.replies[0].error, /connection lost/);
});
live('#4879 mysql2: a CALL that the server answered counts as saved when a later read is lost', async (t) => {
	globalThis.__mysql2 = () => ({
		query: async ({ sql }) => {
			if (sql === R) throw new Error('ETIMEDOUT');
			return [[CALL_REPLY[0][0][0], { affectedRows: 0 }], CALL_REPLY[1]];
		},
		end: async () => {}, destroy: () => {},
	});
	const r = await requestOf(t, ['CALL wp_p()', R], '../mysql-bridge.js?fake');
	assert.deepEqual([r.status, r.loss], [500, 'unknown']);
});
live('#4879 mysql2: a statement refused because the connection is closed was never sent', async (t) => {
	const closed = "Can't add new command when connection is in closed state";
	globalThis.__mysql2 = () => ({ query: async () => { throw Object.assign(new Error(closed), { fatal: true }); }, end: async () => {}, destroy: () => {} });
	const r = await requestOf(t, [W], '../mysql-bridge.js?fake');
	assert.deepEqual([r.status, r.loss, r.replies[0].error], [503, 'none', closed]);
});
live('#5127 mysql2: a closed connection after a saved write of the same request: 500 unknown', async (t) => {
	let calls = 0;
	globalThis.__mysql2 = () => ({
		query: async () => {
			if (calls++) throw Object.assign(new Error("Can't add new command when connection is in closed state"), { fatal: true });
			return [{ affectedRows: 1, insertId: 0 }, undefined];
		},
		end: async () => {}, destroy: () => {},
	});
	const r = await requestOf(t, [W, W], '../mysql-bridge.js?fake');
	assert.deepEqual([r.status, r.loss, r.replies.map((x) => x.ok)], [500, 'unknown', [true, false]]);
});

// A row of 16 MiB or more: the client cannot read it, and the read fails each time.
const TOO_BIG = 'mysql-lean: packets >= 16 MiB (0xffffff continuation) are not supported';
live('#4879 a read with a row of 16 MiB or more keeps its text, gives no "try again", and drops the connection', async (t) => {
	const seen = fakeMysql([{ big: true }]);
	const r = await requestOf(t, [R, R]);
	assert.deepEqual([r.status, r.loss, r.replies[0].error, r.replies[1].ok, seen.sent.length, seen.connects], [200, null, TOO_BIG, true, 2, 2]);
});
live('#4879 a CALL with a row of 16 MiB or more stays unknown', async (t) => {
	fakeMysql([{ big: true }]);
	const r = await requestOf(t, ['CALL wp_p()']);
	assert.deepEqual([r.status, r.loss, r.replies[0]], [500, 'unknown', LOST]);
});
live('#4879 a read with a row of 16 MiB or more in a transaction fails the request', async (t) => {
	const seen = fakeMysql([{ ok: true }, { big: true }]);
	const r = await requestOf(t, ['BEGIN', R]);
	assert.deepEqual([r.status, r.loss, seen.sent.length], [503, 'none', 2]);
});

live('#4879 the log of a retried read has the text of the second failure', async (t) => {
	fakeMysql([{ lost: 'Network connection lost.' }, { lost: 'second text ETIMEDOUT' }]);
	const r = await requestOf(t, [R]);
	const line = r.logs.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).find((o) => o.action === 'retried');
	assert.deepEqual([line.error, line.retryError], ['Network connection lost.', 'second text ETIMEDOUT']);
});

// The second review of PR 5062.

// The SQLite driver sets its connection pragmas in each request. They save nothing.
const CONNECT_SQL = ['PRAGMA foreign_keys = ON', 'PRAGMA defer_foreign_keys=1', 'PRAGMA main.cache_size = -2000', 'PRAGMA synchronous(NORMAL)', 'PRAGMA temp_store = MEMORY;'];
const SETS_SOMETHING = ['PRAGMA user_version = 3', 'PRAGMA application_id(7)', 'PRAGMA foreign_keys = ON; DELETE FROM wp_x'];
function framedSql(frames) {
	const d = new DatabaseSync(':memory:');
	const sqlDb = {
		exec(sql) {
			if (/wp_lost/.test(sql)) throw new Error('Network connection lost.');
			const st = d.prepare(sql);
			const columnNames = st.columns().map((c) => c.name);
			let rows = [], written = 0;
			if (columnNames.length) { st.setReturnArrays(true); rows = st.all(); } else written = st.run().changes;
			return { rowsRead: rows.length, rowsWritten: written, columnNames, raw: () => rows[Symbol.iterator](), toArray: () => rows.map((r) => Object.fromEntries(columnNames.map((c, i) => [c, r[i]]))), one: () => Object.fromEntries(columnNames.map((c, i) => [c, rows[0][i]])) };
		},
	};
	const sqlStorage = { transactionSync: (fn) => { d.exec('SAVEPOINT ts'); try { const r = fn(); d.exec('RELEASE ts'); return r; } catch (e) { d.exec('ROLLBACK TO ts'); d.exec('RELEASE ts'); throw e; } } };
	const undoLog = frames ? createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, objectCacheDrop() {}, dropOptionsCache() {}, log() {}, frames: () => true }) : undefined;
	return { sqlDb, extra: { method: 'GET', undoLog, sqlStorage } };
}
for (const frames of [false, true]) {
	const where = `the object's SQLite, ${frames ? 'with' : 'no'} frame`;
	live(`#4879 ${where}: the connection pragmas, then a failed read on a GET: 503, x-write-loss none, Retry-After 5`, async (t) => {
		const f = framedSql(frames);
		const r = await requestOf(t, [...CONNECT_SQL.map((sql) => ({ sql })), { sql: 'SELECT * FROM wp_lost' }], '../mysql-lean-bridge.js', f.sqlDb, f.extra);
		assert.deepEqual([r.status, r.loss, r.retry], [503, 'none', '5'], r.logs.join('\n'));
	});
}
for (const sql of SETS_SOMETHING) {
	live(`#4879 the object's SQLite, no frame: "${sql}", then a failed read: x-write-loss unknown`, async (t) => {
		const r = await requestOf(t, [{ sql }, { sql: 'SELECT * FROM wp_lost' }], '../mysql-lean-bridge.js', fakeSqlDb(/wp_lost/), { method: 'GET' });
		assert.deepEqual([r.status, r.loss, r.retry], [500, 'unknown', null], r.logs.join('\n'));
	});
}

// An acknowledged statement behind a first word that saves nothing.
const HIDDEN = [
	'SET STATEMENT max_statement_time=60 FOR DELETE FROM wp_x', 'BEGIN NOT ATOMIC DELETE FROM wp_x; END', '/*!999999 SELECT 1 */ DELETE FROM wp_x',
	'/*M!999999 SHOW TABLES */ DELETE FROM wp_x', '/* c */ /*!40000 DELETE FROM wp_x */', '/*!999999 SELECT 1 */ /*!999999 SELECT 2 */ DELETE FROM wp_x',
	'BEGIN /*!100000 NOT ATOMIC DELETE FROM wp_x; END */', 'START REPLICA', 'SET ROLE r', 'SET DEFAULT ROLE r FOR u', 'SET @@GLOBAL.max_connections = 10', 'SET SESSION a = 1, GLOBAL b = 2',
];
const PLAIN = [
	'BEGIN WORK', 'begin;', 'START TRANSACTION READ ONLY', 'START TRANSACTION WITH CONSISTENT SNAPSHOT', 'SET @a = 1', 'SET @@session.sql_mode = \'\'', 'SET @@autocommit = 1',
	'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED', 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'SET CHARACTER SET utf8mb4', 'SET sql_big_selects = 1', '/*!40101 SET NAMES utf8mb4 */;', '/*!999999 SELECT 1 */ SELECT 2',
];
for (const [list, loss, status, retry] of [[HIDDEN, 'unknown', 500, null], [PLAIN, 'none', 503, '5']]) {
	for (const sql of list) {
		live(`#4879 an acknowledged ${JSON.stringify(sql)}, then a lost read on a GET: x-write-loss ${loss}`, async (t) => {
			fakeMysql([{ ok: true }, { lost: 'ETIMEDOUT' }]);
			const r = await requestOf(t, [sql, R], undefined, undefined, { method: 'GET' });
			assert.deepEqual([r.status, r.loss, r.retry], [status, loss, retry]);
		});
	}
}

// A CALL or an unknown statement that the server answered with an error can have saved a part.
for (const sql of ['CALL wp_p()', '/*!40000 CALL wp_p() */', 'BEGIN NOT ATOMIC DELETE FROM wp_x; END', 'SET STATEMENT max_statement_time=1 FOR CALL wp_p()', 'DO wp_f()', 'EXECUTE s']) {
	live(`#4879 a failed ${JSON.stringify(sql)} (1062), then a lost read on a GET: x-write-loss unknown`, async (t) => {
		fakeMysql([{ err: 1062 }, { lost: 'ETIMEDOUT' }]);
		const r = await requestOf(t, [sql, R], undefined, undefined, { method: 'GET' });
		assert.deepEqual([r.status, r.loss, r.retry], [500, 'unknown', null]);
	});
}
for (const sql of [W, 'INSERT INTO t VALUES (1), (1)', 'DELETE FROM wp_x', 'SELECT 1', 'SET SESSION x = 1']) {
	live(`#4879 a failed ${JSON.stringify(sql)} (1062), then a lost read on a GET: x-write-loss none`, async (t) => {
		fakeMysql([{ err: 1062 }, { lost: 'ETIMEDOUT' }]);
		const r = await requestOf(t, [sql, R], undefined, undefined, { method: 'GET' });
		assert.deepEqual([r.status, r.loss, r.retry], [503, 'none', '5']);
	});
}
live('#4879 a CALL that fails with 1205 alone, on a GET: 500, x-write-loss unknown, no Retry-After', async (t) => {
	fakeMysql([{ err: 1205, text: 'Lock wait timeout exceeded; try restarting transaction' }]);
	const r = await requestOf(t, ['CALL wp_p()'], undefined, undefined, { method: 'GET' });
	assert.deepEqual([r.status, r.loss, r.retry], [500, 'unknown', null]);
});

// SQL_CALC_FOUND_ROWS: the drop-in sends BEGIN, the SELECT and COMMIT, also when the SELECT was lost.
const FOUND = 'SELECT SQL_CALC_FOUND_ROWS * FROM wp_posts LIMIT 10';
for (const [name, statements, steps] of [
	['the SELECT is lost: the COMMIT is refused and not sent', ['BEGIN', FOUND, 'COMMIT'], [{ ok: true }, { lost: 'Network connection lost.' }]],
	['the COMMIT of a read is lost', ['BEGIN', FOUND, 'SELECT FOUND_ROWS()', 'COMMIT'], [{ ok: true }, { ok: true }, { ok: true }, { lost: 'ETIMEDOUT' }]],
	['the COMMIT of a read is lost, after an empty transaction', ['BEGIN', 'COMMIT', 'START TRANSACTION', R, 'COMMIT'], [{ ok: true }, { ok: true }, { ok: true }, { ok: true }, { lost: 'ETIMEDOUT' }]],
]) {
	live(`#4879 ${name}: 503, x-write-loss none, Retry-After 5`, async (t) => {
		fakeMysql(steps);
		const r = await requestOf(t, statements, undefined, undefined, { method: 'GET' });
		assert.deepEqual([r.status, r.loss, r.retry], [503, 'none', '5'], r.logs.join('\n'));
	});
}
const mysql2Lost = (at) => {
	let n = 0;
	globalThis.__mysql2 = () => ({ query: async () => { if (++n === at) throw new Error('ETIMEDOUT'); return [{ affectedRows: 0 }, undefined]; }, end: async () => {}, destroy: () => {} });
};
live('#4879 mysql2: the lost COMMIT of a read is not an unknown write', async (t) => {
	mysql2Lost(3);
	const r = await requestOf(t, ['BEGIN', R, 'COMMIT'], '../mysql-bridge.js?fake', undefined, { method: 'GET' });
	assert.deepEqual([r.status, r.loss, r.retry], [503, 'none', '5']);
});
for (const [bridge, path] of [['lean', '../mysql-lean-bridge.js'], ['mysql2', '../mysql-bridge.js?fake']]) {
	for (const inside of [W, 'CALL wp_p()']) {
		live(`#4879 ${bridge}: the lost COMMIT of a transaction with "${inside.slice(0, 20)}" stays unknown`, async (t) => {
			if (bridge === 'lean') fakeMysql([{ ok: true }, { ok: true }, { lost: 'ETIMEDOUT' }]);
			else mysql2Lost(3);
			const r = await requestOf(t, ['BEGIN', inside, 'COMMIT'], path, undefined, { method: 'GET' });
			assert.deepEqual([r.status, r.loss, r.retry], [500, 'unknown', null]);
		});
	}
}
live('#4879 a write that was never sent (the connect failed) is not an unknown write', async (t) => {
	fakeMysql([], 'connection refused');
	const r = await requestOf(t, [W], undefined, undefined, { method: 'GET' });
	assert.deepEqual([r.status, r.loss, r.retry], [503, 'none', '5']);
});

live('#4879 an acknowledged statement that the text reader cannot hold counts as saved', async (t) => {
	const sql = "WITH c AS (SELECT '" + "\\'".repeat(3_500_000) + "') DELETE FROM wp_options";
	fakeMysql([{ ok: true }, { lost: 'ETIMEDOUT' }]);
	const r = await requestOf(t, [sql, R], undefined, undefined, { method: 'GET' });
	assert.deepEqual([r.status, r.loss, r.replies[0].ok], [500, 'unknown', true]);
});

// #4879 recheck: the last COMMIT of an autocommit-off request fails after a write that got no answer. That write is saved.
const OURS = { mysql: 'START TRANSACTION', ours: true };
const COMMIT_FAILURES = [['lost', { lost: 'ETIMEDOUT' }, () => { throw new Error('ETIMEDOUT'); }], ['refused with 1213', { err: 1213 }, () => { throw Object.assign(new Error('deadlock'), { errno: 1213, sqlMessage: 'deadlock' }); }]];
for (const [how, step, raise] of COMMIT_FAILURES) {
	for (const [name, statements, lean, loss, status, retry] of [
		['after a write with no answer', [W, 'SET autocommit=0', OURS, R], [{ lost: 'ETIMEDOUT' }, { ok: true }, { ok: true }, { ok: true }], 'unknown', 500, null],
		['of a run that only read', ['SET autocommit=0', OURS, R], [{ ok: true }, { ok: true }, { ok: true }], 'none', 503, '5'],
	]) {
		// A refused COMMIT of the read-only run: nothing was saved either way.
		live(`#4879 the last COMMIT ${how} ${name}: x-write-loss ${loss}`, async (t) => {
			fakeMysql([...lean, step]);
			const r = await requestOf(t, statements, '../mysql-lean-bridge.js', undefined, { method: 'GET' });
			assert.deepEqual([r.status, r.loss, r.retry], [status, loss, retry], r.logs.join('\n'));
		});
		live(`#4879 mysql2: the last COMMIT ${how} ${name}: x-write-loss ${loss}`, async (t) => {
			globalThis.__mysql2 = () => ({
				query: async ({ sql }) => {
					if (sql === W) throw new Error('ETIMEDOUT');
					if (sql === 'COMMIT') raise();
					return [{ affectedRows: 0, insertId: 0 }, undefined];
				},
				end: async () => {}, destroy: () => {},
			});
			const r = await requestOf(t, statements, '../mysql-bridge.js?fake', undefined, { method: 'GET' });
			assert.deepEqual([r.status, r.loss, r.retry], [status, loss, retry], r.logs.join('\n'));
		});
	}
}
// One fault is enough on mysql2: the connection is gone at the end of the run, so the COMMIT cannot go out.
live('#4879 mysql2: a write with no answer in a run with autocommit off, and no COMMIT can go out: unknown', async (t) => {
	let dead = false;
	globalThis.__mysql2 = () => ({
		query: async ({ sql }) => {
			if (dead) throw Object.assign(new Error("Can't add new command when connection is in closed state"), { fatal: true });
			if (sql === W) { dead = true; throw new Error('ETIMEDOUT'); }
			return [{ affectedRows: 0, insertId: 0 }, undefined];
		},
		end: async () => {}, destroy: () => {},
	});
	const r = await requestOf(t, ['SET autocommit=0', OURS, W], '../mysql-bridge.js?fake');
	assert.deepEqual([r.status, r.loss], [500, 'unknown'], r.logs.join('\n'));
});

// #4879 recheck: a refused statement of a list or of DDL can have saved a part. A refused row write cannot.
const FAILED_SAVES = ['CREATE OR REPLACE TABLE wp_x (a int)', 'ALTER TABLE wp_x ADD b int', 'DROP TABLE wp_a, wp_b', 'TRUNCATE wp_x', 'RENAME TABLE a TO b, c TO d', 'SET #c\nSTATEMENT max_statement_time=1 FOR CALL wp_p()', 'SET /*M! STATEMENT x=1 FOR */ @a = 1', 'CALL wp_p()'];
const FAILED_SAVES_NOTHING = [W, 'INSERT INTO wp_x VALUES (1)', 'DELETE FROM wp_x', 'REPLACE INTO wp_x VALUES (1)', 'SET @a = 1', 'SET #c\n@a = 1', 'SET SESSION sql_mode = \'\'', R];
live('#4879 which failed statements can have saved something', async () => {
	const { savesWhenFailed } = await import('../mysql-fault.mjs');
	for (const sql of FAILED_SAVES) assert.equal(savesWhenFailed(sql), true, sql);
	for (const sql of FAILED_SAVES_NOTHING) assert.equal(savesWhenFailed(sql), false, sql);
});
for (const [sql, loss, status] of [['DROP TABLE wp_a, wp_b', 'unknown', 500], [W, 'none', 503]]) {
	live(`#4879 a refused "${sql}", then a lost read: x-write-loss ${loss}`, async (t) => {
		fakeMysql([{ err: 1051 }, { lost: 'ETIMEDOUT' }]);
		const r = await requestOf(t, [sql, R]);
		assert.deepEqual([r.status, r.loss], [status, loss]);
	});
}

live('#4879 the SQLite pragma patterns read a long run of spaces in linear time', async () => {
	const { savesWhenAcknowledged } = await import('../mysql-fault.mjs');
	const gap = ' '.repeat(4000);
	for (const sql of [`PRAGMA cache_size${gap}!=1`, `PRAGMA cache_size(${gap}!`, `PRAGMA table_info(x)${gap}!`]) {
		const at = performance.now();
		assert.equal(savesWhenAcknowledged(sql), true);
		assert.ok(performance.now() - at < 500, `${sql.slice(0, 24)}: ${Math.round(performance.now() - at)} ms`);
	}
});
live('#4879 an error inside the classifiers gives the cautious answer', async () => {
	const { savesWhenFailed, stillClean, txnAfter } = await import('../mysql-fault.mjs');
	const broken = { toString() { throw new RangeError('Maximum call stack size exceeded'); } };
	assert.equal(savesWhenFailed(broken), true);
	assert.equal(stillClean(true, broken, true), false);
	assert.deepEqual(txnAfter(broken, { open: true, manual: false }), { open: true, manual: false });
});

// #4879 recheck: on the direct path the guard answers a lost connection itself, so it must know of the earlier saves.
live('#4877 direct: an earlier statement that the server ran or partly kept makes a later lost connection unknown', async () => {
	const real = await import('../mysql-lean-bridge.js');
	const { guardMysql } = await import('../mysql-transport.mjs');
	const ok = wire([0,1,0,2,0,0,0],1);
	for (const [statements, replies, status, loss] of [
		[['UPDATE t SET a = 1', 'BEGIN', 'SELECT 1', 'COMMIT'], [ok, ok, ok], 500, 'unknown'],
		[['DROP TABLE a, b', 'SELECT 1'], [directErr(1051, '42S02')], 500, 'unknown'],
		[['UPDATE t SET a = 1', 'SELECT 1'], [directErr(1062, '23000')], 503, null],
		[['SELECT 2', 'BEGIN', 'SELECT 1', 'COMMIT'], [ok, ok, ok], 503, null],
	]) {
		fakeDirect(hello(), [wire([0,1,0,2,0,0,0],3), ...replies]);
		try {
			const res = await guardMysql(directSite, async () => {
				for (const mysql of statements) await real.mysqlQuery(directSite, { mysql });
				return new Response('unexpected');
			});
			assert.deepEqual([res.status, res.headers.get('x-write-loss')], [status, loss], statements.join('; '));
		} finally { await real.mysqlEnd(); real.mysqlReset(); delete globalThis.__leanSocket; }
	}
});
