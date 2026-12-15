// Authenticated SMTP submission, shared by the Workers and Deno hosts.
// The caller owns sender policy, secrets, and retries. A send uses one SMTP transaction.
const encoder = new TextEncoder();
const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const LOCAL_PART = /^[a-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[a-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/i;
const MAX_REPLY_BYTES = 16 * 1024;
const MAX_MESSAGE_BYTES = 256 * 1024;

export function parseSmtpRelay(value) {
	if (typeof value !== 'string') return null;
	const match = /^([^:]{1,253}):(465|587)$/.exec(value);
	return match && DNS_NAME.test(match[1]) ? { hostname: match[1].toLowerCase(), port: Number(match[2]) } : null;
}

export class SmtpError extends Error {
	constructor(outcome, phase, code) {
		// Relays can echo recipients or credentials. Report only our phase and the numeric SMTP code.
		super(`SMTP ${phase} ${outcome}${code === undefined ? '' : ` (${code})`}`);
		this.name = 'SmtpError';
		this.outcome = outcome;
		this.phase = phase;
		this.code = code;
	}
}

function address(value) {
	if (typeof value !== 'string' || value.length > 254) throw new SmtpError('permanent', 'address');
	const [local, domain, extra] = value.split('@');
	if (extra !== undefined || local.length > 64 || !LOCAL_PART.test(local) || !domain || !DNS_NAME.test(domain)) {
		throw new SmtpError('permanent', 'address');
	}
	return value;
}

function base64(bytes) {
	let result = '';
	// Keep the intermediate string bounded and split only at base64 group boundaries.
	for (let start = 0; start < bytes.length; start += 0x6000) {
		result += btoa(String.fromCharCode(...bytes.subarray(start, start + 0x6000)));
	}
	return result;
}

function subjectHeader(value) {
	if (/[\u0000-\u001f\u007f]/.test(value)) throw new SmtpError('permanent', 'subject');
	const words = [];
	let word = [];
	for (const ch of value) {
		const bytes = encoder.encode(ch);
		if (word.length + bytes.length > 42) {
			words.push(`=?UTF-8?B?${base64(Uint8Array.from(word))}?=`);
			word = [];
		}
		word.push(...bytes);
	}
	if (word.length) words.push(`=?UTF-8?B?${base64(Uint8Array.from(word))}?=`);
	return words.join('\r\n ');
}

function part(content, kind) {
	const normalized = content.replace(/\r\n|\r|\n/g, '\r\n');
	const body = base64(encoder.encode(normalized)).match(/.{1,76}/g)?.join('\r\n') ?? '';
	return `Content-Type: text/${kind}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}`;
}

function dataFor({ from, to, replyTo, subject = '', text = '', html }) {
	const headers = [
		`From: <${address(from)}>`,
		`To: <${address(to)}>`,
		`Subject: ${subjectHeader(String(subject))}`,
		`Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
		`Message-ID: <${crypto.randomUUID()}@${from.split('@')[1]}>`,
		'MIME-Version: 1.0',
	];
	if (replyTo !== undefined) headers.push(`Reply-To: <${address(replyTo)}>`);
	const plain = part(String(text), 'plain');
	let mime = plain;
	if (html !== undefined) {
		const boundary = `pf-${crypto.randomUUID()}`;
		mime = [
			`Content-Type: multipart/alternative; boundary="${boundary}"\r\n`,
			`--${boundary}`, plain, `--${boundary}`, part(String(html), 'html'), `--${boundary}--`,
		].join('\r\n');
	}
	// Only base64 MIME body lines are emitted, so none can begin with a dot.
	const data = encoder.encode(`${headers.join('\r\n')}\r\n${mime}\r\n.\r\n`);
	if (data.length > MAX_MESSAGE_BYTES) throw new SmtpError('permanent', 'size');
	return data;
}

async function readReply(socket) {
	const decoder = new TextDecoder();
	const lines = [];
	let code;
	let pending = '';
	let size = 0;
	for (;;) {
		const chunk = await socket.read();
		if (!chunk?.length) throw new Error('SMTP reply ended');
		size += chunk.length;
		if (size > MAX_REPLY_BYTES) throw new Error('SMTP reply too large');
		pending += decoder.decode(chunk, { stream: true });
		let end;
		while ((end = pending.indexOf('\r\n')) !== -1) {
			const line = /^([2-5][0-5][0-9])([ -])?(.*)$/.exec(pending.slice(0, end));
			pending = pending.slice(end + 2);
			if (!line || (!line[2] && line[3]) || (code !== undefined && Number(line[1]) !== code)) {
				throw new Error('Invalid SMTP reply');
			}
			code = Number(line[1]);
			lines.push(line[3]);
			if (line[2] !== '-') {
				// Commands are serialized. Reject unsolicited bytes, in particular at the TLS boundary.
				if (pending !== '') throw new Error('Unexpected SMTP reply data');
				return { code, lines };
			}
		}
	}
}

function rawDataFor(mime) {
	if (typeof mime !== 'string' || !mime || mime.length > MAX_MESSAGE_BYTES || /[^\x09\x0a\x0d\x20-\x7e]/.test(mime)) {
		throw new SmtpError('permanent', 'MIME');
	}
	const normalized = mime.replace(/\r\n|\r|\n/g, '\r\n');
	if (!normalized.includes('\r\n\r\n') || normalized.split('\r\n').some((line) => line.length > 998)) {
		throw new SmtpError('permanent', 'MIME');
	}
	const escaped = normalized.replace(/(^|\r\n)\./g, '$1..');
	const data = encoder.encode(escaped + (escaped.endsWith('\r\n') ? '' : '\r\n') + '.\r\n');
	if (data.length > MAX_MESSAGE_BYTES) throw new SmtpError('permanent', 'size');
	return data;
}

/**
 * config is {hostname, port, username, password}. The message has one from and to
 * address, plus subject, text, and optional html and replyTo. A prebuilt MIME
 * message instead has from, recipients (the SMTP envelope), and mime.
 * A send succeeds only after the relay acknowledges DATA. An "unknown" outcome
 * needs reconciliation before retry because the relay might have accepted it.
 *
 * dial({hostname, port}) returns a socket with ready(), read(), write(bytes),
 * startTls() and close(). On 465 the socket must use certificate-verified TLS
 * for all I/O. On 587 startTls() must switch the socket to certificate-verified
 * TLS before the client sends any credentials.
 */
export async function sendSmtp(config, message, dial, { timeoutMs = 4500 } = {}) {
	const { hostname, port, username, password } = config;
	if (typeof hostname !== 'string' || hostname.length > 253 || !DNS_NAME.test(hostname)
		|| ![465, 587].includes(port) || ![username, password].every((s) => typeof s === 'string' && s && !s.includes('\x00') && encoder.encode(s).length <= 150)
		|| typeof dial !== 'function' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new SmtpError('permanent', 'configuration');
	}
	const envelope = { ...message, from: address(message.from) };
	const targets = envelope.mime === undefined ? [envelope.to] : envelope.recipients;
	if (!Array.isArray(targets) || !targets.length || targets.length > 50) throw new SmtpError('permanent', 'recipients');
	const recipients = Array.from(targets, address);
	const data = envelope.mime === undefined ? dataFor(envelope) : rawDataFor(envelope.mime);
	let socket;
	let expired = false;
	let phase = 'connect';
	let timer;
	const close = (conn) => {
		try { conn?.close(); } catch { /* The peer may already have closed. */ }
	};
	async function expect(at, allowed, command) {
		phase = at;
		if (expired) throw new Error('SMTP deadline expired');
		if (command !== undefined) await socket.write(encoder.encode(command + '\r\n'));
		const reply = await readReply(socket);
		if (!allowed.includes(reply.code)) {
			const outcome = reply.code >= 500 ? 'permanent' : reply.code >= 400 ? 'retry' : at === 'acceptance' ? 'unknown' : 'permanent';
			throw new SmtpError(outcome, at, reply.code);
		}
		return reply;
	}
	async function submit() {
		socket = await dial({ hostname, port });
		if (expired) { close(socket); throw new Error('SMTP deadline expired'); }
		await socket.ready();
		await expect('greeting', [220]);
		let ehlo = await expect('ehlo', [250], 'EHLO [127.0.0.1]');
		if (port === 587) {
			if (!ehlo.lines.slice(1).some((line) => /^STARTTLS$/i.test(line.trim()))) throw new SmtpError('permanent', 'starttls');
			await expect('starttls', [220], 'STARTTLS');
			if (expired) throw new Error('SMTP deadline expired');
			await socket.startTls();
			ehlo = await expect('tls ehlo', [250], 'EHLO [127.0.0.1]');
		}
		const auth = ehlo.lines.slice(1).flatMap((line) => /^AUTH[ =]+(.+)$/i.exec(line)?.[1].toUpperCase().split(/\s+/) ?? []);
		if (auth.includes('PLAIN')) {
			const initial = base64(encoder.encode(`\x00${username}\x00${password}`));
			const result = await expect('auth', [235, 334], `AUTH PLAIN ${initial}`);
			if (result.code === 334) await expect('auth', [235], initial);
		} else if (auth.includes('LOGIN')) {
			await expect('auth', [334], 'AUTH LOGIN');
			await expect('auth', [334], base64(encoder.encode(username)));
			await expect('auth', [235], base64(encoder.encode(password)));
		} else {
			throw new SmtpError('permanent', 'auth mechanism');
		}
		await expect('sender', [250], `MAIL FROM:<${envelope.from}>`);
		for (const recipient of recipients) await expect('recipient', [250, 251], `RCPT TO:<${recipient}>`);
		await expect('data', [354], 'DATA');
		if (expired) throw new Error('SMTP deadline expired');
		phase = 'acceptance';
		await socket.write(data);
		const { code } = await expect('acceptance', [250]);
		return { code };
	}
	try {
		const deadline = new Promise((_, reject) => {
			timer = setTimeout(() => { expired = true; reject(new Error('SMTP deadline expired')); }, timeoutMs);
		});
		return await Promise.race([submit(), deadline]);
	} catch (error) {
		if (error instanceof SmtpError) throw error;
		throw new SmtpError(phase === 'acceptance' ? 'unknown' : 'retry', phase);
	} finally {
		clearTimeout(timer);
		close(socket);
	}
}
