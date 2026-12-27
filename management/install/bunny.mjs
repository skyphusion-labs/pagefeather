// The Bunny part of install, status, upgrade and remove (#3866): one database, one Edge Script and its
// linked pull zone.
//
// Checked on a live account on 2026-12-22 UTC (#3870): database create, read and delete; auth/generate
// for a token with no end date; Edge Script create with its linked pull zone, read, variables,
// secrets, code upload, publish, code read back and delete; pull zone force TLS, caches off, read and
// delete. A database name can have at most 16 characters. The storage region "eu-central-1" was
// refused, and "us-east-1" with the primary region "NY" was accepted. auth/invalidate gives 404.
// auth/revoke answered 200 and ended the tokens of that one database only, some seconds later: the
// old token was taken 0.3 seconds after the call and refused 3.6 seconds after it.
//
// Checked the same way: a script read gives LinkedPullZones; a full-access token with expires_at works;
// a read-only token reads the store and its write gets 403. Bunny does not give the linked pull zone
// the name of the script: it adds a hyphen and 5 characters.
//
// GET /code gives the draft of a script and GET /releases/active the code that is published. A publish
// by the uuid of the active release publishes the draft too, so it is not used. A variable that was set
// with no publish was not seen by the running service in 90 seconds in 3 of 4 runs; after a publish it
// was seen from 3 seconds. A secret was seen 3 seconds after a publish.
//
// Checked on a live pull zone on 2026-12-22 UTC (#3994): as Bunny makes it, the visitor gets
// "public, max-age=0" in place of the header of the service. No pair of the two override values with
// Smart Cache off gave that header and kept the cache bypassed. An edge rule that sets the header did.
//
// Checked live on 2026-12-26 (#4730): addHostname refuses, with 400, the b-cdn.net name of a deleted zone.
//
// Not checked: addHostname with a name of your own, loadFreeCertificate, the three lists of this file, and whether a second
// edge rule is made by a send with no Guid. The rules are thus read before a send.
import { createHash } from 'node:crypto';
import { DB_TOKEN_SECRET, DB_URL_SECRET, WRITES_OFF, bunnyEnvironment, checkBunnyEnvironment } from '../hosts/bunny-config.mjs';
import { NO_CACHE, WRITES_VAR, writesEnabled } from '../hosts/guard.mjs';
import { ProviderError, apiClient, fromService, required } from './api.mjs';
import { lostOrigin, switchDiffers } from './record.mjs';

// The one edge rule of the pull zone: each reply leaves with the header that the service gives it.
// The provider adds characters to the name of a pull zone. loadRecord limits the form of the name.
const isZone = (base, name) => new RegExp(`^${base}-[a-z0-9]{1,16}$`).test(name);
const RULE_NAME = 'Pagefeather: replies are not cached';
const headerRule = () => ({ ActionType: 5, ActionParameter1: 'Cache-Control', ActionParameter2: NO_CACHE,
  Triggers: [{ Type: 0, PatternMatches: ['*'], PatternMatchingType: 0 }], TriggerMatchingType: 0,
  Description: RULE_NAME, Enabled: true });
// A rule with one more action or one more condition is not this rule.
const sameRule = rule => rule.Enabled === true && rule.ActionType === 5 && rule.TriggerMatchingType === 0 &&
  !rule.ExtraActions?.length && !rule.ActionParameter3 && !rule.Triggers?.[0]?.Parameter1 &&
  rule.ActionParameter1 === 'Cache-Control' && rule.ActionParameter2 === NO_CACHE && rule.Triggers?.length === 1 &&
  rule.Triggers[0].Type === 0 && rule.Triggers[0].PatternMatchingType === 0 &&
  rule.Triggers[0].PatternMatches?.join() === '*';
// Gives what is wrong with the rules of a zone, or null.
function ruleProblem(zone) {
  const rules = zone?.EdgeRules ?? [];
  if (rules.some(sameRule)) return null;
  const mine = rules.find(rule => rule.Description === RULE_NAME);
  return !mine ? 'absent' : mine.Enabled === false ? 'disabled' : 'different';
}
// Each enabled rule that the install did not make. A rule on a narrower path can change a reply that the
// visitor read of "status" does not get.
const otherRules = zone => (zone?.EdgeRules ?? []).filter(rule => rule.Enabled !== false && !sameRule(rule))
  .map(rule => String(rule.Description || 'with no name').replace(/[^\x20-\x7e]+/g, ' ').slice(0, 80));
// A new rule was seen by the first read, 5 seconds after the send.
const HEADER_READS = 30;

