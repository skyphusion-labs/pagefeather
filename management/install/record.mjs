// The install record (#3866). It is the only inventory of what an install made (B1, B4).
// It holds names and ids. It holds no token, key or password (N10). The record also holds keyMark. On Bunny
// this is 16 hex characters of a digest of the API key (bunny.mjs). On Cloudflare it is the account id as
// given, not a digest (cloudflare.mjs).
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { quoted } from './audit-lines.mjs';

export const refuse = message => { throw Object.assign(new Error(message), { exitCode: 2 }); };

const letters = 'abcdefghijklmnopqrstuvwxyz234567';
export const installName = () => 'pf-mgmt-' + Array.from(randomBytes(8), byte => letters[byte % 32]).join('');

export const newRecord = ({ provider, account, origin = null }) => ({
  record: 1, provider, account, name: installName(), origin, storeId: randomUUID(), generation: 1,
  steps: {}, store: {}, hostAccepted: null, release: null,
});

// Open once, then check and read that same file: a link or a swapped file is not followed.
export function loadRecord(path) {
  const bad = () => refuse(`The record ${path} must be a regular file of this user with mode 600. Nothing was run.`);
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    bad();
  }
  let text;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())) bad();
    text = readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
  let record;
  try { record = JSON.parse(text); } catch { refuse(`The record ${path} is damaged. Nothing was run.`); }
  // The name is the base of each resource name, so it must have the form that install makes.
  if (record?.record !== 1 || !record.steps || typeof record.name !== 'string' || !/^pf-mgmt-[a-z2-7]{8}$/.test(record.name)) {
    refuse(`The record ${path} has an unknown format. Nothing was run.`);
  }
  // The owner's switch is true, false or absent. Another value is not read as a choice.
  if (record.writes !== undefined && typeof record.writes !== 'boolean') {
    refuse(`The record ${path} has a "writes" value that is not true or false. Nothing was run.`);
  }
  if (!goodNames(record) || !goodFence(record.fence)) refuse(`The record ${path} has an unknown format. Nothing was run.`);
  return record;
}

// The service parts that the owner gave up (#4749): { kind, name, at }, and noFence when the store got no later writer
// generation. A name of this list is looked up at the provider and printed, and the record can be changed by hand, so
// only a name that install makes is taken.
export const GIVEN_UP_LIMIT = 20;
export const NO_FENCE = {
  store_gone: 'the store is proven gone, so a service that lands late has no store',
  version_1: 'a store of version 1 has no writer generation',
  no_writer: 'the store has no writer, so it takes no request',
};
const GIVEN_UP = { cloudflare: ['script', 'domain'], bunny: ['script', 'pullzone'] };
const isHost = name => {
  try { return name.length <= 253 && /^[a-z0-9.-]+$/.test(name) && new URL(`https://${name}`).hostname === name; } catch { return false; }
};
const isDate = at => typeof at === 'string' && !Number.isNaN(Date.parse(at)) && new Date(at).toISOString() === at;
function goodNames(record) {
  const { abandoned: list, steps, provider } = record, kinds = Object.hasOwn(GIVEN_UP, provider) ? GIVEN_UP[provider] : [];
  const isName = (kind, name) => kinds.includes(kind) && typeof name === 'string' && (kind === 'domain' ? isHost(name) : name === record.name);
  for (const [key, step] of Object.entries(steps)) {
    if (step?.state === 'abandoned' && kindOf(key) !== 'database' && !isName(key, step.name)) return false;
  }
  if (list === undefined) return true;
  return Array.isArray(list) && list.length > 0 && list.length <= GIVEN_UP_LIMIT &&
    list.every(item => item && ['at,kind,name', 'at,kind,name,noFence'].includes(Object.keys(item).sort().join()) &&
      (!Object.hasOwn(item, 'noFence') || typeof item.noFence === 'string' && Object.hasOwn(NO_FENCE, item.noFence)) && isName(item.kind, item.name) && isDate(item.at)) &&
    new Set(list.map(({ kind, name }) => `${kind} ${name}`)).size === list.length;
}
// The change of the writer generation that a step waits for: saved before it is sent. A store of version 4 has a claim.
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const goodFence = fence => fence === undefined || Boolean(fence) && Number.isSafeInteger(fence.from) && fence.from > 0 &&
  fence.to === fence.from + 1 && UUID.test(fence.storeId) && (fence.claimId === undefined || UUID.test(fence.claimId));

// A command that gives up a step raises the generation of the store, and it can stop before the record has that
// generation. An open move or restore sets the generation itself, and a change of another store or turn is of no use.
export const OPEN_FENCE = 'A command that changes the writer generation of the store stopped. Run "install".';
export const openFence = ({ fence, move, restore, storeId, generation }) =>
  Boolean(fence) && !move && !restore && fence.storeId === storeId && fence.from === generation;

