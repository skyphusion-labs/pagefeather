import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMysqlSession, mysqlConfig, openMysql } from './mysql.mjs';

const settings = {
	host: 'test.mysql.database.azure.com', port: 3306, user: 'fixture',
	password: 'test-only', database: 'wordpress', caCerts: ['test CA'],
};

test('MySQL dotenv credentials preserve encoded passwords and accept legacy passwords', () => {
	const env = new Map([
		['BUNNY_MYSQL_HOST', settings.host], ['BUNNY_MYSQL_USER', settings.user],
		['BUNNY_MYSQL_DATABASE', settings.database],
	]);
	const raw = 'BUNNY_MYSQL_PASSWORD';
	const encoded = 'BUNNY_MYSQL_PASSWORD_B64';
	env.set(raw, settings.password);
	assert.equal(mysqlConfig(env).password, settings.password);
	const password = '\ufeffa # "quoted" café\n';
	env.set(encoded, Buffer.from(password).toString('base64'));
	assert.throws(() => mysqlConfig(env), /Use one/);
	env.delete(raw);
	assert.equal(mysqlConfig(env).password, password);
	env.set(encoded, '//8=');
	assert.throws(() => mysqlConfig(env), /Invalid encoded/);
	env.set(encoded, 'YQA=');
	assert.throws(() => mysqlConfig(env), /Invalid Bunny MySQL configuration/);
});

function packet(sequence, data) {
	return Buffer.concat([Buffer.from([data.length, 0, 0, sequence]), Buffer.from(data)]);
}

function greeting(ssl = true) {
	return packet(0, Buffer.concat([
		Buffer.from('\x0a8.0.46\x00'), Buffer.from([1, 0, 0, 0]),
		Buffer.from('12345678\x00'), Buffer.from([0, ssl ? 8 : 0, 45, 2, 0, 8, 0, 21]),
		Buffer.alloc(10), Buffer.from('123456789012\x00mysql_native_password\x00'),
	]));
}

function socket(initial, writes) {
	const pending = [...initial];
	return {
		closed: false,
		async read(destination) {
			const data = pending.shift();
			if (!data) return null;
			destination.set(data);
			return data.length;
		},
		async write(bytes) {
			writes.push(Buffer.from(bytes));
			return bytes.length;
		},
		close() { this.closed = true; },
	};
}

test('MySQL sends only the SSLRequest on TCP and authenticates after TLS', async () => {
	const tcpWrites = [];
	const tlsWrites = [];
	const tcp = socket([greeting()], tcpWrites);
	const tls = socket([packet(3, [0, 0, 0]), packet(1, [0, 0, 0])], tlsWrites);
	let checked = false;
	tls.handshake = async () => { checked = true; };
	const db = await openMysql(settings, {
		async connect(address) {
			assert.deepEqual(address, { hostname: settings.host, port: 3306 });
			return tcp;
		},
		async startTls(plain, options) {
			assert.equal(plain, tcp);
			assert.deepEqual(options, { hostname: settings.host, caCerts: settings.caCerts });
			assert.equal(tcpWrites.length, 1);
			assert.equal(tcpWrites[0].length, 36);
			assert.equal(tcpWrites[0][3], 1);
			assert.equal(tcpWrites[0].readUInt32LE(4) & 0x800, 0x800);
			return tls;
		},
	});
	assert.ok(checked);
	assert.equal(tlsWrites[0][3], 2);
	assert.match(tlsWrites[0].toString(), /fixture/);
	assert.match(tlsWrites[1].toString(), /SET SESSION sql_mode/);
	db.destroy();
	assert.ok(tls.closed);
});

test('a server without SSL or an invalid TLS certificate receives no credentials', async () => {
	for (const ssl of [false, true]) {
		const clear = [];
		const tcp = socket([greeting(ssl)], clear);
		await assert.rejects(openMysql(settings, {
			connect: async () => tcp,
			async startTls() { throw new Error('certificate validation failed'); },
		}), ssl ? /certificate validation failed/ : /did not offer TLS/);
		assert.equal(clear.length, Number(ssl));
		assert.equal(clear[0]?.length, ssl ? 36 : undefined);
		assert.ok(tcp.closed);
	}
});

test('a MySQL TCP socket that arrives after the deadline is closed', async () => {
	let finish;
	const late = socket([greeting()], []);
	await assert.rejects(openMysql(settings, {
		connect: () => new Promise((resolve) => { finish = resolve; }),
		startTls: async () => assert.fail('TLS must not start after expiry'),
	}, 10), /exceeded its deadline/);
	finish(late);
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(late.closed);
});

test('the bridge stops after transport loss and closes each request connection', async () => {
	const calls = [];
	const session = createMysqlSession(settings, async () => ({
		async query(sql) {
			calls.push(sql);
			if (sql === 'INSERT') throw new Error('socket closed after write');
			return { kind: 'result', columns: [{ name: 'blob', characterSet: 63 }], rows: [[Uint8Array.of(255)]] };
		},
		destroy() { calls.push('closed'); },
	}));
	const query = async (mysql) => JSON.parse(await session.message(JSON.stringify({ mysql }), () => '{}'));
	session.beginRequest();
	assert.equal((await query('INSERT')).ok, false);
	assert.equal((await query('INSERT')).ok, false);
	assert.equal(await session.endRequest(), 1);
	session.beginRequest();
	assert.deepEqual(await query('SELECT'), { ok: true, columns: ['blob'], rows: [[{ $b: '/w==' }]] });
	assert.equal(await session.endRequest(), 1);
	assert.deepEqual(calls, ['INSERT', 'closed', 'SELECT', 'closed']);
});

test('a failed MySQL dial is flagged for the HTTP response and never retried within the request', async () => {
	let dials = 0;
	const session = createMysqlSession(settings, async () => {
		dials++;
		if (dials === 1) throw Object.assign(new Error('server rejected the connection'), { errno: 9000 });
		return {
			async query() { return { kind: 'ok', affectedRows: 0, insertId: 0 }; },
			destroy() {},
		};
	});
	const query = async () => JSON.parse(await session.message('{"mysql":"SELECT 1"}', () => '{}'));
	session.beginRequest();
	assert.deepEqual(await query(), { ok: false, error: 'server rejected the connection', errno: 9000 });
	assert.equal((await query()).ok, false);
	assert.equal(await session.endRequest(), 0);
	assert.equal(dials, 1);
	assert.deepEqual(session.connectionFailure(), { errno: 9000 });

	session.beginRequest();
	assert.equal(session.connectionFailure(), null);
	assert.equal((await query()).ok, true);
	assert.equal(await session.endRequest(), 1);
});

test('a statement error on an open connection is left for WordPress to handle', async () => {
	let queries = 0;
	const session = createMysqlSession(settings, async () => ({
		async query() {
			if (++queries === 1) throw Object.assign(new Error('table does not exist'), { errno: 1146 });
			return { kind: 'ok', affectedRows: 0, insertId: 0 };
		},
		destroy() {},
	}));
	const query = async () => JSON.parse(await session.message('{"mysql":"SELECT 1"}', () => '{}'));
	session.beginRequest();
	assert.equal((await query()).errno, 1146);
	assert.equal(session.connectionFailure(), null);
	assert.equal((await query()).ok, true);
	assert.equal(await session.endRequest(), 2);
});
