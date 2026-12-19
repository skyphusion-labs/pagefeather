// The hand-authored Env of pf-box-log: every binding in wrangler.toml, and nothing else (TM-BS1219 N2).
// No secret, no var, no service, no D1, no R2. tests/static.test.mjs fails when a binding exists in one and not the other.
interface Env {
  /** KV namespace pf-box-log-live: `box:<stem>` = {"h": sha256hex(bearer), "run": <run id>}, written by START, deleted by teardown. */
  BOXLOG_LIVE: KVNamespace;
  /** Ratelimit binding: 12 requests per 60 s, keyed by stem. */
  BOXLOG_RATE: RateLimit;
}
