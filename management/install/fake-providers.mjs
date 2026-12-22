// Test support, not shipped: fake Cloudflare and Bunny APIs behind one fetch function, and a fake
// store on their databases. The shapes are the assumptions of cloudflare.mjs and bunny.mjs. A pass
// here says nothing about the real APIs.
const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });

export function fakeCloud() {
  const state = {
    databases: new Map(), scripts: new Map(), domains: new Map(), pullzones: new Map(),
    calls: [], emptyLists: new Set(), tamper: null, lose: new Set(), refuseWrite: new Set(),
  };
  let next = 100;
  const id = () => String(++next);
  const list = (kind, items) => state.emptyLists.has(kind) ? [] : items;
  const addDatabase = (key, name) => state.databases.set(key, { name, version: 0, writer: null, passkeys: 0, tokens: new Set() });
  const code = value => state.tamper ?? value;

  async function cloudflare(method, path, init) {
    const json = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    let match;
    if ((match = /^\/accounts\/[^/]+\/d1\/database(?:\/([^/?]+))?/.exec(path))) {
      const key = match[1];
      if (!key && method === 'POST') { const made = 'd1-' + id(); addDatabase(made, json.name); return reply(200, { result: { uuid: made } }); }
      if (!key) return reply(200, { result: list('database', [...state.databases].map(([uuid, item]) => ({ uuid, name: item.name }))) });
      if (!state.databases.has(key)) return reply(404);
      if (method === 'DELETE') { state.databases.delete(key); return reply(200, {}); }
      return reply(200, { result: { uuid: key, name: state.databases.get(key).name } });
    }
    if (/\/workers\/subdomain$/.test(path)) return reply(200, { result: { subdomain: 'fake-team' } });
    if (path.startsWith('/zones?name=')) {
      const name = path.slice('/zones?name='.length);
      return reply(200, { result: name === 'example.com' ? [{ id: 'zone1', name }] : [] });
    }
    if ((match = /\/workers\/domains(?:\/([^/?]+))?$/.exec(path))) {
      const key = match[1];
      if (!key && method === 'PUT') { const made = 'dom' + id(); state.domains.set(made, json); return reply(200, { result: { id: made } }); }
      if (!key) return reply(200, { result: list('domain', [...state.domains].map(([domain, item]) => ({ id: domain, hostname: item.hostname }))) });
      if (!state.domains.has(key)) return reply(404);
      if (method === 'DELETE') { state.domains.delete(key); return reply(200, {}); }
      return reply(200, { result: { id: key, ...state.domains.get(key) } });
    }
    if ((match = /\/workers\/scripts(?:\/([^/?]+))?(\/.*)?$/.exec(path))) {
      const [, name, rest] = match;
      if (!name) return reply(200, { result: list('script', [...state.scripts.keys()].map(key => ({ id: key }))) });
      if (method === 'PUT' && !rest) {
        const metadata = JSON.parse(await init.body.get('metadata').text());
        const old = state.scripts.get(name);
        state.scripts.set(name, { bindings: metadata.bindings, code: await init.body.get('service.mjs').text(),
          subdomain: old?.subdomain ?? { enabled: false, previews_enabled: true } });
        return reply(200, {});
      }
      const script = state.scripts.get(name);
      if (!script) return reply(404);
      if (method === 'DELETE') { state.scripts.delete(name); return reply(200, {}); }
      if (rest === '/settings') return reply(200, { result: { bindings: script.bindings } });
      if (rest === '/subdomain') { if (method === 'POST') script.subdomain = json; return reply(200, { result: script.subdomain }); }
      if (rest === '/content/v2') {
        const form = new FormData();
        form.append('service.mjs', new Blob([code(script.code)]), 'service.mjs');
        return new Response(form);
      }
    }
    return reply(400);
  }

  function bunny(method, path, init) {
    const json = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    let match;
    if ((match = /^\/database\/v2\/databases(?:\/([^/?]+))?(\/auth\/[a-z]+)?(\?.*)?$/.exec(path))) {
      const [, key, action, query = ''] = match;
      // The provider refuses a list that names no page.
      if (!key && method === 'GET' && !/^\?page=\d+&per_page=\d+$/.test(query)) return reply(400);
      if (!key && method === 'POST') { const made = 'db_' + id(); addDatabase(made, json.name); return reply(201, { db_id: made }); }
      if (!key) return reply(200, { databases: list('database', [...state.databases].map(([db, item]) => ({ id: db, name: item.name }))) });
      const database = state.databases.get(key);
      if (!database) return reply(404);
      if (action === '/auth/generate') { const token = 'tok-' + id(); database.tokens.add(token); return reply(200, { token }); }
      if (action === '/auth/invalidate') { database.tokens.clear(); return reply(204); }
      if (method === 'DELETE') { state.databases.delete(key); return reply(204); }
      return reply(200, { db: { name: database.name, url: `https://${key}.lite.example/` } });
    }
    if ((match = /^\/compute\/script(?:\/(\d+))?(\/[a-z]+)?(\?.*)?$/.exec(path))) {
      const [, key, rest] = match;
      if (!key && method === 'POST') {
        const made = id(), zone = id();
        state.pullzones.set(zone, { Name: json.Name, Hostnames: [{ Value: json.Name + '.b-cdn.net', IsSystemHostname: true, ForceSSL: true }],
          CacheControlMaxAgeOverride: -1, CacheControlPublicMaxAgeOverride: -1 });
        state.scripts.set(made, { Name: json.Name, variables: new Map(), secrets: new Map(), code: '', published: '' });
        return reply(201, { Id: Number(made), LinkedPullZones: [{ Id: Number(zone), PullZoneName: json.Name }] });
      }
      if (!key) return reply(200, { Items: list('script', [...state.scripts].map(([item, script]) => ({ Id: Number(item), Name: script.Name }))) });
      const script = state.scripts.get(key);
      if (!script) return reply(404);
      if (method === 'DELETE') { state.scripts.delete(key); return reply(204); }
      if (rest === '/variables') { script.variables.set(json.Name, json.DefaultValue); return reply(204); }
      if (rest === '/secrets') { script.secrets.set(json.Name, json.Secret); return reply(204); }
      if (rest === '/code' && method === 'POST') { script.code = json.Code; return reply(204); }
      if (rest === '/publish') { script.published = script.code; return reply(204); }
      if (rest === '/code') return reply(200, { Code: code(script.published) });
      return reply(200, { Id: Number(key), Name: script.Name,
        EdgeScriptVariables: [...script.variables].map(([Name, DefaultValue]) => ({ Name, DefaultValue })) });
    }
    if (path.startsWith('/pullzone/loadFreeCertificate')) return reply(200, {});
    if ((match = /^\/pullzone(?:\/(\d+))?(\/[A-Za-z]+)?(\?.*)?$/.exec(path))) {
      const [, key, action] = match;
      if (!key) return reply(200, { Items: list('pullzone', [...state.pullzones].map(([item, zone]) => ({ Id: Number(item), Name: zone.Name }))) });
      const zone = state.pullzones.get(key);
      if (!zone) return reply(404);
      if (method === 'DELETE') { state.pullzones.delete(key); return reply(204); }
      if (action === '/addHostname') { zone.Hostnames.push({ Value: json.Hostname, ForceSSL: false }); return reply(204); }
      if (action === '/setForceSSL') { zone.Hostnames.find(item => item.Value === json.Hostname).ForceSSL = json.ForceSSL; return reply(204); }
      if (method === 'POST') { Object.assign(zone, json); return reply(200, {}); }
      return reply(200, { Id: Number(key), ...zone });
    }
    return reply(400);
  }

  // A rule is "METHOD path-part". lose: the provider acts and the reply does not arrive.
  const matches = (rules, method, path) => [...rules].some(rule => {
    const [verb, part] = rule.split(' ');
    return verb === method && path.endsWith(part);
  });

  async function fetchImpl(url, init = {}) {
    const { hostname, pathname, search } = new URL(url);
    const method = init.method ?? 'GET';
    const path = pathname.replace(/^\/client\/v4/, '') + search;
    state.calls.push(`${method} ${path}`);
    if (hostname === 'api.cloudflare.com' || hostname === 'api.bunny.net') {
      if (matches(state.refuseWrite, method, path)) return reply(403);
      const response = await (hostname === 'api.bunny.net' ? bunny : cloudflare)(method, path, init);
      if (matches(state.lose, method, path)) throw new TypeError('connection reset');
      return response;
    }
    if (state.answering === hostname) return reply(200, { version: '1', status: 'ok' });
    throw new TypeError('name not found');
  }

  const found = access => {
    const database = state.databases.get(access.databaseId);
    if (!database) throw new Error('store_unavailable');
    return database;
  };
  const store = {
    version: 2,
    ready() {},
    async read(access) { const { version, writer, passkeys } = found(access); return { version, writer, passkeys }; },
    async setup(access, writer) { Object.assign(found(access), { version: 2, writer }); return this.read(access); },
    async migrate(access) { found(access).version = 2; },
    async accepts(access, token) { return found(access).tokens.has(token); },
    async refuses(access, token) { return !found(access).tokens.has(token); },
  };

  return { state, fetchImpl, store };
}
