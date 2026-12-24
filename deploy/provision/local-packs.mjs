// The remote packs of an approach A bundle, read from DISK for the CLI (pagefeather#1813). The Worker door reads the same
// index and packs from R2 (server-config.mjs); both go through remote-packs.mjs, so the checks and the wiring are one.
//
// build-bundle.sh writes the modules to <out>/modules and the index, pack archive and manifest to <out>/release.
// Approach A prefixes each release asset with `a.` (BUNDLE_ENGINE=a). Older bundles carry individual packs.
// A_PACKS_DIR names the release folder and defaults to <A_BUNDLE_DIR>/../release. The loader takes
// `a.remote-packs-index.json` first, then the unprefixed name.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PACK_ARCHIVE, packArchiveSize, readPackArchive } from '../release/pack-archive.mjs';
import { loadLocalStatic } from './static-files.mjs';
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
// prefixes: which release-asset prefixes to read, in order (default 'a.' then none). Kind wp passes [''] so a release folder that holds both
// engines (build-bundle.sh) never hands approach A's packs to a b-dosql site (pagefeather#394).
export async function loadLocalPacks(env, prefixes = PREFIXES) {
  const dir = packsDirFor(env);
  if (!dir) return null;
  const packs = await packsFromReader((name) => readIfFile(join(dir, name)), dir, prefixes);
  if (packs) {
    const wrong = await packBuildProblems(env, prefixes);
    if (wrong.length) throw new Error(wrong[0]);
  }
  return packs;
}

// pagefeather#4472: the Worker asks for /_pf/<id>/ with the id that is built into its modules, and it checks each pack against
// the hash that is built in with it. The build writes both as string literals. A modules folder that lacks the packs' id, or
// the sha256 of one of them (another build of the same source), is refused.
// [] when there is nothing to compare: no local modules folder or no readable index (loadLocalPacks reports a broken one).
export async function packBuildProblems(env, prefixes = PREFIXES) {
  const dir = packsDirFor(env);
  if (!dir || !env.A_BUNDLE_DIR) return [];
  let index = null;
  for (const p of prefixes) {
    const bytes = await readIfFile(join(dir, p + INDEX));
    if (!bytes) continue;
    try { index = JSON.parse(bytes.toString('utf8')); } catch { return []; }
    break;
  }
  if (!index) return [];
  const ids = [...new Set([index.buildId, index.opcache?.id, index.site?.id].filter((id) => typeof id === 'string' && id))];
  let names;
  try { names = await readdir(env.A_BUNDLE_DIR); } catch { return []; }
  const texts = [];
  for (const n of names) {
    if (!/\.m?js$/.test(n)) continue;
    const b = await readIfFile(join(env.A_BUNDLE_DIR, n));
    if (b) texts.push(b.toString('utf8'));
  }
  const built = (s) => texts.some((t) => t.includes(`"${s}"`) || t.includes(`'${s}'`));
  const use = 'so the Worker could not read them. Use the release folder of the same build';
  const missing = ids.filter((id) => !built(id));
  if (missing.length) return [`the packs in ${dir} are of build ${missing.join(', ')}, and the modules in ${env.A_BUNDLE_DIR} are not of that build, ${use}`];
  const packed = [...(index.opcache?.packs || []), ...(index.site?.packs || []), ...(index.site?.hot ? [index.site.hot] : [])];
  if (!packed.every((p) => typeof p?.sha256 === 'string' && built(p.sha256))) {
    return [`the packs in ${dir} are not the packs that the modules in ${env.A_BUNDLE_DIR} were built with (the build id is the same, a pack hash is not), ${use}`];
  }
  return [];
}

