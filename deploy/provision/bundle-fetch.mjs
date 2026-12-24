// Fetch and verify a release bundle for the npm package: the approach A bundle (kind 'a', `a.`-prefixed assets; `site add|update
// --kind a` when A_BUNDLE_DIR is unset, pagefeather#2004) or the b-dosql bundle (kind 'wp', unprefixed assets; pagefeather#2244, for
// the standalone `worker` group). ONE code path: a kind only changes the asset prefix and which pin digest anchors the sums file.
//
// The one rule: no unverified byte is ever uploaded. Every file is read ONCE into memory, hashed there, and that same buffer
// is what the caller uploads (TM-NP1209-2). The cache folder is only a place to keep verified files between runs; a cache hit
// is read once and verified again like a download, and the result is the buffer, never the path.
//
// Trust anchor: bundle-pin.json in this package holds { tag, sha256, sha256Wp }: the digest of the release's a.SHA256SUMS (kind a)
// and of its SHA256SUMS (kind wp, the b-dosql bundle). The publish workflow (#2006, #2244) writes it; the committed copy is a
// placeholder and is REFUSED. A kind whose digest the pin lacks is refused by name, never fetched. Order of checks:
//   1. the sums file (1 MiB cap) hashes to the pin, BEFORE it is parsed;
//   2. strict parse: `<64 lower hex><two spaces><name>`, no duplicate, no path separator; the name has the kind's prefix (kind wp:
//      none, and never `a.`, so the two sets cannot be mixed);
//   3. the manifest and the remote-packs index against their lines;
//   4. modules and the pack archive (or individual packs on older releases), against their sums and the declared sizes;
//   5. verifyBundle (bundle-manifest.mjs, the check `bundle-cli.mjs verify` makes) and the pack checks of local-packs.mjs.
// Any failure deletes the cache folder and throws. The caller runs this before its first Cloudflare call.
//
// The download is its own fetch (TM-NP1209-3): a fixed github.com URL, only a user-agent header (never the Cloudflare token,
// GITHUB_TOKEN or a cookie), redirect 'manual', at most 3 hops, https only, and only to github.com or *.githubusercontent.com.
// No environment variable changes the pin, the tag or the repository URL.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { readFile, open, mkdir, lstat, stat, rename, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODULE_NAME_RE, moduleType, verifyBundle } from '../release/bundle-manifest.mjs';
import { PACK_ARCHIVE, packArchiveSize } from '../release/pack-archive.mjs';
import { packsFromReader } from './local-packs.mjs';
import { assertPackIndex, assertPackPath } from './remote-packs.mjs';
import { STATIC_ARCHIVE, STATIC_LIMITS, staticSet } from './static-files.mjs';

export const RELEASE_BASE = 'https://github.com/skyphusion-labs/pagefeather/releases/download/';
export const LIMITS = Object.freeze({
  metaBytes: 1048576,          // a.SHA256SUMS and a.manifest.json: 1 MiB each
  indexBytes: 8 * 1048576,     // a.remote-packs-index.json (the v0.3.0 one is 1068109 bytes, over 1 MiB)
  fileBytes: 64 * 1048576,     // one module or pack (the largest module of v0.3.0 is 13 MB)
  totalBytes: 160 * 1048576,   // the whole run, the static archive aside
  staticBytes: STATIC_LIMITS.archiveBytes, // wordpress-static.tar.gz (pagefeather#4489)
  fileMs: 120000,              // one download, headers to last byte
  staticMs: 600000,            // the download of the static archive
  hops: 3,
  sumsLines: 1000,
});
// What a kind changes: the asset prefix, the name shape, and the pin field. Nothing else differs between the two fetches.
export const KINDS = Object.freeze({
  a: Object.freeze({ prefix: 'a.', pinField: 'sha256', label: 'approach A', nameRe: /^a\.[A-Za-z0-9._-]{1,200}$/, lineRe: /^([0-9a-f]{64}) {2}(a\.[A-Za-z0-9._-]{1,200})$/ }),
  wp: Object.freeze({ prefix: '', pinField: 'sha256Wp', label: 'b-dosql', nameRe: /^(?!a\.)[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/, lineRe: /^([0-9a-f]{64}) {2}((?!a\.)[A-Za-z0-9_-][A-Za-z0-9._-]{0,199})$/ }),
});
const kindOf = (kind) => { const k = Object.hasOwn(KINDS, kind) ? KINDS[kind] : null; if (!k) throw refuse(`unknown bundle kind ${JSON.stringify(String(kind).slice(0, 20))} (a or wp)`); return k; };
const TAG_RE = /^v\d+\.\d+\.\d+$/;
const PIN_PATH = fileURLToPath(new URL('./bundle-pin.json', import.meta.url));
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const O_NOFOLLOW = constants.O_NOFOLLOW || 0;

export const LOCAL_BUNDLE_NOTICE = 'note: A_BUNDLE_DIR is set: this is a local bundle, not verified against the pin.';

export class BundleError extends Error {}
const refuse = (m) => new BundleError(`bundle: ${m}`);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// The package version: the root package.json when it is there and holds one, else VERSION. Read defensively (#2003 adds the
// package.json); a clone has VERSION only.
export async function packageVersion(root = ROOT) {
  try {
    const v = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
    if (typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v)) return v;
  } catch { /* no package.json, or not JSON: VERSION */ }
  try {
    const v = (await readFile(join(root, 'VERSION'), 'utf8')).trim();
    if (/^\d+\.\d+\.\d+$/.test(v)) return v;
  } catch { /* none */ }
  throw refuse('the package version could not be read (no package.json version, no VERSION). Set A_BUNDLE_DIR to a built bundle folder');
}

