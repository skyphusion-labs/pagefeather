// A preload (node --import) for the CLI processes of site-add-client.mjs (#4332).
//
// With PF_CLIENT_PROVIDER, fetch is a small stand-in for one Cloudflare account and its
// sites. Its state is in that JSON file, because the add, the inspect and the finish are
// separate processes. It is no proof for a real account. A request that it does not know
// gets a 404.
//
// PF_CLIENT_FAULT seeds one fault, with the stand-in or with a real account:
//   kill-after-upload  after the answer to the site script upload, SIGKILL the process in
//                      the file PF_CLIENT_SERVICE_PID, the supervisor and this process
//   refuse-reserve     the reservation of the site name is answered 403 and is not sent
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const stateFile = process.env.PF_CLIENT_PROVIDER, fault = process.env.PF_CLIENT_FAULT;
const real = globalThis.fetch;

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const good = result => reply(200, { success: true, errors: [], messages: [], result });
const bad = (status, code) => reply(status, { success: false, errors: [{ code, message: 'fixture refusal' }], result: null });

async function account(url, method, body) {
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  const save = () => writeFileSync(stateFile, JSON.stringify(state));
  appendFileSync(stateFile + '.requests', method + ' ' + url.host + url.pathname + '\n');
  if (url.host !== 'api.cloudflare.com') {
    if (!state.scripts[url.host.split('.')[0]]) return new Response('', { status: 404 });
    if (url.pathname === '/wp-login.php') {
      return new Response('', { status: 302, headers: { 'set-cookie': 'wordpress_logged_in_x=1; path=/', location: '/wp-admin/' } });
    }
    if (url.pathname === '/wp-json/wc/store/v1/products') return new Response('{}', { status: 404 });
    if (url.pathname === '/_ocversions') return reply(200, { ok: true, table: true, complete: true });
    if (url.pathname === '/_install') return reply(200, { out: JSON.stringify({ installed: true, user_id: 1 }), ms: 1 });
    return new Response('<html>', { status: 200, headers: { 'x-d1-failures': '0', 'cf-cache-status': 'HIT' } });
  }
  const path = url.pathname.replace(/^\/client\/v4\/accounts\/[0-9a-f]{32}/, '');
  const [, script, rest = ''] = path.match(/^\/workers\/scripts\/([^/]+)(\/.*)?$/) ?? [];
  const bucket = path.match(/^\/r2\/buckets\/([^/]+)$/)?.[1];
  if (path === '/workers/subdomain') return good({ subdomain: 'fixture' });
  if (path === '/workers/workers') {
    if (method === 'GET') return good(Object.values(state.workers));
    const { name, tags } = JSON.parse(body);
    if (state.workers[name]) return bad(409, 10040);
    state.workers[name] = { name, tags, id: 'a'.repeat(32) };
    save();
    return good(state.workers[name]);
  }
  if (path === '/workers/scripts') {
    const tag = /tags=([^:]+):yes/.exec(url.search)?.[1];
    return good(Object.entries(state.scripts).filter(([, one]) => !tag || one.tags.includes(tag)).map(([id]) => ({ id })));
  }
  if (path === '/workers/dispatch/namespaces' || path === '/pages/projects' || path === '/storage/kv/namespaces') return good([]);
  if (path === '/mtls_certificates') return good([]);
  if (script) {
    const one = state.scripts[script];
    if (rest === '/settings') {
      if (!one) return bad(404, state.workers[script] ? 10222 : 10007);
      return good({ tags: one.tags, compatibility_date: '2026-01-01' });
    }
    if (rest === '/assets-upload-session') return good({ jwt: 'fixture', buckets: [] });
    if (rest === '/subdomain') return good({ enabled: true });
    if (rest === '/deployments') {
      return one ? good({ deployments: [{ id: 'd1', created_on: '2026-01-01T00:00:00Z', versions: [{ version_id: 'v1', percentage: 100 }] }] })
        : bad(404, 10007);
    }
    if (rest === '/versions/v1') return good({ resources: { bindings: one.bindings } });
    if (!rest && method === 'GET') return one ? good({ id: script }) : bad(404, 10007);
    if (!rest && method === 'DELETE') {
      delete state.scripts[script];
      delete state.workers[script];
      save();
      return good({});
    }
    if (!rest && method === 'PUT') {
      const metadata = JSON.parse(await body.get('metadata').text());
      state.scripts[script] = { tags: metadata.tags ?? [], bindings: (metadata.bindings ?? [])
        .map(item => item.type === 'secret_text' ? { type: item.type, name: item.name } : item) };
      save();
      return good({ id: script });
    }
  }
  if (path === '/r2/buckets' && method === 'GET') return good({ buckets: state.buckets.map(name => ({ name })) });
  if (path === '/r2/buckets') {
    const { name } = JSON.parse(body);
    if (state.buckets.includes(name)) return bad(409, 10004);
    state.buckets.push(name);
    save();
    return good({ name });
  }
  if (/^\/r2\/buckets\/[^/]+\/objects$/.test(path)) return good({ objects: [] });
  if (bucket) {
    if (method === 'DELETE') {
      state.buckets = state.buckets.filter(name => name !== bucket);
      save();
      return good({});
    }
    return state.buckets.includes(bucket) ? good({ name: bucket }) : bad(404, 10006);
  }
  appendFileSync(stateFile + '.requests', 'UNKNOWN ' + method + ' ' + path + url.search + '\n');
  return bad(404, 7000);
}

if (stateFile || fault) {
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method ?? 'GET';
    const send = () => stateFile ? account(url, method, options.body) : real(input, options);
    if (fault === 'refuse-reserve' && method === 'POST' && /\/workers\/workers$/.test(url.pathname)) return bad(403, 10000);
    const response = await send();
    if (fault === 'kill-after-upload' && method === 'PUT' && response.ok &&
        /\/workers\/scripts\/(?!pf-plancheck-)[^/]+$/.test(url.pathname)) {
      process.kill(Number(readFileSync(process.env.PF_CLIENT_SERVICE_PID, 'utf8')), 'SIGKILL');
      process.kill(process.ppid, 'SIGKILL');
      process.kill(process.pid, 'SIGKILL');
    }
    return response;
  };
}
