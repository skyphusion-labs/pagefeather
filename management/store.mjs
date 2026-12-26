// The portable store contract. It holds each SQL statement and each rule once.
// A provider gives only a driver (store-driver.mjs). This file uses no host API.
//
// Each write is one transaction, and its first statement decides. That
// statement inserts the audit row, with every condition of authority in its
// WHERE clause, and stores the claim ID that the caller made. The statements
// after it change state only if that claim row exists. A write resolves to:
//   { kind: 'won', claimId }      the change is stored
//   { kind: 'refused' }           a condition was not true; nothing changed
//   { kind: 'unavailable' }       this request stored nothing that the store
//                                 can see. A copy in transit can still arrive.
//   { kind: 'unknown', claimId }  the reply was lost, or this same change is
//                                 already stored. Call resolve(claimId).
//                                 Never send the change again with a new claim.
// operations.submit can also give { kind: 'unsupported' }: the driver does not
// permit this work, and nothing was sent.
//
// The identity of a host is { storeId, generation, commands }. commands is the
// closed list of the commands of HOST_COMMANDS that the host can execute. It is
// empty if the host does not say. A driver that permits work does not decide it.
import { actions, approvalActions, packageActions, requiredAction, siteAddRequest, tenantActions,
  testChangeRequest } from './actions.mjs';
import { historyQuery } from './history.mjs';
import { addResult, publicResult } from './public-result.mjs';
import { authStore } from './sql-store.mjs';
import { NOW, StoreError, WORK, sql } from './store-driver.mjs';

export const MAX_TTL = Object.freeze({
  approval: 300000, challenge: 300000, link: 600000, registration: 86400000, operation: 86400000,
  token: 366 * 86400000,
});
// Live challenges for one operation, and for one registration link.
export const MAX_LIVE_CHALLENGES = 5;
// Limits of one tenant: queued operations that can still start, and submissions
// in one window of time. The store holds them, so all service instances share them.
export const MAX_QUEUED_OPERATIONS = 20;
export const MAX_SUBMISSIONS = 60;
// The share of one person, over all their tokens, sites and actions. It is one
// quarter, so one person can never use the full limit of the tenant.
export const MAX_QUEUED_PER_PERSON = 5;
export const MAX_SUBMISSIONS_PER_PERSON = 15;
export const SUBMISSION_WINDOW = 3600000;
// Site adds of one tenant and of one person in one window. They are limits
// beside the general ones, because an add makes resources that cost money.
export const MAX_SITE_ADDS = 10;
export const MAX_SITE_ADDS_PER_PERSON = 5;
// Running site adds: one for a tenant, and this number for one store.
export const MAX_RUNNING_SITE_ADDS = 2;
export const HOST_COMMANDS = Object.freeze(['site-add']);
// The evidence that settles a site add, with the states that each one permits.
// nothing_left removes the pending site. site_answers makes it active.
export const ADD_EVIDENCE = Object.freeze({
  nothing_left: Object.freeze(['refused', 'failed']),
  site_answers: Object.freeze(['completed']),
  left_as_named: Object.freeze(['refused', 'failed', 'partial']),
});
// Expired challenges that one new challenge removes.
export const EXPIRED_BATCH = 10;
// A move into a store with another host name ends each passkey that is older than
// the move. The two times can come from two databases, so a passkey counts as
// older up to this time after the move.
export const HOST_CHANGE_MARGIN = 86400000;
// The host name of the management service. A passkey belongs to it.
export const hostName = v => typeof v === 'string' && v.length <= 253 &&
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(v);
const allActions = Object.values(actions);
const readActions = [actions.operationsRead, actions.siteRead, actions.preflight, actions.approve,
  actions.siteAddApprove];
const writeActions = allActions.filter(action => !readActions.includes(action));
const outcomes = ['completed', 'refused', 'failed', 'partial'];

export const checks = {
  id: value => typeof value === 'string' && value.length > 0 && value.length <= 256,
  uuid: value => typeof value === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value),
  digest: value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value),
  // The forms of a Worker identity (#4692): a Cloudflare id, and the nonce of a CLI attempt.
  hex32: value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value),
  hex20: value => typeof value === 'string' && /^[a-f0-9]{20}$/.test(value),
  key: value => typeof value === 'string' && value.length > 0 && value.length <= 128,
  blob: value => typeof value === 'string' && value.length > 0 && value.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(value),
  count: value => Number.isSafeInteger(value) && value >= 0,
  positive: value => Number.isSafeInteger(value) && value > 0,
  flag: value => typeof value === 'boolean',
  host: hostName,
  action: value => allActions.includes(value),
  // A stored word that is not an action any more. Only a removal takes it (TM-V4 R3).
  word: value => typeof value === 'string' && /^[a-z][a-z0-9_.]{0,63}$/.test(value),
  writeAction: value => writeActions.includes(value),
  outcome: value => outcomes.includes(value),
  origin: value => {
    try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value; }
    catch { return false; }
  },
  canonical: value => {
    try { return value.length <= 65536 && JSON.stringify(JSON.parse(value)) === value; }
    catch { return false; }
  },
};
// Input errors are faults in the caller. They throw before any request is sent.
function check(input, shape) {
  for (const [name, kind] of Object.entries(shape)) {
    if (!checks[kind](input?.[name])) throw new Error('Invalid store input: ' + name);
  }
}
function lifetime(ttl, limit) {
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > limit) throw new Error('Invalid store input: ttl');
  return sql`${NOW} + ${ttl}`;
}

