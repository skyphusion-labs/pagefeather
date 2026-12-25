// The move of an existing store to the schema of this package (#4692), for "upgrade" on each host and for
// migrate.mjs. The order is fixed: writer, notice and flags, service stopped, copy, bookmark, move, read back.
import { readFileSync } from 'node:fs';
import { actions, reservedActions } from '../actions.mjs';
import { SCHEMA_DIGEST, SCHEMA_VERSION, migrateStore, reservedGrants, schemaDigest, storeHead, storedVersion } from '../schema.mjs';
import { checks, managementStore, newClaimId } from '../store.mjs';
import { HIDDEN, quoted } from './audit-lines.mjs';
import { refuse } from './record.mjs';
import { copyName, writerIn } from './store-copy.mjs';

const schemaText = () => readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const NOTHING = 'Nothing was changed.';
// schemaDigest of each older version that has a writer. A test compares them with the old schema files.
export const OLD_DIGESTS = Object.freeze({
  2: '9561d26f68085c7d195f18af006b63f17b17d8d5cf204f851d461bd675e18e10',
  3: '5491401441bd3b55c698dc300abe143175b91dc7e3b6e5a53db1a8d3f7c1eeb9',
});

// 0 for a store with no version marker. It is new, or it is not one that a version of this package made.
export async function versionOf(driver) {
  const { rows } = await driver.read({ sql: "SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'", params: [] });
  return rows.length ? storedVersion(driver) : 0;
}

// A store of another install is never copied into this record, and never moved.
export const isWriter = (writer, owner) => writer?.storeId === owner.storeId && writer.generation === owner.generation;

const weighty = [actions.write, actions.remove, actions.restore, actions.deleteData, actions.approve];
const words = list => list.map(word => `'${word}'`).join(', ');

// The grants that the owner must look at. more: words that later packages give more meaning. unknown: words
// of the right form that no package knows. A word of another form is only counted.
async function grantLists(driver) {
  const reserved = await reservedGrants(driver);
  const { rows: tables } = await driver.read({ sql: "SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'grants'", params: [] });
  const rows = !tables.length ? [] : (await driver.read({ sql: `SELECT tenant, principal, site, action FROM grants
    WHERE action IN (${words(weighty)}) OR action NOT IN (${words([...Object.values(actions), ...reservedActions])})
    ORDER BY tenant, principal, site, action`, params: [] })).rows;
  return { reserved, more: rows.filter(row => weighty.includes(row.action)),
    unknown: rows.filter(row => !weighty.includes(row.action) && checks.word(row.action)) };
}

const shown = value => checks.id(value) ? value.replace(HIDDEN, '?') : '(an id of another form)';
export const grantLine = ({ tenant, principal, site, action }) => `  ${shown(principal)} ${action} on ` +
  (site === null ? `the tenant ${shown(tenant)}` : `${shown(tenant)}/${shown(site)}`);
// The flags that name one grant, or null if an id cannot be put in a command as it is printed.
export function grantFlags({ tenant, principal, site, action }) {
  if (![tenant, principal, ...(site === null ? [] : [site])].every(value => checks.id(value) && value.search(HIDDEN) < 0)) return null;
  return `--tenant ${quoted(tenant)} ${site === null ? '--tenant-only' : `--site ${quoted(site)}`} --principal ${quoted(principal)} --action ${action}`;
}

// How long D1 keeps a bookmark: https://developers.cloudflare.com/d1/reference/time-travel/
export const BOOKMARK_LIFE = 'a limited time (its documents say 30 days on Workers Paid and 7 days on Workers Free; this package did not measure it)';
// The plan of the account is not known here, so "restore" uses the shorter time.
export const BOOKMARK_DAYS = 7;

