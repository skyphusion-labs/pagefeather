// The test-only wrapper of the two entries. It says which upload (nonce) and which isolate request (seq) answered.
// It changes no answer: it adds one response header and one log line, and only for a request that carries x-perf-id
// and the site's operator token. A visitor gets no mark and makes no line. On b-dosql each alarm makes one line too.
import { tokensEqual } from '../../runtime/token-equal.mjs';

const ID = /^[A-Za-z0-9_.-]{1,64}$/;
export const HEADER = Object.freeze({ gateway: 'x-cold-gateway', object: 'x-cold-object' });

/**
 * counter is one object per isolate and per place, so seq 1 is the first request that this isolate got there.
 * more: what else the place knows about itself, for the header and the line.
 */
export async function marked(at, counter, req, env, run, log = console.log, more = {}) {
	const seq = ++counter.n;
	const id = req.headers.get('x-perf-id');
	if (!id || !ID.test(id) || !(await tokensEqual(req.headers.get('x-spike-token'), env && env.SPIKE_TOKEN))) return run();
	const mark = { nonce: String(env.COLD_NONCE || 'none'), seq, ...more };
	log(JSON.stringify({ m: 'cold', id, at, ...mark })); // before the work, so a request that dies still has its line
	const res = await run();
	if (res.status === 101 || res.webSocket) return res;
	const out = new Response(res.body, res);
	out.headers.set(HEADER[at], JSON.stringify(mark));
	return out;
}

/** An alarm has no request and no id. Its line has the object's tag, so it can be told from another object's alarm. */
export function alarmed(run, more, log = console.log) {
	log(JSON.stringify({ m: 'cold-alarm', ...more })); // before the work, so an alarm that dies still has its line
	return run();
}
