import { isReadGuarded } from '../r2-owned-prefix.mjs';
import { purgeZoneBody, cfPurgeEndpoint, ownPurgeHost } from '../purge-zone.mjs';
import { renderOpPlan, invoiceKey, bytesToHex, signDownload, invoiceDownloadPath } from '../pdf-invoice.mjs';
import { verifyToken, siteHost, TURNSTILE_ACTION, turnstileTimeoutMs } from '../turnstile.mjs';
import { recordPageview } from '../analytics.mjs';
import { b64encode, cleanAlt } from './pure.mjs';

// Caption an uploaded image for alt text (php/ai-alt-text.php). PHP sends the
// public URL and the R2 key of a rendition that has no alt text; the Worker asks
// the AI binding for a one-line description and returns it. Fail safe: any error
// or timeout returns ok:true with a degraded reason and no alt, so the upload is
// never blocked.
// Model: box-tested 2026-11-08 on a live b-dosql deploy. @cf/llava-hf/llava-1.5-7b-hf
// with the bytes+prompt input returns { description }; @cf/moondream/moondream3.1-9B-A2B
// returned {} for every input shape tried (URL, base64 caption, base64 prompt) and
// @cf/unum/uform-gen2-qwen-500m is 410-deprecated, so llava-hf is the only working
// image-to-text model on the account. NOTE: its model page shows a planned deprecation
// of 2026-11-20; when Cloudflare retires it, repoint AI_ALT_MODEL (the feature degrades
// safely to empty alt until then, never blocking an upload).
// Memory (issue #189): the op fires AFTER the attachment is stored (off the insert
// critical path) and reads only the small RENDITION the plugin chose, not the original,
// so the byte array is a few hundred KB on an isolate at ~mib 58 (media-write-trim
// wcskips WooCommerce on the upload request). Ample headroom.
// Billing: Workers AI runs on Unified Billing (the Cloudflare credit balance). An
// AI Gateway wrapper (caching, rate limits, analytics) could sit in front later;
// this uses the direct env.AI binding to start.
const AI_ALT_DEFAULT_MODEL = '@cf/llava-hf/llava-1.5-7b-hf';
function captionLength(env) {
	return env.AI_ALT_LENGTH === 'normal' || env.AI_ALT_LENGTH === 'long' ? env.AI_ALT_LENGTH : 'short';
}
export async function aiAltOp(op, env, stats) {
	const t0 = Date.now();
	stats.ai = stats.ai || { n: 0, ms: 0, ok: 0, fail: 0 };
	stats.ai.n++;
	const done = (r) => {
		stats.ai.ms += Date.now() - t0;
		if (r && r.alt) stats.ai.ok++;
		else stats.ai.fail++;
		return r;
	};
	try {
		if (!env.AI) return done({ ok: true, degraded: 'no AI binding' });
		const model = typeof env.AI_ALT_MODEL === 'string' && env.AI_ALT_MODEL ? env.AI_ALT_MODEL : AI_ALT_DEFAULT_MODEL;
		const flavor = env.AI_ALT_INPUT === 'caption' ? 'caption' : 'prompt';
		const cap = Math.max(16, Math.min(300, Number(env.AI_ALT_MAX_CHARS || 160)));
		const timeoutMs = Math.max(1000, Math.min(60000, Number(env.AI_ALT_TIMEOUT_MS || 12000)));

		// Build the model input. prompt flavor (default; llava/llama): image is an array
		// of bytes from the rendition with a text prompt, returning { description } or
		// { response }. caption flavor (opt-in AI_ALT_INPUT=caption, for a caption model
		// that supports it): image is a public URL or base64 data URI with task "caption",
		// returning { caption }; the URL path reads no bytes into the isolate.
		let input;
		if (flavor === 'caption' && op.url) {
			input = { image: op.url, task: 'caption', caption_length: captionLength(env) };
		} else {
			if (!op.key || !env.MEDIA) return done({ ok: true, degraded: 'no image source' });
			// #1651: the key comes from PHP; _snapshots/ is the site backups, so it is not read here either.
			if (isReadGuarded(op.key)) return done({ ok: false, error: 'r2 key is deploy-owned' });
			const o = await env.MEDIA.get(op.key);
			if (!o) return done({ ok: true, degraded: 'image not found' });
			const bytes = new Uint8Array(await o.arrayBuffer());
			if (flavor === 'caption') {
				const mime = op.mime || (o.httpMetadata && o.httpMetadata.contentType) || 'image/jpeg';
				input = { image: 'data:' + mime + ';base64,' + b64encode(bytes), task: 'caption', caption_length: captionLength(env) };
			} else {
				const prompt = typeof env.AI_ALT_PROMPT === 'string' && env.AI_ALT_PROMPT ? env.AI_ALT_PROMPT : 'Describe this image in one short, factual sentence for use as alt text. Do not begin with "an image of" or "a picture of".';
				input = { image: [...bytes], prompt, max_tokens: 128 };
			}
		}

		const timeout = new Promise((resolve) => setTimeout(() => resolve({ __timeout: true }), timeoutMs));
		const r = await Promise.race([env.AI.run(model, input), timeout]);
		if (r && r.__timeout) return done({ ok: true, degraded: 'ai timeout' });
		const raw = r && (r.caption != null ? r.caption : r.description != null ? r.description : r.response != null ? r.response : r.text != null ? r.text : typeof r === 'string' ? r : '');
		const alt = cleanAlt(raw, cap);
		if (!alt) return done({ ok: true, degraded: 'empty caption' });
		return done({ ok: true, alt });
	} catch (e) {
		return done({ ok: true, degraded: String(e && e.message ? e.message : e).slice(0, 200) });
	}
}

