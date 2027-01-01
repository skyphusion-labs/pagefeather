// The test entry for b-dosql: runtime/index.js with both invocations marked (wrap.mjs).
import runtime, { PhpRuntime as Base } from '../../runtime/index.js';
import { marked } from './wrap.mjs';

const gateway = { n: 0 };
const object = { n: 0 };

export * from '../../runtime/index.js';
export class PhpRuntime extends Base {
	fetch(req) {
		return marked('object', object, req, this.env, () => super.fetch(req));
	}
}
export default { ...runtime, fetch: (req, env, ctx) => marked('gateway', gateway, req, env, () => runtime.fetch(req, env, ctx)) };
