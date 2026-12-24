// #4408 live check, only with GATE_PAGES "on". Two things the observer does not see.
// 1. Start, abort and settle lines of the cached Pages entrypoint, by the same request id.
// 2. For a request with x-pf-beat: does a timer of the invocation still fire after its client left? A tick is logged
//    from the timer, and the count is also held in memory and printed by the next request on the same isolate,
//    because a line of a cancelled invocation may be lost.
// It logs the request id, entry, times, counts and a numeric status. Nothing else.
import { ID_RE } from './observer.mjs';

export const TICKS = 40;

export function probe({ now = () => Date.now(), log = (line) => console.log(line), iso = null, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
	const beats = new Map();
	let isolate = iso;
	const emit = (line) => log(JSON.stringify({ ...line, iso: isolate, t: now() }));
	return (entry, env, req, run) => {
		const id = req.headers.get('x-perf-id');
		if (env.GATE_PAGES !== 'on' || !id || !ID_RE.test(id)) return run();
		isolate ??= Math.random().toString(36).slice(2, 8);
		for (const b of beats.values()) emit({ m: 'beat', at: 'state', id: b.id, entry: b.entry, n: b.n, ageMs: now() - b.last, done: b.done });
		const pages = entry === 'pages';
		if (pages) emit({ m: 'pages', at: 'start', id });
		const onAbort = () => emit({ m: 'pages', at: 'abort', id });
		if (pages) req.signal?.addEventListener('abort', onAbort, { once: true });
		let beat = null;
		if (req.headers.get('x-pf-beat') === '1') {
			beat = { id, entry, n: 0, last: now(), done: false, timer: null };
			beats.set(entry + ' ' + id, beat);
			const tick = () => {
				beat.n++;
				beat.last = now();
				emit({ m: 'beat', at: 'tick', id, entry, n: beat.n });
				if (beat.n < TICKS) beat.timer = setTimer(tick, 1000);
			};
			beat.timer = setTimer(tick, 1000);
		}
		const settle = (status) => {
			req.signal?.removeEventListener('abort', onAbort);
			if (beat) {
				beat.done = true;
				clearTimer(beat.timer);
			}
			if (pages) emit({ m: 'pages', at: 'settle', id, status });
		};
		const response = run();
		response.then((res) => settle(res.status), () => settle(0));
		return response;
	};
}
