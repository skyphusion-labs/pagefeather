// Provisioning Worker, two hardened front doors over one inverted-cfg core (#182).
// Path A: the authenticated operator sends kind/name/domain (and for kind a,
// Hyperdrive + placement after auth). The Worker builds bindings and code.
// See server-config.mjs, demo.mjs, and HARDENING.md. Lead owns the deploy gate.
//
//   Path A (private): POST /         operator bearer, kind wp|a (CLI parity).
//   Path B (public):  POST /demo     Turnstile, demo-tier b-dosql only, ephemeral.
import { provisionSite } from './provision.mjs';
import { PASSWORD_UNCONFIRMED_NOTE, PASSWORD_MAY_BE_STORED_NOTE } from './ops.mjs';
import { readSite } from './registry.mjs';
import { postInstallCheck } from './site-check.mjs';
import { versionsFlagOn } from './hyperdrive-gate.mjs';
import {
  authorize, enforceRateLimit, callerKey,
  validateRequest, selectToken, deriveTarget, buildServerCfg, BadRequest, UpstreamError,
  verifyTurnstile, validatePublicRequest,
  refuseImpossibleOperatorPlan, parseOperatorApproachA, assertApproachAHyperdrive, resolveApproachAProvider,
} from './server-config.mjs';
import {
  assignDemoName, DEMO_TTL_MS, DEMO_MAX_PER_IP_PER_HOUR, DEMO_MAX_GLOBAL_PER_HOUR, DEMO_MAX_CONCURRENT,
} from './shared.mjs';
import { checkDemoRate, bumpDemoRate, demoConcurrency, reapExpiredDemos } from './demo.mjs';
import { callDemoGate } from './demo-gate.mjs';

// The Durable Object class for the DEMO_GATE binding (wrangler.demo.toml).
export { DemoGate } from './demo-gate.mjs';

// Path A env. PROVISION_AUTH is enforced by authorize() (fail closed to 401).
// ONE restricted token (#214): the c1 'shop' path and its elevated token are gone,
// so the Worker holds no token-minting or Containers capability.
const PATH_A_ENV = ['CF_ACCOUNT_ID', 'WP_PROVISION_TOKEN', 'WFP_KV_ID', 'WFP_BASES', 'RATE_LIMITER', 'BUNDLES'];
// Path B env. NO operator token, NO SHOP token (the public path is never elevated),
// NO RATE_LIMITER (it uses the DEMO_KV counter and the DEMO_GATE object).
// TURNSTILE_SECRET gates it.
const PATH_B_ENV = ['CF_ACCOUNT_ID', 'WP_PROVISION_TOKEN', 'WFP_KV_ID', 'WFP_BASES', 'BUNDLES', 'TURNSTILE_SECRET', 'DEMO_KV', 'DEMO_GATE', 'DEMO_BASE'];

const json = (obj, status) => Response.json(obj, { status });

// The post-install check's timing (pagefeather#1767). A test seam only: nothing a request carries reaches it. About 10 subrequests,
// up to 10 more while a new hostname starts to answer (waitMs / retryMs). noSiteWaitMs (pagefeather#1784): a 404 no-site (the site map
// entry has not reached the edge; KV can lag a write by about 60 s) is waited on up to 75 s (60 s plus margin), about 25 more
// subrequests at 3 s; the request has no wall-clock cap while the caller waits (CPU time is what the plan limits), and the paid plan's
// subrequest limit is 10,000 (docs/guide/cost.md). Past it the reply says "not reachable yet" (check.pending), never FAILED.
export const POST_CHECK = { timeoutMs: 15000, waitMs: 30000, retryMs: 3000, settleMs: 2000, noSiteWaitMs: 75000 };

// pagefeather#4031: an unconfirmed password never goes out without the words that say so.
const passwordNote = (r) => (r.admin && r.admin.unconfirmedPassword ? { passwordNote: r.passwordMayBeStored ? PASSWORD_MAY_BE_STORED_NOTE : PASSWORD_UNCONFIRMED_NOTE } : {});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== 'POST') {
      return new Response('POST / (operator) or POST /demo (public demo), JSON\n', { status: 405 });
    }
    if (url.pathname === '/demo') return handleDemo(request, env);
    return handleOperator(request, env);
  },

  // The reaper: a cron/alarm fires this; it tears down every EXPIRED demo fully.
  async scheduled(event, env, ctx) {
    const run = reapExpiredDemos(env);
    if (ctx && ctx.waitUntil) ctx.waitUntil(run);
    return run;
  },
};

