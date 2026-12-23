// The local site record, the per-site lock and the stable error kinds of the CLI machine contract
// (pagefeather#3157; design docs/engineering/cli-unification.md 3.3, pagefeather#3203 points 5 and 6).
//
// A record holds REFERENCES to credentials (env:NAME, file:/abs/path, profile:name), never a value (#2890). The state dir is
// mode 700 and every file in it is mode 600. A record is a cache for Cloudflare (the account is the source of truth) and the
// pointer to the run dir for the run-dir edges.
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';
import { SITE_NAME_RE } from './shared.mjs';

export const KINDS = ['usage', 'refused', 'locked', 'unsupported', 'auth', 'provider', 'partial'];
// Exit codes: 0 done, 1 failed (provider), 2 refused before any change, 3 partly done.
export const KIND_EXIT = { usage: 2, refused: 2, locked: 2, unsupported: 2, auth: 2, provider: 1, partial: 3 };
export const kindOfExit = (code) => (code === 3 ? 'partial' : code === 2 ? 'refused' : 'provider');

export class SiteError extends Error {
  constructor(kind, message) {
    super(message);
    if (!KINDS.includes(kind)) throw new TypeError(`unknown error kind ${kind}`);
    this.kind = kind;
    this.exitCode = KIND_EXIT[kind];
  }
}
export const fail = (kind, message) => { throw new SiteError(kind, message); };

export const isSiteName = (name) => typeof name === 'string' && SITE_NAME_RE.test(name);
export const checkSiteName = (name) => {
  if (!isSiteName(name)) {
    fail('usage', `${JSON.stringify(String(name).slice(0, 40))} is not a valid <site> (lower case letters, digits and hyphens, 1 to 30, no hyphen at either end). Nothing was run.`);
  }
};

export const CREDENTIAL_REF = /^(env:[A-Za-z_][A-Za-z0-9_]*|file:\/[^\0]+|profile:[A-Za-z0-9][A-Za-z0-9_-]{0,62})$/;

export const EDGES = ['cloudflare', 'cloudflare-wfp', 'bunny', 'azion', 'fastedge', 'wasmer'];
export const RUN_DIR_EDGES = ['bunny', 'azion', 'fastedge', 'wasmer'];

export const DEFAULT_STATE = '.pagefeather';
export const stateDirOf = (state) => resolve(state ?? DEFAULT_STATE);
const sitesDir = (dir) => join(dir, 'sites');
export const recordPath = (dir, site) => join(sitesDir(dir), `${site}.json`);
const lockPath = (dir, site) => join(sitesDir(dir), `${site}.lock`);

const mkdir700 = (path) => {
  const made = [];
  let p = path;
  while (!existsSync(p)) { made.unshift(p); p = resolve(p, '..'); }
  for (const d of made) mkdirSync(d, { mode: 0o700 });
  return made;
};

