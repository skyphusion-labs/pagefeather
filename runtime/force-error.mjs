// PROBE for #1373, never merged. It answers the question: does stale-if-error=0 on the stored guest copy stop the
// edge from serving that copy when the Worker answers 500 or throws? Both switches are site vars that no release has.
//
//   FORCE_ERROR=on  a request with x-pf-force-token (the SPIKE_TOKEN value) and x-pf-force-error: 500|throw is
//                   answered so, in whichever entrypoint runs it. The header name has "token", so wrangler tail
//                   redacts it. It is not x-spike-token, so a guest-shaped request still goes to Pages.
//   PROBE_SIE0=on   the stored copy gets stale-if-error=0.
import { tokensEqual } from './token-equal.mjs';

export async function forceErrorMode(env, req) {
	if (!env || env.FORCE_ERROR !== 'on') return null;
	const mode = req.headers.get('x-pf-force-error');
	if (mode !== '500' && mode !== 'throw') return null;
	return (await tokensEqual(req.headers.get('x-pf-force-token'), env.SPIKE_TOKEN)) ? mode : null;
}

export function forcedAnswer() {
	return new Response('pf-1373 forced 500\n', {
		status: 500,
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'private, no-store',
			'cloudflare-cdn-cache-control': 'no-store',
			'x-pf-forced': '500',
		},
	});
}

// Called after pageCacheHeaders, on the answer's own headers. An answer the edge does not keep is left alone.
// Cloudflare does not send the stored directive on, so with FORCE_ERROR=on it is echoed in x-pf-edge-cc: proof of
// which arm stored the copy a later request is given.
export function probeStored(env, out) {
	let v = out.get('cloudflare-cdn-cache-control');
	if (!env || !v || v === 'no-store') return;
	if (env.PROBE_SIE0 === 'on') {
		v = `${v}, stale-if-error=0`;
		out.set('cloudflare-cdn-cache-control', v);
	}
	if (env.FORCE_ERROR === 'on') out.set('x-pf-edge-cc', v);
}
