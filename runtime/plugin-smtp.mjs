import { allowedTo } from './mail-from.mjs';
import { SmtpError, parseSmtpRelay, sendSmtp } from './smtp.mjs';
import { demoLocked } from './site-lock.mjs';

// Only a deployment operator can select the network destination. WordPress
// supplies the mailer's credentials and message, never an arbitrary socket.
export function smtpPluginRelay(env) {
	return demoLocked(env) ? null : parseSmtpRelay(env?.SMTP_PLUGIN_RELAY);
}

// sending: called just before the message can leave (#4543).
export async function pluginSmtp(request, env, dial, sending = () => {}) {
	const relay = smtpPluginRelay(env);
	if (!relay || typeof request?.hostname !== 'string' || request.hostname.toLowerCase() !== relay.hostname || request.port !== relay.port) {
		return { ok: false, error: 'SMTP relay does not match the deployment configuration' };
	}
	try {
		const allow = allowedTo(env).map((address) => address.toLowerCase());
		if (!Array.isArray(request.recipients) || (allow.length &&
			request.recipients.some((address) => typeof address !== 'string' || !allow.includes(address.toLowerCase())))) {
			return { ok: false, error: 'SMTP recipients are outside the deployment policy' };
		}
		if (typeof request.mime !== 'string') return { ok: false, error: 'SMTP message is missing' };
		const { username, password, from, recipients, mime } = request;
		sending();
		await sendSmtp({ ...relay, username, password }, { from, recipients, mime }, dial);
		return { ok: true };
	} catch (error) {
		if (error instanceof SmtpError) {
			return { ok: false, error: error.message, outcome: error.outcome };
		}
		return { ok: false, error: 'SMTP submission failed' };
	}
}
