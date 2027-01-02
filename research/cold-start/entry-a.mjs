// The test entry for approach A: runtime/index-a-lean.js with the Worker marked (wrap.mjs). PHP runs in the Worker.
import runtime from '../../runtime/index-a-lean.js';
import BUILD_ID from '../../runtime/build/build-id.js';
import { marked } from './wrap.mjs';

const gateway = { n: 0 };

export * from '../../runtime/index-a-lean.js';
export default { ...runtime, fetch: (req, env, ctx) => marked('gateway', gateway, req, env, () => runtime.fetch(req, env, ctx), undefined, { build: String(BUILD_ID) }) };