export function bunnyProvider({ key, fetchImpl, sleep = ms => new Promise(done => setTimeout(done, ms)),
  region = 'NY', storageRegion = 'us-east-1' }) {
  const call = apiClient({ base: 'https://api.bunny.net', headers: { AccessKey: key }, fetchImpl, sleep });
  const id = value => encodeURIComponent(value);
  const databases = '/database/v2/databases';
  const scripts = '/compute/script';

  const readScript = value => call('GET', `${scripts}/${id(value)}`, { absent: true });
  const readZone = value => call('GET', `/pullzone/${id(value)}`, { absent: true });
  const named = items => (items ?? []).map(item => ({ id: String(item.Id ?? item.id), name: item.Name ?? item.name }));

  const kinds = {
    database: {
      // The body holds a name and regions only, so the refusal text of the provider can be shown.
      create: async name => required((await call('POST', databases, { reason: true, json: { name,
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

  const codeAt = async (record, path) => {
    const found = await call('GET', `${scripts}/${id(record.steps.script.id)}/${path}`);
    if (typeof found.Code !== 'string') throw new ProviderError('lost');
    return { 'service.mjs': found.Code };
  };
  const databaseUrl = async record => required((await call('GET', `${databases}/${id(record.steps.database.id)}`)).db?.url);
  const hostname = record => new URL(record.origin).hostname;
  const switchOn = script => (script?.EdgeScriptVariables ?? [])
    .some(item => item.Name === WRITES_VAR && writesEnabled(item.DefaultValue));

  // What a visitor gets. Only this read shows what the pull zone does to the header of the service.
  async function visitorHeader(record, reads) {
    for (let attempt = 1; attempt <= reads; attempt++) {
      if (attempt > 1) await sleep(1000);
      try {
        const response = await (fetchImpl ?? fetch)(record.origin + '/api/v1/health',
          { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
        await response.body?.cancel();
        // Only the health reply of the service counts. An edge can send "no-store" with a reply of its own.
        if (response.status === 200 && fromService(response, null) &&
          /(^|[ ,])no-store($|[ ,;])/i.test(response.headers.get('cache-control') ?? '')) return true;
      } catch { /* not shown */ }
    }
    return false;
  }

  return {
    name: 'bunny',
    // The value of the variable. The running service can hold another one, until a publish.
    async liveWrites(record) {
      const script = await readScript(record.steps.script.id);
      // A script that is not there does not say "off".
      if (!script) throw new ProviderError('lost');
      return switchOn(script);
    },
    // Sends the switch off. Nothing else is sent. The running service can need the publish to see it.
    async writesOff(record) {
      await call('PUT', `${scripts}/${id(record.steps.script.id)}/variables`,
        { json: { Name: WRITES_VAR, DefaultValue: WRITES_OFF, Required: true } });
    },
    // Publishes the draft of the script, with its variables. The caller reads the draft first.
    async publish(record) {
      await call('POST', `${scripts}/${id(record.steps.script.id)}/publish`, { json: {} });
    },
    // "on" is sent last: after the publish and after the published code was read back. The caller reads
    // the draft before this call, again in checkDraft, and the published code after it.
    async writesOn(record, checkDraft) {
      const gate = bunnyEnvironment(record).find(item => item.name === WRITES_VAR);
      if (!writesEnabled(gate.value)) return;
      await call('PUT', `${scripts}/${id(record.steps.script.id)}/variables`,
        { json: { Name: gate.name, DefaultValue: gate.value, Required: true } });
      // The draft can change while the variable is sent, and the publish takes the draft.
      await checkDraft();
      // So that the running release has the same value as the variable.
      await this.publish(record);
    },
    serviceCredential: true,
    // Bunny has no account in the record, so a digest of the key shows that a later run uses the same one.
    keyMark: createHash('sha256').update('pf-key-mark ' + key).digest('hex').slice(0, 16),
    // Only the pull zone has characters after the name.
    fits: (record, kind, name) => kind === 'pullzone' ? isZone(record.name, name) : name === record.name,
    // A pull zone also has to be the one that is linked to the script of this install. The script is
    // read whenever the record has its id, whatever the record says of it. Only when it is not there
    // does the link that was read and kept before its delete count.
    linkMark: record => `${record.steps.script?.id}/${record.steps.pullzone?.id}`,
    async belongs(record, kind, value, found, seen = {}) {
      if (kind !== 'pullzone') return true;
      const script = record.steps.script;
      if (!script?.id) return false;
      const live = await readScript(script.id);
      seen.script = Boolean(live);
      if (live) return (live.LinkedPullZones ?? []).some(zone => String(zone.Id) === String(value));
      return record.steps.pullzone?.link === `${script.id}/${value}`;
    },
    kinds,
    // The ids of the resources with this name. Bunny takes more than one script with one name, and a list that does
    // not show a name proves nothing. A pull zone has the name of its script and some characters.
    listIsHint: true,
    idsOf: async (kind, name) => (await kinds[kind].list()).filter(item => item.name === name ||
      kind === 'pullzone' && isZone(name, item.name)).map(item => item.id),
    order: ['database', 'script', 'pullzone'],
    removeOrder: ['script', 'pullzone'],
    names: record => ({ database: record.name, script: record.name, pullzone: record.name }),
    defaultOrigin: async record => {
      const zone = await readZone(record.steps.pullzone.id);
      return `https://${required(zone?.Hostnames?.find(item => item.IsSystemHostname)?.Value)}`;
    },
    lostOrigin,
    storeAccess: record => ({ provider: 'bunny', databaseId: record.steps.database.id, key }),
    // A token for one database. The caller hands it on and does not write it down.
    async issueStoreToken(record, { expiresAt } = {}) {
      return required((await call('PUT', `${databases}/${id(record.steps.database.id)}/auth/generate`,
        { json: { authorization: 'full-access', ...(expiresAt && { expires_at: expiresAt }) } })).token);
    },
    // Ends every token of this database, some seconds after the answer. The caller reads the effect.
    // The public API description says 204, and a live account answered 200. The body is not read.
    async endStoreTokens(record) {
      const answer = await call('POST', `${databases}/${id(record.steps.database.id)}/auth/revoke`, { raw: true });
      await answer.body?.cancel();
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
      // "off" is sent first, also when the record says on, so that no new code runs with writes before
      // it was read back. writesOn sends "on" after that. An upgrade thus has a short time with writes off.
      const variables = checkBunnyEnvironment(bunnyEnvironment(record));
      const gate = variables.find(item => item.name === WRITES_VAR);
      const set = ({ name, value }) =>
        call('PUT', `${script}/variables`, { json: { Name: name, DefaultValue: value, Required: true } });
      const publish = () => call('POST', `${script}/publish`, { json: {} });
      await set({ name: gate.name, value: WRITES_OFF });
      for (const item of variables) if (item !== gate) await set(item);
      await call('POST', `${script}/code`, { json: { Code: new TextDecoder().decode(bundle['service.mjs']) } });
      await publish();
    },
    // The code that is published. The draft of the script can be another one.
    deployed: record => codeAt(record, 'releases/active'),
    // What the next publish makes live.
    draft: record => codeAt(record, 'code'),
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
      await this.keepHeaders(record);
    },
    // Both override values as Bunny makes them, and the edge rule. A rule is sent only when the zone
    // shows no equal one, so a repeat or a lost reply adds no second one.
    async keepHeaders(record) {
      const zone = `/pullzone/${id(record.steps.pullzone.id)}`;
      await call('POST', zone, { json: { CacheControlMaxAgeOverride: 0, CacheControlPublicMaxAgeOverride: 0 } });
      const found = await readZone(record.steps.pullzone.id);
      if (!ruleProblem(found)) return;
      const mine = found?.EdgeRules?.find(rule => rule.Description === RULE_NAME);
      await call('POST', `${zone}/edgerules/addOrUpdate`, { json: { ...(mine && { Guid: mine.Guid }), ...headerRule() } });
    },
    // status: one read of the visitor header, with no wait, and the name of each rule that is not ours.
    async check(record, { status = false } = {}) {
      const problems = [];
      const zone = await readZone(record.steps.pullzone.id);
      const name = zone?.Hostnames?.find(item => item.Value === hostname(record));
      if (!name?.ForceSSL) problems.push('the host name is absent or does not force TLS');
      if (zone?.CacheControlMaxAgeOverride !== 0 || zone?.CacheControlPublicMaxAgeOverride !== 0) {
        problems.push('the caches are not off');
      }
      const rule = ruleProblem(zone);
      if (rule) problems.push(`the pull zone rule that keeps replies out of caches is ${rule}`);
      for (const name of status ? otherRules(zone) : []) {
        problems.push(`the pull zone has an enabled rule that the install did not make: ${name}`);
      }
      if (!await visitorHeader(record, status ? 1 : HEADER_READS)) problems.push('a reply of the service, as a visitor gets it, did not show no-store');
      const script = await readScript(record.steps.script.id);
      if (switchOn(script) !== (record.writes === true)) problems.push(switchDiffers(switchOn(script), record));
      for (const { name, value } of bunnyEnvironment(record)) {
        const variables = (script?.EdgeScriptVariables ?? []).filter(item => item.Name === name);
        // A switch that differs is named above with both sides.
        if (name === WRITES_VAR && switchOn(script) !== (record.writes === true)) continue;
        if (variables.length !== 1 || variables[0].DefaultValue !== value) problems.push(`the script has another ${name}`);
      }
      return problems;
    },
  };
}