// byHand: migrate.mjs, which has no record.
function notice({ from, folder, lists, provider, byHand }) {
  const { reserved, more, unknown } = lists;
  const lines = [
    `The store will move from version ${from} to version ${SCHEMA_VERSION}. This cannot be undone by an older package, and an older package cannot use the store after it.`,
    `A private copy is made first in ${folder}. It holds token digests and passkeys. Writes after the move are not in it.`,
    `Delete the copy ${byHand ? 'by hand' : 'with "manage copies --delete"'} when the new version works and you do not need the way back.`,
    'A way back also brings back tokens and grants that you removed after the copy, and the policies, approvals and queued work of that time. ' +
      'A token that comes back can read at once, also with writes off. A site that was added after the copy stays in Cloudflare with no row in the store.',
    `D1 only: Cloudflare keeps the bookmark of this moment for ${BOOKMARK_LIFE}. "restore" takes a bookmark for ${BOOKMARK_DAYS} days, and the copy file at any time.`,
    'A hosted service answers 503 until the new code runs. A local service must be stopped first.',
    `If this command stops, run ${byHand ? 'it' : '"upgrade"'} again. Do not install the older package.`,
    'Finish or cancel a store move with the older package first.',
    `These grants get more meaning in later packages. Check them:${more.length ? '' : ' none'}`, ...more.map(grantLine)];
  if (reserved.text !== '[]') {
    lines.push('These grants stop the move, because this package reserves their words:', ...reserved.words.map(grantLine),
      `words of another form: ${reserved.other}`,
      'To delete all of them in the move, add --drop-reserved-grants. The private copy keeps them.');
  }
  if (unknown.length) {
    lines.push('These grants have a word that no package knows. They do not stop this move, but a store move refuses them. After the upgrade, remove each one:');
    for (const row of unknown) {
      const flags = provider && grantFlags(row);
      lines.push(grantLine(row), ...flags ? [`    pagefeather manage grant remove --provider ${provider} ${flags}`] : []);
    }
  }
  return lines;
}

const again = byHand => `Run ${byHand ? 'the command' : '"upgrade"'} again: it makes a new copy.`;
const stops = byHand => ({
  already_moved: `The store has version ${SCHEMA_VERSION} now. Another command moved it, or the reply of this one was lost. Run ${byHand ? 'the command' : '"upgrade"'} again.`,
  late_write: `A write came after the copy. The store was not changed. ${again(byHand)}`,
  store_altered: 'The tables, indexes or triggers are not those that this version of the store has. The store was not changed by this command.',
});

// Why a move was refused: one of a closed list, from a new read. A read that fails proves nothing.
async function causeOf(driver, { from, head, rules, code }) {
  if (['late_write', 'reserved_grants'].includes(code)) return { code: 'late_write' };
  try {
    const version = await versionOf(driver), digest = await schemaDigest(driver);
    if (version === SCHEMA_VERSION && digest === SCHEMA_DIGEST) return { code: 'already_moved' };
    if (version !== from || digest !== rules || (OLD_DIGESTS[from] ?? rules) !== digest) return { code: 'store_altered' };
    if (from > 1 && await storeHead(driver) !== head) return { code: 'late_write' };
    return { code: 'unknown', same: true };
  } catch { return { code: 'unknown' }; }
}

// The grants that a move deletes are in the record before it, and stay there when the copy is deleted (R6).
function drops(owner, { words, other }, entry) {
  if (!owner) return { done() {}, undo() {} };
  const { record, save } = owner, item = { at: new Date().toISOString(), copy: copyName(entry), state: 'sent', grants: words, other };
  record.droppedGrants = [...record.droppedGrants ?? [], item];
  save();
  return {
    done() { item.state = 'done'; save(); },
    undo() { record.droppedGrants = record.droppedGrants.filter(one => one !== item); save(); },
  };
}

