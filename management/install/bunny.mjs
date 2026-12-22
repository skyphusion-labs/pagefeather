// The Bunny part of install, status, upgrade and remove (#3866): one database, one Edge Script and its
// linked pull zone. The API shapes here are not yet checked on a live account.
import { bunnyEnvironment, checkBunnyEnvironment } from '../hosts/bunny-config.mjs';
import { ORIGIN_VAR } from '../hosts/cloudflare-config.mjs';
import { ProviderError, apiClient, required } from './api.mjs';

export const DB_URL_SECRET = 'PF_MANAGEMENT_DB_URL';
export const DB_TOKEN_SECRET = 'PF_MANAGEMENT_DB_TOKEN';

export function bunnyProvider({ key, fetchImpl, sleep, region = 'DE', storageRegion = 'eu-central-1' }) {
  const call = apiClient({ base: 'https://api.bunny.net', headers: { AccessKey: key }, fetchImpl, sleep });
  const id = value => encodeURIComponent(value);
  const databases = '/database/v2/databases';
  const scripts = '/compute/script';

  const readScript = value => call('GET', `${scripts}/${id(value)}`, { absent: true });
  const readZone = value => call('GET', `/pullzone/${id(value)}`, { absent: true });
  const named = items => (items ?? []).map(item => ({ id: String(item.Id ?? item.id), name: item.Name ?? item.name }));

  const kinds = {
    database: {
      create: async name => required((await call('POST', databases, { json: { name,
        storage_region: storageRegion, primary_regions: [region], replicas_regions: [] } })).db_id),
      read: async value => {
        const found = await call('GET', `${databases}/${id(value)}`, { absent: true });
        return found && { name: found.db?.name };
      },
      destroy: value => call('DELETE', `${databases}/${id(value)}`, { absent: true }),
      // The provider refuses a list that names no page.
      list: async () => named((await call('GET', `${databases}?page=1&per_page=100`)).databases),
    },
    script: {
      read: async value => { const found = await readScript(value); return found && { name: found.Name }; },
      destroy: value => call('DELETE', `${scripts}/${id(value)}?deleteLinkedPullZones=false`, { absent: true }),
      list: async () => named((await call('GET', `${scripts}?page=1&perPage=1000`)).Items),
    },
    pullzone: {
      read: async value => { const found = await readZone(value); return found && { name: found.Name }; },
      destroy: value => call('DELETE', `/pullzone/${id(value)}`, { absent: true }),
      list: async () => named((await call('GET', '/pullzone?page=1&perPage=1000')).Items),
    },
  };

  const databaseUrl = async record => required((await call('GET', `${databases}/${id(record.steps.database.id)}`)).db?.url);
  const hostname = record => new URL(record.origin).hostname;

  return {
    name: 'bunny',
    serviceCredential: true,
    kinds,
    order: ['database', 'script', 'pullzone'],
    removeOrder: ['script', 'pullzone'],
    names: record => ({ database: record.name, script: record.name, pullzone: record.name }),
    defaultOrigin: async record => {
      const zone = await readZone(record.steps.pullzone.id);
      return `https://${required(zone?.Hostnames?.find(item => item.IsSystemHostname)?.Value)}`;
    },
    storeAccess: record => ({ provider: 'bunny', databaseId: record.steps.database.id, key }),
    // A token for one database. The caller hands it on and does not write it down.
    async issueStoreToken(record) {
      return required((await call('PUT', `${databases}/${id(record.steps.database.id)}/auth/generate`,
        { json: { authorization: 'full-access' } })).token);
    },
    // Ends each token that the database issued before this call.
    async endStoreTokens(record) {
      await call('POST', `${databases}/${id(record.steps.database.id)}/auth/invalidate`, { json: {} });
    },
    // The create of the script also makes the linked pull zone (A6).
    async createScript(record, ensure) {
      await ensure(['script', 'pullzone'], async () => {
        const made = await call('POST', scripts, { json: { Name: record.name, ScriptType: 1, CreateLinkedPullZone: true } });
        return { script: required(made.Id), pullzone: required(made.LinkedPullZones?.[0]?.Id),
          names: { pullzone: required(made.LinkedPullZones?.[0]?.PullZoneName) } };
      });
    },
    async setStoreSecrets(record, token) {
      const path = `${scripts}/${id(record.steps.script.id)}/secrets`;
      await call('PUT', path, { json: { Name: DB_URL_SECRET, Secret: await databaseUrl(record) } });
      await call('PUT', path, { json: { Name: DB_TOKEN_SECRET, Secret: token } });
    },
    async provision(record, bundle) {
      const script = `${scripts}/${id(record.steps.script.id)}`;
      for (const { name, value } of checkBunnyEnvironment(bunnyEnvironment({ origin: record.origin }))) {
        await call('PUT', `${script}/variables`, { json: { Name: name, DefaultValue: value, Required: true } });
      }
      await call('POST', `${script}/code`, { json: { Code: new TextDecoder().decode(bundle['service.mjs']) } });
      await call('POST', `${script}/publish`, { json: {} });
    },
    async deployed(record) {
      const found = await call('GET', `${scripts}/${id(record.steps.script.id)}/code`);
      if (typeof found.Code !== 'string') throw new ProviderError('lost');
      return { 'service.mjs': found.Code };
    },
    // Add the chosen name, force TLS and turn the caches off. The provider name of the pull zone
    // stays: the service refuses each request that is not for the one origin (N17).
    async route(record) {
      const zone = `/pullzone/${id(record.steps.pullzone.id)}`;
      const host = hostname(record);
      const found = (await readZone(record.steps.pullzone.id))?.Hostnames?.find(item => item.Value === host);
      if (!found) {
        await call('POST', `${zone}/addHostname`, { json: { Hostname: host } });
        await call('GET', `/pullzone/loadFreeCertificate?hostname=${id(host)}`);
      }
      await call('POST', `${zone}/setForceSSL`, { json: { Hostname: host, ForceSSL: true } });
      await call('POST', zone, { json: { CacheControlMaxAgeOverride: 0, CacheControlPublicMaxAgeOverride: 0 } });
    },
    async check(record) {
      const problems = [];
      const zone = await readZone(record.steps.pullzone.id);
      const name = zone?.Hostnames?.find(item => item.Value === hostname(record));
      if (!name?.ForceSSL) problems.push('the host name is absent or does not force TLS');
      if (zone?.CacheControlMaxAgeOverride !== 0 || zone?.CacheControlPublicMaxAgeOverride !== 0) {
        problems.push('the caches are not off');
      }
      const script = await readScript(record.steps.script.id);
      const variables = (script?.EdgeScriptVariables ?? []).filter(item => item.Name === ORIGIN_VAR);
      if (variables.length !== 1 || variables[0].DefaultValue !== record.origin) problems.push('the script has another origin');
      return problems;
    },
  };
}
