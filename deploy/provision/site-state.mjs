// The local site record, the per-site lock and the stable error kinds of the CLI machine contract
// (pagefeather#3157; design docs/engineering/cli-unification.md 3.3, pagefeather#3203 points 5 and 6).
//
// A record holds REFERENCES to credentials (env:NAME, file:/abs/path, profile:name), never a value (#2890). The state dir is
// mode 700 and every file in it is mode 600. A record is a cache for Cloudflare (the account is the source of truth) and the
// pointer to the run dir for the run-dir edges.
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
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
function secureDir(path) {
  let st;
  try { st = lstatSync(path); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (st.isSymbolicLink() || !st.isDirectory()) fail('refused', `The state directory ${path} is a symbolic link or not a directory. Nothing was run.`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) fail('refused', `The state directory ${path} belongs to another user. Nothing was run.`);
  if ((st.mode & 0o022) !== 0) fail('refused', `The state directory ${path} is writable by its group or by everyone (run chmod 700). Nothing was run.`);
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

// A per-site lock. The pid is written to a private file and linked into place, so the lock is never seen empty. A lock that
// cannot be read is held, not stolen. One whose process is gone is stolen once. The owner removes it only while it still holds its pid.
const pidOf = (path) => { try { return Number.parseInt(readFileSync(path, 'utf8'), 10); } catch { return NaN; } };
export async function withLock(dir, site, fn) {
  const made = mkdir700(sitesDir(dir));
  secureState(dir);
  const path = lockPath(dir, site);
  const mine = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(mine, 'wx', 0o600);
  try { writeSync(fd, `${process.pid}\n`); } finally { closeSync(fd); }
  try {
    for (let tries = 0; ; tries++) {
      try { linkSync(mine, path); break; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const pid = pidOf(path);
        if (tries > 0 || !Number.isInteger(pid) || alive(pid)) {
          fail('locked', `Another pagefeather command holds the lock for ${site} (${path}${Number.isInteger(pid) ? `, process ${pid}` : ''}). Wait for it to finish. Nothing was run.`);
        }
        if (pidOf(path) === pid) { try { unlinkSync(path); } catch { /* a racing steal */ } }
      }
    }
  } finally { try { unlinkSync(mine); } catch { /* gone */ } }
  try { return await fn(); } finally {
    if (pidOf(path) === process.pid) { try { unlinkSync(path); } catch { /* already gone */ } }
    for (const d of made.reverse()) { try { rmdirSync(d); } catch { break; } } // only what this lock made, and only when empty
  }
}