// All of them: the list, and the steps in the form of an older package.
export const oldGivenUp = ({ steps }) => Object.keys(steps).filter(key => kindOf(key) !== 'database' && steps[key].state === 'abandoned');
export const givenUp = record => [...record.abandoned ?? [], ...oldGivenUp(record)
  .map(kind => ({ kind, name: record.steps[kind].name, at: record.steps[kind].abandonedByOperator }))];

// Write a new file, flush it, and rename it over the old one. Flush the directory too.
export function saveRecord(path, record) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const next = `${path}.${process.pid}.tmp`;
  const fd = openSync(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeFileSync(fd, JSON.stringify(record, null, 2) + '\n');
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(next, path);
  const directory = openSync(dirname(path), constants.O_RDONLY);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

// One command at a time changes a record.
export async function locked(path, body) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + '.lock';
  try { closeSync(openSync(lock, 'wx', 0o600)); }
  catch { refuse(`Another command uses this record. If none runs, delete ${lock}. Nothing was run.`); }
  // The process of the command and the name of its machine are in the lock, so that a lock of a process
  // that is gone can be told.
  try {
    writeFileSync(lock, `${process.pid} ${hostname()}`);
    return await body();
  } finally { unlinkSync(lock); }
}

// True only for a lock that names a process of this machine that is gone. A process id says nothing about
// another machine, so a lock with another host name, or with none, is not dead.
function deadLock(lock) {
  let text;
  try { text = readFileSync(lock, 'utf8'); } catch { return false; }
  const [, id, host] = /^([0-9]+) (.+)$/.exec(text) ?? [];
  const pid = Number(id);
  if (host !== hostname() || !Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code !== 'ESRCH') return false; }
  return true;
}

export const defaultRecord = provider => join(homedir(), '.pagefeather', `manage-${provider}.json`);
// A complete command for this install, as a person can paste it. words: the verb and its own flags.
// The account of a Cloudflare install is not printed, so the shell of that person gives it.
export const commandLine = ({ provider }, path, words) => `pagefeather manage ${words} --provider ${provider}` +
  (path === defaultRecord(provider) ? '' : ` --record ${quoted(resolve(path))}`) +
  (provider === 'cloudflare' ? ' --account "$CLOUDFLARE_ACCOUNT_ID"' : '');

export const OLD_MOVE = 'This move was started by an older package. Finish or cancel it with that package. Nothing was changed.';

export const deleteAll = (record, path) => commandLine(record, path, 'remove --delete-store');

export const gone = path => { try { lstatSync(path); return false; } catch (error) { return error.code === 'ENOENT'; } };

// The private copies are in the folder "copies" beside the record, by their names. The folder of the record can move
// or be named through a link, so its path is read each time. The folder "copies" itself must not be a link.
export function copiesFolder(recordPath) {
  const folder = dirname(resolve(recordPath));
  try { return join(realpathSync(folder), 'copies'); } catch { return join(folder, 'copies'); }
}
export const copyName = entry => basename(entry.path);
export const copyPath = (recordPath, entry) => join(copiesFolder(recordPath), copyName(entry));

// Only the same command goes on with a restore that stopped. No other command changes the store until then.
// When a part of the service is gone, only the file of the copy is put back: it closes the store first.
// A delete that stopped, or a person, can leave an open restore with no copy.
export function noCopyLeft(record, path) {
  const entry = record.copies?.find(copy => copyName(copy) === record.restore.copy);
  if (entry && !gone(copyPath(path, entry))) return null;
  return `A restore is not finished, and its copy is ${entry ? `not there: ${copyPath(path, entry)} If you have that file, put it back. If not` : 'deleted. To end the delete of the store'}, run: ${deleteAll(record, path)}`;
}
// Cloudflare: each host name but the one of workers.dev is a custom domain.
export const needsDomain = origin => !new URL(origin).hostname.endsWith('.workers.dev');
// The step of a custom domain of an earlier origin says nothing about the service of now.
const partGone = ({ steps, origin }) => ['script', 'pullzone', ...origin && needsDomain(origin) ? ['domain'] : []]
  .some(kind => ['deleted', 'sent'].includes(steps?.[kind]?.state));
export const restoreLine = (record, path) => noCopyLeft(record, path) ?? `A restore is not finished. Run this command again: ${commandLine(record, path,
  `restore --copy ${record.restore.copy} --from ${partGone(record) || record.steps && givenUp(record).some(({ kind }) => kind !== 'domain' && record.steps[kind]?.state !== 'created') ? 'file' : record.restore.from} --confirm-lost-writes ${record.restore.count}`)}`;
