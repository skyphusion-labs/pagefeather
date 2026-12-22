import { boundedRequestBody } from '../../runtime/deno/request-body.mjs';

export function qstashConfig(env, engineOnly) {
	const currentSigningKey = env.get('QSTASH_CURRENT_SIGNING_KEY');
	const nextSigningKey = env.get('QSTASH_NEXT_SIGNING_KEY');
	const region = env.get('QSTASH_REGION') ?? 'us-east-1';
	if (currentSigningKey || nextSigningKey) {
		if (!currentSigningKey || !nextSigningKey || engineOnly || !['us-east-1', 'eu-central-1'].includes(region)) {
			throw new Error('Bunny cron requires a WordPress site, both QStash signing keys and a supported region');
		}
		return { cron: { currentSigningKey, nextSigningKey } };
	}
	return { cron: null };
}

export async function qstashJob(request, url, origin, verify) {
	if (request.method !== 'POST' || url.href !== origin + url.pathname) return { error: 'not-found', status: 404 };
	const signature = request.headers.get('upstash-signature');
	if (!signature || signature.length > 2048) return { error: 'invalid-signature', status: 401 };
	const bytes = await boundedRequestBody(request, url, 1024);
	if (bytes === null) return { error: 'body-too-large', status: 413 };
	let body;
	try {
		body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		if (!(await verify({ signature, body, url: url.href }))) return { error: 'invalid-signature', status: 401 };
	} catch {
		return { error: 'invalid-signature', status: 401 };
	}
	const snapshot = url.pathname === '/_jobs/snapshot';
	try {
		const job = JSON.parse(body);
		if (job?.job === (snapshot ? 'snapshot' : 'wp-cron') && Object.keys(job).length === 1) return { snapshot };
	} catch { /* The signature can be valid for a body we do not accept. */ }
	return { error: 'invalid-job', status: 400 };
}