// The same checks over a reader: read(name) returns the bytes of one asset (`a.<name>` or the bare name) or null. The disk
// loader above reads a folder; the release fetch (bundle-fetch.mjs) hands it the buffers it already verified, so the bytes
// that were checked are the bytes that go to the site and the folder is never read a second time (TM-NP1209-2).
export async function packsFromReader(read, dir, prefixes = PREFIXES) {
  let prefix = null, indexBytes = null;
  for (const p of prefixes) {
    indexBytes = await read(p + INDEX);
    if (indexBytes) { prefix = p; break; }
  }
  // The manifest pins the index when the build wrote packs (assetsIndexSha256); a pin with no index is a broken release.
  let pin = null;
  for (const p of prefixes) {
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
  if (pin && (await sha256HexBytes(indexBytes)) !== pin) {
    throw new Error(`${prefix}${INDEX} does not match the assetsIndexSha256 in manifest.json`);
  }
  let index;
  try { index = JSON.parse(indexBytes.toString('utf8')); } catch { throw new Error(`${INDEX} is not JSON`); }
  assertPackIndex(index);
  let archived;
  if (packArchiveSize(index) !== null) {
    const bytes = await read(prefix + PACK_ARCHIVE);
    if (!bytes) throw new Error(`missing ${prefix}${PACK_ARCHIVE} in ${dir}`);
    archived = readPackArchive(index, bytes);
  }
  const files = [];
  for (const f of index.files) {
    assertPackPath(f);
    if (typeof f.asset !== 'string' || !ASSET_RE.test(f.asset) || !f.path.endsWith(`/${f.asset}`)) {
      throw new Error(`${INDEX} has a bad asset name for ${f.path}`);
    }
    const got = archived ? archived.get(f.asset) : await read(prefix + f.asset);
    if (!got) throw new Error(`missing pack ${f.path} (${prefix}${f.asset} in ${dir})`);
    const bytes = new Uint8Array(got.buffer, got.byteOffset, got.byteLength);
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

// What a Worker does with empty zips and no packs: without the site zip it answers 503; without the OPcache zip alone it runs
// without its precompiled OPcache.
export function emptyZipEffect(empty) {
  return empty.some((n) => /(^|[.-])site\.zip$/.test(n)) ? 'would answer 503' : 'would run without its precompiled OPcache';
}

// pagefeather#4472: `site add` and `site update` upload no packs for kind wp (b-dosql), so a remote-packs build of that kind,
// whose zip modules are empty, would not work as built. [] for a bundle that carries its zips. `update` changes the advice: deploy/wfp/site
// manages only the sites it made (they have a Terraform workspace), so it is no way out for a site this CLI updates.
export async function wpPackProblems(modulesDir, { update = false } = {}) {
  const empty = await emptyZipModules(modulesDir);
  if (!empty.length) return [];
  const inWorker = 'the zips then stay in the Worker, and pagefeather#394 records isolate resets for a b-dosql site built that way';
  const way = update
    ? `This command cannot carry packs for kind wp (pagefeather#4473). Build the bundle with OPCACHE_REMOTE=0: ${inWorker}`
    : `deploy/wfp/site, from a clone of the repository, is the path that carries the packs of a b-dosql site. With this command, build the bundle with OPCACHE_REMOTE=0: ${inWorker}`;
  return [`${modulesDir} holds empty pack zips (${empty.join(', ')}), so the bundle is a remote-packs build, and this command does not upload the packs of a kind wp (b-dosql) bundle. The site ${emptyZipEffect(empty)}. ${way}`];
}

// Problems (strings) for the preflight: [] when the bundle is whole.
export async function packProblems(env) {
  const dir = packsDirFor(env);
  const modulesDir = env.A_BUNDLE_DIR;
  let packs;
  try { packs = await loadLocalPacks(env); }
  catch (e) { return [`the remote packs in ${dir} cannot be used: ${e.message}. Rebuild the bundle (BUNDLE_ENGINE=a, with build-bundle.sh from a clone of the repository) and point A_PACKS_DIR at its release folder`]; }
  if (packs) {
    try { await loadLocalStatic(dir, PREFIXES); } catch (e) { return [e.message]; } // pagefeather#4489
    return [];
  }
  const empty = await emptyZipModules(modulesDir);
  if (empty.length) {
    return [`${modulesDir} holds empty pack zips (${empty.join(', ')}), so the bundle is a remote-packs build, but no ${INDEX} was found in ${dir}. The site ${emptyZipEffect(empty).replace('503', '503 no-assets')}. `
      + `Set A_PACKS_DIR to the release folder of the same build (build-bundle.sh writes it next to modules), or rebuild with OPCACHE_REMOTE=0`];
  }
  try { await loadLocalStatic(dir, PREFIXES); } catch (e) { return [e.message]; } // pagefeather#4489
  return [];
}
