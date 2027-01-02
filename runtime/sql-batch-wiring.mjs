// pagefeather#5264: D1 runs the writes of an ALTER TABLE as one batch (php/patch-plan.py). Only a D1 binding has batch().
// Bunny Database has its own define (research/bunny-edge/site.mjs). Deno and an external MySQL keep one statement at a time.
export function sqlBatchDefine(env, hasDbHandler) {
	return env.DB_IN_DO !== 'on' && !hasDbHandler && typeof env.DB?.batch === 'function' ? "define('JS_SQL_BATCH', true);" : '';
}