// The state dir and its sites dir are used only when they are real directories we own that nobody else can write to.
const refuseStateDir = (message) => { throw Object.assign(new SiteError('refused', message), { reason: 'state-dir' }); };
function secureDir(path) {
  let st;
  try { st = lstatSync(path); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (st.isSymbolicLink() || !st.isDirectory()) refuseStateDir(`The state directory ${path} is a symbolic link or not a directory. Nothing was run.`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) refuseStateDir(`The state directory ${path} belongs to another user. Nothing was run.`);
  if ((st.mode & 0o022) !== 0) refuseStateDir(`The state directory ${path} is writable by its group or by everyone (run chmod 700). Nothing was run.`);
}
const secureState = (dir) => { secureDir(dir); secureDir(sitesDir(dir)); };

export function readRecord(dir, site) {
  secureState(dir);
  let text;
  try { text = readFileSync(recordPath(dir, site), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  let rec;
  try { rec = JSON.parse(text); } catch { fail('refused', `The site record ${recordPath(dir, site)} is not valid JSON. Fix or remove it. Nothing was run.`); }
  if (rec?.schema !== 1 || rec.site !== site || !EDGES.includes(rec.edge)) {
    fail('refused', `The site record ${recordPath(dir, site)} is not a version 1 record for ${site} on a known edge. Fix or remove it. Nothing was run.`);
  }
  if ((RUN_DIR_EDGES.includes(rec.edge) || rec.runDir !== undefined) && (typeof rec.runDir !== 'string' || !isAbsolute(rec.runDir))) {
    fail('refused', `The site record ${recordPath(dir, site)} has no absolute runDir. Fix or remove it. Nothing was run.`);
  }
  return rec;
}

export function listRecords(dir) {
  secureState(dir);
  let names;
  try { names = readdirSync(sitesDir(dir)); } catch { return []; }
  return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter(isSiteName).sort()
    .map((s) => { try { return readRecord(dir, s); } catch { return null; } }).filter(Boolean);
}

// A record never carries a value: every credential entry must be a reference of the three kinds.
export function writeRecord(dir, rec) {
  for (const [name, ref] of Object.entries(rec.credentials ?? {})) {
    if (!CREDENTIAL_REF.test(ref)) throw new TypeError(`credential ${name} is not a reference (env:, file: or profile:)`);
  }
  mkdir700(sitesDir(dir));
  secureState(dir);
  const path = recordPath(dir, rec.site);
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600); // never a file or link that is already there
  try { writeSync(fd, `${JSON.stringify(rec, null, 2)}\n`); } finally { closeSync(fd); }
  renameSync(tmp, path);
  return path;
}

export function removeRecord(dir, site) {
  try { unlinkSync(recordPath(dir, site)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const d of [sitesDir(dir), dir]) { try { rmdirSync(d); } catch { break; } }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// A pid names a process only together with its start time: after a reboot or a wrap a different process can hold the same pid
// (pagefeather#3250 N1). Every start time, ours and a holder's, is read the same way, from ps, in UTC: ps prints the start in the
// zone of ITS environment and Date.parse would read it in the zone of this one, so two commands with different TZ would disagree
// (and a derived start would drift, since process.uptime() does not count sleep on macOS). NaN when it cannot be read.
const SAME_START_MS = 3000;
export const startOf = (pid) => {
  try {
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' }, timeout: 3000 });
    return r.status === 0 && r.stdout.trim() ? Date.parse(`${r.stdout.trim().replace(/\s+/g, ' ')} UTC`) : NaN;
  } catch { return NaN; }
};
export const ownStart = () => { const t = startOf(process.pid); return Number.isNaN(t) ? '' : new Date(t).toISOString(); };

// A lock file holds three lines: the pid, the start time of that process and a token that is the owner's alone. A file that
// cannot be read or has no pid is HELD, never stolen. The older one-line form (a pid only) still counts, with no start time.
const readLock = (path) => {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return null; }
  const [a, start = '', token = ''] = text.split('\n');
  const pid = Number.parseInt(a, 10);
  return { pid: Number.isInteger(pid) && pid > 0 ? pid : NaN, start, token };
};
// Stale: the process is gone, or a process with that pid started at another time than the one that took the lock.
const isStale = (l, start = startOf) => {
  if (!Number.isInteger(l.pid)) return false;
  if (!alive(l.pid)) return true;
  const recorded = Date.parse(l.start);
  const now = Number.isNaN(recorded) ? NaN : start(l.pid);
  return !Number.isNaN(now) && Math.abs(now - recorded) > SAME_START_MS; // unknown start counts as held
};
// A per-site lock. The lock is written to a private file and linked into place, so it is never seen empty.
// Refuse filesystems without hard links rather than publish a potentially empty lock. A stale lock is stolen by ONE command at a time:
// the stealer holds a guard file, reads the lock again, and removes it only if it is still the stale one it judged, so it can
// never remove a lock another command made after it looked. The owner removes the lock only while it still holds its token.
// opts.link and opts.between (called once the steal guard is held, before the lock is read again) are for tests.
export async function withLock(dir, site, fn, { link = linkSync, between } = {}) {
  const prepare = (operation) => {
    try { return operation(); } catch (e) {
      if (['EACCES', 'EPERM', 'EROFS'].includes(e.code)) {
        refuseStateDir(`Cannot write to ${dir}. The state folder holds the lock and site record. Run from a writable folder or give --state <dir>. Nothing was run.`);
      }
      throw e;
    }
  };
  const made = prepare(() => mkdir700(sitesDir(dir)));
  prepare(() => secureState(dir));
  const path = lockPath(dir, site);
  const guard = `${path}.steal`;
  const token = randomBytes(8).toString('hex');
  const body = `${process.pid}\n${ownStart()}\n${token}\n`;
  const mine = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = prepare(() => openSync(mine, 'wx', 0o600));
  try { writeSync(fd, body); } finally { closeSync(fd); }
  const held = (l) => fail('locked', `Another pagefeather command holds the lock for ${site} (${path}${l && Number.isInteger(l.pid) ? `, process ${l.pid}` : ''}). Wait for it to finish. If no pagefeather command is running, remove ${path} and run again. Nothing was run.`);
  const take = () => {
    try { link(mine, path); return true; } catch (e) {
      if (e.code === 'EEXIST') return false;
      fail('refused', `The lock for ${site} cannot be made atomically in ${sitesDir(dir)} (${e.code ?? 'error'}). Nothing was run.`);
    }
  };
  try {
    for (let stole = false; ;) {
      if (take()) break;
      const l = readLock(path);
      if (stole || !l || !isStale(l)) held(l);
      // Never clear another guard based on its age. A clock cannot prove its owner has stopped.
      // A guard left by a crashed command requires manual removal after checking for active commands.
      let g;
      try { g = openSync(guard, 'wx', 0o600); } catch (e) {
        if (e.code === 'EEXIST') fail('locked', `The steal guard ${guard} is held. If no pagefeather command is running, remove that guard and run again. Nothing was run.`);
        throw e;
      }
      try {
        between?.();
        const again = readLock(path);
        if (again && again.token === l.token && again.pid === l.pid && isStale(again)) { try { unlinkSync(path); } catch { /* gone */ } }
        stole = true; // one steal per take: a second stale lock after it is refused, never looped on
      } finally { closeSync(g); try { unlinkSync(guard); } catch { /* gone */ } }
    }
  } finally { try { unlinkSync(mine); } catch { /* gone */ } }
  try { return await fn(); } finally {
    if (readLock(path)?.token === token) { try { unlinkSync(path); } catch { /* already gone */ } }
    for (const d of made.reverse()) { try { rmdirSync(d); } catch { break; } } // only what this lock made, and only when empty
  }
}
