// The Cloudflare part of install, status, upgrade and remove (#3866): one D1 database, one Worker,
// and a custom domain if the owner gives one. The end-to-end run (#3927) used this on a live account, but not
// `upgrade` and not a custom domain.
import { ORIGIN_VAR, checkWorkerBindings, workerBindings } from '../hosts/cloudflare-config.mjs';
import { WRITES_VAR, writesEnabled } from '../hosts/guard.mjs';
import { GENERATION_VAR, STORE_ID_VAR } from '../hosts/store-vars.mjs';
import { apiClient, required } from './api.mjs';
import { safeText } from './provider-reason.mjs';
import { switchDiffers } from './record.mjs';

const COMPATIBILITY_DATE = '2025-09-01';

// Why a create was refused: the code and the message of the reply, never the rest of the body.
function refusal(text, status, access) {
  let error;
  try { error = JSON.parse(text)?.errors?.[0]; } catch { /* Not the JSON that is expected. */ }
  if (typeof error?.message !== 'string') return `no error code or message in its reply (HTTP ${status})`;
  const code = error.code === undefined ? '' : `code ${error.code}: `;
  return safeText(code + error.message, access);
}

export function cloudflareProvider({ token, account, fetchImpl, sleep }) {
  const call = apiClient({ base: 'https://api.cloudflare.com/client/v4',
    headers: { authorization: `Bearer ${token}` }, fetchImpl, sleep });
  const root = `/accounts/${encodeURIComponent(account)}`;
  const script = name => `${root}/workers/scripts/${encodeURIComponent(name)}`;
  const id = value => encodeURIComponent(value);

  // The one zone that holds the host: try each parent name.
  async function zoneOf(host) {
    const labels = host.split('.');
    for (let start = 0; start < labels.length - 1; start++) {
      const name = labels.slice(start).join('.');
      const found = (await call('GET', `/zones?name=${id(name)}`)).result?.[0];
      if (found?.name === name) return found.id;
    }
    throw new Error('zone_not_found');
  }

  const subdomain = async () => required((await call('GET', `${root}/workers/subdomain`)).result?.subdomain);
  const needsDomain = origin => !new URL(origin).hostname.endsWith('.workers.dev');
  const usesDefaultName = record => !needsDomain(record.origin);

  const kinds = {
    database: {
      // The body holds a name only, so the reason can be shown, without the account id.
      create: async name => required((await call('POST', `${root}/d1/database`, {
        reason: (text, status) => refusal(text, status, { secrets: [token], ids: [account] }), json: { name } })).result?.uuid),
      read: async value => {
        const found = await call('GET', `${root}/d1/database/${id(value)}`, { absent: true });
        return found && { name: found.result?.name };
      },
      destroy: value => call('DELETE', `${root}/d1/database/${id(value)}`, { absent: true }),
      list: async () => ((await call('GET', `${root}/d1/database?per_page=100`)).result ?? [])
        .map(item => ({ id: item.uuid, name: item.name })),
    },
    // The script name is its id. The upload creates it.
    script: {
      read: async value => (await call('GET', `${script(value)}/settings`, { absent: true })) && { name: value },
      destroy: value => call('DELETE', script(value), { absent: true }),
      list: async () => ((await call('GET', `${root}/workers/scripts`)).result ?? [])
        .map(item => ({ id: item.id, name: item.id })),
    },
    domain: {
      read: async value => {
        const found = await call('GET', `${root}/workers/domains/${id(value)}`, { absent: true });
        return found && { name: found.result?.hostname, service: found.result?.service };
      },
      destroy: value => call('DELETE', `${root}/workers/domains/${id(value)}`, { absent: true }),
      list: async () => ((await call('GET', `${root}/workers/domains`)).result ?? [])
        .map(item => ({ id: item.id, name: item.hostname })),
    },
  };

  async function upload(record, bundle) {
    const bindings = checkWorkerBindings(workerBindings({ origin: record.origin, databaseId: record.steps.database.id,
      storeId: record.storeId, generation: record.generation, writes: record.writes === true }));
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify({ main_module: 'service.mjs', bindings,
      compatibility_date: COMPATIBILITY_DATE })], { type: 'application/json' }));
    form.append('service.mjs', new Blob([bundle['service.mjs']], { type: 'application/javascript+module' }), 'service.mjs');
    await call('PUT', script(record.name), { form });
  }

  const bindingsOf = async record => (await call('GET', `${script(record.steps.script.id)}/settings`)).result?.bindings ?? [];
  const switchOn = bindings => bindings.some(binding => binding.name === WRITES_VAR && writesEnabled(binding.text));

  return {
    name: 'cloudflare',
    // The switch that the deployed Worker holds.
    liveWrites: async record => switchOn(await bindingsOf(record)),
    // Takes the switch out and keeps each other binding and the code. The end-to-end run (#3927) checked this on a
    // live account: after it, the four other bindings and their values, the code, the workers.dev and preview setting
    // and the compatibility settings were as before, and the newest version served all requests.
    async writesOff(record) {
      const bindings = (await bindingsOf(record)).filter(binding => binding.name !== WRITES_VAR)
        .map(binding => ({ type: 'inherit', name: binding.name }));
      const form = new FormData();
      form.append('settings', new Blob([JSON.stringify({ bindings })], { type: 'application/json' }));
      await call('PATCH', `${script(record.steps.script.id)}/settings`, { form });
    },
    serviceCredential: false,
    keyMark: account,
    // A custom domain also has to lead to the Worker of this install.
    belongs: async (record, kind, id, found) => kind !== 'domain' || found.service === record.name,
    kinds,
    // The ids of the resources with this name. One name has one resource at most.
    idsOf: async (kind, name) => kind === 'script' ? await kinds.script.read(name) ? [name] : []
      : (await kinds[kind].list()).filter(item => item.name === name).map(item => item.id),
    // The first call of an install. It is a read, so it can wait for a new token.
    awaitKey: () => call('GET', `${root}/d1/database?per_page=10`, { newKey: true }),
    order: ['database', 'script', 'domain'],
    needsDomain,
    removeOrder: ['domain', 'script'],
    names: record => ({ database: record.name, script: record.name,
      domain: record.origin ? new URL(record.origin).hostname : null }),
    defaultOrigin: async record => `https://${record.name}.${await subdomain()}.workers.dev`,
    // D1 Time Travel (#4692). The bookmark goes in the query, and a restore puts the database back in place.
    // Both calls ran live on 2026-12-25 UTC, on Workers Free. Not checked live: a bookmark older than 21
    // minutes, and a restore call that lands late.
    // https://developers.cloudflare.com/api/resources/d1/subresources/database/subresources/time_travel/
    bookmark: async record => required((await call('GET',
      `${root}/d1/database/${id(record.steps.database.id)}/time_travel/bookmark`)).result?.bookmark),
    timeTravel: (record, bookmark) => call('POST',
      `${root}/d1/database/${id(record.steps.database.id)}/time_travel/restore?bookmark=${encodeURIComponent(bookmark)}`),
    storeAccess: record => ({ provider: 'cloudflare', account, databaseId: record.steps.database.id, token }),
    // ensure(kind, create) records the step before the create call and the id after it.
    async provision(record, bundle, ensure) {
      const created = await ensure('script', async () => { await upload(record, bundle); return { script: record.name }; });
      if (!created) await upload(record, bundle);
    },
    async deployed(record) {
      const response = await call('GET', `${script(record.steps.script.id)}/content/v2`, { raw: true });
      const files = {};
      for (const [name, value] of await response.formData()) {
        files[name] = typeof value === 'string' ? value : new Uint8Array(await value.arrayBuffer());
      }
      return files;
    },
    // One exact origin (N17): the chosen name is on, each other provider name is off.
    async route(record, ensure) {
      if (!usesDefaultName(record)) {
        const host = new URL(record.origin).hostname;
        await ensure('domain', async () => ({ domain: required((await call('PUT', `${root}/workers/domains`,
          { json: { zone_id: await zoneOf(host), hostname: host, service: record.name, environment: 'production' } }))
          .result?.id) }));
      }
      await call('POST', `${script(record.name)}/subdomain`,
        { json: { enabled: usesDefaultName(record), previews_enabled: false } });
    },
    async check(record) {
      const problems = [];
      const state = (await call('GET', `${script(record.name)}/subdomain`)).result ?? {};
      if (state.previews_enabled !== false) problems.push('version URLs are on. Run "install"');
      if (state.enabled !== usesDefaultName(record)) problems.push('the workers.dev route is wrong. Run "install"');
      const settings = (await call('GET', `${script(record.name)}/settings`)).result?.bindings ?? [];
      const origin = settings.find(binding => binding.name === ORIGIN_VAR);
      if (switchOn(settings) !== (record.writes === true)) problems.push(switchDiffers(switchOn(settings), record));
      try {
        checkWorkerBindings(settings, record.steps.database.id);
        if (origin.text !== record.origin) problems.push('the Worker has another origin');
        const value = name => settings.find(binding => binding.name === name).text;
        if (value(STORE_ID_VAR) !== record.storeId || value(GENERATION_VAR) !== String(record.generation)) {
          problems.push('the Worker names another store or another writer generation. Run "install"');
        }
      } catch { problems.push('the Worker has bindings that install did not send, or another database'); }
      return problems;
    },
  };
}