export async function purgeZoneOp(op, env, stats) {
	const t0 = Date.now();
	stats.purgeZone = stats.purgeZone || { n: 0, ms: 0, ok: 0, fail: 0 };
	stats.purgeZone.n++;
	const done = (r) => {
		stats.purgeZone.ms += Date.now() - t0;
		if (r && r.purged) stats.purgeZone.ok++;
		else stats.purgeZone.fail++;
		return r;
	};
	try {
		// The token and zone stay in the Worker (like the AI binding): PHP sends
		// only the URLs. No binding means the gate should not have injected the
		// define, so this is belt and braces.
		if (!env.PURGE_TOKEN || !env.PURGE_ZONE) return done({ ok: true, degraded: 'no purge binding' });
		// A purge covers this site's own host only (purge-zone.mjs), never the zone.
		const body = purgeZoneBody(op, ownPurgeHost(env.SITE_ORIGIN));
		if (!body) return done({ ok: true, degraded: 'nothing to purge' });
		const timeoutMs = Math.max(1000, Math.min(30000, Number(env.PURGE_TIMEOUT_MS || 10000)));
		const timeout = new Promise((resolve) => setTimeout(() => resolve({ __timeout: true }), timeoutMs));
		const r = await Promise.race([
			fetch(cfPurgeEndpoint(env.PURGE_ZONE), {
				method: 'POST',
				redirect: 'manual', // Keep the purge credential on the fixed API endpoint (#3784).
				headers: { authorization: `Bearer ${env.PURGE_TOKEN}`, 'content-type': 'application/json' },
				body: JSON.stringify(body),
			}),
			timeout,
		]);
		if (r && r.__timeout) return done({ ok: true, degraded: 'purge timeout' });
		let j = null;
		try { j = await r.json(); } catch (_) {}
		const purged = !!(r && r.ok && j && j.success);
		// One line per purge sent, so a run can count them (wrangler tail). The
		// token is never logged.
		console.log(JSON.stringify({ m: 'purge_zone', sent: 1, host: !!body.hosts, files: body.files ? body.files.length : 0, status: r ? r.status : 0, ok: purged, errors: (j && j.errors) || [] }));
		return done({ ok: true, purged, status: r ? r.status : 0, errors: (j && j.errors) || [] });
	} catch (e) {
		return done({ ok: true, degraded: String(e && e.message ? e.message : e).slice(0, 200) });
	}
}

