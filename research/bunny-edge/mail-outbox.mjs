import { emailDedupeKey } from '../../runtime/email-handoff.mjs';
import { emailBackoffDelay } from '../../runtime/email-queue.mjs';
import { allowedTo, parseAddress, precheckRecipients, replyTo, undeliverable } from '../../runtime/mail-from.mjs';
import { parseSmtpRelay } from '../../runtime/smtp.mjs';
import { jobQuery } from './cron-claim.mjs';

const table = '_pagefeather_mail_outbox';
const maxAttempts = 7;
const resendWindowMs = 23 * 60 * 60 * 1000;

export function mailConfig(env) {
	const token = env.get('BUNNY_RESEND_TOKEN');
	const from = env.get('MAIL_FROM');
	const recipients = env.get('MAIL_ALLOWED_TO');
	if (!token && !from) {
		if (!recipients) return null;
		if (parseSmtpRelay(env.get('SMTP_PLUGIN_RELAY'))) {
			// The plugin bridge checks each envelope recipient before it dials.
			if (!allowedTo({ MAIL_ALLOWED_TO: recipients }).length) throw new Error('Empty MAIL_ALLOWED_TO');
			return null;
		}
	}
	if (!token || !from || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(from) || undeliverable(from)) {
		throw new Error('Bunny mail requires a Resend token and a verified sender address');
	}
	const options = { MAIL_ALLOWED_TO: recipients };
	allowedTo(options);
	return { token, from, options };
}

export async function siteMailId(origin, email) {
	const key = await emailDedupeKey(email);
	if (!key) return crypto.randomUUID();
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${origin}:${key}`));
	return new Uint8Array(digest).toHex();
}

export async function prepareOutbox(sql, backend) {
	await jobQuery(sql, backend, `CREATE TABLE IF NOT EXISTS ${table} (
		id VARCHAR(64) PRIMARY KEY, payload TEXT NOT NULL, state VARCHAR(12) NOT NULL,
		created_at BIGINT NOT NULL, due_at BIGINT NOT NULL, first_attempt_at BIGINT,
		attempts INTEGER NOT NULL, provider_id VARCHAR(128), last_status INTEGER)`);
}

export async function enqueueMail(sql, backend, mail, email, deliveryId, now = Date.now()) {
	const check = precheckRecipients(mail.options, email.to);
	const to = [...new Set(check.send.map((value) => parseAddress(value)?.email).filter(Boolean))];
	const refused = check.refused.length + check.send.length - to.length;
	const headers = String(email.headers ?? '');
	if (email.attachments?.length || /(?:^|[\n,])\s*(?:bcc|cc)\s*:/i.test(headers)) {
		return { ok: false, error: 'Attachments and CC/BCC are unavailable on the Bunny mail transport' };
	}
	if (!to.length) return { ok: true, refused, of: refused, retry: false };
	const message = String(email.message ?? '');
	const content = /text\/html/i.test(headers) ? { html: message } : { text: message };
	const reply = replyTo(mail.from, email.headers);
	const payload = JSON.stringify({ to, from: mail.from, subject: String(email.subject || '(no subject)'),
		...content, ...(reply ? { reply_to: reply.email } : {}) });
	// MySQL TEXT is limited in bytes. Report oversize mail before handing it off.
	if (new TextEncoder().encode(payload).length > 60000) return { ok: false, error: 'Message exceeds the Bunny outbox size limit' };
	const dedupe = backend === 'mysql' ? 'ON DUPLICATE KEY UPDATE id = id' : 'ON CONFLICT (id) DO NOTHING';
	await jobQuery(sql, backend, `INSERT INTO ${table} (id, payload, state, created_at, due_at, attempts)
		VALUES (?, ?, 'pending', ?, ?, 0) ${dedupe}`, [deliveryId, payload, now, now]);
	return { ok: true, queued: true, refused, of: refused + to.length, retry: false };
}

export async function deadMailCount(sql, backend) {
	const result = await jobQuery(sql, backend, `SELECT COUNT(*) FROM ${table} WHERE state = 'dead'`);
	return Number(result.rows[0][0]);
}

// The site-wide cron claim serializes drains. Persist the attempt before calling
// the provider, so reconciliation can distinguish a never-started send.
export async function drainMail(sql, backend, mail, fetcher = fetch, now = Date.now()) {
	const query = (statement, params) => jobQuery(sql, backend, statement, params);
	const { rows } = await query(`SELECT id, payload, attempts, first_attempt_at FROM ${table}
		WHERE state = 'pending' AND due_at <= ? ORDER BY due_at, id LIMIT 1`, [now]);
	if (!rows.length) return 'idle';
	const [id, payload, lastAttempt, firstAttempt] = rows[0];
	if (Number(lastAttempt) >= maxAttempts || (firstAttempt !== null && now - Number(firstAttempt) >= resendWindowMs)) {
		await query(`UPDATE ${table} SET state = 'dead' WHERE id = ?`, [id]);
		return 'dead';
	}
	const attempt = Number(lastAttempt) + 1;
	const due = now + emailBackoffDelay(attempt) * 1000;
	await query(`UPDATE ${table} SET attempts = ?, due_at = ?, first_attempt_at = COALESCE(first_attempt_at, ?) WHERE id = ?`,
		[attempt, due, now, id]);
	let status = 0;
	let providerId;
	try {
		const response = await fetcher('https://api.resend.com/emails', {
			method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
			headers: { Authorization: `Bearer ${mail.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': id },
			body: payload,
		});
		status = response.status;
		if (response.ok) providerId = (await response.json())?.id;
		else await response.body?.cancel();
	} catch { /* Submit again with the same key inside the provider dedupe window. */ }
	if (typeof providerId === 'string' && /^[\w-]{1,128}$/.test(providerId)) {
		await query(`UPDATE ${table} SET state = 'sent', provider_id = ?, payload = '', last_status = ? WHERE id = ?`, [providerId, status, id]);
		return 'sent';
	}
	const permanent = status >= 400 && status < 500 && ![408, 409, 429].includes(status);
	const state = permanent || attempt >= maxAttempts ? 'dead' : 'pending';
	await query(`UPDATE ${table} SET state = ?, last_status = ? WHERE id = ?`, [state, status, id]);
	return state;
}
