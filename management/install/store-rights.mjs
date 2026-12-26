// The rights that a restore can give back (#4692): each right that is live in the copy and not in the store
// now. The rows are compared, not the audit events, so the last state counts and no audit subject is read.
// The list stays in the record until a read of the store shows that a right is gone.
import { actions, tenantGrants } from '../actions.mjs';
import { SCHEMA_VERSION, storeHead } from '../schema.mjs';
import { checks } from '../store.mjs';
import { decodeBase64url } from '../webauthn.mjs';
import { HIDDEN, quoted } from './audit-lines.mjs';
import { commandLine } from './record.mjs';
import { copyName, usableCopy, writerIn } from './store-copy.mjs';
import { isWriter, versionOf } from './store-upgrade.mjs';

const PAGE = 500;
const live = {
  token: now => ({ from: 'tokens', where: `revoked_at IS NULL AND expires_at > ${now}`, id: 'digest', principal: 'principal', more: ', expires_at AS until' }),
  grant: () => ({ from: 'grants', where: 'true', principal: 'principal', action: 'action' }),
  // A store move turns each passkey off, and "passkey enable" turns it on again. Only an audit row of its
  // revoke keeps it off, so a passkey without that row is a right, on or off.
  passkey: () => ({ from: 'passkeys', where: `(enabled = 1 OR (tenant, site, credential_id) NOT IN (SELECT tenant, site, subject FROM audit
    WHERE event = 'passkey.disable' AND tenant IS NOT NULL AND site IS NOT NULL AND subject IS NOT NULL))`,
  id: 'credential_id', principal: 'principal', more: ', enabled = 0 AS off' }),
  enrollment: () => ({ from: 'enrollments', where: "state = 'active'", more: ', admin_origin AS origin' }),
  policy: () => ({ from: 'policies', where: 'self_confirm = 1' }),
};
const isPasskeyId = value => { try { decodeBase64url(value); return true; } catch { return false; } };
// An enrollment with another admin origin is another right.
const keyOf = ({ kind, tenant, site, id, principal, action, origin = null }) => JSON.stringify([kind, tenant, site, id, principal, action, origin]);

// Every live right of a store of any version. Version 1 does not have all the tables.
export async function rightsOf(driver) {
  const { rows } = await driver.read({ sql: "SELECT name FROM sqlite_master WHERE type = 'table'", params: [] });
  const tables = rows.map(({ name }) => name), found = new Map();
  for (const [kind, part] of Object.entries(live)) {
    const { from, where, id = 'NULL', principal = 'NULL', action = 'NULL', more = '' } = part(Date.now());
    if (!tables.includes(from)) continue;
    for (let last = 0; ;) {
      const { rows: page } = await driver.read({ sql: `SELECT rowid AS n, tenant, ${kind === 'token' ? 'NULL' : 'site'} AS site, ${id} AS id,
        ${principal} AS principal, ${action} AS action${more} FROM ${from} WHERE ${where} AND rowid > ? ORDER BY rowid LIMIT ${PAGE}`, params: [last] });
      for (const { n, off, ...row } of page) { found.set(keyOf({ kind, ...row }), { kind, ...row, ...off ? { off: true } : {} }); last = n; }
      if (page.length < PAGE) break;
    }
  }
  return found;
}

// known: the store has the audit rows of the copy and a whole chain after them. Without that, a right of the
// copy that the store also has can still be one that was taken away. was: the admin origin that the store has now,
// or the one of a settled item. A store with a whole chain and no active enrollment there has the last state: suspended.
// settled: rights that came back with an earlier restore and were then gone. If the store has one again, it can
// be that the store went back, so it is in the list too.
export function lostRights(copy, store, known, settled = []) {
  const now = [...store?.values() ?? []], before = new Map(settled.map(item => [keyOf(item), item]));
  const withWas = item => {
    if (item.kind !== 'enrollment') return item;
    const row = now.find(({ kind, tenant, site }) => kind === item.kind && tenant === item.tenant && site === item.site);
    const was = row && row.origin !== item.origin ? row.origin : row || !known ? before.get(keyOf(item))?.was : undefined;
    return was === undefined ? item : { ...item, was };
  };
  const sure = key => Boolean(store) && !store.has(key) && (known || before.has(key));
  return [...copy].filter(([key]) => !known || sure(key) || before.has(key))
    .map(([key, item]) => ({ ...withWas(item), ...sure(key) ? {} : { maybe: true } }));
}

