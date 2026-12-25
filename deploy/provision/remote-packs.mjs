// The remote packs (#1036) in one place, so the provisioning Worker (R2, server-config.mjs) and the CLI (disk,
// local-packs.mjs) check and wire them the SAME way and cannot drift (pagefeather#1813). Pure: no fs, no R2, so the
// Worker can import it. A caller fetches the bytes; this module decides what is acceptable and what the site gets.

export async function sha256HexBytes(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// The index is JSON with schema 1 and at least one file.
export function assertPackIndex(index) {
  if (!index || index.schema !== 1 || !Array.isArray(index.files) || !index.files.length) {
    throw new Error('remote-packs-index.json is not a pack index');
  }
}

// One file entry's path: under /_pf/, no parent step.
export function assertPackPath(f) {
  if (!f || typeof f.path !== 'string' || !f.path.startsWith('/_pf/') || f.path.includes('..')) {
    throw new Error('remote-packs-index.json has a bad path');
  }
}

// The bytes of one pack against its index entry: size, then sha256.
export async function assertPackBytes(f, bytes) {
  if (bytes.byteLength !== f.size) throw new Error(`${f.path}: size ${bytes.byteLength}, index says ${f.size}`);
  const h = await sha256HexBytes(bytes);
  if (h !== f.sha256) throw new Error(`${f.path}: sha256 does not match the pack index`);
}

// What a loader returns once every file passed: the shape remotePackConfig reads.
export function packSet(index, files) {
  return { buildId: index.buildId, opcache: index.opcache || null, site: index.site || null, files };
}

// Unset is on when the bundle carries packs. OPCACHE_REMOTE=0 and SITE_REMOTE=0 are the build's
// knobs: a bundle that carries the index already imported it, and the zips are empty, so turning
// either knob off here would answer 503. A bundle with no index renders nothing, the same as every
// site before #1036, and the knobs do nothing. `Refusal` is the caller's error class for a refusal.
export function remotePackConfig(env, packs, Refusal = Error) {
  if (!packs) return { opcacheRemote: false, siteRemote: false, assets: null };
  if (env.OPCACHE_REMOTE === '0' || env.SITE_REMOTE === '0') {
    throw new Refusal('this bundle carries remote packs, so OPCACHE_REMOTE and SITE_REMOTE cannot be turned off when a site is added or updated. Only the build can opt out (OPCACHE_REMOTE=0 while the bundle is built).');
  }
  const siteRemote = packs.site != null;
  const files = siteRemote ? packs.files : packs.files.filter((f) => f.kind !== 'site');
  if (!files.length) return { opcacheRemote: false, siteRemote: false, assets: null };
  return { opcacheRemote: true, siteRemote, assets: { files, runWorkerFirst: ['/_pf/*'] } };
}

export function applyRemotePackBindings(bindings, remote) {
  const next = [];
  for (const b of bindings || []) {
    if (b && b.type === 'plain_text' && (b.name === 'OPCACHE_REMOTE' || b.name === 'SITE_REMOTE')) continue;
    next.push(b);
  }
  if (remote.opcacheRemote) next.push({ type: 'plain_text', name: 'OPCACHE_REMOTE', text: 'on' });
  if (remote.siteRemote) next.push({ type: 'plain_text', name: 'SITE_REMOTE', text: 'on' });
  return next;
}
