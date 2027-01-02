import { mayWrite, classifyObjectError, objectErrorHeaders, fetchWithMemoryRetry, isResetKind, objectErrorOutcome } from '../object-error.mjs';
import { readerCount } from '../replica.mjs';
import { readRetryBody, attemptRequest } from '../retry-body.mjs';
import { callPhpObject, isObjectCallDeadline, objectCallDeadlineMs, objectCallExempt } from '../object-deadline.mjs';
import { OBJECT_DEADLINE_HEADER, OBJECT_DEADLINE_VALUE } from '../object-deadline.mjs';
import { SELF_SAME_ISOLATE_HEADER } from '../self-fetch.mjs';
import { startByMs, startByExempt, tagCallId, disconnectAnswer, START_BY_HEADER, CALL_HEADER } from '../start-by.mjs';
import { turnstileEnabled, verifyToken, siteHost, TURNSTILE_ACTION, setResultHeader, turnstileRoute, readRouteFields, readGatedToken, encodeResult, turnstileTimeoutMs, retryAfterFor } from '../turnstile.mjs';
import { serverTimingPhp } from '../perf-headers.mjs';
import { writeLossResponse, rolledBackResponse, lossKindOf, frontProbesAnswer, frameProvesRollback, wantsJson } from '../write-loss.mjs';
import { tokensEqual } from '../token-equal.mjs';

// When the Worker sent the request (Date.now()). The object's inbox wait is its
// own Date.now() at the start of fetch minus this. With the database in the
// object, PHP never yields to the event loop (no I/O), so a second request
// cannot start until the first ends: that wait is before fetch, where no
// counter in the object can see it. On Cloudflare the two clocks are on two
// machines (skew of a few ms).
export const SENT_HEADER = 'x-perf-sent';
// The visitor's origin, from the Worker. On Cloudflare the object got the URL
// as http://<host>:443/..., so WP_HOME was wrong and every logged-out page
// answered 301 to that URL (measured 2026-11-05, wp-do-free). The Worker
// always sets this header (a visitor's value is replaced), and only the
// Worker can reach the object, so the object can trust it.
export const ORIGIN_HEADER = 'x-wp-public-origin';
// #296 (3): set by the front Worker on a request it moved to an overflow pool object (overflow.mjs). Only
// the Worker sets it; a client copy is always dropped. The object then does not arm its cron alarm: N pool
// objects must not become N WordPress cron runners.
export const OVERFLOW_HEADER = 'x-pf-overflow';
// #296 (3)(c): set by the front Worker when it can retry this request elsewhere (not Turnstile-gated). The object then
// answers busy (503, x-php-busy) instead of queueing, before it runs anything. Only the Worker sets it.
export const OVERFLOW_BUSY_OK_HEADER = 'x-pf-busy-ok';

// Which object serves a request. PHP_DO_POOL objects (default 1) share the
// load; each boots its own PHP. Spike endpoints (/_install, /_opcache-dump,
// /_last, /_mem) always go to php-0, so they see the runtime the tests used.
function phpObjectName(env, url) {
	// DB_IN_DO: the object IS the database, so there is one object.
	const pool = env.DB_IN_DO === 'on' ? 1 : Math.max(1, Math.floor(Number(env.PHP_DO_POOL || 1)));
	if (pool === 1 || url.pathname.startsWith('/_')) return 'php-0';
	return 'php-' + Math.floor(Math.random() * pool);
}

// Seconds a client waits after an overload 503. One object serves about 5
// uncached pages a second (docs/research/perf-dosql.md), so a full queue drains in
// seconds, not minutes.
const OVERLOAD_RETRY_AFTER_S = '5';