// { tag, sha256 } for the kind, or a refusal. A missing, malformed or placeholder pin means this copy was not published with a
// bundle. A pin that has no digest for the kind asked (a package published before the b-dosql bundle was attested, #2244) is
// refused by name; the other kind's digest is never used in its place.
export async function loadPin(pinPath = PIN_PATH, version, kind = 'a') {
  const k = kindOf(kind);
  const none = kind === 'wp'
    ? 'this copy of pagefeather has no pinned b-dosql release bundle (a clone, not a published package). Set BDOSQL_BUNDLE_DIR to a bundle built with build-bundle.sh (from a clone of the repository)'
    : 'this copy of pagefeather has no pinned release bundle (a clone, not a published package). Set A_BUNDLE_DIR to a bundle built with BUNDLE_ENGINE=a build-bundle.sh (from a clone of the repository)';
  let pin;
  try { pin = JSON.parse(await readFile(pinPath, 'utf8')); } catch { throw refuse(`${none} (bundle-pin.json is missing or not JSON)`); }
  if (!pin || typeof pin !== 'object' || typeof pin.tag !== 'string' || !TAG_RE.test(pin.tag)
      || typeof pin.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pin.sha256)) {
    throw refuse(`${none} (bundle-pin.json is a placeholder or malformed)`);
  }
  const digest = pin[k.pinField];
  if (digest === undefined || digest === null) {
    throw refuse(`this pin holds no ${k.label} digest (${k.pinField}): this package was published before the ${k.label} bundle was attested, so the ${k.label} bundle cannot be verified and is not fetched. Use a later release of the package, or set BDOSQL_BUNDLE_DIR to a local bundle`);
  }
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) throw refuse(`${none} (the ${k.label} digest ${k.pinField} is malformed)`);
  if (version !== undefined && pin.tag !== `v${version}`) {
    throw refuse(`the pin names ${pin.tag} but this package is version ${version}; refusing`);
  }
  return { tag: pin.tag, sha256: digest };
}

function allowedHop(u, first) {
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const h = u.hostname.toLowerCase();
  if (first) return h === 'github.com';
  return h === 'github.com' || h.endsWith('.githubusercontent.com');
}

