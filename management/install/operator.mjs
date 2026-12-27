// Operator commands for enrollment, policy, tokens and passkeys (#3867). They work through the store
// contract only and take the driver as an argument. Each act has its audit row in the same
// transaction (N12). No command sends a write again after a lost reply.
import { actions, tenantActions, tenantGrants } from '../actions.mjs';
import { issueToken } from '../auth.mjs';
import { isLinkName, registerLink } from '../page-paths.mjs';
import { SCHEMA_VERSION, storedVersion, verifySchema } from '../schema.mjs';
import { MAX_TTL, checks, managementStore, newClaimId } from '../store.mjs';
import { HIDDEN, auditLines, tenantLine } from './audit-lines.mjs';
import { enablePasskey } from './passkey-enable.mjs';
import { commandLine, defaultRecord, EMPTY_STORE, OPEN_FENCE, openFence, refuse, requireAcceptedHost, restoreLine } from './record.mjs';
import { versionOf } from './store-upgrade.mjs';

// Bunny Database can lose a write that it reported, inside 10 seconds or 4096 frames (N9).
export const LOSS_WINDOW_MS = 15000;
const loses = new Set(['bunny']);
const DAY = 86400000;

// What the operator does next with a store that this package cannot use. An open restore goes on first.
const nextStep = (record, path = defaultRecord(record.provider)) => record.restore ? restoreLine(record, path)
  : `"upgrade" makes a private copy first.${record.provider === 'local' ? ' Stop the service.' : ''} Run this command: ${commandLine(record, path, 'upgrade')}`;

// Each command checks the version marker and the schema digest before it reads or writes.
export async function checkStore(driver, record, path) {
  let version;
  try { version = await storedVersion(driver); }
  catch (cause) {
    // A store without the table of the version is empty, or it is no management store. A read says so on each host.
    // The cause goes with another error, so that the command can show why the provider refused the read (#4001).
    if (await versionOf(driver).catch(() => null) !== 0) {
      throw Object.assign(new Error(`The store cannot be read, or it is not a management store. ${nextStep(record, path)}`),
        { exitCode: 2, cause });
    }
    version = null;
  }
  // "upgrade" refuses a store with no version marker.
  if (version === null) refuse(record.restore ? nextStep(record, path) : EMPTY_STORE);
  if (version > SCHEMA_VERSION) refuse('The store has a newer schema than this package. Use the newer package.');
  if (version !== SCHEMA_VERSION) refuse(`The store has schema version ${version}, not ${SCHEMA_VERSION}. ${nextStep(record, path)}`);
  try { await verifySchema(driver); }
  catch { refuse(`The tables, indexes or triggers of the store are not those of version ${SCHEMA_VERSION}. ${nextStep(record, path)}`); }
}

const time = value => value === null || value === undefined ? 'unknown' : new Date(value).toISOString();

const SITE = ['tenant', 'site'];
// The options that each command needs.
const NEEDS = {
  'tenant add': ['tenant'], 'principal add': ['tenant', 'principal'], 'site add': SITE, 'site list': ['tenant'],
  'grant add': [...SITE, 'principal', 'action'], 'grant remove': [...SITE, 'principal', 'action'],
  enroll: [...SITE, 'adminOrigin'], resume: SITE, suspend: SITE, policy: SITE, list: SITE,
  rotate: ['tenant', 'principal'], revoke: ['tenant', 'tokenId'],
  'passkey link': [...SITE, 'principal'], 'passkey pending': SITE, 'passkey accept': [...SITE, 'id', 'code'],
  'passkey refuse': [...SITE, 'id'], 'passkey revoke': [...SITE, 'credential'], 'passkey enable': [...SITE, 'credential'],
};
// Each option: its flag, the name that the store gives it, and the kind that the store takes.
const OPTIONS = {
  tenant: ['--tenant', 'tenant', 'id'], site: ['--site', 'site', 'id'], principal: ['--principal', 'principal', 'id'],
  action: ['--action', 'action', 'action'], adminOrigin: ['--admin-origin', 'adminOrigin', 'origin'],
  tokenId: ['--token-id', 'digest', 'digest'], id: ['--id', 'pendingId', 'uuid'], code: ['--code', 'code', 'id'],
  credential: ['--credential', 'credentialId', 'blob'],
};