// Render an order to a PDF invoice (issue #227). Build the HTML with renderOpPlan,
// render it with the Browser Rendering binding, store the PDF in the MEDIA bucket under
// a private invoices/ prefix, and return a signed, expiring download URL. The signing
// secret (INVOICE_TOKEN) stays in the Worker; PHP relays the URL and never sees it, as
// with the AI binding and the purge token. Fail safe: any failure returns
// { ok: true, degraded } and the order is untouched.
export async function browserRenderOp(op, env, stats, record = async () => {}) {
	const t0 = Date.now();
	stats.browserRender = stats.browserRender || { n: 0, ms: 0, ok: 0, fail: 0 };
	stats.browserRender.n++;
	const done = (r) => {
		stats.browserRender.ms += Date.now() - t0;
		if (r && r.url) stats.browserRender.ok++;
		else stats.browserRender.fail++;
		return r;
	};
	try {
		if (!env.BROWSER || !env.MEDIA) return done({ ok: true, degraded: 'no browser binding' });
		const plan = renderOpPlan(op);
		if (!plan.ok) return done({ ok: true, degraded: plan.error });
		const key = invoiceKey(plan.orderId, bytesToHex(crypto.getRandomValues(new Uint8Array(16))));
		const timeoutMs = Math.max(2000, Math.min(60000, Number(env.PDF_INVOICE_TIMEOUT_MS || 20000)));
		let bytes;
		try {
			// Dynamic import so the module still loads where @cloudflare/puppeteer is not
			// installed (local dev, the pure-helper tests); the real render needs the Browser
			// Rendering binding on a Paid deploy.
			const puppeteer = (await import('@cloudflare/puppeteer')).default;
			const render = (async () => {
				const browser = await puppeteer.launch(env.BROWSER);
				try {
					const page = await browser.newPage();
					await page.setContent(plan.html, { waitUntil: 'load' });
					return await page.pdf({ format: 'A4', printBackground: true });
				} finally {
					await browser.close();
				}
			})();
			const timeout = new Promise((resolve) => setTimeout(() => resolve({ __timeout: true }), timeoutMs));
			const r = await Promise.race([render, timeout]);
			if (r && r.__timeout) return done({ ok: true, degraded: 'render timeout' });
			bytes = r instanceof Uint8Array ? r : new Uint8Array(r);
		} catch (e) {
			return done({ ok: true, degraded: 'render: ' + String(e && e.message ? e.message : e).slice(0, 160) });
		}
		await record(key); // #4997: recorded before the write, so a rollback deletes it
		await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: plan.contentType } });
		// Signed, expiring download URL. Without INVOICE_TOKEN the PDF is stored but no link
		// is minted, so PHP surfaces nothing (fail safe).
		let downloadUrl = null;
		if (env.INVOICE_TOKEN) {
			const ttl = Math.max(300, Math.min(31536000, Number(env.INVOICE_URL_TTL || 604800)));
			const exp = Math.floor(Date.now() / 1000) + ttl;
			const sig = await signDownload(env.INVOICE_TOKEN, key, exp);
			downloadUrl = invoiceDownloadPath(key, exp, sig);
		}
		console.log(JSON.stringify({ m: 'browser_render', kind: 'invoice', bytes: bytes.length, stored: true, signed: !!downloadUrl }));
		return done({ ok: true, key, url: downloadUrl, bytes: bytes.length });
	} catch (e) {
		return done({ ok: true, degraded: String(e && e.message ? e.message : e).slice(0, 200) });
	}
}