// Put new items with the open ones of an earlier restore. A right that is known to come back stays known, and an
// admin origin that was lost stays with its enrollment.
export function mergeRights(record, items) {
  const all = new Map((record.openRights ?? []).map(item => [keyOf(item), item]));
  for (const item of items) {
    const old = all.get(keyOf(item)), was = old?.was ?? item.was;
    all.set(keyOf(item), old && item.maybe ? { ...old, ...was === undefined ? {} : { was } } : item);
  }
  setOpen(record, [...all.values()]);
}
function setOpen(record, items) {
  if (items.length) record.openRights = items;
  else delete record.openRights;
}
// The rights that are gone from the store stay in the record, also with no copy: a store that is put back by hand has
// them again. A token that ended by its time cannot come back.
export function keepSettled(record, items = []) {
  const all = new Map([...record.settledRights ?? [], ...items].filter(({ until }) => !(until <= Date.now()))
    .map(({ maybe, off, ...item }) => [keyOf(item), item]));
  if (all.size) record.settledRights = [...all.values()];
  else delete record.settledRights;
}
// A passkey can be off now and on at the last read, and the other way round.
const asRead = now => item => {
  const { off, ...rest } = item, row = now.get(keyOf(item));
  return !row ? item : row.off ? { ...rest, off: true } : rest;
};
// Only a read of the store of this record that shows the right gone takes an item out. A version 1 store has
// no writer row, so it counts only after a restore of a version 1 copy.
export async function settleRights(record, driver, { generation, version } = { generation: record.generation, version: record.restored?.version }) {
  if (!record.openRights?.length) return;
  const found = await versionOf(driver);
  const right = found === 1 ? version === 1 : found > 1 && isWriter(writerIn(await storeHead(driver)), { storeId: record.storeId, generation });
  if (!right) throw new Error('not the store of the record');
  const now = await rightsOf(driver);
  keepSettled(record, record.openRights.filter(item => !now.has(keyOf(item))));
  setOpen(record, record.openRights.filter(item => now.has(keyOf(item))).map(asRead(now)));
}

export const shown = value => value === null || value === undefined ? '-' : String(value).replace(HIDDEN, '?').slice(0, 300);
const word = action => checks.word(action) ? action : '(a word of another form)';
function nameOf({ kind, tenant, site, id, principal, action, origin }) {
  const at = `${shown(tenant)}/${shown(site)}`;
  if (kind === 'token') return `token ${shown(id)} of ${shown(principal)} in tenant ${shown(tenant)}`;
  if (kind === 'grant') return `grant ${shown(principal)} ${word(action)} on ${site === null ? `the tenant ${shown(tenant)}` : at}`;
  if (kind === 'passkey') return `passkey ${shown(id)} of ${shown(principal)} on ${at}`;
  return kind === 'enrollment' ? `active enrollment of ${at} with admin origin ${shown(origin)}` : `policy of ${at}: one person can confirm alone`;
}

// The words of the command that takes a right away, or null if a value cannot be put in a command as it is
// printed. A package of an older store takes only the actions that it knows, and fewer of them for a tenant.
export function rightCommand({ kind, tenant, site, id, principal, action, was, off }, older) {
  const safe = value => typeof value === 'string' && value !== '' && value.search(HIDDEN) < 0;
  // "pagefeather manage" reads such a value as an option, except the id of a passkey (#4088).
  const plain = (...values) => values.every(value => safe(value) && !value.startsWith('--'));
  if (kind === 'token') return plain(tenant, id) ? `revoke --tenant ${quoted(tenant)} --token-id ${quoted(id)}` : null;
  if (kind === 'grant') {
    if (!plain(tenant, principal, ...site === null ? [] : [site]) || !checks.word(action)) return null;
    if (older && !(site === null ? tenantGrants : Object.values(actions)).includes(action)) return null;
    return `grant remove --tenant ${quoted(tenant)} ${site === null ? '--tenant-only' : `--site ${quoted(site)}`} --principal ${quoted(principal)} --action ${action}`;
  }
  if (!plain(tenant, site)) return null;
  const at = `--tenant ${quoted(tenant)} --site ${quoted(site)}`;
  if (kind === 'passkey') return (plain(id) || isPasskeyId(id)) && !(older && off) ? `passkey revoke ${at} --credential ${quoted(id)}` : null;
  // The site had another admin origin when it was counted. That one goes back.
  if (kind === 'enrollment' && was !== undefined) return plain(was) ? `enroll ${at} --admin-origin ${quoted(was)}` : null;
  return kind === 'enrollment' ? `suspend ${at}` : `policy ${at} --self-confirm no`;
}

export const sayRights = (items, out) => { for (const item of items) out(`  ${nameOf(item)}`); };

