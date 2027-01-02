// The test entry for b-dosql: runtime/index.js with both invocations and each alarm marked (wrap.mjs).
import runtime, { PhpRuntime as Base } from '../../runtime/index.js';
import BUILD_ID from '../../runtime/build/build-id.js';
import { alarmed, marked } from './wrap.mjs';

const gateway = { n: 0 };
const object = { n: 0 };
const about = (o) => ({ obj: String(o.ctx.id).slice(0, 8), build: String(BUILD_ID) }); // which object, which code

export * from '../../runtime/index.js';
export class PhpRuntime extends Base {
	fetch(req) {
		return marked('object', object, req, this.env, () => super.fetch(req), undefined, about(this));
	}
	alarm(info) {
		return alarmed(() => super.alarm(info), about(this));
	}
}
export default { ...runtime, fetch: (req, env, ctx) => marked('gateway', gateway, req, env, () => runtime.fetch(req, env, ctx)) };
