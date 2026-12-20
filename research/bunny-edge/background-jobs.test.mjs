import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { manageBunnyJobs } from '../../deploy/provision/bunny-jobs.mjs';
import { pluginSmtp } from '../../runtime/plugin-smtp.mjs';
import { drainMail, enqueueMail, mailConfig, prepareOutbox, siteMailId } from './mail-outbox.mjs';
import { uploadSqliteSnapshot } from './sqlite-snapshot.mjs';

function fixture() {
	const db = new DatabaseSync(':memory:');
	const sql = {
		async message(raw) {
			const { sql: query, params } = JSON.parse(raw);
			const stmt = db.prepare(query);
			stmt.setReturnArrays(true);
			return JSON.stringify(/^SELECT/.test(query) ? { ok: true, rows: stmt.all(...params) }
				: { ok: true, changes: stmt.run(...params).changes });
		},
		async batchStatements(queries) {
			return queries.map((query) => {
				if (!/^SELECT|^WITH/.test(query)) { db.exec(query); return { rows: [] }; }
				const stmt = db.prepare(query);
				stmt.setReturnArrays(true);
				return { rows: stmt.all() };
			});
		},
		async endRequest() {},
	};
	return { db, sql };
}

test('mail survives a lost acceptance response and reuses the provider idempotency key', async () => {
	const { db, sql } = fixture();
	await prepareOutbox(sql, 'sqlite');
	const mail = { token: 'fixture-token', from: 'site@pagefeather.org', options: {} };
	const message = { to: ['customer@pagefeather.org'], subject: 'Order', message: 'Body' };
	assert.equal((await enqueueMail(sql, 'sqlite', mail, message, 'action-1', 10000)).queued, true);
	await enqueueMail(sql, 'sqlite', mail, message, 'action-1', 10000);
	const headers = [];
	const provider = async (_url, {headers: sent}) => {
		headers.push(sent['Idempotency-Key']);
		if (headers.length === 1) throw new Error('Provider accepted the send, but its reply was lost');
		return Response.json({ id: 'fake-id' });
	};
	assert.equal(await drainMail(sql, 'sqlite', mail, provider, 10000), 'pending');
	assert.equal(await drainMail(sql, 'sqlite', mail, provider, 10001), 'idle');
	assert.equal(await drainMail(sql, 'sqlite', mail, provider, 20000), 'sent');
	assert.deepEqual(headers, ['action-1', 'action-1']);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM _pagefeather_mail_outbox WHERE state = \'sent\' AND payload = \'\'').get().n, 1);
});

test('order messages get a stable key per site, action, recipients and subject', async () => {
	const site = 'https://example.bunny.run';
	const email = { as_action: 42, subject: 'Your order', to: ['one@pagefeather.org', 'two@pagefeather.org'] };
	const key = await siteMailId(site, email);
	assert.equal(await siteMailId(site, { ...email, to: [...email.to].reverse() }), key);
	assert.notEqual(await siteMailId(site, { ...email, subject: 'New order' }), key);
	assert.notEqual(await siteMailId('https://other.bunny.run', email), key);
});

