// The rights that a restore can give back (#4692): each right that is live in the copy and not in the store
// now. The rows are compared, not the audit events, so the last state counts and no audit subject is read.
// The list stays in the record until a read of the store shows that a right is gone.
import { actions, tenantGrants } from '../actions.mjs';
import { SCHEMA_VERSION } from '../schema.mjs';
import { checks } from '../store.mjs';
import { HIDDEN, quoted } from './audit-lines.mjs';
import { commandLine } from './record.mjs';
import { versionOf } from './store-upgrade.mjs';

const PAGE = 500;
const live = {
  token: now => ({ from: 'tokens', where: `revoked_at IS NULL AND expires_at > ${now}`, id: 'digest', principal: 'principal' }),
  grant: () => ({ from: 'grants', where: 'true', principal: 'principal', action: 'action' }),
  passkey: () => ({ from: 'passkeys', where: 'enabled = 1', id: 'credential_id', principal: 'principal' }),
  enrollment: () => ({ from: 'enrollments', where: "state = 'active'" }),
  policy: () => ({ from: 'policies', where: 'self_confirm = 1' }),
};
const keyOf = ({ kind, tenant, site, id, principal, action }) => JSON.stringify([kind, tenant, site, id, principal, action]);

// Every live right of a store of any version. Version 1 does not have all the tables.
export async function rightsOf(driver) {
  const { rows } = await driver.read({ sql: "SELECT name FROM sqlite_master WHERE type = 'table'", params: [] });
  const tables = rows.map(({ name }) => name), found = new Map();
  for (const [kind, part] of Object.entries(live)) {
    const { from, where, id = 'NULL', principal = 'NULL', action = 'NULL' } = part(Date.now());
    if (!tables.includes(from)) continue;
    for (let last = 0; ;) {
      const { rows: page } = await driver.read({ sql: `SELECT rowid AS n, tenant, ${kind === 'token' ? 'NULL' : 'site'} AS site, ${id} AS id,
        ${principal} AS principal, ${action} AS action FROM ${from} WHERE ${where} AND rowid > ? ORDER BY rowid LIMIT ${PAGE}`, params: [last] });
      for (const { n, ...row } of page) { found.set(keyOf({ kind, ...row }), { kind, ...row }); last = n; }
      if (page.length < PAGE) break;
    }
  }
  return found;
}

// known: the store has the audit rows of the copy and a whole chain after them. Without that, a right of the
// copy that the store also has can still be one that was taken away.
export function lostRights(copy, store, known) {
  return known ? [...copy].filter(([key]) => !store.has(key)).map(([, item]) => item)
    : [...copy.values()].map(item => ({ ...item, maybe: true }));
}

// Put new items with the open ones of an earlier restore. A right that is known to come back stays known.
export function mergeRights(record, items) {
  const all = new Map((record.openRights ?? []).map(item => [keyOf(item), item]));
  for (const item of items) if (!all.has(keyOf(item)) || !item.maybe) all.set(keyOf(item), item);
  setOpen(record, [...all.values()]);
}
function setOpen(record, items) {
  if (items.length) record.openRights = items;
  else delete record.openRights;
}
// Only a read that shows the right gone takes an item out.
export async function settleRights(record, driver) {
  if (!record.openRights?.length) return;
  const now = await rightsOf(driver);
  setOpen(record, record.openRights.filter(item => now.has(keyOf(item))));
}

export const shown = value => value === null || value === undefined ? '-' : String(value).replace(HIDDEN, '?').slice(0, 300);
const word = action => checks.word(action) ? action : '(a word of another form)';
function nameOf({ kind, tenant, site, id, principal, action }) {
  const at = `${shown(tenant)}/${shown(site)}`;
  if (kind === 'token') return `token ${shown(id)} of ${shown(principal)} in tenant ${shown(tenant)}`;
  if (kind === 'grant') return `grant ${shown(principal)} ${word(action)} on ${site === null ? `the tenant ${shown(tenant)}` : at}`;
  if (kind === 'passkey') return `passkey ${shown(id)} of ${shown(principal)} on ${at}`;
  return kind === 'enrollment' ? `active enrollment of ${at}` : `policy of ${at}: one person can confirm alone`;
}

// The words of the command that takes a right away, or null if a value cannot be put in a command as it is
// printed. A package of an older store takes only the actions that it knows, and fewer of them for a tenant.
export function rightCommand({ kind, tenant, site, id, principal, action }, older) {
  const plain = (...values) => values.every(value => typeof value === 'string' && value !== '' && value.search(HIDDEN) < 0);
  if (kind === 'token') return plain(tenant, id) ? `revoke --tenant ${quoted(tenant)} --token-id ${quoted(id)}` : null;
  if (kind === 'grant') {
    if (!plain(tenant, principal, ...site === null ? [] : [site]) || !checks.word(action)) return null;
    if (older && !(site === null ? tenantGrants : Object.values(actions)).includes(action)) return null;
    return `grant remove --tenant ${quoted(tenant)} ${site === null ? '--tenant-only' : `--site ${quoted(site)}`} --principal ${quoted(principal)} --action ${action}`;
  }
  if (!plain(tenant, site)) return null;
  const at = `--tenant ${quoted(tenant)} --site ${quoted(site)}`;
  if (kind === 'passkey') return plain(id) ? `passkey revoke ${at} --credential ${quoted(id)}` : null;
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
        ? 'the older package cannot remove this grant. Remove it after the next upgrade' : 'check it by hand'}`);
    }
  };
  out(`Take away each right of this list that must not be there${older ? ', with the older package' : ''}. "copies" prints the list again. An item leaves the list when a read of the store shows that the right is gone.`);
  say('Rights that were taken away after a copy, and came back with a restore:', sure);
  say('Rights of a copy that may have been taken away after it:', maybe);
}

// For "copies" and "upgrade": read the store again, then print what is still open. open(): the store, to read.
export async function openRights({ record, path, save, open, out }) {
  if (!record.openRights?.length) return;
  let older = true;
  try {
    const { driver, close } = await open();
    try {
      older = await versionOf(driver) !== SCHEMA_VERSION;
      // A restore that did not end can have taken the rows away for a time.
      if (!record.restore) await settleRights(record, driver);
    } finally { close?.(); }
    save();
  } catch { out('The store was not read, so the next list is the one of the last read.'); }
  sayOpenRights({ record, path, older, out });
}
