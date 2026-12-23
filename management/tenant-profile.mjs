// One provider profile for each tenant: account, token name and state folder (#3232).
// A tenant that shares one of the three with another tenant gets no preflight.
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';

const fields = ['tenant', 'accountId', 'tokenEnv', 'stateDir'];
const wellFormed = profile => profile && Object.keys(profile).every(key => fields.includes(key)) &&
  fields.every(key => typeof profile[key] === 'string') && /^[a-z0-9][a-z0-9-]*$/.test(profile.tenant) &&
  /^[a-f0-9]{32}$/i.test(profile.accountId) && /^[A-Z][A-Z0-9_]*$/.test(profile.tokenEnv) && STATE_DIR.test(profile.stateDir);

// A state folder with a control character is refused when the service starts.
export const STATE_DIR = /^\/[^\x00-\x1f\x7f]*$/;
// A folder whose real path is not known can be any folder.
const UNKNOWN = Symbol('unknown folder');
const text = path => path.normalize('NFC').toLowerCase();

// Only a plain "not found" may go to the parent path. A permission, a link loop, a part
// that is not a folder and a link to a target that is not there are all not that.
async function absent(path) {
  try { await lstat(path); return false; } catch (error) { return error?.code === 'ENOENT'; }
}

// One text for one folder. The real path of the part that exists, without the case:
// a file system without case gives one folder two spellings.
async function folder(path) {
  let head = path, tail = [];
  for (;;) {
    try { return text(join(await realpath(head), ...tail)); }
    catch {
      if (!await absent(head) || dirname(head) === head) return UNKNOWN;
      tail = [basename(head), ...tail];
      head = dirname(head);
    }
  }
}
// The real path with its case, for "is this the same folder as at the start" (#4260). There a
// doubt must refuse, so two folders that cannot be read are not equal.
export const exactFolder = path => realpath(path).catch(() => Symbol('unread folder'));
const within = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

// True when one folder is the other or is inside it. A folder that is not known is
// compared by its text: the profile check refuses it on its own.
export async function overlaps(path, other) {
  const [one, two] = await Promise.all([path, other].map(async item => {
    const real = await folder(item);
    return real === UNKNOWN ? text(item) : real;
  }));
  return within(one, two) || within(two, one);
}

// The state folder itself: a real folder, closed to group and other users.
async function privateFolder(path) {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o077) === 0;
  } catch { return false; }
}

// Return the profiles that may run a preflight, by tenant. `sites` is the checked
// site configuration of the service; an entry there counts as use by that tenant.
export async function tenantProfiles(profiles, sites, refused) {
  const uses = new Map();
  const use = async (tenant, { accountId, tokenEnv, stateDir }) => {
    const held = uses.get(tenant) ?? [];
    uses.set(tenant, held);
    held.push({ accountId: String(accountId).toLowerCase(), tokenEnv: String(tokenEnv),
      dir: typeof stateDir === 'string' && isAbsolute(stateDir) ? await folder(stateDir) : null });
  };
  for (const profile of profiles) if (typeof profile?.tenant === 'string') await use(profile.tenant, profile);
  for (const site of sites) await use(site.tenant, site);
  const shares = tenant => [...uses].some(([other, theirs]) => other !== tenant && uses.get(tenant).some(mine =>
    theirs.some(their => mine.accountId === their.accountId || mine.tokenEnv === their.tokenEnv ||
      typeof mine.dir === 'string' && typeof their.dir === 'string' && (within(mine.dir, their.dir) || within(their.dir, mine.dir)))));
  const offered = new Map();
  // An unknown folder of one tenant can be the folder of each other tenant.
  const unknown = [...uses.values()].flat().some(use => use.dir === UNKNOWN);
  for (const profile of profiles) {
    const agrees = () => sites.filter(site => site.tenant === profile.tenant).every(site =>
      site.accountId.toLowerCase() === profile.accountId.toLowerCase() && site.tokenEnv === profile.tokenEnv &&
      site.stateDir === profile.stateDir);
    if (!wellFormed(profile) || profiles.filter(other => other?.tenant === profile.tenant).length !== 1) refused('preflight_profile_invalid');
    else if (unknown) refused('preflight_state_folder_unknown');
    else if (shares(profile.tenant)) refused('preflight_profile_shared');
    else if (!agrees()) refused('preflight_site_disagrees');
    else if (!await privateFolder(profile.stateDir)) refused('preflight_state_folder_refused');
    else offered.set(profile.tenant, { ...profile, real: await exactFolder(profile.stateDir) });
  }
  return offered;
}

// The write profile of a tenant (#4328). It is apart from the preflight profile: it has
// its own token name and token value, and the write root for the private folders.
const writeFields = ['tenant', 'accountId', 'tokenEnv', 'stateDir', 'writeRoot'];

// A real folder of the service user, closed to others, with no link in any part of its path.
export async function privateRoot(path) {
  if (typeof path !== 'string' || !STATE_DIR.test(path) || !await privateFolder(path)) return false;
  try { return (await lstat(path)).uid === process.getuid() && await realpath(path) === path; }
  catch { return false; }
}

// `offered` is the result of tenantProfiles for the preflight profiles. `values` gives the
// value of each token name. No value leaves this function, and none is written to a log.
export async function writeProfiles(profiles, { offered, preflight, sites, values, apart, refused }) {
  const list = Array.isArray(profiles) ? profiles : [];
  const read = [...preflight, ...sites];
  const readNames = new Set(read.map(entry => entry?.tokenEnv));
  const readValues = new Set([...readNames].map(name => values[name]).filter(Boolean));
  const stateDirs = [...read, ...list].map(entry => entry?.stateDir);
  const kept = [...stateDirs, ...apart].filter(path => typeof path === 'string' && isAbsolute(path));
  const result = new Map();
  for (const profile of list) {
    const wellFormedWrite = profile && Object.keys(profile).length === writeFields.length &&
      writeFields.every(key => typeof profile[key] === 'string') &&
      list.filter(other => other?.tenant === profile.tenant).length === 1;
    if (!wellFormedWrite || !/^[A-Z][A-Z0-9_]*$/.test(profile.tokenEnv)) {
      refused('add_profile_invalid');
      continue;
    }
    const base = offered.get(profile.tenant);
    if (!base) { refused('add_preflight_profile_missing'); continue; }
    if (base.accountId.toLowerCase() !== profile.accountId.toLowerCase() || base.stateDir !== profile.stateDir) {
      refused('add_profile_disagrees');
      continue;
    }
    const value = values[profile.tokenEnv];
    const others = list.filter(other => other !== profile);
    if (readNames.has(profile.tokenEnv) || others.some(other => other?.tokenEnv === profile.tokenEnv)) {
      refused('add_token_shared');
      continue;
    }
    if (typeof value !== 'string' || !value) { refused('add_token_missing'); continue; }
    if (readValues.has(value) || others.some(other => values[other?.tokenEnv] === value)) {
      refused('add_token_shared');
      continue;
    }
    if (!await privateRoot(profile.writeRoot)) { refused('add_write_root_refused'); continue; }
    let inside = false;
    for (const path of kept) inside ||= await overlaps(profile.writeRoot, path);
    if (inside) { refused('add_write_root_refused'); continue; }
    let shared = false;
    for (const other of others) {
      if (typeof other?.writeRoot === 'string') shared ||= await overlaps(profile.writeRoot, other.writeRoot);
    }
    if (shared) { refused('add_write_root_shared'); continue; }
    result.set(profile.tenant, Object.freeze({ ...profile, real: base.real }));
  }
  return result;
}