// The open list, each item with its command. older: the store has the version of an older package.
export function sayOpenRights({ record, path, older, out }) {
  const items = record.openRights ?? [];
  if (!items.length) return;
  const sure = items.filter(item => !item.maybe), maybe = items.filter(item => item.maybe);
  const say = (title, list) => {
    if (list.length) out(title);
    for (const item of list) {
      const words = rightCommand(item, older);
      out(`  ${nameOf(item)}: ${words ? commandLine(record, path, words) : item.kind === 'grant' && older && checks.word(item.action)
        ? 'the older package cannot remove this grant. Remove it after the next upgrade' : item.off && older
          ? 'it is off, and the older package cannot revoke a passkey that is off. Do not turn it on. Revoke it after the next upgrade' : 'check it by hand'}`);
    }
  };
  out(`Take away each right of this list that must not be there${older ? ', with the older package' : ''}. "copies" prints the list again. An item leaves the list when a read of the store shows that the right is gone.`);
  say('Rights that were taken away after a copy, and came back with a restore:', sure);
  say('Rights of a copy that may have been taken away after it:', maybe);
}

export const WENT_BACK = 'The store was not changed, and nothing was deployed.';
export const NOT_READ = 'The store was not read, so the next list is the one of the last read.';

// Only a store that went back has an earlier writer generation than the record.
export const isBehind = (record, writer) => writer?.storeId === record.storeId && writer.generation < record.generation;

const LATER = 'A late Time Travel call does this, and a store that was put back.';
const LOST = 'The work that was done in the store after that earlier state is lost, and must be done again.';

// A late Time Travel call, or a store that was put back: the settled rights that the store has again are open
// again. Only a restore gives the store the generation of the record or a later one. A store with no writer row,
// such as one of version 1, has no generation. There a settled right that is not in the open list yet is the sign.
// The operator can have given it again, so it is open after this, and the next "upgrade" goes on.
export async function wentBack({ record, path, save, driver, out }) {
  const version = await versionOf(driver), writer = version > 1 ? writerIn(await storeHead(driver)) : null;
  const behind = isBehind(record, writer);
  if (record.restore || !behind && (writer || !version || !record.settledRights)) return false;
  const now = await rightsOf(driver), open = new Set((record.openRights ?? []).map(keyOf));
  const again = (record.settledRights ?? []).filter(item => now.has(keyOf(item)));
  if (!behind && again.every(item => open.has(keyOf(item)))) return false;
  mergeRights(record, behind ? again : again.map(item => ({ ...item, maybe: true })));
  setOpen(record, (record.openRights ?? []).map(asRead(now)));
  save();
  const { copy, older } = usableCopy(record);
  const command = copy && `${commandLine(record, path, `restore --copy ${copyName(copy)} --from file`)}${older ? ' That copy can be older than the lost state.' : ''}`;
  if (behind) {
    out(`The store went back to an earlier state: it has writer generation ${writer.generation}, and the record has ${record.generation}. ${LATER} ${record.provider === 'local'
      ? `The start command of the record refuses this store. An old start command, with writer generation ${writer.generation}, does not: do not use it.`
      : `A service that was deployed with the generation of the record refuses this store. One that still has writer generation ${writer.generation} does not.`} ${LOST} ${copy ? `First run this command: ${command}`
      : 'The record names no copy to go back to, and "upgrade" refuses this store. The one way on that this package has deletes ' +
        `all management data: ${commandLine(record, path, 'remove --delete-store')} After it, run "install".`}`);
  } else {
    out(`The store has no writer row to compare with the record, and it has rights again that were gone at an earlier read. You gave them again, or the store went back to an earlier state. ${LATER} ` +
      `If you gave them again, run "upgrade": it goes on, and the list stays. If not: ${LOST} ${copy ? `First run this command: ${command}`
        : 'The record names no copy to go back to, so take away each right of the list that must not be there.'}`);
  }
  sayOpenRights({ record, path, older: version !== SCHEMA_VERSION, out });
  return true;
}

// For "copies" and "upgrade": read the store again, then print what is still open. open(): the store, to read.
// "move-store --cancel" gives a later generation too, so the store is read with no restore in the record. After the
// tokens of the service were ended, that is no reason to make a new one.
export async function openRights({ record, path, save, open, out }) {
  keepSettled(record);
  if (!record.openRights?.length && !record.restored && (!record.store.setUp || record.store.revoked)) return;
  let older = true;
  try {
    const { driver, close } = await open();
    try {
      if (await wentBack({ record, path, save, driver, out })) return;
      older = await versionOf(driver) !== SCHEMA_VERSION;
      // A restore that did not end can have taken the rows away for a time.
      if (!record.restore) await settleRights(record, driver);
    } finally { close?.(); }
    save();
  } catch { out(record.openRights ? NOT_READ : 'The store was not read, so it is not known if it went back to an earlier state.'); }
  sayOpenRights({ record, path, older, out });
}
