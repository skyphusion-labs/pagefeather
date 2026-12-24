// The WordPress static files of a release (pagefeather#4489): wordpress-static.tar.gz, read with a strict tar reader, and
// put in the same assets manifest as the remote packs. Only plain files under public/ are read. A link, a device, a parent
// step or a path outside public/ refuses the whole archive. Which of the files are published is static-paths.mjs.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { staticContentType, hasStaticType } from './static-paths.mjs';

export const STATIC_ARCHIVE = 'wordpress-static.tar.gz';
export const STATIC_LIMITS = Object.freeze({
  archiveBytes: 128 * 1048576, // the compressed archive (the v0.7.2 one is 83.8 MB)
  tarBytes: 384 * 1048576,     // unpacked, headers included (v0.7.2: 189 MB)
  entries: 20000,              // files and folders together; also the Workers Free limit of files per version
  fileBytes: 25 * 1048576,     // the Workers limit per asset
  headersBytes: 16 * 1024,
});
// One file of each kind a page needs. The site check asks for these after add and update.
export const SAMPLE_PATHS = Object.freeze(['/wp-includes/css/dashicons.min.css', '/wp-includes/js/jquery/jquery.min.js', '/wp-includes/images/w-logo-blue.png']);

const bad = (m) => new Error(`${STATIC_ARCHIVE}: ${m}`);
const decoder = new TextDecoder('utf-8', { fatal: true });
const text = (buf) => {
  const end = buf.indexOf(0);
  try { return decoder.decode(end < 0 ? buf : buf.subarray(0, end)); } catch { throw bad('a name is not UTF-8'); }
};
const octal = (buf, what) => {
  const s = buf.toString('latin1').replace(/\0.*$/s, '').trim();
  if (!/^[0-7]{1,12}$/.test(s)) throw bad(`a bad ${what} field`);
  return Number.parseInt(s, 8);
};
// pax records: "<length> <key>=<value>\n". Only path changes what is read. A link or size record is refused.
function paxPath(body) {
  let at = 0, path = null;
  while (at < body.length) {
    const space = body.indexOf(32, at);
    const len = space > at ? Number(body.toString('latin1', at, space)) : NaN;
    if (!Number.isInteger(len) || len <= space - at + 1 || at + len > body.length) throw bad('a bad pax record');
    const record = text(body.subarray(space + 1, at + len - 1));
    if (record.startsWith('path=')) path = record.slice(5);
    else if (/^(linkpath|size)=/.test(record)) throw bad('a pax record that changes a link or a size');
    at += len;
  }
  return path;
}