// owner: { record, save } of an install, or null for migrate.mjs.
// stopped(from): refuses if the service can still write. copy(from): makes the checked copy.
// beforeMove(entry): the last step before the move. settled(): waits until a lost write can be seen.
export async function upgradeStore(driver, { owner = null, provider, options, folder, stopped, copy,
  beforeMove = () => {}, settled = () => {}, out }) {
  const from = await versionOf(driver), byHand = !owner;
  if (![1, 2, 3].includes(from)) {
    const result = await migrateStore(driver, schemaText());
    // A move of an earlier run whose reply was lost: the deleted grants went with it.
    const sent = (owner?.record.droppedGrants ?? []).filter(item => item.state === 'sent');
    for (const item of sent) item.state = 'done';
    if (sent.length) owner.save();
    return result;
  }
  const writer = from === 1 ? null : writerIn(await storeHead(driver));
  if (owner && from !== 1 && !isWriter(writer, owner.record)) {
    refuse(`The store belongs to another install, or it has another generation than the record. ${NOTHING}`);
  }
  const lists = await grantLists(driver);
  for (const line of notice({ from, folder, lists, provider, byHand })) out(line);
  if (options.confirmStoreVersion === undefined) {
    refuse(`${NOTHING} To move the store, run the command again with --confirm-store-version ${SCHEMA_VERSION}.`);
  }
  if (options.confirmStoreVersion !== String(SCHEMA_VERSION)) {
    refuse(`--confirm-store-version must be ${SCHEMA_VERSION}, the version that this package uses. ${NOTHING}`);
  }
  const dropping = lists.reserved.text !== '[]';
  if (dropping && !options.dropReservedGrants) {
    refuse(`The store has grants of words that this package reserves. Add --drop-reserved-grants to delete them. ${NOTHING}`);
  }
  await stopped(from);
  const rules = await schemaDigest(driver);
  const { entry, unchanged } = await copy(from);
  await beforeMove(entry);
  const dropped = dropping ? drops(owner, lists.reserved, entry) : null;
  try {
    const moved = await migrateStore(driver, schemaText(), { backup: { from, sha256: entry.sha256, head: entry.head, unchanged,
      ...(dropping ? { reserved: lists.reserved.text } : {}) } });
    if (moved.from !== from) throw new Error('another command moved the store');
  } catch (error) {
    const { code, same } = await causeOf(driver, { from, head: entry.head, rules, code: error.code });
    if (code === 'late_write') dropped?.undo();
    if (code !== 'unknown') refuse(`${code}: ${stops(byHand)[code]}`);
    // The database refused the batch, and a new read shows the old store.
    if (same && error.kind === 'unavailable') {
      dropped?.undo();
      throw Object.assign(new Error('unknown: The store was not changed. A site can have more than one running or unknown operation, or the ' +
        'store did not take the request. See docs/engineering/management-state.md.', { cause: error }), { exitCode: 2 });
    }
    throw Object.assign(new Error(`unknown: It is not known if the store moved. Run ${byHand ? 'the command' : '"upgrade"'} again: it reads the version first.`,
      { cause: error }), { exitCode: 3 });
  }
  await settled();
  let good = false;
  try {
    good = await versionOf(driver) === SCHEMA_VERSION && await schemaDigest(driver) === SCHEMA_DIGEST &&
      (from === 1 || JSON.stringify(writerIn(await storeHead(driver))) === JSON.stringify(writer));
  } catch { /* not proven */ }
  if (!good) {
    throw Object.assign(new Error(`The move was sent, and a new read of the store does not show it. Run ${byHand ? 'the command' : '"upgrade"'} again.`), { exitCode: 3 });
  }
  dropped?.done();
  if (dropping) {
    for (const row of lists.reserved.words) out(`deleted grant:${grantLine(row).slice(1)}`);
    if (lists.reserved.other) out(`deleted grants with a word of another form: ${lists.reserved.other}`);
  }
  // Version 1 has no writer, and the service takes no store without one.
  if (owner && from === 1) {
    const { storeId, generation } = owner.record, writers = n => managementStore(driver, { storeId, generation: n }).writers;
    await writers(1).initialize({ claimId: newClaimId(), actor: 'upgrade' });
    // After a restore the record has a later generation than 1.
    for (let n = 1; n < generation; n++) await writers(n).advance({ claimId: newClaimId(), actor: 'upgrade', phase: 'active' });
  }
  return { from, to: SCHEMA_VERSION };
}
