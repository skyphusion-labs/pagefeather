// The remote packs of an approach A bundle, read from DISK for the CLI (pagefeather#1813). The Worker door reads the same
// index and packs from R2 (server-config.mjs); both go through remote-packs.mjs, so the checks and the wiring are one.
//
// Where they are: build-bundle.sh writes the modules to <out>/modules and the index, the packs and manifest.json to
// <out>/release, each name prefixed `a.` for approach A (BUNDLE_ENGINE=a). A_PACKS_DIR names that release folder; unset,
// it is <A_BUNDLE_DIR>/../release, which is where the build puts it. The loader takes `a.remote-packs-index.json` first,
// then the unprefixed name.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { assertPackIndex, assertPackPath, assertPackBytes, packSet, sha256HexBytes } from './remote-packs.mjs';

const INDEX = 'remote-packs-index.json';
const PREFIXES = ['a.', ''];
const ASSET_RE = /^[A-Za-z0-9._-]{1,120}$/;

export function packsDirFor(env) {
  if (env.A_PACKS_DIR) return resolve(env.A_PACKS_DIR);
  if (!env.A_BUNDLE_DIR) return null;
  return resolve(env.A_BUNDLE_DIR, '..', 'release');
}

async function readIfFile(p) {
  try { if ((await stat(p)).isFile()) return await readFile(p); } catch { /* absent */ }
  return null;
}

// Null when the packs dir holds no index and no manifest pin names one (a build with OPCACHE_REMOTE=0). Throws on any
// mismatch, as the Worker does, so a site is never deployed with half of its packs.
export async function loadLocalPacks(env) {
  const dir = packsDirFor(env);
  if (!dir) return null;
  return packsFromReader((name) => readIfFile(join(dir, name)), dir);
}

// The same checks over a reader: read(name) returns the bytes of one asset (`a.<name>` or the bare name) or null. The disk
// loader above reads a folder; the release fetch (bundle-fetch.mjs) hands it the buffers it already verified, so the bytes
// that were checked are the bytes that go to the site and the folder is never read a second time (TM-NP1209-2).
export async function packsFromReader(read, dir) {
  let prefix = null, indexBytes = null;
  for (const p of PREFIXES) {
    indexBytes = await read(p + INDEX);
    if (indexBytes) { prefix = p; break; }
  }
  // The manifest pins the index when the build wrote packs (assetsIndexSha256); a pin with no index is a broken release.
  let pin = null;
  for (const p of PREFIXES) {
    const m = await read(p + 'manifest.json');
    if (!m) continue;
    let manifest;
    try { manifest = JSON.parse(m.toString('utf8')); } catch { throw new Error(`${p}manifest.json is not JSON`); }
    if (manifest && typeof manifest === 'object' && Object.hasOwn(manifest, 'assetsIndexSha256')) {
      if (typeof manifest.assetsIndexSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.assetsIndexSha256)) {
        throw new Error(`${p}manifest.json names assetsIndexSha256 but it is not a SHA-256`);
      }
      pin = manifest.assetsIndexSha256;
      break;
    }
  }
  if (!indexBytes) {
    if (pin) throw new Error(`manifest.json names assetsIndexSha256 but ${INDEX} is missing in ${dir}`);
    return null;
  }
  if (pin && (await sha256HexBytes(new Uint8Array(indexBytes))) !== pin) {
    throw new Error(`${prefix}${INDEX} does not match the assetsIndexSha256 in manifest.json`);
  }
  let index;
  try { index = JSON.parse(indexBytes.toString('utf8')); } catch { throw new Error(`${INDEX} is not JSON`); }
  assertPackIndex(index);
  const files = [];
  for (const f of index.files) {
    assertPackPath(f);
    if (typeof f.asset !== 'string' || !ASSET_RE.test(f.asset) || !f.path.endsWith(`/${f.asset}`)) {
      throw new Error(`${INDEX} has a bad asset name for ${f.path}`);
    }
    const got = await read(prefix + f.asset);
    if (!got) throw new Error(`missing pack ${f.path} (${prefix}${f.asset} in ${dir})`);
    const bytes = new Uint8Array(got);
    await assertPackBytes(f, bytes);
    files.push({ path: f.path, bytes, hash: f.hash, kind: f.kind });
  }
  return packSet(index, files);
}

// A remote-packs build ships its pack zips as EMPTY modules (22 bytes: the end-of-archive record only), because the
// packs go to the site as assets. A modules folder with those and no index would deploy a Worker that answers 503.
export async function emptyZipModules(modulesDir) {
  let names;
  try { names = await readdir(modulesDir); } catch { return []; }
  const hit = [];
  for (const n of names) {
    if (!n.endsWith('.zip')) continue;
    const b = await readIfFile(join(modulesDir, n));
    if (b && b.length === 22 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x05 && b[3] === 0x06) hit.push(n);
  }
  return hit.sort();
}

// Problems (strings) for the preflight: [] when the bundle is whole.
export async function packProblems(env) {
  const dir = packsDirFor(env);
  const modulesDir = env.A_BUNDLE_DIR;
  let packs;
  try { packs = await loadLocalPacks(env); }
  catch (e) { return [`the remote packs in ${dir} cannot be used: ${e.message}. Rebuild the bundle (BUNDLE_ENGINE=a deploy/release/build-bundle.sh) and point A_PACKS_DIR at its release folder`]; }
  if (packs) return [];
  const empty = await emptyZipModules(modulesDir);
  if (empty.length) {
    return [`${modulesDir} holds empty pack zips (${empty.join(', ')}), so the bundle is a remote-packs build, but no ${INDEX} was found in ${dir}. The site would answer 503 no-assets. `
      + `Set A_PACKS_DIR to the release folder of the same build (build-bundle.sh writes it next to modules), or rebuild with OPCACHE_REMOTE=0`];
  }
  return [];
}