// One file: bytes, or a refusal. cap is the most the verified source allows; more is cut off and refused. Never sends a
// credential: the only header is user-agent. Redirects are read here, never followed by fetch.
async function download(fetchImpl, tag, asset, cap, limits) {
  let url = new URL(`${RELEASE_BASE}${tag}/${asset}`);
  if (!url.href.startsWith(RELEASE_BASE)) throw refuse(`bad asset name ${asset}`);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), limits.fileMs);
  try {
    for (let hop = 0; ; hop++) {
      if (!allowedHop(url, hop === 0)) throw refuse(`${asset}: refusing to fetch from ${url.origin}`);
      let res;
      try {
        res = await fetchImpl(url.href, { method: 'GET', redirect: 'manual', headers: { 'user-agent': 'pagefeather-cli' }, signal: ac.signal });
      } catch (e) { throw refuse(`${asset}: the download failed (${e && e.name === 'AbortError' ? 'timeout' : (e && e.message) || 'error'})`); }
      if (res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (hop >= limits.hops) throw refuse(`${asset}: more than ${limits.hops} redirects`);
        const loc = res.headers.get('location');
        if (!loc) throw refuse(`${asset}: a redirect with no location`);
        try { url = new URL(loc, url); } catch { throw refuse(`${asset}: a redirect to a bad address`); }
        continue;
      }
      if (res.status !== 200) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        throw refuse(`${asset}: HTTP ${res.status}`);
      }
      if (!res.body) throw refuse(`${asset}: no body`);
      const chunks = [];
      let n = 0;
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          n += value.byteLength;
          if (n > cap) { await reader.cancel().catch(() => {}); throw refuse(`${asset}: larger than the ${cap} bytes allowed`); }
          chunks.push(value);
        }
      } catch (e) {
        if (e instanceof BundleError) throw e;
        throw refuse(`${asset}: the download failed (${e && e.name === 'AbortError' ? 'timeout' : (e && e.message) || 'error'})`);
      }
      return Buffer.concat(chunks, n);
    }
  } finally { clearTimeout(timer); }
}

// ---- the cache: verified files only, mode 0700, no symbolic links, owned by this user ----
const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
async function checkDir(p, made) {
  const st = await lstat(p);
  if (st.isSymbolicLink()) throw refuse(`${p} is a symbolic link; refusing to use it as the cache`);
  if (!st.isDirectory()) throw refuse(`${p} is not a folder`);
  if (uid !== undefined && st.uid !== uid) throw refuse(`${p} is not owned by this user`);
  if (process.platform !== 'win32' && (st.mode & 0o022)) throw refuse(`${p} is writable by group or other (mode ${(st.mode & 0o777).toString(8)}); ${made ? 'chmod 700 it' : 'remove it'}`);
}
async function openCache(env, tag) {
  const x = env.XDG_CACHE_HOME;
  const base = x && isAbsolute(x) ? x : join(homedir(), '.cache');
  await mkdir(base, { recursive: true });
  // The base itself may be a link (dotfile setups), so it is read through; but it must be ours and closed to others, or a
  // stranger could swap the pagefeather folder under it.
  const bst = await stat(base);
  if (!bst.isDirectory()) throw refuse(`${base} is not a folder`);
  if (uid !== undefined && bst.uid !== uid) throw refuse(`the cache base ${base} is not owned by this user`);
  if (process.platform !== 'win32' && (bst.mode & 0o022)) throw refuse(`the cache base ${base} is writable by group or other (mode ${(bst.mode & 0o777).toString(8)}); chmod go-w it or set XDG_CACHE_HOME`);
  const parent = join(base, 'pagefeather'), dir = join(parent, tag);
  for (const p of [parent, dir]) {
    try { await mkdir(p, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw refuse(`the cache folder ${p} could not be made (${e.code || e.message})`); }
    await checkDir(p, true);
  }
  return dir;
}
async function cacheRead(dir, name, cap) {
  let fh;
  try { fh = await open(join(dir, name), constants.O_RDONLY | O_NOFOLLOW); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    throw refuse(`the cached ${name} could not be opened (${e.code === 'ELOOP' ? 'a symbolic link' : e.code || e.message})`);
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw refuse(`the cached ${name} is not a regular file`);
    if (st.size > cap) throw refuse(`the cached ${name} is larger than the ${cap} bytes allowed`);
    return await fh.readFile();
  } finally { await fh.close(); }
}
async function cacheWrite(dir, name, buf, log) {
  const tmp = join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600);
    try { await fh.writeFile(buf); } finally { await fh.close(); }
    await rename(tmp, join(dir, name));
  } catch (e) {
    await unlink(tmp).catch(() => {});
    log(`bundle: ${name} could not be cached (${e.code || e.message}); it is used from memory`);
  }
}

