// A preload (node --import) for the CLI processes of site-add-client.mjs (#4332).
//
// With PF_CLIENT_PROVIDER, fetch is a small stand-in for one Cloudflare account and its
// sites. Its state is in that JSON file, because the add, the inspect and the finish are
// separate processes. It is no proof for a real account. A request that it does not know
// gets a 404.
//
// PF_CLIENT_FAULT seeds one fault, with the stand-in or with a real account:
//   kill-after-upload  after the answer to the site script upload, SIGKILL the process in
//                      the file PF_CLIENT_SERVICE_PID, the supervisor and this process. One
//                      time only: not when the file <pid file>.killed is there
//   refuse-reserve     the reservation of the site name is answered 403 and is not sent
//
// PF_CLIENT_RESOURCES names a file of mode 600. Each create of this process is written there
// before it is sent (kind and name) and after the answer (the exact id, or the creation date
// of a bucket), so that the cleanup needs no search by name. If the write before the create
// fails, the create is not sent. An error after the answer does not change the answer: it is
// one line on stderr, and the record keeps the name only.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { staticResponse } from '../../deploy/provision/tests/static-fixture.mjs';

const stateFile = process.env.PF_CLIENT_PROVIDER, fault = process.env.PF_CLIENT_FAULT;
const recordFile = process.env.PF_CLIENT_RESOURCES;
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
    const file = staticResponse(url);
    if (file) return file;
    if (url.pathname === '/wp-login.php') {
      if (method === 'GET') return new Response('<html>', { status: 200 });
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
    state.workers[name] = { name, tags, id: crypto.randomUUID().replaceAll('-', '') };
    save();
    return good(state.workers[name]);
  }
  const workerId = path.match(/^\/workers\/workers\/([^/]+)$/)?.[1];
  if (workerId) {
    const found = Object.values(state.workers).find(one => one.id === workerId || one.name === workerId);
    if (!found) return bad(404, 10007);
    if (method === 'DELETE') {
      delete state.scripts[found.name];
      delete state.workers[found.name];
      save();
      return good({});
    }
    return good(found);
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
    state.dates = { ...state.dates, [name]: new Date().toISOString() };
    save();
    return good({ name, creation_date: state.dates[name] });
  }
  if (/^\/r2\/buckets\/[^/]+\/objects$/.test(path)) return good({ objects: [] });
  if (bucket) {
    if (method === 'DELETE') {
      state.buckets = state.buckets.filter(name => name !== bucket);
      save();
      return good({});
    }
    return state.buckets.includes(bucket) ? good({ name: bucket, creation_date: state.dates?.[bucket] }) : bad(404, 10006);
  }
  appendFileSync(stateFile + '.requests', 'UNKNOWN ' + method + ' ' + path + url.search + '\n');
  return bad(404, 7000);
}

// The create that a request is, or null: its kind, its account and its name.
function creating(url, method, body) {
  const [, id, path] = url.pathname.match(/^\/client\/v4\/accounts\/([0-9a-f]{32})(\/.*)$/) ?? [];
  if (url.host !== 'api.cloudflare.com' || !id) return null;
  const probe = method === 'PUT' && path.match(/^\/workers\/scripts\/(pf-plancheck-[^/]+)$/)?.[1];
  if (probe) return { kind: 'probe', account: id, name: probe };
  const kind = method === 'POST' && { '/workers/workers': 'worker', '/r2/buckets': 'bucket',
    '/storage/kv/namespaces': 'kv' }[path];
  if (!kind) return null;
  const asked = JSON.parse(body);
  return { kind, account: id, name: asked.name ?? asked.title };
}

function note(made, found) {
  const all = JSON.parse(readFileSync(recordFile, 'utf8'));
  let item = all.resources.find(one => one.kind === made.kind && one.account === made.account && one.name === made.name);
  if (!item) all.resources.push(item = { ...made });
  Object.assign(item, found);
  writeFileSync(recordFile + '.tmp', JSON.stringify(all, null, 2), { mode: 0o600 });
  renameSync(recordFile + '.tmp', recordFile);
}

if (stateFile || fault || recordFile) {
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input), method = options.method ?? 'GET';
    const send = () => stateFile ? account(url, method, options.body) : real(input, options);
    if (fault === 'refuse-reserve' && method === 'POST' && /\/workers\/workers$/.test(url.pathname)) return bad(403, 10000);
    const made = recordFile ? creating(url, method, options.body) : null;
    if (made) note(made);
    const response = await send();
    if (made && made.kind !== 'probe' && response.ok) {
      // The resource is there now. A rejected fetch would tell the CLI that it is not.
      try {
        const result = (await response.clone().json()).result ?? {};
        if (made.kind !== 'bucket') note(made, { id: result.id });
        else {
          // An answer with no date is followed by one read of the bucket that was just made.
          let created = result.creation_date;
          if (!created) {
            const one = new URL(url + '/' + made.name);
            const read = stateFile ? await account(one, 'GET') : await real(one, { headers: options.headers, redirect: 'manual' });
            created = (await read.json()).result?.creation_date;
          }
          note(made, { created });
        }
      } catch {
        // No message of the error: it can hold a part of the answer.
        process.stderr.write(`site-add record: the identity of ${made.kind} ${made.name} is not recorded\n`);
      }
    }
    if (fault === 'kill-after-upload' && method === 'PUT' && response.ok &&
        !existsSync(process.env.PF_CLIENT_SERVICE_PID + '.killed') &&
        /\/workers\/scripts\/(?!pf-plancheck-)[^/]+$/.test(url.pathname)) {
      // The pids first, so that the client can show that the two are gone.
      writeFileSync(process.env.PF_CLIENT_SERVICE_PID + '.killed',
        JSON.stringify({ supervisor: process.ppid, cli: process.pid }));
      process.kill(Number(readFileSync(process.env.PF_CLIENT_SERVICE_PID, 'utf8')), 'SIGKILL');
      process.kill(process.ppid, 'SIGKILL');
      process.kill(process.pid, 'SIGKILL');
    }
    return response;
  };
}