const days = options => Number(options.days ?? 30);

// Every argument is checked here, before a store is opened.
export function checkArguments(command, options, { record, terminal = false }) {
  // A grant for the tenant is asked for by name (#4246). A forgotten --site must not give a wider grant.
  const granting = command === 'grant add' || command === 'grant remove';
  if (options.tenantOnly && options.site !== undefined) refuse('--tenant-only cannot be used with --site.');
  if (granting && !options.tenantOnly && options.site === undefined) {
    refuse('This command needs --site, or --tenant-only for a grant for the tenant.');
  }
  const needs = (NEEDS[command] ?? []).filter(name => name !== 'site' || !options.tenantOnly);
  for (const name of needs) if (options[name] === undefined) refuse(`This command needs ${OPTIONS[name][0]}.`);
  const old = command === 'grant remove';
  for (const name of needs) {
    const [, field, kind] = OPTIONS[name];
    // The store can hold an old word that is not an action any more. It can only be removed.
    if (!checks[old && name === 'action' ? 'word' : kind](options[name])) refuse(`A value is not valid: ${field}.`);
  }
  if (options.tenantOnly && !old && !tenantGrants.includes(options.action)) {
    refuse(`--tenant-only takes only these actions: ${tenantGrants.join(', ')}.`);
  }
  // The store adds no grant for a site with one of these, and its refusal does not say why
  // (#4410). A removal is let through, so that an old row can go.
  if (command === 'grant add' && !options.tenantOnly && tenantActions.includes(options.action)) {
    refuse(`${options.action} is given for the tenant only: a grant for a site has no effect. Use --tenant-only and no --site.`);
  }
  const made = { 'tenant add': 'tenant', 'site add': 'site' }[command];
  if (made && !isLinkName(options[made])) {
    refuse(`A ${made} id has 1 to 256 of these characters: A-Z a-z 0-9 _ -. Another id can have no registration link.`);
  }
  if (command === 'policy' && options.selfConfirm !== undefined && !['yes', 'no'].includes(options.selfConfirm)) {
    refuse('--self-confirm must be yes or no.');
  }
  if (command === 'rotate' && (!Number.isInteger(days(options)) || days(options) < 1 || days(options) * DAY > MAX_TTL.token)) {
    refuse('--days must be a whole number from 1 to 366.');
  }
  if (command === 'passkey link') {
    requireAcceptedHost(record); // N18: before the first registration link.
    // A link with this shape must exist.
    try { registerLink(record.origin, options.tenant, options.site, ''); }
    catch (error) { refuse(`A value is not valid: ${error.message.replace('Invalid store input: ', '')}.`); }
  }
  // A one-time secret goes to a terminal only, unless a named flag says otherwise.
  if (['rotate', 'passkey link'].includes(command) && !terminal && !options.showSecret) {
    refuse('The output is not a terminal, and this command prints a one-time secret. Add --print-secret to allow it. Nothing changed.');
  }
}

// The store of this install, when the install is the active writer of it.
export async function openStore(driver, record, path) {
  await checkStore(driver, record, path);
  const store = managementStore(driver, { storeId: record.storeId, generation: record.generation });
  const writer = await store.writers.get();
  if (writer?.store_id !== record.storeId || writer.generation !== record.generation || writer.phase !== 'active') {
    refuse(`This install is not the active writer of the store. Nothing was changed.${openFence(record) ? ` ${OPEN_FENCE}` : ''}`);
  }
  return store;
}