// Strict parse of a kind's sums file (a.SHA256SUMS, or SHA256SUMS for kind wp): Map of name -> hex.
export function parseSums(buf, kind = 'a') {
  const k = kindOf(kind);
  const SUMS = `${k.prefix}SHA256SUMS`;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { throw refuse(`${SUMS} is not UTF-8`); }
  if (!text.endsWith('\n')) throw refuse(`${SUMS} does not end with a newline`);
  const lines = text.slice(0, -1).split('\n');
  if (lines.length > LIMITS.sumsLines) throw refuse(`${SUMS} has too many lines`);
  const m = new Map();
  for (const l of lines) {
    const x = k.lineRe.exec(l);
    if (!x) throw refuse(`${SUMS} has a bad line: ${JSON.stringify(l.slice(0, 80))}`);
    if (x[2] === SUMS) throw refuse(`${SUMS} lists itself`);
    if (m.has(x[2])) throw refuse(`${SUMS} lists ${x[2]} twice`);
    m.set(x[2], x[1]);
  }
  if (!m.size) throw refuse(`${SUMS} is empty`);
  return m;
}

// Returns { tag, version, mainModule, modules: [{ name, content, type }], packs, cacheDir, downloaded, cached }.
// content is the verified buffer. packs is the pack set (local-packs.mjs shape) or null.
// opts: env (XDG_CACHE_HOME, and the refusals), fetchImpl, root, pinPath, log, limits (code only; no env reaches the pin or URL),
// cache: false verifies the bundle in memory without touching the local cache.
// kind ('a' by default, or 'wp' for the b-dosql bundle; anything else is refused before any request).
export async function fetchReleaseBundle({ env = process.env, fetchImpl = globalThis.fetch, root = ROOT, pinPath = PIN_PATH, log = (m) => console.error(m), limits: lim, kind = 'a', cache = true } = {}) {
  const limits = { ...LIMITS, ...(lim || {}) };
  const k = kindOf(kind);
  const SUMS = `${k.prefix}SHA256SUMS`, MANIFEST = `${k.prefix}manifest.json`, INDEX = `${k.prefix}remote-packs-index.json`;
  if (kind === 'a') {
    if (env.A_MAIN) throw refuse('A_MAIN is set, but the fetched bundle names its own main module. Unset A_MAIN, or set A_BUNDLE_DIR to use a local bundle');
    if (env.A_PACKS_DIR) throw refuse('A_PACKS_DIR is set, but the fetched bundle carries its own packs. Unset A_PACKS_DIR, or set A_BUNDLE_DIR to use a local bundle');
  }
  const version = await packageVersion(root);
  const pin = await loadPin(pinPath, version, kind);
  const { tag } = pin;
  if (typeof fetchImpl !== 'function') throw refuse('no fetch is available');
  const dir = cache ? await openCache(env, tag) : null;
  let downloaded = 0, cached = 0, total = 0;
  try {
    const got = new Map(); // name -> verified Buffer
    // One file: cache first (re-verified like a download), else the network. want is the digest it must have, or null for
    // the sums file, whose digest check the caller makes against the pin.
    // own: a file with a limit of its own (the static archive), outside the total.
    const take = async (name, cap, wantHex, wantSize, own) => {
      if (total + (wantSize ?? 0) > limits.totalBytes) throw refuse('the bundle is larger than the total allowed');
      let buf = dir ? await cacheRead(dir, name, cap) : null;
      const hit = buf !== null;
      if (hit) cached++;
      else { buf = await download(fetchImpl, tag, name, cap, own ? { ...limits, fileMs: limits.staticMs } : limits); downloaded++; }
      if (!own) total += buf.length;
      if (total > limits.totalBytes) throw refuse('the bundle is larger than the total allowed');
      if (wantSize !== undefined && buf.length !== wantSize) throw refuse(`${name}: ${buf.length} bytes, expected ${wantSize}`);
      if (sha256(buf) !== wantHex) throw refuse(`${name} does not match its checksum${name === SUMS ? ' pinned in this package' : ''}${hit ? ' (the cached copy was changed)' : ''}`);
      if (dir && !hit) await cacheWrite(dir, name, buf, log);
      got.set(name, buf);
      return buf;
    };

    const sums = parseSums(await take(SUMS, limits.metaBytes, pin.sha256), kind);
    const line = (name) => { const h = sums.get(name); if (!h) throw refuse(`${name} is not in ${SUMS}`); return h; };
    let manifest;
    const mBuf = await take(MANIFEST, limits.metaBytes, line(MANIFEST));
    try { manifest = JSON.parse(mBuf.toString('utf8')); } catch { throw refuse(`${MANIFEST} is not JSON`); }
    if (!manifest || !Array.isArray(manifest.modules) || typeof manifest.mainModule !== 'string') throw refuse(`${MANIFEST} is not a bundle manifest`);
    // What the verified manifest and index name. Sizes cap each download.
    const wanted = [];
    for (const m of manifest.modules) {
      if (!m || typeof m.name !== 'string' || !MODULE_NAME_RE.test(m.name) || !k.nameRe.test(`${k.prefix}${m.name}`)) throw refuse(`${MANIFEST} names a bad module`);
      if (!Number.isInteger(m.size) || m.size < 1 || m.size > limits.fileBytes) throw refuse(`${MANIFEST} gives ${m.name} a bad size`);
      wanted.push({ name: `${k.prefix}${m.name}`, size: m.size });
    }
    if (sums.has(INDEX)) {
      const indexBuf = await take(INDEX, limits.indexBytes, line(INDEX));
      let index;
      try { index = JSON.parse(indexBuf.toString('utf8')); } catch { throw refuse(`${INDEX} is not JSON`); }
      assertPackIndex(index);
      const archiveSize = packArchiveSize(index);
      if (archiveSize !== null) wanted.push({ name: k.prefix + PACK_ARCHIVE, size: archiveSize });
      for (const f of index.files) {
        assertPackPath(f);
        if (typeof f.asset !== 'string' || !k.nameRe.test(`${k.prefix}${f.asset}`)) throw refuse(`${INDEX} has a bad asset name`);
        if (!Number.isInteger(f.size) || f.size < 1 || f.size > limits.fileBytes) throw refuse(`${INDEX} gives ${f.asset} a bad size`);
        if (archiveSize === null) wanted.push({ name: `${k.prefix}${f.asset}`, size: f.size });
      }
    }
    if (new Set(wanted.map((w) => w.name)).size !== wanted.length) throw refuse('the manifest and the pack index name one file twice');
    if (wanted.reduce((s, w) => s + w.size, total) > limits.totalBytes) throw refuse('the bundle is larger than the total allowed');
    for (const w of wanted) await take(w.name, w.size, line(w.name), w.size);
    // pagefeather#4489: the WordPress stylesheets, scripts and images. A site without them does not work, so a release
    // that does not list them is refused.
    const archive = `${k.prefix}${STATIC_ARCHIVE}`;
    const archiveBuf = await take(archive, limits.staticBytes, line(archive), undefined, true);
    let statics;
    try { statics = staticSet(archiveBuf); } catch (e) { throw refuse(e.message); }

    // The same check `bundle-cli.mjs verify` makes, on the buffers in hand.
    const files = manifest.modules.map((m) => ({ name: m.name, bytes: new Uint8Array(got.get(`${k.prefix}${m.name}`)) }));
    const v = await verifyBundle(files, manifest);
    if (!v.ok) throw refuse(`the bundle does not match its manifest: ${v.errors.join('; ')}`);
    let packs;
    try { packs = await packsFromReader(async (n) => got.get(n) || null, `release ${tag}`, [k.prefix]); }
    catch (e) { throw refuse(`the remote packs are not usable: ${e.message}`); }
    const modules = manifest.modules.map((m) => ({ name: m.name, content: got.get(`${k.prefix}${m.name}`), type: moduleType(m.name) }));
    log(`bundle: ${tag} ${k.label} bundle verified against the pin (${modules.length} modules${packs ? `, ${packs.files.length} packs` : ''}; ${statics.files.length} static files; ${downloaded} downloaded, ${cached} from the cache)`);
    return { kind, tag, version, mainModule: manifest.mainModule, modules, packs, static: statics, cacheDir: dir, downloaded, cached };
  } catch (e) {
    // Nothing partial is trusted later: the folder goes, then the caller stops.
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}