// _headers goes into the Worker config: it is small, each rule is for a WordPress folder, and it sets only these headers.
const HEADER_NAMES = new Set(['cache-control', 'x-content-type-options']);
function headerRules(body, limits) {
  if (body.length > limits.headersBytes) throw bad('_headers is larger than allowed');
  const rules = text(body);
  for (const line of rules.split('\n')) {
    const set = line.trim();
    if (set === '' || set.startsWith('#')) continue;
    if (/^\s/.test(line)) { // a header of the path above it; "! Name" takes a header away
      if (!HEADER_NAMES.has(set.replace(/^!\s*/, '').split(':')[0].trim().toLowerCase())) throw bad('_headers sets a header that is not allowed');
      continue;
    }
    if (!/^\/wp-(admin|includes|content)\//.test(line)) throw bad('_headers has a rule for a path outside the WordPress folders');
  }
  return rules;
}

// gz: the archive bytes. Returns { files: [{ path, bytes }], headers, skipped }: path is the URL path, headers is the text
// of public/_headers or undefined, skipped counts the files that are not published, and refused names those of them
// that have a published type.
export function readStaticArchive(gz, limits = STATIC_LIMITS) {
  if (gz.byteLength > limits.archiveBytes) throw bad('larger than allowed');
  let tar;
  try { tar = gunzipSync(gz, { maxOutputLength: limits.tarBytes }); }
  catch (e) { throw bad(e && e.code === 'ERR_BUFFER_TOO_LARGE' ? 'unpacks to more than allowed' : 'not a gzip file'); }
  const files = [], seen = new Set(), refused = [];
  let headers, skipped = 0, entries = 0, longName = null, ended = false;
  for (let at = 0; at + 512 <= tar.length;) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) { ended = true; break; }
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== octal(h.subarray(148, 156), 'checksum')) throw bad('a header checksum is wrong');
    const size = octal(h.subarray(124, 136), 'size');
    const type = String.fromCharCode(h[156]);
    const next = at + 512 + Math.ceil(size / 512) * 512;
    if (next > tar.length) throw bad('it is cut off');
    const body = tar.subarray(at + 512, at + 512 + size);
    at = next;
    if (type === 'L' || type === 'x') { // the long name of the next entry (GNU tar), or its pax header (bsdtar)
      if (size > 65536) throw bad('a name header is too large');
      longName = (type === 'L' ? text(body) : paxPath(body)) ?? longName;
      continue;
    }
    if (++entries > limits.entries) throw bad('it has too many entries'); // a name header is not an entry of its own
    if (type !== '0' && type !== '\0' && type !== '5') throw bad('it holds an entry that is not a plain file or a folder');
    const prefix = h.toString('latin1', 257, 263) === 'ustar\0' ? text(h.subarray(345, 500)) : '';
    const name = longName ?? (prefix ? `${prefix}/` : '') + text(h.subarray(0, 100));
    longName = null;
    const parts = name.replace(/\/$/, '').split('/');
    if (parts[0] !== 'public' || parts.some((p) => p === '' || p === '.' || p === '..') || name.includes('\\')) throw bad('a path is not under public/. Build the bundle again with deploy/release/build-bundle.sh');
    if (type === '5') continue;
    const path = `/${parts.slice(1).join('/')}`;
    if (seen.has(path)) throw bad('it names one file twice');
    seen.add(path);
    if (path === '/_headers') { headers = headerRules(body, limits); continue; }
    if (staticContentType(path) === null) {
      skipped++;
      if (!path.startsWith('/_pf/') && hasStaticType(path)) refused.push(path);
      continue;
    }
    if (size > limits.fileBytes) throw bad(`${path} is larger than the ${limits.fileBytes} bytes a Worker asset can have`);
    files.push({ path, bytes: body });
  }
  if (!ended) throw bad('it is cut off');
  return { files, headers, skipped, refused };
}

// The set a site is given: the archive's files and the three the site check asks for.
export function staticSet(gz, limits, warn = (line) => console.error(line)) {
  const set = readStaticArchive(gz, limits);
  if (set.refused.length) warn(`${STATIC_ARCHIVE}: ${set.refused.length} files are not uploaded because of their name or folder, for example: ${set.refused.slice(0, 5).map((p) => JSON.stringify(p)).join(', ')}`);
  const samples = SAMPLE_PATHS.map((path) => {
    const f = set.files.find((x) => x.path === path);
    if (!f) throw bad(`it has no ${path}, so it is not the static files of a WordPress build`);
    return { path, type: staticContentType(path), sha256: createHash('sha256').update(f.bytes).digest('hex') };
  });
  return { ...set, samples };
}

// The archive of a local build, from its release folder. prefixes as for the packs ('a.' is approach A).
export async function loadLocalStatic(dir, prefixes) {
  const need = `Point A_PACKS_DIR (BDOSQL_PACKS_DIR for a b-dosql bundle) at the release folder of the same build; build-bundle.sh writes it next to modules`;
  if (!dir) throw new Error(`the static files of the bundle cannot be found, so the site would have no stylesheets, scripts or images. ${need}`);
  for (const p of prefixes) {
    const file = join(dir, p + STATIC_ARCHIVE);
    let st;
    try { st = await stat(file); } catch (e) { if (e && e.code === 'ENOENT') continue; throw e; }
    if (!st.isFile() || st.size > STATIC_LIMITS.archiveBytes) throw bad(`${file} is not a file of an allowed size`);
    return staticSet(await readFile(file));
  }
  throw new Error(`no ${STATIC_ARCHIVE} in ${dir}, so the site would have no stylesheets, scripts or images. ${need}`);
}

// remote (remote-packs.mjs remotePackConfig) with the static files added to its assets: one manifest, because one upload
// session replaces the whole set. set unset (no static files loaded) leaves remote as it is.
export function withStaticFiles(remote, set) {
  if (!set) return remote;
  const packs = remote.assets ? remote.assets.files : [];
  return { ...remote, assets: { files: [...packs, ...set.files], runWorkerFirst: ['/_pf/*'], publicFiles: true, headers: set.headers } };
}
