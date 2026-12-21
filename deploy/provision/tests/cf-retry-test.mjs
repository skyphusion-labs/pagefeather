// cfRetryFetch and cfFetch (deploy/provision/cf.mjs) against every case of deploy/lib/cf-retry-vectors.json (#2078).
// A fake fetchImpl answers each case's answers in order; the sleeps are recorded, not slept. Each case checks the
// requests sent, the waits, what the caller sees, one log line per retry with method, masked path, code and try, and
// that no line holds the token. CF_MJS points it at another copy (the mutation runs).
//   node deploy/provision/tests/cf-retry-test.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

for (const k of ['CF_RETRY_TRIES', 'CF_RETRY_BASE_S', 'CF_RETRY_AFTER_MAX_S']) delete process.env[k]; // the vectors are the defaults
const here = dirname(fileURLToPath(import.meta.url));
const mod = await import(pathToFileURL(process.env.CF_MJS || join(here, '..', 'cf.mjs')).href);
const vec = JSON.parse(readFileSync(join(here, '..', '..', 'lib', 'cf-retry-vectors.json'), 'utf8'));
const TOKEN = 'tok-SECRET-2078';
const PATH = '/accounts/0123abcd/workers/scripts/wp-one?x=1';
let fails = 0;
const check = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) console.log(`ok   ${name}`); else { fails++; console.log(`FAIL ${name}: got ${g}, want ${w}`); }
};
const ERR = {
  connect: () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
  timeout: () => Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
  drop: () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }),
};
const fakeFetch = (answers, sent, via) => async (url, init) => {
  if (via === 'cfFetch') check(`cfFetch: ${init.method} attempt ${sent.length + 1} refuses redirects`, init.redirect, 'manual');
  sent.push(init.method);
  const a = answers[Math.min(sent.length, answers.length) - 1];
  if (a.error) throw ERR[a.error]();
  const headers = new Headers();
  if (a.retry_after) headers.set('retry-after', a.retry_after);
  return new Response(a.body || null, { status: a.status, headers });
};

for (const via of ['cfRetryFetch', 'cfFetch']) {
  for (const c of vec.cases) {
    const sent = [], sleeps = [], logs = [];
    const opts = { fetchImpl: fakeFetch(c.answers, sent, via), idempotent: Boolean(c.idempotent), sleep: async (ms) => { sleeps.push(ms / 1000); }, log: (m) => logs.push(m) };
    let seen;
    try {
      if (via === 'cfRetryFetch') {
        const r = await mod.cfRetryFetch(`${mod.CF_API}${PATH}`, { method: c.method, headers: { authorization: `Bearer ${TOKEN}` } }, opts);
        seen = ['status', r.status];
      } else {
        const r = await mod.cfFetch(TOKEN, c.method, PATH, { ...opts, body: c.method === 'GET' ? undefined : {} });
        seen = ['status', r.status];
      }
    } catch (e) {
      seen = ['error', mod.cfErrorKind(e)];
      if (via === 'cfFetch' && c.expect.status === 307) seen = ['refused', e.message];
    }
    const ex = c.expect, n = `${via}: ${c.name}`;
    check(`${n}: requests sent`, sent.length, ex.tries);
    check(`${n}: waits`, sleeps, ex.sleeps);
    if (via === 'cfFetch' && ex.status === 307) check(n, seen, ['refused', 'Cloudflare API answered a redirect (refused)']);
    else if (via === 'cfFetch' && ex.error) check(`${n}: cfFetch throws its safe error`, seen[0], 'error');
    else check(`${n}: the caller sees`, seen, ex.error ? ['error', ex.error] : ['status', ex.status]);
    const retries = logs.filter((m) => m.includes('retrying in'));
    check(`${n}: one log line per retry`, retries.length, ex.sleeps.length);
    retries.forEach((m, i) => {
      const a = c.answers[i];
      const label = a.error ? { connect: 'no connection', timeout: 'a timeout', drop: 'a dropped connection' }[a.error] : `HTTP ${a.status}`;
      check(`${n}: retry line ${i + 1} names method, path, code and try`, m.startsWith(`cf api: ${c.method} /accounts/<acct>/workers/scripts/wp-one answered ${label}`) && m.includes(`try ${i + 1} of 4`), true);
    });
    check(`${n}: no line holds the token, the account id or the query`, logs.some((m) => m.includes(TOKEN) || m.includes('0123abcd') || m.includes('x=1')), false);
  }
}
for (const status of [0, 300, 301, 302, 303, 304, 308, 399]) {
  let attempts = 0, message;
  try {
    await mod.cfFetch(TOKEN, 'GET', PATH, {
      fetchImpl: async () => { attempts++; return { status }; },
      sleep: async () => {}, log: () => {},
    });
  } catch (e) { message = e.message; }
  check(`terminal redirect ${status}`, [attempts, message], [1, 'Cloudflare API answered a redirect (refused)']);
}
for (const when of ['before fetch', 'during fetch', 'during backoff']) {
  const controller = new AbortController();
  const reason = new Error('caller cancelled');
  const sent = [], logs = [];
  const init = { signal: controller.signal };
  if (when === 'before fetch') controller.abort(reason);
  let seen;
  try {
    await mod.cfRetryFetch(`${mod.CF_API}${PATH}`, init, {
      fetchImpl: async (_url, { signal }) => {
        sent.push(1);
        if (when === 'during fetch') {
          controller.abort(reason);
          throw signal.reason;
        }
        return new Response('', { status: 503 });
      },
      baseMs: 0,
      log: (m) => {
        logs.push(m);
        if (when === 'during backoff') {
          queueMicrotask(() => controller.abort(reason));
        }
      },
    });
  } catch (error) { seen = error; }
  check(`${when}: cancellation returns the caller's reason`, seen === reason, true);
  check(`${when}: cancellation prevents any further attempt`, sent.length, when === 'before fetch' ? 0 : 1);
  check(`${when}: cancellation itself is never logged as a retry`, logs.length, when === 'during backoff' ? 1 : 0);
}

for (const prefix of ['\n', '\r', '\t', ' ']) {
  let sent = 0, error;
  try {
    await mod.cfFetch(prefix + TOKEN, 'GET', PATH, {
      fetchImpl: async () => { sent++; return new Response('{}'); },
    });
  } catch (e) { error = e.message; }
  check(`token with leading ${JSON.stringify(prefix)} is refused before fetch`, [error, sent], [mod.BAD_TOKEN_SHAPE, 0]);
}
check('the token shape still allows trailing shell whitespace', mod.cfTokenShapeOk(TOKEN + '\n'), true);
console.log(`cf.mjs retry: ${fails} failure(s)`);
process.exit(fails ? 1 : 0);