export function noOpenRestore(record, path) {
  // This package starts no move while a restore is open, so an older package started that one.
  if (record?.restore && record.move) refuse(OLD_MOVE);
  if (record?.restore) refuse(`Nothing was changed. ${restoreLine(record, path)}`);
}
export const OLD_SCHEMA = 'The store has an older schema. Run "upgrade".';
// A set up store with no version marker. It is never set up again: that would be a store with no writer row.
export const EMPTY_STORE = 'The store has no version marker: it is empty, or it is not a management store. It is not set up again. ' +
  '"copies" lists the private copies, and "restore" puts one back.';
export const OLD_STORE = `${OLD_SCHEMA} Nothing was changed.`;
// The older store that a "remove" kept: "upgrade" needs a service, and only the older package makes one for it. The
// last deploy names that package, but not after a restore: then a package of the newer schema can have made it.
// changed: this command changed the store or the record before it stopped.
export const oldKept = ({ release, restored }, own, changed) => 'The store has an older schema, and its service is not complete. Run "install" with the older package' +
  `${release && !restored && release.version !== own ? ` (version ${release.version})` : ''}, and then "upgrade" with this package.${changed ? '' : ' The store was not changed.'}`;
export const PART_LEFT = 'Only a part of the service is left. Run "remove" first. Nothing was changed.';
// The schema of an older package, and no writer row: "upgrade" and "install" of this package cannot end it.
export const HALF_STORE = 'An older package did not finish this install. Finish "install" with that package, ' +
  'or run "remove --delete-store" and then "install". Nothing was changed.';

// A command that was ended at once leaves its lock. Remove it only when its process is gone: a lock of a live
// process, and a lock that names no process, stay. Another run can do the same at the same time, so the lock
// is taken under a name of its own and read again. One case stays open: a third command takes the lock while
// the lock of a live command is under that name. Then both of those commands run.
export function removeDeadLock(path) {
  const lock = path + '.lock', mine = `${lock}.${process.pid}`;
  if (!deadLock(lock)) return false;
  try { renameSync(lock, mine); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
  if (deadLock(mine)) {
    unlinkSync(mine);
    return true;
  }
  // Not the lock that was read before. Put it back. A link does not replace a newer lock.
  try { linkSync(mine, lock); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  unlinkSync(mine);
  return false;
}

// A store token is about to be made, so an earlier revoke no longer covers every token. The mark goes
// first, and "remove" then sends the revoke again. Each path to a token calls this (access.issuing).
export function reopen(path, record) {
  if (!record.store.revoked) return;
  delete record.store.revoked;
  saveRecord(path, record);
}

// The kind of a recorded step. A store move records a further database under "databaseN" (#3943).
export const kindOf = key => /^database[0-9]*$/.test(key) ? 'database' : key;
// The name of a further database: short, and made from the install name.
export const movedName = (record, number) => `pfm${number}-${record.name.slice('pf-mgmt-'.length)}`;
export const isMovedName = (record, name) =>
  new RegExp(`^pfm[0-9]{1,3}-${record.name.slice('pf-mgmt-'.length)}$`).test(name);

// A step that was sent and has no id is unknown: the provider may or may not hold it.
export const unknownSteps = record => Object.entries(record.steps)
  .filter(([, step]) => step.state === 'sent').map(([kind, step]) => ({ kind, name: step.name }));

// The default host name of an earlier Bunny pull zone of this install. It went with that zone.
export function lostOrigin({ name, origin, steps }) {
  const zone = origin && new RegExp(`^https://(${name}-[a-z0-9]{1,16})\\.b-cdn\\.net$`).exec(origin)?.[1], pullzone = steps?.pullzone;
  return Boolean(zone) && !(pullzone?.state === 'created' && pullzone.name === zone);
}

// The CLI calls this before it prints a first registration link (N18).
export function requireAcceptedHost(record) {
  if (!record?.origin || lostOrigin(record)) refuse('The service has no host name now. Run "install" first.');
  if (record.hostAccepted !== new URL(record.origin).hostname) {
    refuse('Accept the host name first: run "pagefeather manage install" with --accept-host-name <host>.');
  }
}

// The write switch of the owner, as install and status print it.
export const switchText = record => `write switch: ${record.writes === true ? 'on' : 'off'}`;

// Both sides, when the service and the record do not agree. live: what the service holds.
export const switchDiffers = (live, record) =>
  `the service has the write switch ${live ? 'ON' : 'off'}, the record says ${record.writes === true ? 'on' : 'off'}`;