// Verify a Turnstile token for a gated form (php/turnstile-forms.php, issue #250).
// PHP reads the token from the form POST (or the Store API extension) and sends it here; the
// secret (TURNSTILE_SECRET) stays in the Worker and PHP never sees it. The browser never calls
// siteverify.
//   - success:true  only when Cloudflare returned success:true for this token.
//   - success:false with error set means the verifier was unreachable (a timeout or a network
//     failure); PHP shows it as an outage, and a login or a checkout is still refused.
//   - success:false with no error is a missing, bad, spent or unverified token.
// In the object (PHP_IN_DO=on), the op never fetches and never waits (#351): the front Worker
// verified the request before it reached the object (preverifyTurnstile), and the op answers from
// that result (turnstileSlot), once, for the same token. A verify from inside the object waited
// at the output gate for the writes the request had made, and an isolate reset in that wait lost
// them. With PHP in the Worker there is no output gate, so the op verifies itself.
export async function turnstileOp(op, env, stats, turnstileSlot) {
	const t0 = Date.now();
	stats.turnstile = stats.turnstile || { n: 0, ms: 0, ok: 0, fail: 0 };
	stats.turnstile.n++;
	const done = (r) => {
		stats.turnstile.ms += Date.now() - t0;
		if (r && r.success) stats.turnstile.ok++;
		else stats.turnstile.fail++;
		return r;
	};
	try {
		// No secret means the gate should not have injected the define, so this is
		// belt and braces: fail closed (the form is rejected), never open.
		if (!env.TURNSTILE_SECRET) return done({ ok: true, success: false, error: 'no turnstile secret' });
		let res;
		if (env.PHP_IN_DO === 'on') {
			res = turnstileSlot.take(op && op.token);
		} else {
			res = await verifyToken(env.TURNSTILE_SECRET, op && op.token, op && op.remoteip, {
				timeoutMs: turnstileTimeoutMs(env),
				expect: { hostname: siteHost(env.SITE_ORIGIN), action: TURNSTILE_ACTION },
			});
		}
		// The token and the secret are never logged; only the outcome and the codes.
		console.log(JSON.stringify({ m: 'turnstile', where: env.PHP_IN_DO === 'on' ? 'object' : 'worker', success: res.success, codes: res.codes || [], error: res.error, tries: res.tries, ms: Date.now() - t0 }));
		return done({ ok: true, success: res.success, codes: res.codes || [], error: res.error });
	} catch (e) {
		return done({ ok: true, success: false, error: String(e && e.message ? e.message : e).slice(0, 200) });
	}
}

// Record one anonymized pageview (php/analytics-pageview.php, issue #201). PHP
// sends the request facts (host, path, status, country); the Worker holds the
// Analytics Engine dataset binding and does the writeDataPoint, so PHP never sees
// the binding, as with the AI binding and the purge token. Fire and forget:
// writeDataPoint returns void, so the op does not await it. Fail safe: no binding
// or any error returns { ok: true, degraded } and nothing is recorded; the
// pageview is never on the render critical path (PHP sends it on shutdown).
export function analyticsOp(op, env, stats) {
	const t0 = Date.now();
	stats.analytics = stats.analytics || { n: 0, ms: 0, ok: 0, fail: 0 };
	stats.analytics.n++;
	const done = (r) => {
		stats.analytics.ms += Date.now() - t0;
		if (r && r.recorded) stats.analytics.ok++;
		else stats.analytics.fail++;
		return r;
	};
	try {
		// No binding means the gate should not have injected the define, so this is
		// belt and braces: record nothing, never throw.
		if (!env.ANALYTICS) return done({ ok: true, degraded: 'no analytics binding' });
		recordPageview(env.ANALYTICS, op);
		return done({ ok: true, recorded: true });
	} catch (e) {
		return done({ ok: true, degraded: String(e && e.message ? e.message : e).slice(0, 200) });
	}
}
