import assert from 'node:assert/strict';
import test from 'node:test';
import { sendSmtp } from '../smtp.mjs';
import { createDenoSmtpDial } from '../deno/smtp.mjs';
import { createWorkerSmtpDial } from '../smtp-workers.mjs';

const server = { hostname: 'smtp.example.test', port: 587, username: 'operator', password: 'fixture-password' };
const message = { from: 'site@example.test', to: 'buyer@example.test', subject: 'Order ✓', text: 'Hello', html: '<p>Hello</p>' };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function relay(replies, { failWrite } = {}) {
	const events = [];
	const queue = [...replies];
	return {
		events,
		dial: async ({ port }) => {
			events.push(port);
			return {
				ready: async () => events.push('ready'),
				read: async () => queue.length ? encoder.encode(queue.shift()) : null,
				write: async (bytes) => {
					const line = decoder.decode(bytes);
					events.push(line);
					if (failWrite?.(line)) throw new Error('relay lost its connection during write');
				},
				startTls: async () => events.push('tls'),
				close: () => events.push('close'),
			};
		},
	};
}
const hello = '220 ready\r\n';
const upgrade = ['250-relay\r\n250-STA', 'RTTLS\r\n250 SIZE 40000\r\n', '220 proceed\r\n'];
const plain = '250-relay\r\n250 AUTH PLAIN LOGIN\r\n';
const send = ['235 ok\r\n', '250 sender\r\n', '250 recipient\r\n', '354 send it\r\n', '250 accepted\r\n'];

test('587 uses a fresh EHLO and authenticates only after TLS', async () => {
	const r = relay([hello, ...upgrade, plain, ...send]);
	assert.deepEqual(await sendSmtp(server, message, r.dial), { code: 250 });
	assert.deepEqual(r.events.slice(0, 6), [587, 'ready', 'EHLO [127.0.0.1]\r\n', 'STARTTLS\r\n', 'tls', 'EHLO [127.0.0.1]\r\n']);
	assert.match(r.events[6], /^AUTH PLAIN /);
	assert.match(r.events[10], /Subject: =\?UTF-8\?B\?/);
	assert.match(r.events[10], /Content-Type: multipart\/alternative/);
	assert.match(r.events[10], /\r\n\.\r\n$/);
	assert.equal(r.events.at(-1), 'close');
});

test('465 is secure on connect and supports AUTH LOGIN', async () => {
	const r = relay([hello, '250-relay\r\n250 AUTH LOGIN\r\n', '334 username\r\n', '334 password\r\n', ...send]);
	await sendSmtp({ ...server, port: 465 }, message, r.dial);
	assert.ok(!r.events.includes('tls'));
	assert.equal(r.events[3], 'AUTH LOGIN\r\n');
	assert.equal(r.events[4], btoa(server.username) + '\r\n');
	assert.equal(r.events[5], btoa(server.password) + '\r\n');
});

test('missing STARTTLS closes the socket before any credentials are written', async () => {
	const r = relay([hello, plain]);
	await assert.rejects(sendSmtp(server, message, r.dial), { outcome: 'permanent', phase: 'starttls' });
	assert.deepEqual(r.events, [587, 'ready', 'EHLO [127.0.0.1]\r\n', 'close']);
});

test('rejects extra plaintext replies bundled with STARTTLS acceptance', async () => {
	const r = relay([hello, '250-relay\r\n250 STARTTLS\r\n', '220 proceed\r\n250-relay\r\n250 AUTH PLAIN\r\n', plain, ...send]);
	await assert.rejects(sendSmtp(server, message, r.dial), { outcome: 'retry', phase: 'starttls' });
	assert.deepEqual(r.events, [587, 'ready', 'EHLO [127.0.0.1]\r\n', 'STARTTLS\r\n', 'close']);
});

test('a DATA body write failure has unknown delivery status', async () => {
	const r = relay([hello, ...upgrade, plain, ...send], {
		failWrite: (line) => line.startsWith('From:'),
	});
	await assert.rejects(sendSmtp(server, message, r.dial), { outcome: 'unknown', phase: 'acceptance' });
	assert.equal(r.events.at(-3), 'DATA\r\n');
	assert.match(r.events.at(-2), /^From:/);
	assert.equal(r.events.at(-1), 'close');
});

test('classifies explicit DATA replies and a lost final reply separately', async () => {
	for (const [reply, outcome, code] of [['451 try again\r\n', 'retry', 451], ['554 rejected\r\n', 'permanent', 554], [null, 'unknown', undefined]]) {
		const r = relay([hello, ...upgrade, plain, ...send.slice(0, -1), ...(reply ? [reply] : [])]);
		await assert.rejects(sendSmtp(server, message, r.dial), { outcome, code, phase: 'acceptance' });
		assert.equal(r.events.at(-1), 'close');
	}
});

test('rejects bad envelope before dial and closes a socket that arrives after timeout', async () => {
	await assert.rejects(sendSmtp(server, { ...message, to: 'one@example.test\r\nRCPT TO:<two@example.test>' }, () => assert.fail('dialed')), { outcome: 'permanent' });
	let closed = false;
	let finish;
	const dial = () => new Promise((resolve) => { finish = resolve; });
	await assert.rejects(sendSmtp(server, message, dial, { timeoutMs: 5 }), { outcome: 'retry' });
	finish({ close: () => { closed = true; } });
	await Promise.resolve();
	assert.equal(closed, true);
});

test('platform dialers select implicit TLS and upgrade 587 before reporting ready', async () => {
	const args = [];
	const raw = () => ({
		opened: Promise.resolve(), readable: new ReadableStream(), writable: new WritableStream(),
		close() {}, handshake: async () => args.push('handshake'), startTls: () => raw(),
	});
	const worker = createWorkerSmtpDial((address, options) => { args.push({ address, options }); return raw(); });
	for (const port of [465, 587]) {
		const socket = await worker({ ...server, port });
		await socket.ready();
		if (port === 587) await socket.startTls();
		socket.close();
	}
	assert.deepEqual(args.map((item) => item.options.secureTransport), ['on', 'starttls']);
	args.length = 0;
	const deno = createDenoSmtpDial({
		connectTls: async (options) => { args.push(['tls', options]); return raw(); },
		connect: async (options) => { args.push(['tcp', options]); return raw(); },
		startTls: async (_, options) => { args.push(['upgrade', options]); return raw(); },
	});
	for (const port of [465, 587]) {
		const socket = await deno({ ...server, port });
		await socket.ready();
		if (port === 587) await socket.startTls();
		socket.close();
	}
	assert.deepEqual(args, [
		['tls', { hostname: server.hostname, port: 465 }], 'handshake',
		['tcp', { hostname: server.hostname, port: 587 }], ['upgrade', { hostname: server.hostname }], 'handshake',
	]);
});
