// The Worker entry of the #4380 repeat, for approach A. The same file on every arm.
import runtime, { Pages as RuntimePages } from '../../runtime/index-a-lean.js';
import { LeanMysql } from '../../runtime/mysql-lean.js';
import { gate } from './gate.mjs';
import { observe } from './observer.mjs';
import { probe } from './probe.mjs';

export * from '../../runtime/index-a-lean.js';
const probed = probe();
// #4408: the cached entrypoint of the runtime, with lines of its own. A local export wins over the star export.
export class Pages extends RuntimePages {
	fetch(req) {
		return probed('pages', this.env, req, () => super.fetch(req));
	}
}
// Spread first: queue and scheduled of the runtime stay. fetch is the gate's.
const site = observe({ ...runtime, ...gate(runtime) }, LeanMysql);
export default { ...site, fetch: (req, env, ctx) => probed('default', env, req, () => site.fetch(req, env, ctx)) };