test('the SQLite backup restores binary and text data, indexes and sequence values', async () => {
	const { db, sql } = fixture();
	db.exec('CREATE TABLE data (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, bytes BLOB); CREATE INDEX by_text ON data(text)');
	db.prepare('INSERT INTO data (id, text, bytes) VALUES (?, ?, ?)').run(15, "hé\u0000llo'", new Uint8Array([0, 255]));
	db.exec("UPDATE sqlite_sequence SET seq = 25; CREATE TABLE _pagefeather_cron_claim (id INTEGER); INSERT INTO _pagefeather_cron_claim VALUES (1)");
	let backup;
	const storage = {
		async put(key, bytes) { assert.match(key, /^_snapshots\//); backup = bytes; },
		async get() { return { size: backup.length, arrayBuffer: async () => backup }; },
	};
	await uploadSqliteSnapshot(sql, storage);
	const restored = new DatabaseSync(':memory:');
	restored.exec(gunzipSync(backup).toString());
	assert.equal(restored.prepare('SELECT hex(text) AS text_hex FROM data').get().text_hex, '68C3A9006C6C6F27');
	assert.deepEqual(restored.prepare('SELECT bytes FROM data').get().bytes, new Uint8Array([0, 255]));
	assert.equal(restored.prepare('SELECT COUNT(*) AS count FROM _pagefeather_cron_claim').get().count, 0);
	assert.equal(restored.prepare('SELECT seq FROM sqlite_sequence').get().seq, 25);
	assert.equal(restored.prepare('SELECT name FROM sqlite_schema WHERE name=\'by_text\'').get().name, 'by_text');
});

test('schedule reconciliation cannot delete a schedule for another destination', async () => {
	const ledger = { name: 'pf-edge-0000000000000001', origin: 'https://test.bunny.run' };
	const calls = [];
	await assert.rejects(manageBunnyJobs('stop', ledger, { token: 'fixture', region: 'us-east-1' }, async (_url, args) => {
		calls.push(args.method);
		return Response.json({ destination: 'https://elsewhere.bunny.run/_jobs/tick' });
	}), /does not match/);
	assert.deepEqual(calls, ['GET']);
});


test('a healthy heartbeat alone cannot verify scheduled delivery', async () => {
	const ledger = { name: 'pf-edge-0000000000000001', origin: 'https://test.bunny.run' };
	const scheduleId = ledger.name + '-wp-cron';
	const options = { token: 'fixture', region: 'us-east-1', probeToken: 'probe' };
	const now = Date.now();
	for (const activeSchedule of [true, false]) {
		const result = await manageBunnyJobs('check', ledger, options, async (url) => {
			const target = new URL(url);
			if (target.pathname === '/_jobs/status') return Response.json({ completedAt: now });
			if (target.pathname === '/v2/logs') {
				assert.equal(target.searchParams.get('scheduleId'), scheduleId);
				const events = activeSchedule ? [{ state: 'DELIVERED', scheduleId, time: now }] : [];
				return Response.json({ events });
			}
			if (target.pathname.endsWith(scheduleId)) return Response.json({ destination: ledger.origin + '/_jobs/tick', cron: '*/2 * * * *' });
			return new Response(null, { status: 404 });
		});
		assert.equal(result.health.completedAt, now);
		assert.equal(result.health.lastScheduledDeliveryAt, activeSchedule ? now : null);
	}
});

test('SMTP-only Bunny boot validates the recipient policy without enabling the Resend outbox', async () => {
	const env = { SMTP_PLUGIN_RELAY: 'smtp.example.test:465', MAIL_ALLOWED_TO: 'buyer@example.test' };
	const config = settings => mailConfig(new Map(Object.entries(settings)));
	assert.equal(config(env), null);
	assert.throws(() => config({ ...env, MAIL_ALLOWED_TO: 'bad' }), /MAIL_ALLOWED_TO/);
	assert.throws(() => config({ MAIL_ALLOWED_TO: env.MAIL_ALLOWED_TO }), /Resend/);
	assert.throws(() => config({ ...env, BUNNY_RESEND_TOKEN: 'fixture' }), /Resend/);
	assert.throws(() => config({ ...env, MAIL_FROM: 'from@example.test' }), /Resend/);

	let dials = 0;
	const send = recipients => pluginSmtp({
		hostname: 'smtp.example.test', port: 465, username: 'test', password: 'fixture',
		from: 'from@example.test', recipients, mime: 'Subject: Test\r\n\r\nTest',
	}, env, async () => { dials++; throw new Error('offline'); });
	const blocked = await send([env.MAIL_ALLOWED_TO, 'outside@example.test']);
	assert.equal(blocked.ok, false);
	assert.match(blocked.error, /outside the deployment policy/);
	assert.equal(dials, 0);
	await send([env.MAIL_ALLOWED_TO]);
	assert.equal(dials, 1);
});
