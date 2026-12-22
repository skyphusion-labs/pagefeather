// Operator commands for enrollment, policy, tokens and passkeys (#3867). They work through the store
// contract only and take the driver as an argument. Each act has its audit row in the same
// transaction (N12). No command sends a write again after a lost reply.
import { issueToken } from '../auth.mjs';
import { isLinkName, registerLink } from '../page-paths.mjs';
import { SCHEMA_VERSION, storedVersion, verifySchema } from '../schema.mjs';
import { MAX_TTL, managementStore, newClaimId } from '../store.mjs';
import { auditLines, tenantLine } from './audit-lines.mjs';
import { refuse, requireAcceptedHost } from './record.mjs';

// Bunny Database can lose a write that it reported, inside 10 seconds or 4096 frames (N9).
export const LOSS_WINDOW_MS = 15000;
const loses = new Set(['bunny']);
const DAY = 86400000;

const migration = provider => provider === 'local'
  ? 'Stop the service, make a backup, then run "pagefeather manage upgrade --provider local".'
  : `Make a backup, then run "pagefeather manage upgrade --provider ${provider}".`;

// Each command checks the version marker and the schema digest before it reads or writes.
export async function checkStore(driver, provider) {
  let version;
  try { version = await storedVersion(driver); }
  catch { refuse(`The store cannot be read, or it is not a management store. ${migration(provider)}`); }
  if (version > SCHEMA_VERSION) refuse('The store has a newer schema than this package. Use the newer package.');
  if (version !== SCHEMA_VERSION) refuse(`The store has schema version ${version}, not ${SCHEMA_VERSION}. ${migration(provider)}`);
  try { await verifySchema(driver); }
  catch { refuse(`The tables, indexes or triggers of the store are not those of version ${SCHEMA_VERSION}. ${migration(provider)}`); }
}

const time = value => value === null || value === undefined ? 'unknown' : new Date(value).toISOString();

