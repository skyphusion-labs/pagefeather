// Get the WordPress files (#414): download a release's bundle (#405) into this
// Worker's own BUNDLES bucket, after checking it.
//
// Trust: the manifest's SHA-256 is pinned in this Worker's config
// (BUNDLE_MANIFEST_SHA256), which the owner deployed. The manifest pins every
// module's SHA-256 (verifyBundle). So a changed release asset is refused, and
// nothing is written to the bucket unless the whole bundle checks out. With no pin
// set, nothing is downloaded.
import { verifyBundle, sha256Hex } from './vendor/release/bundle-manifest.mjs';
import { PACK_ARCHIVE, packArchiveSize, readPackArchive } from './vendor/release/pack-archive.mjs';
import { bundlePrefix, aBundlePrefix } from './sites.mjs';
import { BadRequest } from './vendor/provision/server-config.mjs';

// Every refusal here is text this file wrote (no upstream message), so it is a
// BadRequest: the Site Health screen shows it as it is (errors.mjs).
export const RELEASE_BASE_DEFAULT = 'https://github.com/skyphusion-labs/pagefeather/releases/download';

const MANIFEST_LIMIT = 64 * 1024;
const INDEX_LIMIT = 4 * 1048576;
const MEMBER_LIMIT = 64 * 1048576;

async function readBytes(res, url, limit, exact = false) {
  if (!res.body) throw new BadRequest(`download ${url}: missing body`);
  const bytes = exact ? new Uint8Array(limit) : null;
  const chunks = [];
  const reader = res.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > limit) {
        await reader.cancel().catch(() => {});
        throw new BadRequest(`download ${url}: larger than ${limit} bytes`);
      }
      if (bytes) bytes.set(value, offset);
      else chunks.push(value);
      offset += value.byteLength;
    }
  } finally { reader.releaseLock(); }
  if (bytes) {
    if (offset !== limit) throw new BadRequest(`download ${url}: ${offset} bytes, expected ${limit}`);
    return bytes;
  }
  const joined = new Uint8Array(offset);
  offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

async function get(fetchImpl, url, limit, exact = false) {
  const res = await fetchImpl(url, { redirect: 'follow', headers: { 'user-agent': 'pagefeather-site-manager' } });
  if (!res.ok) throw new BadRequest(`download ${url}: HTTP ${res.status}`);
  return readBytes(res, url, limit, exact);
}

function memberSize(size, name) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MEMBER_LIMIT) throw new BadRequest(`${name}: invalid size`);
  return size;
}

// Download one bundle, check it whole, then write it. `asset` is the release
// asset name prefix: '' for the b-dosql bundle, 'a.' for the approach-A bundle
// (#431). Module names inside a manifest never carry the prefix.
async function fetchBundle(env, fetchImpl, { base, version, pin, asset, prefix, pinName }) {
  const manifestBytes = await get(fetchImpl, `${base}/${asset}manifest.json`, MANIFEST_LIMIT);
  const got = await sha256Hex(manifestBytes);
  if (got !== pin) throw new BadRequest(`${asset}manifest.json sha256 ${got} is not the pinned ${pin} (${pinName}); refusing it`);
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  if (manifest.version !== version.slice(1)) throw new BadRequest(`the manifest is for ${manifest.version}, not ${version}`);

  const files = [];
  for (const m of manifest.modules) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(m.name)) throw new BadRequest(`bad module name ${JSON.stringify(m.name)}`);
    try {
      const bytes = await get(fetchImpl, `${base}/${asset}${m.name}`, memberSize(m.size, m.name), true);
      files.push({ name: m.name, bytes });
    } catch (e) {
      if (!(e instanceof BadRequest)) throw e;
      throw new BadRequest(`the bundle does not match its manifest: ${e.message}`);
    }
  }
  const v = await verifyBundle(files, manifest);
  if (!v.ok) throw new BadRequest(`the bundle does not match its manifest: ${v.errors.join('; ')}`);
  return { files, manifestBytes, prefix, manifest };
}

