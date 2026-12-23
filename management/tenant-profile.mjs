// One provider profile for each tenant: account, token name and state folder (#3232).
// A tenant that shares one of the three with another tenant gets no preflight.
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';

const fields = ['tenant', 'accountId', 'tokenEnv', 'stateDir'];
const wellFormed = profile => profile && Object.keys(profile).every(key => fields.includes(key)) &&
  fields.every(key => typeof profile[key] === 'string') && /^[a-z0-9][a-z0-9-]*$/.test(profile.tenant) &&
  /^[a-f0-9]{32}$/i.test(profile.accountId) && /^[A-Z][A-Z0-9_]*$/.test(profile.tokenEnv) && isAbsolute(profile.stateDir);

// One text for one folder. The real path of the part that exists, without the case:
// a file system without case gives one folder two spellings.
async function folder(path) {
  let head = path, tail = [];
  for (;;) {
    try { return join(await realpath(head), ...tail).normalize('NFC').toLowerCase(); }
    catch {
      if (dirname(head) === head) return path.normalize('NFC').toLowerCase();
      tail = [basename(head), ...tail];
      head = dirname(head);
    }
  }
}
const within = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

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
      mine.dir !== null && their.dir !== null && (within(mine.dir, their.dir) || within(their.dir, mine.dir)))));
  const offered = new Map();
  for (const profile of profiles) {
    const agrees = () => sites.filter(site => site.tenant === profile.tenant).every(site =>
      site.accountId.toLowerCase() === profile.accountId.toLowerCase() && site.tokenEnv === profile.tokenEnv &&
      site.stateDir === profile.stateDir);
    if (!wellFormed(profile) || profiles.filter(other => other?.tenant === profile.tenant).length !== 1) refused('preflight_profile_invalid');
    else if (shares(profile.tenant)) refused('preflight_profile_shared');
    else if (!agrees()) refused('preflight_site_disagrees');
    else if (!await privateFolder(profile.stateDir)) refused('preflight_state_folder_refused');
    else offered.set(profile.tenant, { ...profile });
  }
  return offered;
}