export async function operate({ command, options, record, recordPath, driver, out: print, terminal = false, actor = 'operator',
  sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  // Each line is one line, whatever a value from the store holds.
  const out = line => print(line.replace(HIDDEN, '?'));
  checkArguments(command, options, { record, terminal });
  const store = await openStore(driver, record, recordPath);
  const { tenant, site, principal } = options;
  // One write. 'why' says which condition can be false when the store refuses.
  async function write(send, why) {
    const claimId = newClaimId();
    let result;
    result = await send(claimId);
    if (result.kind === 'unknown') result = await store.resolve(claimId);
    if (result.kind === 'won') return claimId;
    if (result.kind === 'refused') refuse(`Refused, and nothing changed. ${why}`);
    if (result.kind === 'unavailable') throw Object.assign(new Error('The store is not available. Nothing was stored.'), { exitCode: 3 });
    throw Object.assign(new Error(`not confirmed: the reply was lost (claim ${claimId}). Do not repeat it before you check with "list".`), { exitCode: 3 });
  }

  // On a store that can lose writes, read the row back after the loss window (N9).
  async function confirmed(done, holds) {
    if (loses.has(record.provider)) {
      out(`Waiting ${LOSS_WINDOW_MS / 1000} seconds, then reading it back.`);
      await sleep(LOSS_WINDOW_MS);
      let kept = false;
      try { kept = await holds(); } catch { /* not confirmed */ }
      if (!kept) {
        out(`not confirmed: ${done} was reported, and the store does not show it now. Run the command again.`);
        return 3;
      }
    }
    out(done);
    return 0;
  }

  const enrollment = async () => await store.enrollments.get(tenant, site);

  async function revokeToken(digest) {
    await write(claimId => store.tokens.revoke({ claimId, actor, tenant, digest }),
      'This tenant has no live token with this id.');
    return confirmed(`token revoked: ${digest}`,
      async () => (await store.tokens.list(tenant)).some(row => row.digest === digest && row.revoked_at !== null));
  }

  async function grant(change) {
    // The store holds a grant for the tenant with a null site.
    const on = options.tenantOnly ? null : site;
    await write(claimId => store.grants[change]({ claimId, actor, tenant, principal, site: on, action: options.action }),
      change === 'add' ? 'The principal or the site does not exist, or the grant is there already.' : 'There is no such grant.');
    const done = `grant ${change === 'add' ? 'added' : 'removed'}: ${principal} ${options.action} on ` +
      (on === null ? `the tenant ${tenant}` : `${tenant}/${on}`);
    if (change === 'add') { out(done); return 0; }
    return confirmed(done, async () => !(await store.grants.list(tenant, on))
      .some(row => row.principal === principal && row.action === options.action));
  }

  // tenant add, principal add and site add.
  async function add(table, names, why) {
    const values = Object.fromEntries(names.map(name => [name, options[name]]));
    await write(claimId => table.add({ claimId, actor, ...values }), why);
    out(`added: ${names.map(name => `${name} ${values[name]}`).join(', ')}`);
    return 0;
  }

  const commands = {
    async 'tenant list'() {
      const rows = await store.tenants.list();
      if (!rows.length) out('no tenant listed');
      for (const row of rows) out(tenantLine(row));
      return 0;
    },
    'tenant add': () => add(store.tenants, ['tenant'], 'The tenant is there already.'),
    'principal add': () => add(store.principals, ['tenant', 'principal'],
      'The tenant does not exist, or the principal is there already.'),
    'site add': () => add(store.sites, ['tenant', 'site'], 'The tenant does not exist, or the site is there already.'),
    async 'site list'() {
      const rows = await store.sites.list(tenant);
      if (!rows.length) out('no site listed');
      // confirmed: the site is active and the store holds its Worker. No id is shown.
      for (const row of rows) {
        const state = row.state === 'active' ? '' : ` (${row.state})`;
        out(`site ${row.id}${state} ${row.state === 'active' && row.confirmed ? 'confirmed' : 'not confirmed'}`);
      }
      return 0;
    },
    async status() {
      const enabled = (await driver.read({ sql: 'SELECT count(*) AS n FROM passkeys WHERE enabled = 1', params: [] })).rows[0].n;
      out(`store: schema version ${SCHEMA_VERSION}, this install is its writer`);
      out(`enabled passkeys: ${enabled}`);
      for (const row of await store.tenants.list()) out(tenantLine(row));
      const now = await store.audit.verify({ count: null });
      const then = options.keep && await store.audit.verify({ count: options.keep.count });
      const lines = auditLines(now, then, options.keep);
      for (const line of lines) out(line.text);
      return lines.every(line => line.good) ? 0 : 3;
    },
    'grant add': () => grant('add'),
    'grant remove': () => grant('remove'),
    async enroll() {
      const current = await enrollment();
      if (current?.state === 'suspended') refuse('This site is suspended. Run "resume" first. Nothing changed.');
      const expectedRevision = current?.revision ?? 0;
      await write(claimId => store.enrollments.set({ claimId, actor, tenant, site, adminOrigin: options.adminOrigin,
        state: 'active', expectedRevision }),
        'The store has no such tenant and site (see "site add"), or another operator changed it now.');
      out(`enrolled: ${tenant}/${site} with admin origin ${options.adminOrigin}`);
      return 0;
    },
    async resume() {
      const current = await enrollment();
      if (current?.state !== 'suspended') refuse('This site is not suspended. Nothing changed.');
      await write(claimId => store.enrollments.set({ claimId, actor, tenant, site, adminOrigin: current.admin_origin,
        state: 'active', expectedRevision: current.revision, resume: true }), 'Another operator changed the enrollment now.');
      out(`resumed: ${tenant}/${site} with admin origin ${current.admin_origin}`);
      return 0;
    },
    async suspend() {
      const current = await enrollment();
      if (!current) refuse('This site has no enrollment. Nothing changed.');
      await write(claimId => store.enrollments.set({ claimId, actor, tenant, site, adminOrigin: current.admin_origin,
        state: 'suspended', expectedRevision: current.revision }), 'Another operator changed the enrollment now.');
      return confirmed(`suspended: ${tenant}/${site}. Queued package work of this site cannot start.`, async () => {
        const row = await enrollment();
        return row.state === 'suspended' && row.revision > current.revision;
      });
    },
    async policy() {
      const current = await store.policies.get(tenant, site);
      if (options.selfConfirm === undefined) {
        out(current ? `self_confirm = ${current.self_confirm} (revision ${current.revision})` : 'no policy: no one can confirm alone');
      } else {
        await write(claimId => store.policies.set({ claimId, actor, tenant, site, selfConfirm: options.selfConfirm === 'yes',
          expectedRevision: current?.revision ?? 0 }), 'The site does not exist, or another operator changed it now.');
        out(`policy set: self_confirm = ${options.selfConfirm === 'yes' ? 1 : 0}`);
      }
      if (options.selfConfirm === 'no' || current?.self_confirm === 0 && options.selfConfirm === undefined) {
        out('WARNING: a second approver is not built yet (#3892). With this policy every package confirmation is refused.');
      }
      return 0;
    },
    async rotate() {
      const old = options.tokenId;
      if (old !== undefined && !(await store.tokens.list(tenant))
        .some(row => row.digest === old && row.principal === principal && row.revoked_at === null)) {
        refuse('This principal has no live token with this id. Nothing changed.');
      }
      // The new token is stored first, so a refusal leaves the old one in use.
      const { token, digest } = issueToken();
      await write(claimId => store.tokens.issue({ claimId, actor, tenant, principal, digest, ttl: days(options) * DAY }),
        'The principal does not exist.');
      out(`token id: ${digest}`);
      out(`token (shown once, valid ${days(options)} days): ${token}`);
      if (old === undefined) return 0;
      let code = 3;
      try { code = await revokeToken(old); }
      finally { if (code) out(`The old token ${old} can still be live. Run "revoke" with this id.`); }
      return code;
    },
    async revoke() {
      return revokeToken(options.tokenId);
    },
    async list() {
      const current = await enrollment();
      const events = (await store.audit.list(tenant)).filter(row => row.site === site);
      const first = events.find(row => row.event.startsWith('enrollment.'));
      out(current ? `enrollment: ${current.state}, ${current.admin_origin}, revision ${current.revision}, created ${time(first?.at)}`
        : 'enrollment: none');
      const policy = await store.policies.get(tenant, site);
      out(policy ? `policy: self_confirm = ${policy.self_confirm}` : 'policy: none');
      for (const row of [...await store.grants.list(tenant, null), ...await store.grants.list(tenant, site)]) {
        // An old store can hold a word that is not safe to print.
        out(`grant ${row.principal} ${checks.word(row.action) ? row.action : '(a word of another form)'}: ${row.site === null ? 'the tenant' : 'this site'}`);
      }
      for (const row of await store.passkeys.list(tenant, site)) {
        // A store move turns a passkey off. Only the audit row of its revoke keeps it off.
        const revoked = events.some(({ event, subject }) => event === 'passkey.disable' && subject === row.credential_id);
        out(`passkey ${row.credential_id}: ${row.principal}, ${row.enabled ? 'enabled' : revoked ? 'revoked' : 'off, not revoked'}, created ${time(row.created)}`);
      }
      for (const row of await store.tokens.list(tenant)) {
        out(`token ${row.digest}: ${row.principal}, ${row.revoked_at === null ? 'not revoked' : 'revoked'}, ` +
          `created ${time(row.created)}, ends ${time(row.expires_at)}`);
      }
      return 0;
    },
    async 'passkey link'() {
      const { token, digest } = issueToken();
      await write(claimId => store.passkeys.issueLink({ claimId, actor, tenant, site, principal, digest, ttl: MAX_TTL.link }),
        'The principal does not exist, or the site has no active enrollment.');
      out(`registration link (shown once, ${MAX_TTL.link / 60000} minutes, one use):`);
      out(registerLink(record.origin, tenant, site, token));
      return 0;
    },
    async 'passkey pending'() {
      const rows = await store.passkeys.pending(tenant, site);
      if (!rows.length) out('no pending passkey');
      for (const row of rows) {
        // No short code: the operator types what the person reads out.
        out(`pending ${row.id}: ${row.principal}, ` +
          `${row.backup_eligible ? 'synced passkey' : 'device passkey'}, ends ${time(row.expires_at)}`);
      }
      return 0;
    },
    async 'passkey accept'() {
      const row = (await store.passkeys.pending(tenant, site)).find(item => item.id === options.id);
      await write(claimId => store.passkeys.accept({ claimId, actor, tenant, site, pendingId: options.id, code: options.code }),
        'No pending passkey has this id and short code, or it ended, or the enrollment changed.');
      return confirmed(`passkey accepted: ${row.credential_id}`,
        async () => (await store.passkeys.get(tenant, site, row.credential_id))?.enabled === 1);
    },
    async 'passkey refuse'() {
      await write(claimId => store.passkeys.refuse({ claimId, actor, tenant, site, pendingId: options.id }),
        'No pending passkey has this id.');
      out(`pending passkey refused: ${options.id}`);
      return 0;
    },
    'passkey enable': () => enablePasskey({ store, record, options, actor, write, confirmed, refuse, out }),
    async 'passkey revoke'() {
      const claimId = await write(claimId => store.passkeys.disable({ claimId, actor, tenant, site, credentialId: options.credential }),
        'This site has no passkey with this id, or it was revoked before.');
      // The passkey can be off before this command, so its audit row is read too.
      return confirmed(`passkey revoked: ${options.credential}`,
        async () => (await store.passkeys.get(tenant, site, options.credential))?.enabled === 0 && (await store.resolve(claimId)).kind === 'won');
    },
  };
  try { return await commands[command](); }
  catch (error) {
    if (error.message.startsWith('Invalid store input: ')) refuse(`A value is not valid: ${error.message.slice(21)}.`);
    throw error;
  }
}