async function sha256(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

// The code that a person compares before the operator accepts a passkey. It
// comes from the public key, so a different key gives a different code.
export async function shortCode(publicKey) {
  return (await sha256(publicKey)).slice(0, 16).match(/.{4}/g).join('-');
}

// An audit row stores this digest. The host makes it before the write, so it
// cannot cover seq, at and previous. It has no secret key, so it finds damage,
// but not a change by a party who can write to the database.
export const auditDigest = row => sha256(JSON.stringify([1, row.claim_id, row.event, row.tenant, row.site, row.subject, row.actor]));
// The writer of a version 1 store, for the batch that moves it: the service takes no store without one.
export async function firstWriter({ storeId, generation, claimId, actor }) {
  const row = { claim_id: claimId, event: 'writer.initialize', tenant: null, site: null, subject: `${storeId}/${generation}`, actor: 'operator:' + actor };
  return [{ sql: 'INSERT INTO audit (claim_id, event, subject, actor, at, digest) VALUES (?, ?, ?, ?, ?, ?)',
    params: [claimId, row.event, row.subject, row.actor, Date.now(), await auditDigest(row)] },
  { sql: "INSERT INTO writer_authority (singleton, store_id, generation, phase) VALUES (1, ?, ?, 'active')", params: [storeId, generation] }];
}
// The digest of all rows up to this one, with each column. The store never
// holds it, so a value that the operator keeps outside shows each change.
const fullDigest = (before, row) => sha256(JSON.stringify([before, row.seq, row.claim_id, row.tenant, row.site,
  row.event, row.subject, row.actor, row.at, row.digest, row.previous]));
export const EMPTY_CHAIN = Object.freeze({ count: 0, last: null, full: null });
// Add the next audit row to a chain. If the row does not fit, the result has
// only the reason.
export async function nextLink({ count, last, full }, row) {
  if (row.previous !== last) return { reason: 'previous' };
  if (row.digest !== await auditDigest(row)) return { reason: 'digest' };
  return { count: count + 1, last: row.digest, full: await fullDigest(full, row) };
}

// The events that say if this database can have an active writer. The last one
// decides. A copy that is not open yet, a store that was moved away and a copy
// that was given up are parked, and no change of phase can wake them.
export const MOVE_EVENTS = Object.freeze({ 'store.restore': true, 'writer.moved': true, 'writer.abandoned': true,
  'writer.open': false, 'writer.reclaimed': false });
const eventList = names => sql([`(${names.map(name => `'${name}'`).join(', ')})`]);
const lastMove = sql`(SELECT event FROM audit WHERE event IN ${eventList(Object.keys(MOVE_EVENTS))} ORDER BY seq DESC LIMIT 1)`;
const notParked = sql`COALESCE(${lastMove}, 'none') NOT IN ${eventList(Object.keys(MOVE_EVENTS).filter(name => MOVE_EVENTS[name]))}`;
const nothingRuns = sql`NOT EXISTS (SELECT 1 FROM operations WHERE state = 'running')`;
const endTokens = won => ({ optional: sql`UPDATE tokens SET revoked_at = ${NOW} WHERE revoked_at IS NULL AND ${won}` });
const headIs = digest => sql`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) = ${digest}`;

export const newClaimId = () => crypto.randomUUID();

const all = (...conditions) => conditions.reduce((left, right) => sql`${left} AND ${right}`);

const tenantList = sql`(${tenantActions[0]}, ${tenantActions[1]})`;
// The action that approves an operation. An add has its own action.
const approving = action => sql`CASE ${action} WHEN ${actions.siteAdd} THEN ${actions.siteAddApprove}
  ELSE ${actions.approve} END`;
const siteIs = (tenant, site, state) => sql`EXISTS (SELECT 1 FROM sites s
  WHERE s.tenant = ${tenant} AND s.id = ${site} AND s.state = ${state})`;

// The site of this work is in the state that the work needs: pending for a site add,
// active for all other work. A removed site is neither.
const siteOpen = (tenant, site, action) => sql`EXISTS (SELECT 1 FROM sites s WHERE s.tenant = ${tenant} AND s.id = ${site}
  AND s.state = CASE ${action} WHEN ${actions.siteAdd} THEN 'pending' ELSE 'active' END)`;
const opOpen = siteOpen(sql`o.tenant`, sql`o.site`, sql`o.required_action`);
// The pending row belongs to this add. NULL is a row from before version 4.
const owns = (tenant, site, id) => sql`EXISTS (SELECT 1 FROM sites s WHERE s.tenant = ${tenant} AND s.id = ${site}
  AND s.state = 'pending' AND (s.add_id IS NULL OR s.add_id = ${id}))`;

// The token is live, belongs to this principal and has this grant for this site.
// For an action of tenantActions the grant is for the tenant only.
const authority = ({ token, tenant, principal, site, action }) => sql`EXISTS (
  SELECT 1 FROM tokens t JOIN grants g ON g.tenant = t.tenant AND g.principal = t.principal
  WHERE t.digest = ${token} AND t.tenant = ${tenant} AND t.principal = ${principal}
    AND t.revoked_at IS NULL AND t.expires_at > ${NOW} AND g.action = ${action}
    AND CASE WHEN g.action IN ${tenantList} THEN g.site IS NULL ELSE g.site = ${site} END)`;
const principalOf = digest => sql`(SELECT principal FROM tokens WHERE digest = ${digest})`;

const requesterCurrent = authority({
  token: sql`o.requester_token`, tenant: sql`o.tenant`, principal: sql`o.principal`,
  site: sql`o.site`, action: sql`o.required_action`,
});
const packageList = sql`(${packageActions[0]}, ${packageActions[1]})`;
// A bearer token never starts package work. Only a passkey does.
const tokenApproves = sql`o.required_action IN (${approvalActions[0]}, ${approvalActions[1]},
  ${approvalActions[2]}, ${approvalActions[3]}, ${approvalActions[4]})`;
// An add starts while its site is pending, and no other add of its tenant runs or has
// an outcome that is not known (#4373). The limit of the store counts running adds only,
// so an unknown add of one tenant does not stop another tenant.
// Other work starts only on an active site.
const siteReady = sql`CASE o.required_action WHEN ${actions.siteAdd}
  THEN ${opOpen}
    AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state IN ('running', 'unknown')
      AND r.required_action = ${actions.siteAdd})
    AND (SELECT count(*) FROM operations r WHERE r.state = 'running'
      AND r.required_action = ${actions.siteAdd}) < ${MAX_RUNNING_SITE_ADDS}
  ELSE ${opOpen} END`;
// One person can start package work only if the policy says so. No policy row
// means no. Two confirmations cannot be recorded yet, so a policy that needs a
// second person refuses each confirmation (#3892).
const onePersonConfirms = sql`EXISTS (SELECT 1 FROM policies p
  WHERE p.tenant = o.tenant AND p.site = o.site AND p.self_confirm = 1)`;
// Work of an old enrollment or policy revision is refused.
const revisionsCurrent = sql`((o.enrollment_revision IS NULL AND o.required_action NOT IN ${packageList}) OR EXISTS (
  SELECT 1 FROM enrollments e JOIN policies p ON p.tenant = e.tenant AND p.site = e.site
  WHERE e.tenant = o.tenant AND e.site = o.site AND e.state = 'active'
    AND e.revision = o.enrollment_revision AND p.revision = o.policy_revision))`;
const queued = sql`o.state = 'queued' AND o.request <> '' AND o.expires_at > ${NOW}`;
const siteFree = sql`NOT EXISTS (SELECT 1 FROM operations busy WHERE busy.tenant = o.tenant
  AND busy.site = o.site AND busy.state IN ('running', 'unknown'))`;

// For the check of a host before a protected route: null if the store has this version, and its writer row names this
// store and generation. Else a word that says why not, so a service never takes its generation from the store.
export async function notTheStore(driver, { storeId, generation, version }) {
  const { rows: [row] } = await driver.read({ sql: `SELECT store_id, generation, (SELECT group_concat(version) FROM schema_version) AS version
    FROM writer_authority WHERE singleton = 1`, params: [] });
  if (row && String(row.version) !== String(version)) return 'unsupported_schema';
  return row?.store_id === storeId && row.generation === generation ? null : 'wrong_store';
}

function parts(driver, { storeId, generation, commands = [] }) {
  check({ storeId, generation }, { storeId: 'id', generation: 'positive' });
  if (!Array.isArray(commands) || !commands.every(command => HOST_COMMANDS.includes(command))) {
    throw new Error('Invalid store input: commands');
  }
  const addsHere = Number(commands.includes('site-add'));
  const writer = sql`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${storeId} AND generation = ${generation} AND phase = 'active')`;
  // The work that this driver permits, read one time. A driver that does not say
  // gets none. The SQL refuses to start other work that is in the store already,
  // for example from a service version that had no limit.
  const { work } = driver;
  const permits = (action, request) => work === WORK.any ||
    (work === WORK.testChange && action === actions.testChange && request === testChangeRequest);
  const startPermitted = work === WORK.any
    ? sql`(o.required_action <> ${actions.siteAdd} OR ${addsHere} = 1)` : work === WORK.testChange
    ? sql`o.required_action = ${actions.testChange} AND o.request = ${testChangeRequest}` : sql`1 = 0`;
  const read = async statement => (await driver.read(statement)).rows;
  const one = async statement => (await read(statement))[0] ?? null;

  // effects is a function of the condition that the claim row exists. actor is
  // the name of an operator, or { kind, name }. The host must know all of it,
  // because the digest of the audit row covers it.
  // Resolves as write does, or to { kind: 'stored' } if this same change was
  // stored before.
  async function attempt({ claimId, event, tenant = null, site = null, subject, actor }, where, effects, fence) {
    check({ claimId }, { claimId: 'uuid' });
    if (typeof actor === 'string') {
      check({ actor }, { actor: 'id' });
      actor = 'operator:' + actor;
    } else actor = actor.kind + ':' + actor.name;
    const digest = await auditDigest({ claim_id: claimId, event, tenant, site, subject, actor });
    const won = sql`EXISTS (SELECT 1 FROM audit WHERE claim_id = ${claimId})`;
    const statements = [sql`INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT ${claimId}, ${tenant}, ${site}, ${event}, ${subject}, ${actor}, ${NOW}, ${digest},
        (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)
      WHERE ${fence} AND ${where}`,
    // A claim row of an earlier write must not start the effects of this one.
    sql`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() <> 1 AND ${won}`];
    for (const effect of effects(won, claimId)) {
      // Removal of old rows can find nothing to remove.
      if (effect.optional) { statements.push(effect.optional); continue; }
      // An effect that changes no row must cancel the claim too. The CHECK on
      // write_guard fails the transaction.
      statements.push(effect, sql`INSERT INTO write_guard (ok) SELECT 0 WHERE changes() = 0 AND ${won}`);
    }
    let results;
    try { results = await driver.atomic(statements); }
    catch (error) {
      if (!(error instanceof StoreError) || error.kind !== 'unavailable') return { kind: 'unknown', claimId };
      // This copy stored nothing. The network can deliver one request two times,
      // so an earlier copy can have stored the change. If the read fails, nobody
      // knows. A copy that is not committed yet is not visible here, so this read
      // makes a wrong 'unavailable' less likely and cannot exclude it.
      // The digest covers the claim ID, event, tenant, site, subject and actor.
      // It does not cover the other input, such as a lifetime, a principal, a
      // result or a revision. So the service makes one claim ID for each write,
      // and does not take one from a request.
      try {
        const row = await one(sql`SELECT digest FROM audit WHERE claim_id = ${claimId}`);
        return { kind: row?.digest === digest ? 'stored' : 'unavailable' };
      } catch { return { kind: 'unknown', claimId }; }
    }
    const changes = Array.isArray(results) && results.length === statements.length ? results[0]?.changes : null;
    if (changes === 1) return { kind: 'won', claimId };
    return changes === 0 ? { kind: 'refused' } : { kind: 'unknown', claimId };
  }

  // 'stored' is not 'won': only one caller can start the work of a claim.
  async function write(row, where, effects, fence = writer) {
    const result = await attempt(row, where, effects, fence);
    return result.kind === 'stored' ? { kind: 'unknown', claimId: row.claimId } : result;
  }

  const scope = { tenant: 'id', site: 'id' };
  const operationRow = (tenant, site, id, conditions) => sql`EXISTS (SELECT 1 FROM operations o
    WHERE o.id = ${id} AND o.tenant = ${tenant} AND o.site = ${site} AND ${conditions})`;

  const tenants = {
    add({ claimId, actor, tenant }) {
      check({ actor, tenant }, { actor: 'id', tenant: 'id' });
      return write({ claimId, event: 'tenant.add', tenant, subject: tenant, actor },
        sql`NOT EXISTS (SELECT 1 FROM tenants WHERE id = ${tenant})`,
        won => [sql`INSERT INTO tenants (id) SELECT ${tenant} WHERE ${won}`]);
    },
    // Each tenant with its counts. A token counts while it is live.
    list: () => read(sql`SELECT t.id,
      (SELECT count(*) FROM sites WHERE tenant = t.id AND state <> 'removed') AS sites,
      (SELECT count(*) FROM enrollments WHERE tenant = t.id AND state = 'active') AS enrolled,
      (SELECT count(*) FROM principals WHERE tenant = t.id) AS principals,
      (SELECT count(*) FROM passkeys WHERE tenant = t.id AND enabled = 1) AS passkeys,
      (SELECT count(*) FROM tokens WHERE tenant = t.id AND revoked_at IS NULL AND expires_at > ${NOW}) AS tokens
      FROM tenants t ORDER BY t.id`),
  };
  const tenantExists = tenant => sql`EXISTS (SELECT 1 FROM tenants WHERE id = ${tenant})`;
  const principals = {
    add({ claimId, actor, tenant, principal }) {
      check({ actor, tenant, principal }, { actor: 'id', tenant: 'id', principal: 'id' });
      return write({ claimId, event: 'principal.add', tenant, subject: principal, actor },
        sql`${tenantExists(tenant)} AND NOT EXISTS (SELECT 1 FROM principals WHERE tenant = ${tenant} AND id = ${principal})`,
        won => [sql`INSERT INTO principals (tenant, id) SELECT ${tenant}, ${principal} WHERE ${won}`]);
    },
  };
  const sites = {
    add({ claimId, actor, tenant, site }) {
      check({ actor, tenant, site }, { actor: 'id', ...scope });
      return write({ claimId, event: 'site.add', tenant, site, subject: site, actor },
        sql`${tenantExists(tenant)} AND NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${tenant} AND id = ${site})`,
        won => [sql`INSERT INTO sites (tenant, id) SELECT ${tenant}, ${site} WHERE ${won}`]);
    },
    // state is pending while the add of the site did not complete, and then active.
    // confirmed: account, name and Worker id are all set. The list shows no id.
    list: tenant => read(sql`SELECT tenant, id, state,
      (account_id IS NOT NULL AND worker_name IS NOT NULL AND worker_id IS NOT NULL) AS confirmed
      FROM sites WHERE tenant = ${tenant} ORDER BY id`),
    // Private to the service: no route and no command shows it.
    identity: (tenant, site) => one(sql`SELECT account_id, worker_name, worker_id, nonce FROM sites
      WHERE tenant = ${tenant} AND id = ${site}`),
  };

  const tokens = {
    // digest is the SHA-256 of the token. The store never sees the token.
    issue({ claimId, actor, tenant, principal, digest, ttl }) {
      check({ actor, tenant, principal, digest }, { actor: 'id', tenant: 'id', principal: 'id', digest: 'digest' });
      const expires = lifetime(ttl, MAX_TTL.token);
      return write({ claimId, event: 'token.issue', tenant, subject: digest, actor },
        sql`EXISTS (SELECT 1 FROM principals WHERE tenant = ${tenant} AND id = ${principal})
          AND NOT EXISTS (SELECT 1 FROM tokens WHERE digest = ${digest})`,
        won => [sql`INSERT INTO tokens (digest, tenant, principal, expires_at)
          SELECT ${digest}, ${tenant}, ${principal}, ${expires} WHERE ${won}`]);
    },
    revoke({ claimId, actor, tenant, digest }) {
      check({ actor, tenant, digest }, { actor: 'id', tenant: 'id', digest: 'digest' });
      return write({ claimId, event: 'token.revoke', tenant, subject: digest, actor },
        sql`EXISTS (SELECT 1 FROM tokens WHERE digest = ${digest} AND tenant = ${tenant} AND revoked_at IS NULL)`,
        won => [sql`UPDATE tokens SET revoked_at = ${NOW} WHERE digest = ${digest} AND ${won}`]);
    },
    // created is null for a token that was added without this contract.
    list: tenant => read(sql`SELECT t.digest, t.principal, t.expires_at, t.revoked_at,
      (SELECT at FROM audit WHERE event = 'token.issue' AND subject = t.digest) AS created
      FROM tokens t WHERE t.tenant = ${tenant} ORDER BY t.principal, t.digest`),
  };

  function grantInput({ actor, tenant, principal, site, action }, kind = 'action') {
    check({ actor, tenant, principal, action }, { actor: 'id', tenant: 'id', principal: 'id', action: kind });
    if (site !== null) check({ site }, { site: 'id' });
    return {
      subject: JSON.stringify([principal, site, action]),
      match: sql`tenant = ${tenant} AND principal = ${principal} AND site IS ${site} AND action = ${action}`,
    };
  }
  const grants = {
    // The grants of one site. site null gives the grants for the tenant only.
    list: (tenant, site) => read(sql`SELECT tenant, principal, site, action FROM grants
      WHERE tenant = ${tenant} AND site IS ${site} ORDER BY principal, action`),
    // site null is a grant for the tenant only. It never authorizes a site.
    add(input) {
      const { claimId, actor, tenant, principal, site, action } = input;
      const { subject, match } = grantInput(input);
      return write({ claimId, event: 'grant.add', tenant, site, subject, actor },
        sql`EXISTS (SELECT 1 FROM principals WHERE tenant = ${tenant} AND id = ${principal})
          AND (${site} IS NULL OR ${siteIs(tenant, site, 'active')})
          AND ${Number(site === null || !tenantActions.includes(action))} = 1
          AND NOT EXISTS (SELECT 1 FROM grants WHERE ${match})`,
        won => [sql`INSERT INTO grants (tenant, principal, site, action)
          SELECT ${tenant}, ${principal}, ${site}, ${action} WHERE ${won}`]);
    },
    remove(input) {
      const { claimId, actor, tenant, site } = input;
      // An old store can hold a word that is not in actions. It can be removed, not given.
      const { subject, match } = grantInput(input, 'word');
      return write({ claimId, event: 'grant.remove', tenant, site, subject, actor },
        sql`EXISTS (SELECT 1 FROM grants WHERE ${match})`,
        won => [sql`DELETE FROM grants WHERE ${match} AND ${won}`]);
    },
  };

  const enrollments = {
    get: (tenant, site) => one(sql`SELECT * FROM enrollments WHERE tenant = ${tenant} AND site = ${site}`),
    // expectedRevision is 0 for a new enrollment. Each change, and each
    // suspension, moves the revision, so queued work of the old one is refused.
    set({ claimId, actor, tenant, site, adminOrigin, state, expectedRevision, resume = false }) {
      check({ actor, tenant, site, adminOrigin, expectedRevision },
        { actor: 'id', ...scope, adminOrigin: 'origin', expectedRevision: 'count' });
      if (!['active', 'suspended'].includes(state) || resume && state !== 'active') throw new Error('Invalid store input: state');
      return write({ claimId, event: 'enrollment.' + (resume ? 'resumed' : state), tenant, site, subject: adminOrigin, actor },
        all(sql`${siteIs(tenant, site, 'active')}
          AND COALESCE((SELECT revision FROM enrollments WHERE tenant = ${tenant} AND site = ${site}), 0) = ${expectedRevision}`,
          // A resume is only of a suspended row, with the origin that it has.
          ...(resume ? [sql`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${tenant} AND site = ${site}
            AND state = 'suspended' AND admin_origin = ${adminOrigin})`] : [])),
        won => [sql`INSERT INTO enrollments (tenant, site, admin_origin, revision, state)
          SELECT ${tenant}, ${site}, ${adminOrigin}, 1, ${state} WHERE ${won}
          ON CONFLICT (tenant, site) DO UPDATE SET admin_origin = excluded.admin_origin,
            state = excluded.state, revision = enrollments.revision + 1`]);
    },
  };

  const policies = {
    get: (tenant, site) => one(sql`SELECT * FROM policies WHERE tenant = ${tenant} AND site = ${site}`),
    set({ claimId, actor, tenant, site, selfConfirm, expectedRevision }) {
      check({ actor, tenant, site, selfConfirm, expectedRevision },
        { actor: 'id', ...scope, selfConfirm: 'flag', expectedRevision: 'count' });
      return write({ claimId, event: 'policy.set', tenant, site, subject: 'self_confirm=' + selfConfirm, actor },
        sql`${siteIs(tenant, site, 'active')}
          AND COALESCE((SELECT revision FROM policies WHERE tenant = ${tenant} AND site = ${site}), 0) = ${expectedRevision}`,
        won => [sql`INSERT INTO policies (tenant, site, revision, self_confirm)
          SELECT ${tenant}, ${site}, 1, ${Number(selfConfirm)} WHERE ${won}
          ON CONFLICT (tenant, site) DO UPDATE SET self_confirm = excluded.self_confirm,
            revision = policies.revision + 1`]);
    },
  };

  // The pending row of an add that ends before it ran. An operation with a run
  // claim was started, so its row stays.
  const freeName = (tenant, site, operationId, won) => ({ optional: sql`DELETE FROM sites
    WHERE tenant = ${tenant} AND id = ${site} AND state = 'pending' AND ${won}
      AND EXISTS (SELECT 1 FROM operations o WHERE o.id = ${operationId}
        AND o.required_action = ${actions.siteAdd} AND o.run_claim IS NULL)` });
  const expireRow = ({ claimId, actor, tenant, site, operationId }) => write(
    { claimId, event: 'operation.expire', tenant, site, subject: operationId, actor },
    operationRow(tenant, site, operationId, sql`o.state = 'queued' AND (o.expires_at IS NULL OR o.expires_at <= ${NOW})`),
    won => [sql`UPDATE operations SET state = 'expired', updated = ${NOW} WHERE id = ${operationId} AND ${won}`,
      freeName(tenant, site, operationId, won)]);
  // An add that waited too long must not hold its name. If this fails, the
  // submission finds the name taken and is refused.
  async function expireLeftAdd(tenant, site) {
    try {
      const left = await one(sql`SELECT id FROM operations WHERE tenant = ${tenant} AND site = ${site}
        AND state = 'queued' AND required_action = ${actions.siteAdd} AND expires_at <= ${NOW}`);
      if (left) {
        await expireRow({ claimId: newClaimId(), actor: { kind: 'service', name: 'site-add' }, tenant, site,
          operationId: left.id });
      }
    } catch { /* The submission decides. */ }
  }

  const operations = {
    get: (tenant, site, id) => one(sql`SELECT * FROM operations WHERE tenant = ${tenant} AND site = ${site} AND id = ${id}`),
    async historyPage(tenant, site, options) {
      const query = historyQuery(tenant, site, options);
      return query.page(await read(query));
    },
    // The operation ID is the claim ID. A retry with the same key and content
    // resolves to { kind: 'existing' }, and with other content to 'conflict'. A
    // new operation above a limit of its tenant or its person resolves to
    // { kind: 'limited', retryAfter }. retryAfter is the milliseconds until each
    // limit that refused has a free place, if nobody submits before that.
    async submit({ claimId, tenant, site, key, request, action, requesterDigest, ttl,
      changeId = null, enrollmentRevision = null, policyRevision = null }) {
      check({ tenant, site, key, request, action, requesterDigest },
        { ...scope, key: 'key', request: 'canonical', action: 'writeAction', requesterDigest: 'digest' });
      const packaged = packageActions.includes(action);
      // A command with an executor cannot travel under a different action.
      if (requiredAction(request) !== (packaged ? null : action)) throw new Error('Invalid store input: action');
      if (packaged) {
        check({ changeId, enrollmentRevision, policyRevision },
          { changeId: 'id', enrollmentRevision: 'positive', policyRevision: 'positive' });
      } else if (changeId !== null || enrollmentRevision !== null || policyRevision !== null) {
        throw new Error('Invalid store input: changeId');
      }
      const adds = action === actions.siteAdd;
      if (adds && request !== siteAddRequest(site)) throw new Error('Invalid store input: request');
      const expires = lifetime(ttl, MAX_TTL.operation);
      if (!permits(action, request)) return { kind: 'unsupported' };
      const digest = await sha256(JSON.stringify([site, request]));
      const principal = principalOf(requesterDigest);
      const requester = authority({ token: requesterDigest, tenant, principal, site, action });
      const conditions = [requester,
        sql`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${tenant} AND principal = ${principal} AND key = ${key})`];
      // A new site has no row yet. Other work needs an active site.
      if (adds) {
        conditions.push(sql`${addsHere} = 1`,
          sql`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${tenant} AND id = ${site})`);
      } else conditions.push(siteIs(tenant, site, 'active'));
      if (packaged) {
        conditions.push(
          sql`NOT EXISTS (SELECT 1 FROM operations WHERE tenant = ${tenant} AND site = ${site} AND change_id = ${changeId})`,
          sql`EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${tenant} AND site = ${site}
            AND state = 'active' AND revision = ${enrollmentRevision})`,
          sql`EXISTS (SELECT 1 FROM policies WHERE tenant = ${tenant} AND site = ${site} AND revision = ${policyRevision})`);
      }
      const inQueue = sql`tenant = ${tenant} AND state = 'queued' AND expires_at > ${NOW}`;
      const inWindow = sql`tenant = ${tenant} AND created > ${NOW} - ${SUBMISSION_WINDOW}`;
      const own = sql`principal = ${principal}`;
      const queueWait = sql`expires_at - ${NOW}`, windowWait = sql`created + ${SUBMISSION_WINDOW} - ${NOW}`;
      const limits = [[inQueue, queueWait, MAX_QUEUED_OPERATIONS], [inWindow, windowWait, MAX_SUBMISSIONS],
        [all(inQueue, own), queueWait, MAX_QUEUED_PER_PERSON], [all(inWindow, own), windowWait, MAX_SUBMISSIONS_PER_PERSON]];
      if (adds) {
        const added = sql`required_action = ${actions.siteAdd}`;
        limits.push([all(inWindow, added), windowWait, MAX_SITE_ADDS],
          [all(inWindow, own, added), windowWait, MAX_SITE_ADDS_PER_PERSON]);
      }
      const belowLimits = all(...limits.map(([match, , most]) =>
        sql`(SELECT count(*) FROM operations WHERE ${match}) < ${most}`));
      // At a limit of n, a place is free when the row with the n-th longest wait
      // has left. Below the limit that row does not exist.
      const waits = limits.map(([match, wait, most]) =>
        sql`coalesce((SELECT ${wait} FROM operations WHERE ${match} ORDER BY 1 DESC LIMIT 1 OFFSET ${most - 1}), 0)`)
        .reduce((left, right) => sql`${left}, ${right}`);
      await operations.completeLeftTest({ tenant, site });
      if (adds) await expireLeftAdd(tenant, site);
      const result = await attempt({ claimId, event: 'operation.submit', tenant, site, subject: claimId,
        actor: { kind: 'token', name: requesterDigest } }, all(...conditions, belowLimits),
      won => [...(adds ? [sql`INSERT INTO sites (tenant, id, state, add_id) SELECT ${tenant}, ${site}, 'pending', ${claimId} WHERE ${won}`] : []),
        sql`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated,
          request, required_action, requester_token, expires_at, change_id, enrollment_revision, policy_revision)
        SELECT ${claimId}, ${tenant}, ${principal}, ${site}, ${key}, ${digest}, 'queued', ${NOW}, ${NOW},
          ${request}, ${action}, ${requesterDigest}, ${expires}, ${changeId}, ${enrollmentRevision}, ${policyRevision}
        WHERE ${won}`], writer);
      if (!['refused', 'stored'].includes(result.kind)) return result;
      const none = result.kind === 'stored' ? { kind: 'unknown', claimId } : result;
      try {
        const row = await one(sql`SELECT * FROM operations WHERE tenant = ${tenant} AND principal = ${principal}
          AND key = ${key} AND ${requester}`);
        // Only a requester who could submit now learns that a limit is the cause.
        if (!row) {
          const limited = result.kind === 'refused' &&
            await one(sql`SELECT max(${waits}) AS wait WHERE ${all(...conditions)}`);
          return limited?.wait > 0 ? { kind: 'limited', retryAfter: limited.wait } : none;
        }
        const same = row.digest === digest && row.required_action === action &&
          row.requester_token === requesterDigest && row.change_id === changeId;
        return same ? { kind: 'existing', operation: row } : { kind: 'conflict' };
      } catch { return none === result ? { kind: 'unavailable' } : none; }
    },
    // The requester stops its own queued work.
    cancel({ claimId, tenant, site, operationId, requesterDigest }) {
      check({ tenant, site, operationId, requesterDigest }, { ...scope, operationId: 'uuid', requesterDigest: 'digest' });
      const requester = authority({ token: requesterDigest, tenant, principal: sql`o.principal`, site, action: sql`o.required_action` });
      return write({ claimId, event: 'operation.cancel', tenant, site, subject: operationId, actor: { kind: 'token', name: requesterDigest } },
        operationRow(tenant, site, operationId, sql`o.state = 'queued' AND ${requester}`),
        won => [sql`UPDATE operations SET state = 'cancelled', updated = ${NOW} WHERE id = ${operationId} AND ${won}`,
          freeName(tenant, site, operationId, won)]);
    },
    // Work from a version 1 store has no expiry time. It cannot be claimed.
    expire({ claimId, actor, tenant, site, operationId }) {
      check({ actor, tenant, site, operationId }, { actor: 'id', ...scope, operationId: 'uuid' });
      return expireRow({ claimId, actor, tenant, site, operationId });
    },
    // Use an approval and start the operation. Execute only after 'won'.
    claim({ claimId, tenant, site, operationId, approvalId, configRevision }) {
      check({ tenant, site, operationId, approvalId, configRevision },
        { ...scope, operationId: 'uuid', approvalId: 'uuid', configRevision: 'id' });
      const approver = authority({ token: sql`a.approver_token`, tenant: sql`a.tenant`,
        principal: sql`a.approver`, site: sql`a.site`, action: approving(sql`a.action`) });
      return write({ claimId, event: 'operation.claim', tenant, site, subject: operationId,
        actor: { kind: 'approval', name: approvalId } },
      operationRow(tenant, site, operationId, all(startPermitted, tokenApproves, queued, requesterCurrent, revisionsCurrent, siteFree,
        siteReady,
        sql`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${approvalId} AND a.operation_id = o.id
          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${NOW}
          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token
          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${configRevision}
          AND ${approver})`)),
      won => [
        sql`UPDATE approvals SET consumed_at = ${NOW}, consumed_claim = ${claimId}
          WHERE id = ${approvalId} AND consumed_at IS NULL AND ${won}`,
        sql`UPDATE operations SET state = 'running', run_claim = ${claimId}, updated = ${NOW}
          WHERE id = ${operationId} AND state = 'queued' AND ${won}`,
      ]);
    },
    // runClaimId is the claim that started the work. The result of a site add is
    // { steps }, and it is null only with the state unknown. Only the state
    // completed makes the site active.
    // identity is { accountId, workerId, nonce } of a completed site add, or absent (#4692).
    // worker_name is the site of the row. Its write is optional: an identity never cancels
    // a real add.
    finish({ claimId, actor, tenant, site, operationId, runClaimId, state, result, identity }) {
      check({ actor, tenant, site, operationId, runClaimId }, { actor: 'id', ...scope, operationId: 'uuid', runClaimId: 'uuid' });
      if (state !== 'unknown') check({ state }, { state: 'outcome' });
      // A command result has code. Only the result of a site add has steps alone.
      const adds = result !== null && typeof result === 'object' && 'steps' in result && !('code' in result);
      const stored = adds ? addResult(site, state, result) : publicResult(result);
      if (adds && !stored) throw new Error('Invalid store input: result');
      // A state that says that nothing is left names no step, and a state that says that
      // something was made names at least one (#4374). This is for finish only.
      if (adds && state !== 'unknown' && (stored.steps.length === 0) !== (state === 'refused' || state === 'failed')) {
        throw new Error('Invalid store input: result');
      }
      if (identity !== undefined) {
        if (!adds || state !== 'completed') throw new Error('Invalid store input: identity');
        check(identity, { accountId: 'hex32', workerId: 'hex32', nonce: 'hex20' });
      }
      const sameCommand = adds ? sql`o.required_action = ${actions.siteAdd}`
        : result === null && state === 'unknown' ? sql`1 = 1` : sql`o.required_action <> ${actions.siteAdd}`;
      return write({ claimId, event: 'operation.' + state, tenant, site, subject: operationId, actor },
        operationRow(tenant, site, operationId, sql`o.state = 'running' AND o.run_claim = ${runClaimId} AND ${sameCommand}
          AND ${adds && state === 'completed' ? owns(tenant, site, operationId) : sql`1 = 1`}`),
        won => [sql`UPDATE operations SET state = ${state}, result = ${JSON.stringify(stored)}, updated = ${NOW}
          WHERE id = ${operationId} AND state = 'running' AND ${won}`,
          ...(adds && state === 'completed' ? [sql`UPDATE sites SET state = 'active'
            WHERE tenant = ${tenant} AND id = ${site} AND state = 'pending'
              AND (add_id IS NULL OR add_id = ${operationId}) AND ${won}`] : []),
          // The NOT EXISTS has the rule of the two unique indexes of a live site.
          ...(identity === undefined ? [] : [{ optional: sql`UPDATE sites SET account_id = ${identity.accountId},
              worker_name = ${site}, worker_id = ${identity.workerId}, nonce = ${identity.nonce}
            WHERE tenant = ${tenant} AND id = ${site} AND state = 'active' AND account_id IS NULL
              AND (add_id IS NULL OR add_id = ${operationId}) AND ${won}
              AND NOT EXISTS (SELECT 1 FROM sites x WHERE x.account_id = ${identity.accountId} AND x.state <> 'removed'
                AND (x.worker_id = ${identity.workerId} OR x.worker_name = ${site}))` }])]);
    },
    // The service itself ends a confirmed test change. No executor runs. The
    // action is a condition here, so this never ends real work. The run claim
    // must be the audit row of a confirmation of this operation by passkey.
    completeTest({ claimId, tenant, site, operationId, runClaimId }) {
      check({ tenant, site, operationId, runClaimId }, { ...scope, operationId: 'uuid', runClaimId: 'uuid' });
      return write({ claimId, event: 'operation.completed', tenant, site, subject: operationId,
        actor: { kind: 'service', name: 'test-change' } },
      operationRow(tenant, site, operationId, sql`o.state = 'running' AND o.run_claim = ${runClaimId}
        AND o.required_action = ${actions.testChange}
        AND EXISTS (SELECT 1 FROM audit c WHERE c.claim_id = o.run_claim AND c.event = 'operation.confirm'
          AND c.tenant = o.tenant AND c.site = o.site AND c.subject = o.id)`),
      won => [sql`UPDATE operations SET state = 'completed', result = ${JSON.stringify(publicResult({ code: 0, ok: true }))},
        updated = ${NOW} WHERE id = ${operationId} AND state = 'running' AND ${won}`]);
    },
    // End a test change that a stopped service left running, because it blocks
    // its site. submit calls this, and a confirm must call it first. A read must
    // not. It is safe to call it again, and it never throws. It resolves as
    // completeTest does, or to { kind: 'none' } if no test change runs there.
    async completeLeftTest({ tenant, site }) {
      check({ tenant, site }, scope);
      try {
        const left = await one(sql`SELECT id, run_claim FROM operations WHERE tenant = ${tenant} AND site = ${site}
          AND state = 'running' AND required_action = ${actions.testChange}`);
        return left ? await operations.completeTest({ claimId: newClaimId(), tenant, site, operationId: left.id,
          runClaimId: left.run_claim }) : { kind: 'none' };
      } catch { return { kind: 'unavailable' }; }
    },
    // Mark interrupted work. Call only when its executor is known to be stopped.
    recover({ claimId, actor, tenant, site, operationId }) {
      check({ actor, tenant, site, operationId }, { actor: 'id', ...scope, operationId: 'uuid' });
      return write({ claimId, event: 'operation.recover', tenant, site, subject: operationId, actor },
        operationRow(tenant, site, operationId, sql`o.state = 'running'`),
        won => [sql`UPDATE operations SET state = 'unknown', updated = ${NOW}
          WHERE id = ${operationId} AND state = 'running' AND ${won}`]);
    },
    // At a start of the service: each running site add has no executor, so its
    // state is not known. It changes no other work and no site row.
    async recoverAdds({ actor }) {
      check({ actor }, { actor: 'id' });
      let running;
      try {
        running = await read(sql`SELECT tenant, site, id FROM operations WHERE state = 'running'
          AND required_action = ${actions.siteAdd} ORDER BY created, id`);
      } catch { return { kind: 'unavailable' }; }
      const recovered = [], left = [];
      for (const { tenant, site, id } of running) {
        const { kind } = await operations.recover({ claimId: newClaimId(), actor, tenant, site, operationId: id });
        (kind === 'won' ? recovered : left).push(id);
      }
      return { kind: 'done', recovered, left };
    },
    // Record what an operator found. Until then the unknown work blocks its site.
    // A site add needs a word of ADD_EVIDENCE, and other work takes none. The add
    // can be settled while its site is pending, so its name is held until then.
    // The one new case: an unknown add that does not own a pending row takes left_as_named.
    // That changes no site row, and a new add of the tenant can start. An unknown add that
    // owns its pending row follows the rule of every add.
    settle({ claimId, actor, tenant, site, operationId, state, evidence = null }) {
      check({ actor, tenant, site, operationId, state }, { actor: 'id', ...scope, operationId: 'uuid', state: 'outcome' });
      if (evidence === null) {
        return write({ claimId, event: 'operation.settle', tenant, site, subject: operationId, actor },
          operationRow(tenant, site, operationId,
            sql`o.state = 'unknown' AND o.required_action IS NOT ${actions.siteAdd}`),
          won => [sql`UPDATE operations SET state = ${state}, updated = ${NOW}
            WHERE id = ${operationId} AND state = 'unknown' AND ${won}`]);
      }
      if (!Object.hasOwn(ADD_EVIDENCE, evidence) || !ADD_EVIDENCE[evidence].includes(state)) {
        throw new Error('Invalid store input: evidence');
      }
      const released = sql`NOT EXISTS (SELECT 1 FROM audit e WHERE e.subject = o.id
        AND e.event IN ('operation.settle.refused.nothing_left', 'operation.settle.failed.nothing_left'))`;
      const own = owns(tenant, site, operationId);
      return write({ claimId, event: 'operation.settle.' + state + '.' + evidence, tenant, site,
        subject: operationId, actor },
      operationRow(tenant, site, operationId, all(sql`o.required_action = ${actions.siteAdd}
        AND o.state IN ('unknown', 'refused', 'failed', 'partial')`, evidence === 'left_as_named' ? sql`(o.state = 'unknown' OR ${own})` : own, released)),
      won => [sql`UPDATE operations SET state = ${state}, updated = ${NOW},
          result = CASE WHEN result IS NULL OR result = 'null' THEN result ELSE json_set(result, '$.state', ${state}) END
          WHERE id = ${operationId} AND ${won}`,
        ...(evidence === 'nothing_left' ? [sql`DELETE FROM sites
          WHERE tenant = ${tenant} AND id = ${site} AND state = 'pending'
            AND (add_id IS NULL OR add_id = ${operationId}) AND ${won}`] : []),
        ...(evidence === 'site_answers' ? [sql`UPDATE sites SET state = 'active'
          WHERE tenant = ${tenant} AND id = ${site} AND state = 'pending'
            AND (add_id IS NULL OR add_id = ${operationId}) AND ${won}`] : [])]);
    },
    // The operator takes the secrets of an add from the service machine. The row holds no
    // value of them.
    handOver({ claimId, actor, tenant, site, operationId }) {
      check({ actor, tenant, site, operationId }, { actor: 'id', ...scope, operationId: 'uuid' });
      return write({ claimId, event: 'operation.handover', tenant, site, subject: operationId, actor },
        operationRow(tenant, site, operationId, sql`o.required_action = ${actions.siteAdd}
          AND o.state IN ('completed', 'refused', 'failed')`), () => []);
    },
    // One site add, for its requester or a holder of an add action of the tenant.
    // Not found and not permitted give the same null.
    async getAdd({ tenant, operationId, callerDigest }) {
      check({ tenant, operationId, callerDigest }, { tenant: 'id', operationId: 'uuid', callerDigest: 'digest' });
      return one(sql`SELECT o.id, o.tenant, o.site, o.state, o.digest, o.request, o.result, o.created, o.updated, o.expires_at
        FROM operations o WHERE o.id = ${operationId} AND o.tenant = ${tenant} AND o.required_action = ${actions.siteAdd}
          AND EXISTS (SELECT 1 FROM tokens t WHERE t.digest = ${callerDigest} AND t.tenant = o.tenant
            AND t.revoked_at IS NULL AND t.expires_at > ${NOW}
            AND (t.principal = o.principal OR EXISTS (SELECT 1 FROM grants g WHERE g.tenant = t.tenant
              AND g.principal = t.principal AND g.site IS NULL AND g.action IN ${tenantList})))`);
    },
  };

  const approvals = {
    // The approval ID is the claim ID. The approver is never the requester. digest
    // is the digest of the request that the approver saw. A site add needs it.
    issue({ claimId, tenant, site, operationId, approverDigest, configRevision, ttl, digest = null }) {
      check({ tenant, site, operationId, approverDigest, configRevision },
        { ...scope, operationId: 'uuid', approverDigest: 'digest', configRevision: 'id' });
      if (digest !== null) check({ digest }, { digest: 'digest' });
      const expires = lifetime(ttl, MAX_TTL.approval);
      const approver = principalOf(approverDigest);
      return write({ claimId, event: 'approval.issue', tenant, site, subject: operationId, actor: { kind: 'token', name: approverDigest } },
        operationRow(tenant, site, operationId, all(startPermitted, queued, tokenApproves, requesterCurrent, revisionsCurrent, opOpen,
          authority({ token: approverDigest, tenant, principal: approver, site, action: approving(sql`o.required_action`) }),
          sql`${approver} <> o.principal`,
          sql`(o.digest = ${digest} OR (${digest} IS NULL AND o.required_action <> ${actions.siteAdd}))`)),
        won => [sql`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at,
            digest, config_revision, action, requester_token, approver_token)
          SELECT ${claimId}, ${approver}, o.principal, o.tenant, o.site, o.id, ${expires},
            o.digest, ${configRevision}, o.required_action, o.requester_token, ${approverDigest}
          FROM operations o WHERE o.id = ${operationId} AND ${won}`]);
    },
  };

  const enrollmentCurrent = (tenant, site, revision) => sql`EXISTS (SELECT 1 FROM enrollments e
    WHERE e.tenant = ${tenant} AND e.site = ${site} AND e.state = 'active' AND e.revision = ${revision}
      AND ${siteIs(tenant, site, 'active')})`;
  const linkLive = (tenant, site, digest) => sql`EXISTS (SELECT 1 FROM registration_links l
    WHERE l.digest = ${digest} AND l.tenant = ${tenant} AND l.site = ${site} AND l.used_claim IS NULL
      AND l.expires_at > ${NOW} AND ${enrollmentCurrent(tenant, site, sql`l.enrollment_revision`)})`;
  const useChallenge = (digest, claimId, won) => sql`UPDATE challenges SET used_claim = ${claimId}
    WHERE digest = ${digest} AND used_claim IS NULL AND ${won}`;

  // Use the challenge of a verified assertion and decide its operation.
  function decide(purpose, input) {
    const { claimId, tenant, site, operationId, challengeDigest, credentialId, signCount, backupState } = input;
    check({ tenant, site, operationId, challengeDigest, credentialId, signCount, backupState },
      { ...scope, operationId: 'uuid', challengeDigest: 'digest', credentialId: 'blob', signCount: 'count', backupState: 'flag' });
    const confirm = purpose === 'confirm';
    // A counter that does not grow can mean a copied passkey. Zero twice means
    // that the authenticator has no counter.
    const passkey = sql`EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = o.tenant AND k.site = o.site
      AND k.credential_id = ${credentialId} AND k.enabled = 1
      AND (${signCount} > k.sign_count OR (${signCount} = 0 AND k.sign_count = 0)))`;
    const challenge = sql`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${challengeDigest}
      AND c.tenant = o.tenant AND c.site = o.site AND c.purpose = ${purpose} AND c.operation_id = o.id
      AND c.change_digest = o.digest AND c.enrollment_revision = o.enrollment_revision
      AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${NOW})`;
    const conditions = [queued, revisionsCurrent, passkey, challenge];
    // The person must hold the action now. A refusal needs no grant, because it only stops work.
    const passkeyGranted = sql`EXISTS (SELECT 1 FROM passkeys k JOIN grants g ON g.tenant = k.tenant AND g.site = k.site
        AND g.principal = k.principal
      WHERE k.tenant = o.tenant AND k.site = o.site AND k.credential_id = ${credentialId} AND g.action = o.required_action)`;
    if (confirm) conditions.push(startPermitted, onePersonConfirms, passkeyGranted, requesterCurrent, siteFree, opOpen);
    return write({ claimId, event: 'operation.' + purpose, tenant, site, subject: operationId,
      actor: { kind: 'passkey', name: credentialId } },
    operationRow(tenant, site, operationId, all(...conditions)),
    won => [
      useChallenge(challengeDigest, claimId, won),
      sql`UPDATE passkeys SET sign_count = ${signCount}, backup_state = ${Number(backupState)}
        WHERE tenant = ${tenant} AND site = ${site} AND credential_id = ${credentialId} AND ${won}`,
      confirm
        ? sql`UPDATE operations SET state = 'running', run_claim = ${claimId}, updated = ${NOW}
          WHERE id = ${operationId} AND state = 'queued' AND ${won}`
        : sql`UPDATE operations SET state = 'refused', updated = ${NOW}
          WHERE id = ${operationId} AND state = 'queued' AND ${won}`,
    ]);
  }

  // Any person can ask a page for a challenge, so the number is limited here.
  const live = match => sql`${match} AND used_claim IS NULL AND expires_at > ${NOW}`;
  const belowLimit = match => sql`(SELECT count(*) FROM challenges WHERE ${live(match)}) < ${MAX_LIVE_CHALLENGES}`;
  const removeExpired = won => ({ optional: sql`DELETE FROM challenges WHERE ${won} AND digest IN (
    SELECT digest FROM challenges WHERE used_claim IS NULL AND expires_at <= ${NOW} ORDER BY expires_at LIMIT ${EXPIRED_BATCH})` });

  const challenges = {
    // digest is the SHA-256 of the random challenge. The change digest and the
    // revisions come from the stored operation, never from the caller. actor is
    // the page that asked. The person is not known yet.
    issue({ claimId, actor, tenant, site, purpose, digest, ttl, operationId = null, linkDigest = null }) {
      check({ actor, tenant, site, digest }, { actor: 'id', ...scope, digest: 'digest' });
      const expires = lifetime(ttl, MAX_TTL.challenge);
      const row = { claimId, event: 'challenge.' + purpose, tenant, site, subject: digest, actor: { kind: 'page', name: actor } };
      if (purpose === 'register' && operationId === null) {
        check({ linkDigest }, { linkDigest: 'digest' });
        return write(row, sql`${linkLive(tenant, site, linkDigest)} AND ${belowLimit(sql`link_digest = ${linkDigest}`)}`,
          won => [removeExpired(won), sql`INSERT INTO challenges (digest, tenant, site, purpose, link_digest, enrollment_revision, expires_at)
            SELECT ${digest}, l.tenant, l.site, ${purpose}, l.digest, l.enrollment_revision, ${expires}
            FROM registration_links l WHERE l.digest = ${linkDigest} AND ${won}`]);
      }
      if (!['confirm', 'refuse'].includes(purpose) || linkDigest !== null) throw new Error('Invalid store input: purpose');
      check({ operationId }, { operationId: 'uuid' });
      return write(row,
        operationRow(tenant, site, operationId, all(queued, revisionsCurrent, sql`o.enrollment_revision IS NOT NULL`,
          belowLimit(sql`operation_id = ${operationId}`), purpose === 'confirm' ? opOpen : sql`1 = 1`)),
        won => [removeExpired(won), sql`INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest,
            enrollment_revision, policy_revision, expires_at)
          SELECT ${digest}, o.tenant, o.site, ${purpose}, o.id, o.digest, o.enrollment_revision, o.policy_revision, ${expires}
          FROM operations o WHERE o.id = ${operationId} AND ${won}`]);
    },
    // The milliseconds until the oldest live challenge of one operation or one
    // link expires, if the limit is reached. If not, null. An unknown target
    // gives null too, so the answer does not show whether the target exists.
    async retryAfter(tenant, site, { operationId = null, linkDigest = null }) {
      check({ tenant, site }, scope);
      if ((operationId === null) === (linkDigest === null)) throw new Error('Invalid store input: operationId or linkDigest');
      if (operationId === null) check({ linkDigest }, { linkDigest: 'digest' });
      else check({ operationId }, { operationId: 'uuid' });
      const match = operationId === null ? sql`link_digest = ${linkDigest}` : sql`operation_id = ${operationId}`;
      return (await one(sql`SELECT min(expires_at) - ${NOW} AS wait FROM challenges
        WHERE tenant = ${tenant} AND site = ${site} AND ${live(match)} AND NOT ${belowLimit(match)}`)).wait;
    },
    // True if this passkey started this operation with this challenge. It has no
    // expiry, so a late repeat can still store the end of a test change. The audit
    // row of the claim names the passkey, and a trigger keeps that row permanent.
    async startedWith({ tenant, site, operationId, challengeDigest, credentialId }) {
      check({ tenant, site, operationId, challengeDigest, credentialId },
        { ...scope, operationId: 'uuid', challengeDigest: 'digest', credentialId: 'blob' });
      return await one(sql`SELECT 1 FROM operations o
        JOIN challenges c ON c.used_claim = o.run_claim
        JOIN audit a ON a.claim_id = o.run_claim
        WHERE o.id = ${operationId} AND o.tenant = ${tenant} AND o.site = ${site}
          AND c.digest = ${challengeDigest}
          AND a.actor = ${'passkey:' + credentialId}`) != null;
    },
    // Call these only after the WebAuthn assertion is verified.
    confirm: input => decide('confirm', input),
    refuse: input => decide('refuse', input),
  };

  const pendingRow = (tenant, site, pendingId, conditions) => sql`EXISTS (SELECT 1 FROM pending_registrations r
    WHERE r.id = ${pendingId} AND r.tenant = ${tenant} AND r.site = ${site} AND r.state = 'pending' AND ${conditions})`;
  const passkeys = {
    get: (tenant, site, credentialId) => one(sql`SELECT * FROM passkeys WHERE tenant = ${tenant}
      AND site = ${site} AND credential_id = ${credentialId}`),
    list: (tenant, site) => read(sql`SELECT * FROM passkeys WHERE tenant = ${tenant} AND site = ${site} ORDER BY created, credential_id`),
    pending: (tenant, site) => read(sql`SELECT * FROM pending_registrations WHERE tenant = ${tenant} AND site = ${site}
      AND state = 'pending' AND expires_at > ${NOW} ORDER BY expires_at, id`),
    // digest is the SHA-256 of the one-time link secret.
    issueLink({ claimId, actor, tenant, site, principal, digest, ttl }) {
      check({ actor, tenant, site, principal, digest }, { actor: 'id', ...scope, principal: 'id', digest: 'digest' });
      const expires = lifetime(ttl, MAX_TTL.link);
      return write({ claimId, event: 'passkey.link', tenant, site, subject: digest, actor },
        sql`EXISTS (SELECT 1 FROM principals WHERE tenant = ${tenant} AND id = ${principal})
          AND EXISTS (SELECT 1 FROM enrollments WHERE tenant = ${tenant} AND site = ${site} AND state = 'active')
          AND ${siteIs(tenant, site, 'active')}`,
        won => [sql`INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at)
          SELECT ${digest}, e.tenant, e.site, ${principal}, e.revision, ${expires}
          FROM enrollments e WHERE e.tenant = ${tenant} AND e.site = ${site} AND ${won}`]);
    },
    // Use the link and its challenge. The pending ID is the claim ID. Call this
    // only after the WebAuthn registration is verified.
    async register({ claimId, tenant, site, linkDigest, challengeDigest, credentialId, publicKey,
      signCount, backupEligible, backupState, ttl }) {
      check({ tenant, site, linkDigest, challengeDigest, credentialId, publicKey, signCount, backupEligible, backupState },
        { ...scope, linkDigest: 'digest', challengeDigest: 'digest', credentialId: 'blob', publicKey: 'blob',
          signCount: 'count', backupEligible: 'flag', backupState: 'flag' });
      const expires = lifetime(ttl, MAX_TTL.registration);
      const code = await shortCode(publicKey);
      return write({ claimId, event: 'passkey.register', tenant, site, subject: claimId,
        actor: { kind: 'link', name: linkDigest } },
      all(linkLive(tenant, site, linkDigest), sql`EXISTS (SELECT 1 FROM challenges c WHERE c.digest = ${challengeDigest}
        AND c.purpose = 'register' AND c.link_digest = ${linkDigest} AND c.tenant = ${tenant} AND c.site = ${site}
        AND c.used_claim IS NULL AND c.expires_at > ${NOW})`),
      won => [
        useChallenge(challengeDigest, claimId, won),
        sql`UPDATE registration_links SET used_claim = ${claimId}
          WHERE digest = ${linkDigest} AND used_claim IS NULL AND ${won}`,
        sql`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key,
            short_code, sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
          SELECT ${claimId}, l.digest, l.tenant, l.site, l.principal, ${credentialId}, ${publicKey}, ${code},
            ${signCount}, ${Number(backupEligible)}, ${Number(backupState)}, l.enrollment_revision, ${expires}, 'pending'
          FROM registration_links l WHERE l.digest = ${linkDigest} AND ${won}`,
      ]);
    },
    // The operator gives the short code that the person read out.
    accept({ claimId, actor, tenant, site, pendingId, code }) {
      check({ actor, tenant, site, pendingId, code }, { actor: 'id', ...scope, pendingId: 'uuid', code: 'id' });
      return write({ claimId, event: 'passkey.accept', tenant, site, subject: pendingId, actor },
        pendingRow(tenant, site, pendingId, sql`r.short_code = ${code} AND r.expires_at > ${NOW}
          AND ${enrollmentCurrent(tenant, site, sql`r.enrollment_revision`)}
          AND NOT EXISTS (SELECT 1 FROM passkeys k WHERE k.tenant = r.tenant AND k.site = r.site
            AND k.credential_id = r.credential_id)`),
        won => [
          sql`UPDATE pending_registrations SET state = 'accepted' WHERE id = ${pendingId} AND state = 'pending' AND ${won}`,
          sql`INSERT INTO passkeys (tenant, site, credential_id, principal, public_key, sign_count,
              backup_eligible, backup_state, enabled, created)
            SELECT r.tenant, r.site, r.credential_id, r.principal, r.public_key, r.sign_count,
              r.backup_eligible, r.backup_state, 1, ${NOW}
            FROM pending_registrations r WHERE r.id = ${pendingId} AND ${won}`,
        ]);
    },
    refuse({ claimId, actor, tenant, site, pendingId }) {
      check({ actor, tenant, site, pendingId }, { actor: 'id', ...scope, pendingId: 'uuid' });
      return write({ claimId, event: 'passkey.refuse', tenant, site, subject: pendingId, actor },
        pendingRow(tenant, site, pendingId, sql`1 = 1`),
        won => [sql`UPDATE pending_registrations SET state = 'refused' WHERE id = ${pendingId} AND ${won}`]);
    },
    // Also for a passkey that a state move turned off: only this audit row keeps it off. One time for each passkey.
    disable({ claimId, actor, tenant, site, credentialId }) {
      check({ actor, tenant, site, credentialId }, { actor: 'id', ...scope, credentialId: 'blob' });
      const match = sql`tenant = ${tenant} AND site = ${site} AND credential_id = ${credentialId}`;
      return write({ claimId, event: 'passkey.disable', tenant, site, subject: credentialId, actor },
        sql`EXISTS (SELECT 1 FROM passkeys WHERE ${match} AND (enabled = 1 OR NOT EXISTS (SELECT 1 FROM audit d
          WHERE d.event = 'passkey.disable' AND d.tenant = ${tenant} AND d.site = ${site} AND d.subject = ${credentialId})))`,
        won => [sql`UPDATE passkeys SET enabled = 0 WHERE ${match} AND ${won}`]);
    },
    // Turn on one passkey that a state move turned off. host is the host name of
    // this service, from its configuration. Each move of this passkey must have
    // recorded the same host name. A passkey that an operator disabled stays off,
    // and its person must register a new one. Show the operator the created time
    // first: a copy does not know what happened after its snapshot.
    enable({ claimId, actor, tenant, site, credentialId, host }) {
      check({ actor, tenant, site, credentialId, host }, { actor: 'id', ...scope, credentialId: 'blob', host: 'host' });
      const match = sql`k.tenant = ${tenant} AND k.site = ${site} AND k.credential_id = ${credentialId}`;
      const from = sql`json_extract(r.subject, '$[2]')`;
      return write({ claimId, event: 'passkey.enable', tenant, site, subject: credentialId, actor },
        sql`EXISTS (SELECT 1 FROM passkeys k WHERE ${match} AND k.enabled = 0 AND ${siteIs(tenant, site, 'active')}
          AND (SELECT ${from} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${host}
          AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${from} <> ${host}
            AND r.at > k.created - ${HOST_CHANGE_MARGIN})
          AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant
            AND d.site = k.site AND d.subject = k.credential_id))`,
        won => [sql`UPDATE passkeys AS k SET enabled = 1 WHERE ${match} AND ${won}`]);
    },
  };

  const holds = phase => sql`EXISTS (SELECT 1 FROM writer_authority WHERE singleton = 1
    AND store_id = ${storeId} AND generation = ${generation} AND phase = ${phase})`;
  const nextGeneration = (phase, won) => sql`UPDATE writer_authority SET generation = ${generation + 1}, phase = ${phase}
    WHERE singleton = 1 AND ${won}`;
  // The subject of the two rows of one move: the other store and the snapshot.
  const moveSubject = (other, snapshot) => {
    check({ other, snapshot }, { other: 'id', snapshot: 'digest' });
    if (other === storeId) throw new Error('Invalid store input: other');
    return JSON.stringify([other, snapshot]);
  };
  const writers = {
    get: () => one(sql`SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1`),
    // Set up a new store. generation must be 1.
    initialize({ claimId, actor }) {
      check({ actor }, { actor: 'id' });
      return write({ claimId, event: 'writer.initialize', subject: storeId + '/1', actor },
        sql`${generation} = 1 AND NOT EXISTS (SELECT 1 FROM writer_authority)`,
        won => [sql`INSERT INTO writer_authority (singleton, store_id, generation, phase)
          SELECT 1, ${storeId}, 1, 'active' WHERE ${won}`], sql`1 = 1`);
    },
    // Move to the next generation. Each write of the old generation is refused.
    // With idle, the change is refused while an operation runs.
    advance({ claimId, actor, phase, idle = false }) {
      check({ actor, idle }, { actor: 'id', idle: 'flag' });
      if (!['active', 'paused'].includes(phase)) throw new Error('Invalid store input: phase');
      return write({ claimId, event: 'writer.' + phase, subject: storeId + '/' + (generation + 1), actor },
        sql`EXISTS (SELECT 1 FROM writer_authority WHERE store_id = ${storeId} AND generation = ${generation})
          AND ${notParked} AND (${Number(!idle)} = 1 OR ${nothingRuns})`,
        won => [nextGeneration(phase, won)], sql`1 = 1`);
    },
  };

  // The four steps of a state move. last is the digest of the newest audit row
  // that the caller checked, so a change after that check makes the step refused.
  const steps = {
    // Give up the authority of a paused store. No token works here after it.
    retire({ claimId, actor, destination, snapshot, last }) {
      check({ actor, last }, { actor: 'id', last: 'digest' });
      return write({ claimId, event: 'writer.moved', subject: moveSubject(destination, snapshot), actor },
        sql`${notParked} AND ${nothingRuns} AND ${headIs(last)}`,
        won => [nextGeneration('paused', won), endTokens(won)], holds('paused'));
    },
    // Let the staged copy take writes.
    open({ claimId, actor, source, snapshot, last }) {
      check({ actor, last }, { actor: 'id', last: 'digest' });
      return write({ claimId, event: 'writer.open', subject: moveSubject(source, snapshot), actor },
        sql`${lastMove} = 'store.restore' AND ${headIs(last)}`,
        won => [nextGeneration('active', won)], holds('paused'));
    },
    // Give up a copy that took no write of its own. phase is its phase now.
    abandon({ claimId, actor, source, snapshot, last, phase }) {
      check({ actor, last }, { actor: 'id', last: 'digest' });
      return write({ claimId, event: 'writer.abandoned', subject: moveSubject(source, snapshot), actor },
        sql`${lastMove} IN ('store.restore', 'writer.open') AND ${headIs(last)}`,
        won => [nextGeneration('paused', won), endTokens(won)], holds(phase));
    },
    // Take the authority back after the copy was given up. last is the row of retire.
    reclaim({ claimId, actor, destination, snapshot, last }) {
      check({ actor, last }, { actor: 'id', last: 'digest' });
      return write({ claimId, event: 'writer.reclaimed', subject: moveSubject(destination, snapshot), actor },
        sql`${lastMove} = 'writer.moved' AND ${headIs(last)}`,
        won => [nextGeneration('active', won)], holds('paused'));
    },
  };

  // Read the result of a write whose reply was lost. A missing row stays
  // unknown, because the request can still arrive at the database.
  async function resolve(claimId) {
    check({ claimId }, { claimId: 'uuid' });
    try {
      const row = await one(sql`SELECT event, subject FROM audit WHERE claim_id = ${claimId}`);
      return row ? { kind: 'won', claimId, event: row.event, subject: row.subject } : { kind: 'unknown', claimId };
    } catch { return { kind: 'unknown', claimId }; }
  }

  const audit = {
    // principal is found from the token, link, approval or passkey that the row
    // names. It is null for an operator, a page and the service.
    list: tenant => read(sql`SELECT a.*, CASE substr(a.actor, 1, instr(a.actor, ':') - 1)
        WHEN 'token' THEN (SELECT principal FROM tokens WHERE digest = substr(a.actor, 7))
        WHEN 'link' THEN (SELECT principal FROM registration_links WHERE digest = substr(a.actor, 6))
        WHEN 'approval' THEN (SELECT approver FROM approvals WHERE id = substr(a.actor, 10))
        WHEN 'passkey' THEN (SELECT principal FROM passkeys WHERE tenant = a.tenant AND site = a.site
          AND credential_id = substr(a.actor, 9)) END AS principal
      FROM audit a WHERE a.tenant = ${tenant} ORDER BY a.seq`),
    // Read the rows of the store in order and give the first bad row. Keep count
    // and full outside the store. Give that count again to stop at the same row
    // later, and compare full. verify alone cannot show a change by a party who
    // can write to the database.
    async verify({ pageSize = 500, count: end = null } = {}) {
      check({ pageSize }, { pageSize: 'positive' });
      if (end !== null) check({ count: end }, { count: 'positive' });
      let chain = EMPTY_CHAIN, seq = 0;
      for (;;) {
        const limit = end === null ? pageSize : Math.min(pageSize, end - chain.count);
        const page = await read(sql`SELECT * FROM audit WHERE seq > ${seq} ORDER BY seq LIMIT ${limit}`);
        for (const row of page) {
          const next = await nextLink(chain, row);
          if (next.reason) return { ok: false, seq: row.seq, claimId: row.claim_id, reason: next.reason };
          chain = next;
          seq = row.seq;
        }
        if (chain.count === end) return { ok: true, ...chain };
        if (page.length < limit) {
          // Fewer rows than the operator counted before.
          if (end !== null) return { ok: false, seq: null, claimId: null, reason: 'count' };
          return { ok: true, ...chain };
        }
      }
    },
  };

  return { steps, store: {
    // The database clock decides expiry here too, before the host sees the row.
    auth: authStore((text, params) => read({ sql: text, params }), ' AND expires_at > ' + NOW.sql),
    tenants, principals, sites, tokens, grants, enrollments, policies, operations, approvals, challenges, passkeys,
    writers, audit, resolve,
  } };
}

export const managementStore = (driver, identity) => parts(driver, identity).store;
// retire, open, abandon and reclaim. Only state-move.mjs may use them. Each one
// reads only its own database. So open on a second copy of the same store makes
// a second active writer. activateMove first proves that the source names this copy.
export const moveSteps = (driver, identity) => parts(driver, identity).steps;