// ---- Path A: private operator provisioning ----------------------------------
async function handleOperator(request, env) {
  if (!(await authorize(request, env))) return json({ ok: false, error: 'unauthorized' }, 401);
  const missing = PATH_A_ENV.filter((k) => !env[k]);
  if (missing.length) return json({ ok: false, error: `the Worker is missing: ${missing.join(', ')}` }, 500);
  if (!(await enforceRateLimit(env, callerKey(request)))) return json({ ok: false, error: 'rate limited' }, 429);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'body is not JSON' }, 400); }
  let req;
  try {
    // Path A: wp (b-dosql) and a (Hyperdrive), same kinds as cli.mjs (#431 Worker slice).
    req = validateRequest(body, { kinds: ['wp', 'a'] });
    refuseImpossibleOperatorPlan(body, req.kind);
  } catch (e) { return json({ ok: false, error: e.message }, 400); }

  try {
    const ctx = { acct: env.CF_ACCOUNT_ID, token: selectToken(env, req.kind), dispatcher: env.DISPATCHER };
    const target = deriveTarget(env, req);
    const existing = await readSite(ctx, { kvId: target.kvId, hostname: target.hostname });
    if (existing && typeof existing.script === 'string' && existing.provisioning === undefined) { // a marked entry is half-made (#1776): the core decides
      const admin = existing.adminUrl ? { url: existing.adminUrl, user: existing.adminUser || 'admin' } : undefined;
      return json({ ok: true, provisioned: existing.kind, name: req.name, script: existing.script, hostname: target.hostname, existing: true, installed: !!existing.installed, admin }, 200);
    }
    let aOpts = {};
    if (req.kind === 'a') {
      aOpts = parseOperatorApproachA(body, req.name);
      const hd = await assertApproachAHyperdrive(ctx, aOpts.hyperdriveId);
      // #1722: the provider (and with it the sql_mode and the versions default) from the body and the origin host.
      const provider = resolveApproachAProvider(aOpts.provider, hd.host);
      if (provider !== undefined) aOpts.provider = provider; else delete aOpts.provider;
    }
    const cfg = await buildServerCfg(env, { ...req, ...aOpts });
    const r = await provisionSite(ctx, cfg);
    const reply = { ok: true, provisioned: r.kind, name: r.name, script: r.script, hostname: r.hostname, existing: !!r.existing, installed: !!r.installed, admin: r.admin, ...passwordNote(r), ...(r.cacheWarning ? { cacheWarning: r.cacheWarning } : {}) };
    // #1767: judge a NEW site as the operator and as a visitor, with the token the core minted (it is in cfg, never in the reply).
    // An existing site is not checked (its token is not known here). A red check leaves the site and the reply stays 200.
    if (!r.existing) {
      reply.check = await postInstallCheck({
        hostname: r.hostname, token: cfg.secrets && cfg.secrets.SPIKE_TOKEN, kind: r.kind,
        woo: undefined, versionsOn: versionsFlagOn(cfg.resourceBindings), ...POST_CHECK,
      });
    }
    return json(reply, 200);
  } catch (e) {
    if (e instanceof BadRequest) return json({ ok: false, error: e.message }, 400);
    if (e instanceof UpstreamError) return json({ ok: false, error: e.message }, e.status || 502);
    return json({ ok: false, error: e.message }, 500);
  }
}

// ---- Path B: public demo provisioning ---------------------------------------
// Turnstile-gated, demo-tier b-dosql only, worker-assigned name, rate + concurrency
// capped, ephemeral (TTL + reaper). It uses ONLY the restricted WP token and never
// the elevated SHOP token, so the public path cannot mint an account token.
async function handleDemo(request, env) {
  const missing = PATH_B_ENV.filter((k) => !env[k]);
  if (missing.length) return json({ ok: false, error: `the demo Worker is missing: ${missing.join(', ')}` }, 500);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'body is not JSON' }, 400); }
  const ip = callerKey(request);

  // 1. Turnstile, fail closed, BEFORE anything else.
  const token = (body && typeof body === 'object' && body.turnstileToken) || request.headers.get('cf-turnstile-response');
  if (!(await verifyTurnstile(env, token, ip))) return json({ ok: false, error: 'turnstile verification failed' }, 403);

  // 2. Kind cap: demo tier is b-dosql blog only.
  let pub;
  try { pub = validatePublicRequest(body); } catch (e) { return json({ ok: false, error: e.message }, 400); }

  // 3. Rate limit, per-IP AND global.
  const rate = await checkDemoRate(env, ip, { perIpPerHour: DEMO_MAX_PER_IP_PER_HOUR, globalPerHour: DEMO_MAX_GLOBAL_PER_HOUR });
  if (!rate.ok) return json({ ok: false, error: `rate limited (${rate.scope})` }, 429);

  // 4. Concurrency cap (the primary spend bound).
  const ctx = { acct: env.CF_ACCOUNT_ID, token: env.WP_PROVISION_TOKEN, dispatcher: env.DISPATCHER };
  const live = await demoConcurrency(ctx, { kvId: env.WFP_KV_ID });
  if (live >= DEMO_MAX_CONCURRENT) return json({ ok: false, error: 'demo capacity full' }, 503);

  // 5. The gate (demo-gate.mjs): the KV reads above can be stale, so the rate and
  // concurrency caps are decided here, in one Durable Object, as one step.
  const gate = await callDemoGate(env, '/reserve', { ip, ttlMs: DEMO_TTL_MS });
  if (!gate.ok) {
    if (gate.scope === 'ip' || gate.scope === 'global') return json({ ok: false, error: `rate limited (${gate.scope})` }, 429);
    return json({ ok: false, error: 'demo capacity full' }, 503);
  }

  // Commit: count this demo against the rate budget, then provision it.
  try {
    await bumpDemoRate(env, ip);
    const name = assignDemoName();            // worker-assigned, never the caller's
    const expiresAt = Date.now() + DEMO_TTL_MS;
    const cfg = await buildServerCfg(env, { kind: pub.kind, name, domain: env.DEMO_BASE, demo: true, expiresAt });
    const r = await provisionSite(ctx, cfg);
    return json({ ok: true, demo: true, name, hostname: r.hostname, expiresAt, ttlMs: DEMO_TTL_MS, installed: !!r.installed, admin: r.admin, ...passwordNote(r), ...(r.cacheWarning ? { cacheWarning: r.cacheWarning } : {}) }, 200);
  } catch (e) {
    // No demo was made, so its slot is free again (the rate count stays).
    await callDemoGate(env, '/release', { slot: gate.slot });
    return json({ ok: false, error: e.message }, e instanceof BadRequest ? 400 : 500);
  }
}