// The front Worker verifies a gated POST before it reaches the object (#351, turnstile.mjs). It
// returns the header value for the object, or null when the request is not a gated form or carries
// no token (its PHP gate then fails closed on its own). The token and the secret are never logged.
async function preverifyTurnstile(req, env, url) {
	const fields = turnstileEnabled(env) ? await readRouteFields(req) : null;
	const route = turnstileRoute(env, req.method, url, fields);
	if (!route) return null;
	const token = await readGatedToken(route, req.clone());
	if (!token) return { route, value: null, res: null };
	const t0 = Date.now();
	const res = await verifyToken(env.TURNSTILE_SECRET, token, req.headers.get('cf-connecting-ip') || '', {
		timeoutMs: turnstileTimeoutMs(env),
		expect: { hostname: siteHost(env.SITE_ORIGIN), action: TURNSTILE_ACTION },
	});
	console.log(JSON.stringify({ m: 'turnstile', where: 'front', route, success: res.success, codes: res.codes || [], error: res.error, tries: res.tries, ms: Date.now() - t0 }));
	return { route, value: encodeResult(res, token), res };
}

// #352: ask the object (a NEW isolate after a reset) what became of a request's frame. One subrequest, on
// the write-loss path only. null when it cannot answer: then the client gets today's message.
async function frameProbe(env, name, id) {
	return (await frameProbeRaw(env, name, id)).frame;
}
// bd1201 (#1580): { ok, frame }. ok is true only when the object ANSWERED (frame null then means "no frame row: the request
// wrote nothing"); a failed probe is ok false, which frameProbe flattens to null as before.
async function frameProbeRaw(env, name, id) {
	if (env.REQUEST_FRAMES !== 'on' || !id) return { ok: false, frame: null };
	try {
		const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(name), env.PHP_LOCATION ? { locationHint: env.PHP_LOCATION } : undefined);
		const r = await stub.fetch(new Request('https://php-object/_frame?id=' + encodeURIComponent(id)));
		const text = await r.text();
		let j = null;
		try { j = JSON.parse(text); } catch {}
		// The raw answer, so a null state is never a blind spot: status, the body keys, the frame or the reason.
		console.log(JSON.stringify({ m: 'frame-probe-raw', status: r.status, keys: j && typeof j === 'object' ? Object.keys(j) : null, frame: j ? j.frame ?? null : null, reason: j ? j.reason ?? null : null, body: j ? undefined : text.slice(0, 120) }));
		if (!r.ok) return { ok: false, frame: null };
		return { ok: Boolean(j && typeof j === 'object' && !j.reason), frame: (j && j.frame) || null }; // a reason (no undo log) is no proof
	} catch (e) {
		console.log(JSON.stringify({ m: 'frame-probe-raw', error: String((e && e.message) || e).slice(0, 200) }));
		return { ok: false, frame: null };
	}
}
// target (#296 (3), overflow): { name, hint, overflow: true } sends the request to that pool object
// instead of the PHP_IN_DO object. Without it, everything is as before.
// #708: the client sees the call id on every answer of the object path (review 5), so a client-seen 503 joins to its
// object lines. One id per client request (a retry keeps it). /_frame is the operator's own probe and is left as is.
export async function toPhpObject(transport, req, env, url, ctx, target = null) {
	const callId = (target && target.callId) || crypto.randomUUID();
	const carry = (target && target.carry) || {};
	const sends = { count: 0, provenNothingSaved: false, carry };
	const sent = await toPhpObjectCall(transport, req, env, url, ctx, target, callId, sends);
	const r = await secondSendAnswer(sent, sends, req, url, callId, transport.memIdOf, env);
	return url.pathname === '/_frame' ? r : tagCallId(r, callId); // only an answer no cache keeps (review2 1)
}
// #5086: a second send follows a send that got no answer, and that one can have saved data, or can still save it. Unless
// the record of the request id proved otherwise before the second send, no answer of the second one says that nothing
// was saved or asks for another try: not a queue refusal, not a failed read, not a rollback of its own frame.
// carry.unproven takes that state to the next overflow choice and the local run of the same request.
const secondSendUnproven = (sends, missed) => !!sends.carry.unproven || (sends.count > 1 && (!sends.provenNothingSaved || missed));
export async function secondSendAnswer(r, sends, req, url, callId, memIdOf, env) {
	const missed = r.headers.get(OBJECT_DEADLINE_HEADER) === OBJECT_DEADLINE_VALUE;
	if (r.status === 499 || !secondSendUnproven(sends, missed)) return r;
	// Signals to this Worker, not answers to the client: the loop or the self-fetch acts on them.
	if (r.headers.get('x-php-busy') === '1' || r.headers.get(SELF_SAME_ISOLATE_HEADER) === '1') {
		sends.carry.unproven = true;
		return r;
	}
	const wl = r.headers.get('x-write-loss');
	if (r.status !== 503 && wl !== 'none' && wl !== 'rolled-back' && !r.headers.has('retry-after')) return r;
	const lost = writeLossResponse('unknown', wantsJson(url.pathname, url.search, req.headers.get('accept')), 'internal');
	for (const h of ['x-php-object', 'x-pf-req', 'x-isolate-retry', 'x-cache-purge', OBJECT_DEADLINE_HEADER]) if (r.headers.has(h)) lost.headers[h] = r.headers.get(h);
	if (r.body) r.body.cancel().catch(() => {});
	console.log(JSON.stringify({ '@event': 'write-loss', m: 'write-loss', kind: 'internal', phase: 'second-send', ...(await memIdOf(req, env)), method: req.method, path: url.pathname, failed: 'unknown', call: callId, answered: lost.status, secondStatus: r.status }));
	return new Response(req.method === 'HEAD' ? null : lost.body, { status: lost.status, headers: lost.headers });
}
async function toPhpObjectCall(transport, req, env, url, ctx, target, callId, sends) {
	const { ISOLATE_ID, memIdOf, siteOrigin } = transport;
	const name = target ? target.name : phpObjectName(env, url);
	const hint = target ? target.hint : env.PHP_LOCATION;
	// #352: /_frame is the Worker's own probe of the object. A client gets 404; a spike-token holder gets the
	// frame of ?id= (the proof reads it; the request id is in the x-pf-req response header).
	const frameSpikeOk = await tokensEqual(req.headers.get('x-spike-token'), env.SPIKE_TOKEN);
	if (url.pathname === '/_frame' && frameSpikeOk) return Response.json({ frame: await frameProbe(env, name, url.searchParams.get('id') || '') }, { headers: { 'cache-control': 'no-store' } });
	if (url.pathname === '/_frame') return new Response('Not Found', { status: 404 });
	// #352: one id per client request (a retry keeps it), so the probe can ask for this request's frame.
	const pfReq = env.REQUEST_FRAMES === 'on' ? crypto.randomUUID() : null;
	// Turnstile (#351): verified here, before the object, so the object never waits on siteverify.
	const pre = await preverifyTurnstile(req, env, url);
	// The hint applies only when the object is made. D1's primary is in the
	// Chicago area; "enam" is Eastern North America.
	let t0 = Date.now();
	// A read that dies in an object reset (memory #335, or storage #398) is sent once more (not one that may write: #4037)
	// (object-error.mjs fetchWithMemoryRetry); each attempt makes its own stub and request. A #605 no-answer on such a read is retried once.
	// #605: if this attempt has not started answering within the deadline, abort it. Exempt
	// paths (install, import, sqlimport, cron) pass 0 and are not cut. 0 also means the
	// operator set OBJECT_CALL_DEADLINE_S=off.
	const objectDeadlineMs = objectCallExempt(url.pathname) ? 0 : objectCallDeadlineMs(env);
	// #708: a start-by per attempt: the object never starts a request it has not granted by then, so the deadline
	// above only ever catches a request that started. An exempt path never gets one (review 6).
	const startByQ = startByMs(env, objectDeadlineMs, { exempt: startByExempt(url.pathname) }); // review2 6: control paths too
	// #1352: new Request(req) disturbs the body, so a retry threw before the second
	// fetch. attemptRequest sends the same bytes on every attempt.
	const replay = await readRetryBody(req);
	const res = await fetchWithMemoryRetry(
		(attempt) => {
			sends.count = attempt + 1;
			const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(name), hint ? { locationHint: hint } : undefined);
			const ac = objectDeadlineMs > 0 ? new AbortController() : null;
			const fwd = attemptRequest(req, replay);
			// Only this Worker sets the Turnstile answer: a copy from the client is always dropped.
			setResultHeader(fwd.headers, pre && pre.value);
			// The same for the overflow mark (#296 (3)).
			fwd.headers.delete(OVERFLOW_HEADER);
			if (target && target.overflow) fwd.headers.set(OVERFLOW_HEADER, '1');
			fwd.headers.delete(OVERFLOW_BUSY_OK_HEADER);
			if (target && target.busyOk) fwd.headers.set(OVERFLOW_BUSY_OK_HEADER, '1');
			fwd.headers.set(ORIGIN_HEADER, siteOrigin(env, url));
			t0 = Date.now();
			fwd.headers.set(SENT_HEADER, String(t0));
			if (pfReq) fwd.headers.set('x-pf-req', pfReq);
			else fwd.headers.delete('x-pf-req');
			// #708: the call id, and this attempt's start-by or none (serve() already dropped any client copy).
			fwd.headers.set(CALL_HEADER, callId);
			if (startByQ > 0) fwd.headers.set(START_BY_HEADER, String(t0 + startByQ));
			else fwd.headers.delete(START_BY_HEADER);
			// The signal goes on the request that is sent. Headers are copied from fwd, which
			// already has the Turnstile answer and the other marks.
			const sent = ac ? new Request(fwd, { signal: ac.signal }) : fwd;
			return callPhpObject(stub, sent, {
				deadlineMs: objectDeadlineMs,
				controller: ac,
				request: req,
				objectName: name,
				json: wantsJson(url.pathname, url.search, req.headers.get('accept')),
				pfReq,
			});
		},
		req,
		async (e, a) => console.log(JSON.stringify({ m: isObjectCallDeadline(e) ? 'object-deadline-retry' : 'isolate-reset-retry', attempt: a, kind: classifyObjectError(e) || (isObjectCallDeadline(e) ? 'no-answer' : null), path: url.pathname, deadlineMs: e.deadlineMs || null, ...(await memIdOf(req, env)), error: String(e.message).slice(0, 200) })),
		// bd1201 (#1580): retry only a dead attempt that kept nothing: no frame (it never wrote), or a frame proven rolled back.
		// A frame the probe cannot read while frames are on is unknown, so it is not retried either.
		async (_, attempt) => {
			if (env.REQUEST_FRAMES !== 'on' || !pfReq) return true; // frames off: no proof is possible; today's retry
			const pr = await frameProbeRaw(env, name, pfReq);
			const fr = pr.frame;
			const ok = pr.ok && (fr === null || frameProvesRollback(fr));
			if (attempt === 0) sends.provenNothingSaved = ok; // #5086: the first send is dead, so this read is final
			console.log(JSON.stringify({ m: 'retry-gate', answered: pr.ok, state: fr ? fr.state : null, points: fr ? fr.points : null, retry: ok, path: url.pathname }));
			return ok;
		},
	).catch((e) => {
		if (req.signal && req.signal.aborted) return { gone: true }; // #721: the caller disconnected (not an object error)
		throw e;
	});
	if (res.gone) {
		const gone = disconnectAnswer(req);
		// #5086: the client left during a second send, and nothing here proves what was saved.
		if (sends.count > 1 || sends.carry.unproven) gone.headers.set('x-write-loss', 'unknown');
		console.log(JSON.stringify({ m: 'disconnect', path: url.pathname, method: req.method, call: callId, writeLoss: gone.headers.get('x-write-loss') }));
		return gone;
	}
	if (res.deadline) {
		console.log(JSON.stringify({ m: 'object-deadline', path: url.pathname, method: req.method, deadlineMs: res.deadlineMs, attempts: res.attempts, call: callId, ...(await memIdOf(req, env)), answered: secondSendUnproven(sends, true) ? 500 : res.deadline.status })); // the status the client gets (#5086)
		return res.deadline;
	}
	const retried = res.attempts > 1;
	if (res.error) {
		const e = res.error;
		const kind = res.kind;
		// The object runs one PHP request at a time. Past its queue limit the
		// runtime refuses with "Durable Object is overloaded" (measured
		// 2026-11-05: 27 of 400 at 100 clients, docs/research/perf-dosql.md). Uncaught,
		// that was an exception and a bare 503 with no body. Answer it: a 503
		// the client can act on, never stored by the page cache in front of the
		// Worker (a cached error would reach readers after the queue drains).
		// An isolate memory reset also comes with e.overloaded set; it gets its own
		// header, x-isolate-reset: memory, not x-overloaded (#335, object-error.mjs).
		// A storage reset (#398) is a reset too: x-isolate-reset: storage, the same retry and the same
		// write-loss answer. A platform internal error (#976) is not a reset. On a method that may
		// have written it still takes the write-loss path (#1004): rows may already be saved, so
		// the client is not told to try again. GET, HEAD and OPTIONS keep the 503. Other errors
		// are thrown as before (fetchWithMemoryRetry rethrows them). A full storage (#5018) is not retried: a request that may
		// have written takes the write-loss path, and any other gets a 503 with no retry advice. The frame probe can fail for
		// the same reason; frameProbe answers null then, so the answer is "unknown".
		const reset = isResetKind(kind);
		const tag = reset ? 'isolate-reset' : kind === 'internal' ? 'platform-internal' : kind === 'storage-full' ? kind : 'overloaded';
		console.log(JSON.stringify({ m: tag, kind, path: url.pathname, retried, ...(await memIdOf(req, env)), call: callId, error: String(e.message).slice(0, 200) }));
		// With readers enabled, an overload can arrive after queue admission.
		// A write may still commit after the object call has lost its answer.
		if (kind === 'overloaded' && readerCount(env) > 0 && mayWrite(req)) {
			const loss = writeLossResponse('unknown', wantsJson(url.pathname, url.search, req.headers.get('accept')), kind);
			console.log(JSON.stringify({ '@event': 'write-loss', m: 'write-loss', kind, method: req.method, path: url.pathname,
				failed: 'unknown', phase: 'overload-unknown', ...(await memIdOf(req, env)), call: callId, answered: loss.status }));
			loss.headers['x-php-object'] = name;
			if (pfReq) loss.headers['x-pf-req'] = pfReq;
			return new Response(loss.body, { status: loss.status, headers: loss.headers });
		}
		// A request that may have written (object-error.mjs mayWrite) and died in a reset,
		// or in a platform internal error (#1004): its earlier writes may be saved (#350; #398 saw
		// a page create and a delete saved), so no 503 "try again" and never the dispatcher 502
		// (write-loss.mjs). The frame probe answers rolled back only when it proves rollback.
		if (objectErrorOutcome(kind, req, res.unsafe === true) === 'write-loss') {
			// #352: "nothing was saved" only when the object PROVES the frame rolled back.
			const fr = await frameProbe(env, name, pfReq);
			console.log(JSON.stringify({ m: 'frame-probe', phase: 'request-killed', state: fr ? fr.state : null, points: fr ? fr.points : null }));
			const wl = frameProvesRollback(fr) ? rolledBackResponse(wantsJson(url.pathname, url.search, req.headers.get('accept')), kind, fr.undone) : writeLossResponse('unknown', wantsJson(url.pathname, url.search, req.headers.get('accept')), kind);
			// #596: id is the operator perf id. answered is this response's status. PHP never answered here, so there is no phpStatus.
			console.log(JSON.stringify({ '@event': 'write-loss', m: 'write-loss', kind, method: req.method, path: url.pathname, failed: 'unknown', phase: 'request-killed', ...(await memIdOf(req, env)), call: callId, answered: wl.status }));
			wl.headers['x-php-object'] = name;
			if (pfReq) wl.headers['x-pf-req'] = pfReq; // the request id, for a spike-token /_frame read (#352)
			return new Response(wl.body, { status: wl.status, headers: wl.headers });
		}
		const headers = objectErrorHeaders(kind, name, OVERLOAD_RETRY_AFTER_S);
		if (retried) headers['x-isolate-retry'] = '1';
		const bodyText = reset
			? 'The site restarted. Please try again in a few seconds.\n'
			: kind === 'internal'
				? 'The site had an internal error. Please try again in a few seconds.\n'
				: kind === 'storage-full'
					? 'The storage of the site is full. The site owner must free storage or get a higher limit.\n'
					: 'The site is busy. Please try again in a few seconds.\n';
		return new Response(bodyText, {
			status: 503,
			headers,
		});
	}
	const r = res.r;
	// #352: the object answered write-loss itself (its storage failed after a reset, PHP ran on): the frame
	// was left open in storage; ask the new isolate whether it was rolled back.
	if (pfReq && frontProbesAnswer(r.status, r.headers)) { // #1631: a refused write or read keeps its own answer
		const fr = await frameProbe(env, name, pfReq);
		console.log(JSON.stringify({ m: 'frame-probe', phase: 'object-answered', state: fr ? fr.state : null, points: fr ? fr.points : null }));
		if (frameProvesRollback(fr)) {
			const rb = rolledBackResponse(wantsJson(url.pathname, url.search, req.headers.get('accept')), lossKindOf(r.headers), fr.undone); // #1617: carry the object's kind through, never relabel an internal loss as memory
			rb.headers['x-php-object'] = name;
			if (pfReq) rb.headers['x-pf-req'] = pfReq;
			return new Response(rb.body, { status: rb.status, headers: rb.headers });
		}
	}
	const out = new Response(r.body, r);
	out.headers.set('x-php-object', name);
	// A Store API checkout refused because the verifier was unreachable: nothing was written, so
	// the client may retry (#351).
	const ra = retryAfterFor(pre && pre.route, pre && pre.res, out.status, out.headers);
	if (ra) out.headers.set('retry-after', ra);
	// The answer came from the retry after a memory reset (#335): the instrument for the A/B.
	if (retried) out.headers.set('x-isolate-retry', '1');
	// Wall time from the Worker to the object and back, PHP time included.
	const objectMs = Date.now() - t0;
	out.headers.set('x-object-ms', String(objectMs));
	// Server-Timing (docs/research/perf-dosql.md): object = the Worker's own wall time
	// for the object (its clock moves at this I/O); the rest is from the object.
	try {
		const p = JSON.parse(out.headers.get('x-perf') || '{}');
		const q = JSON.parse(out.headers.get('x-perf-queue') || '{}');
		const t = [`object;dur=${objectMs}`];
		if (q.inboxMs !== undefined && q.inboxMs !== null) t.push(`inbox;dur=${q.inboxMs}`);
		if (q.waitMs !== undefined) t.push(`queue;dur=${q.waitMs};desc="ahead ${q.ahead}"`);
		if (q.inMs !== undefined && q.inboxMs !== undefined && q.inboxMs !== null) t.push(`in;dur=${q.inMs}`, `outbox;dur=${objectMs - q.inboxMs - q.inMs}`);
		if (p.bootWaitMs !== undefined) t.push(`boot;dur=${p.bootWaitMs};desc="boot ${p.boot}"`);
		t.push(...serverTimingPhp(p)); // #716: php is wall time at I/O points, not CPU (the desc says so)
		out.headers.set('server-timing', t.join(', '));
		out.headers.set('x-perf-worker', JSON.stringify({ colo: (req.cf && req.cf.colo) || null, iso: ISOLATE_ID }));
	} catch {}
	return out;
}