// The pack index is optional on an older release (no assetsIndexSha256). When the manifest names
// one, the index and every pack must match before anything is written (#1036).
async function fetchPacks(fetchImpl, { base, asset, manifest }) {
  const want = manifest.assetsIndexSha256;
  if (want === undefined) return null;
  if (typeof want !== 'string' || !/^[0-9a-f]{64}$/.test(want)) throw new BadRequest('manifest assetsIndexSha256 is not a SHA-256');
  const indexUrl = `${base}/${asset}remote-packs-index.json`;
  const res = await fetchImpl(indexUrl, { redirect: 'follow', headers: { 'user-agent': 'pagefeather-site-manager' } });
  if (res.status === 404) throw new BadRequest('the manifest names remote packs but the release has no remote-packs-index.json');
  if (!res.ok) throw new BadRequest(`download ${indexUrl}: HTTP ${res.status}`);
  const indexBytes = await readBytes(res, indexUrl, INDEX_LIMIT);
  const got = await sha256Hex(indexBytes);
  if (got !== want) throw new BadRequest(`remote-packs-index.json sha256 ${got} is not the manifest's ${want}`);
  let index;
  try { index = JSON.parse(new TextDecoder().decode(indexBytes)); }
  catch { throw new BadRequest('remote-packs-index.json is not JSON'); }
  if (!index || index.schema !== 1 || !Array.isArray(index.files) || !index.files.length) {
    throw new BadRequest('remote-packs-index.json is not a pack index');
  }
  let archived;
  try {
    const size = packArchiveSize(index);
    if (size !== null) {
      const bytes = await get(fetchImpl, `${base}/${asset}${PACK_ARCHIVE}`, size, true);
      archived = readPackArchive(index, bytes);
    }
  } catch (e) {
    if (e instanceof BadRequest) throw e;
    throw new BadRequest(e.message);
  }
  const files = [];
  for (const f of index.files) {
    if (!f || typeof f.asset !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(f.asset)) {
      throw new BadRequest('remote-packs-index.json has a bad asset name');
    }
    if (typeof f.path !== 'string' || !f.path.startsWith('/_pf/') || f.path.includes('..')) {
      throw new BadRequest('remote-packs-index.json has a bad path');
    }
    const bytes = archived ? archived.get(f.asset) : await get(fetchImpl, `${base}/${asset}${f.asset}`, memberSize(f.size, f.asset), true);
    if (bytes.byteLength !== f.size) throw new BadRequest(`${f.asset}: size ${bytes.byteLength}, index says ${f.size}`);
    const h = await sha256Hex(bytes);
    if (h !== f.sha256) throw new BadRequest(`${f.asset}: sha256 does not match the pack index`);
    files.push({ path: f.path, bytes });
  }
  return { indexBytes, files };
}

// manifest.json is written LAST: its presence says that the download is complete (#4554).
async function writeBundle(env, { files, manifestBytes, prefix, packs }) {
  for (const f of files) await env.BUNDLES.put(prefix + f.name, f.bytes);
  if (packs) {
    await env.BUNDLES.put(prefix + 'remote-packs-index.json', packs.indexBytes);
    for (const f of packs.files) await env.BUNDLES.put(prefix + 'assets' + f.path, f.bytes);
  }
  await env.BUNDLES.put(prefix + 'manifest.json', manifestBytes);
}

export async function installBundle(env, { fetchImpl = fetch } = {}) {
  const version = env.BUNDLE_VERSION;
  const pin = env.BUNDLE_MANIFEST_SHA256;
  const pinA = env.A_BUNDLE_MANIFEST_SHA256;
  if (typeof version !== 'string' || !/^v\d+\.\d+\.\d+$/.test(version)) throw new BadRequest('BUNDLE_VERSION is not set to a release (vX.Y.Z)');
  if (typeof pin !== 'string' || !/^[0-9a-f]{64}$/.test(pin)) throw new BadRequest('BUNDLE_MANIFEST_SHA256 is not set; the WordPress files are not available yet');
  // The Hyperdrive store files are optional: no pin, no download. A pin that is
  // set but malformed is refused, never skipped.
  const wantA = typeof pinA === 'string' && pinA !== '';
  if (wantA && !/^[0-9a-f]{64}$/.test(pinA)) throw new BadRequest('A_BUNDLE_MANIFEST_SHA256 is not a SHA-256');
  if (!env.BUNDLES) throw new BadRequest('the BUNDLES bucket is not bound');
  const base = `${env.RELEASE_BASE || RELEASE_BASE_DEFAULT}/${version}`;

  const b = await fetchBundle(env, fetchImpl, { base, version, pin, asset: '', prefix: bundlePrefix(env), pinName: 'BUNDLE_MANIFEST_SHA256' });
  const a = wantA ? await fetchBundle(env, fetchImpl, { base, version, pin: pinA, asset: 'a.', prefix: aBundlePrefix(env), pinName: 'A_BUNDLE_MANIFEST_SHA256' }) : null;
  b.packs = await fetchPacks(fetchImpl, { base, asset: '', manifest: b.manifest });
  if (a) a.packs = await fetchPacks(fetchImpl, { base, asset: 'a.', manifest: a.manifest });
  // Only now, with every module of every bundle checked, write to the bucket.
  await writeBundle(env, b);
  if (a) await writeBundle(env, a);
  return { ok: true, version, modules: b.files.length, prefix: b.prefix, ...(a ? { storeModules: a.files.length, storePrefix: a.prefix } : {}) };
}