export async function operate({ command, options, record, driver, out: print, terminal = false, actor = 'operator',
  sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  // Each line is one line, whatever a value from the store holds.
  const out = line => print(line.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?'));
  await checkStore(driver, record.provider);
  const store = managementStore(driver, { storeId: record.storeId, generation: record.generation });
  const writer = await store.writers.get();
  if (writer?.store_id !== record.storeId || writer.generation !== record.generation || writer.phase !== 'active') {
    refuse('This install is not the active writer of the store. Nothing was changed.');
  }
  const { tenant, site, principal } = options;
  const need = (...names) => {
    for (const [name, flag] of names) if (options[name] === undefined) refuse(`This command needs ${flag}.`);
  };
  const needSite = () => need(['tenant', '--tenant'], ['site', '--site']);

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

  // A one-time secret goes to a terminal only, unless a named flag says otherwise.
  const mayShow = () => {
    if (!terminal && !options.showSecret) {
      refuse('The output is not a terminal, and this command prints a one-time secret. Add --print-secret to allow it. Nothing changed.');
    }
  };

  const enrollment = async () => await store.enrollments.get(tenant, site);

  async function revokeToken(digest) {
    await write(claimId => store.tokens.revoke({ claimId, actor, tenant, digest }),
      'This tenant has no live token with this id.');
    return confirmed(`token revoked: ${digest}`,
      async () => (await store.tokens.list(tenant)).some(row => row.digest === digest && row.revoked_at !== null));
  }

  async function grant(change) {
    needSite();
    need(['principal', '--principal'], ['action', '--action']);
    await write(claimId => store.grants[change]({ claimId, actor, tenant, principal, site, action: options.action }),
      change === 'add' ? 'The principal or the site does not exist, or the grant is there already.' : 'There is no such grant.');
    const done = `grant ${change === 'add' ? 'added' : 'removed'}: ${principal} ${options.action} on ${tenant}/${site}`;
    if (change === 'add') { out(done); return 0; }
    return confirmed(done, async () => !(await store.grants.list(tenant, site))
      .some(row => row.principal === principal && row.action === options.action));
  }

  // tenant add, principal add and site add.
  async function add(table, names, why) {
    need(...names.map(name => [name, '--' + name]));
    const values = Object.fromEntries(names.map(name => [name, options[name]]));
    const made = names.at(-1);
    if (made !== 'principal' && !isLinkName(values[made])) {
      refuse(`A ${made} id has 1 to 256 of these characters: A-Z a-z 0-9 _ -. Another id can have no registration link.`);
    }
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
      need(['tenant', '--tenant']);
      const rows = await store.sites.list(tenant);
      if (!rows.length) out('no site listed');
      for (const row of rows) out(`site ${row.id}`);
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
      needSite();
      need(['adminOrigin', '--admin-origin']);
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
      needSite();
      const current = await enrollment();
      if (current?.state !== 'suspended') refuse('This site is not suspended. Nothing changed.');
      await write(claimId => store.enrollments.set({ claimId, actor, tenant, site, adminOrigin: current.admin_origin,
        state: 'active', expectedRevision: current.revision, resume: true }), 'Another operator changed the enrollment now.');
      out(`resumed: ${tenant}/${site} with admin origin ${current.admin_origin}`);
      return 0;
    },
    async suspend() {
      needSite();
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
      needSite();
      const current = await store.policies.get(tenant, site);
      if (options.selfConfirm === undefined) {
        out(current ? `self_confirm = ${current.self_confirm} (revision ${current.revision})` : 'no policy: no one can confirm alone');
      } else {
        if (!['yes', 'no'].includes(options.selfConfirm)) refuse('--self-confirm must be yes or no.');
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
      need(['tenant', '--tenant'], ['principal', '--principal']);
      const days = Number(options.days ?? 30);
      if (!Number.isInteger(days) || days < 1 || days * DAY > MAX_TTL.token) refuse('--days must be a whole number from 1 to 366.');
      mayShow();
      const old = options.tokenId;
      if (old !== undefined && !(await store.tokens.list(tenant))
        .some(row => row.digest === old && row.principal === principal && row.revoked_at === null)) {
        refuse('This principal has no live token with this id. Nothing changed.');
      }
      // The new token is stored first, so a refusal leaves the old one in use.
      const { token, digest } = issueToken();
      await write(claimId => store.tokens.issue({ claimId, actor, tenant, principal, digest, ttl: days * DAY }),
        'The principal does not exist.');
      out(`token id: ${digest}`);
      out(`token (shown once, valid ${days} days): ${token}`);
      if (old === undefined) return 0;
      let code = 3;
      try { code = await revokeToken(old); }
      finally { if (code) out(`The old token ${old} can still be live. Run "revoke" with this id.`); }
      return code;
    },
    async revoke() {
      need(['tenant', '--tenant'], ['tokenId', '--token-id']);
      return revokeToken(options.tokenId);
    },
    async list() {
      needSite();
      const current = await enrollment();
      const first = (await store.audit.list(tenant)).find(row => row.site === site && row.event.startsWith('enrollment.'));
      out(current ? `enrollment: ${current.state}, ${current.admin_origin}, revision ${current.revision}, created ${time(first?.at)}`
        : 'enrollment: none');
      const policy = await store.policies.get(tenant, site);
      out(policy ? `policy: self_confirm = ${policy.self_confirm}` : 'policy: none');
      for (const row of [...await store.grants.list(tenant, null), ...await store.grants.list(tenant, site)]) {
        out(`grant ${row.principal} ${row.action}: ${row.site === null ? 'the tenant' : 'this site'}`);
      }
      for (const row of await store.passkeys.list(tenant, site)) {
        out(`passkey ${row.credential_id}: ${row.principal}, ${row.enabled ? 'enabled' : 'revoked'}, created ${time(row.created)}`);
      }
      for (const row of await store.tokens.list(tenant)) {
        out(`token ${row.digest}: ${row.principal}, ${row.revoked_at === null ? 'not revoked' : 'revoked'}, ` +
          `created ${time(row.created)}, ends ${time(row.expires_at)}`);
      }
      return 0;
    },
    async 'passkey link'() {
      needSite();
      need(['principal', '--principal']);
      requireAcceptedHost(record); // N18: before the first registration link.
      registerLink(record.origin, tenant, site, ''); // Before the write: a link with this shape must exist.
      mayShow();
      const { token, digest } = issueToken();
      await write(claimId => store.passkeys.issueLink({ claimId, actor, tenant, site, principal, digest, ttl: MAX_TTL.link }),
        'The principal does not exist, or the site has no active enrollment.');
      out(`registration link (shown once, ${MAX_TTL.link / 60000} minutes, one use):`);
      out(registerLink(record.origin, tenant, site, token));
      return 0;
    },
    async 'passkey pending'() {
      needSite();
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
      needSite();
      need(['id', '--id'], ['code', '--code']);
      const row = (await store.passkeys.pending(tenant, site)).find(item => item.id === options.id);
      await write(claimId => store.passkeys.accept({ claimId, actor, tenant, site, pendingId: options.id, code: options.code }),
        'No pending passkey has this id and short code, or it ended, or the enrollment changed.');
      return confirmed(`passkey accepted: ${row.credential_id}`,
        async () => (await store.passkeys.get(tenant, site, row.credential_id))?.enabled === 1);
    },
    async 'passkey refuse'() {
      needSite();
      need(['id', '--id']);
      await write(claimId => store.passkeys.refuse({ claimId, actor, tenant, site, pendingId: options.id }),
        'No pending passkey has this id.');
      out(`pending passkey refused: ${options.id}`);
      return 0;
    },
    async 'passkey revoke'() {
      needSite();
      need(['credential', '--credential']);
      await write(claimId => store.passkeys.disable({ claimId, actor, tenant, site, credentialId: options.credential }),
        'This site has no enabled passkey with this id.');
      return confirmed(`passkey revoked: ${options.credential}`,
        async () => (await store.passkeys.get(tenant, site, options.credential))?.enabled === 0);
    },
  };
  try { return await commands[command](); }
  catch (error) {
    if (error.message.startsWith('Invalid store input: ')) refuse(`A value is not valid: ${error.message.slice(21)}.`);
    throw error;
  }
}
