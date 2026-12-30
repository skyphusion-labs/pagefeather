// Standalone recovery uses the same SQLite dump and import endpoints as the
// WfP snapshot tool. A local backup is complete only once manifest.json exists.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, mkdtemp, open, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CF_API, cfFetch, cfRetryFetch } from './cf.mjs';
import { answerDetail, edgeWait, sendThroughEdge } from './ops.mjs';
import { isDumpSkipped, isEngineTable } from './engine-tables.mjs';

export const VERSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const FORMAT = 'pagefeather-worker-backup';
const MARKER_PREFIX = '_snapshots/worker-backup-';
const MANIFEST_MAX = 16 * 1024 * 1024;
const DB_MAX = 256 * 1024 * 1024;
// Cloudflare's REST object upload limit, in bytes.
const MEDIA_MAX = 300_000_000;
const IMPORT_PART = 1536 * 1024;
const PREFIX = 'uploads/';
const mediaHeaders = {
  contentType: 'content-type', cacheControl: 'cache-control',
  contentDisposition: 'content-disposition', contentLanguage: 'content-language',
};

function parseJson(text, error) {
  try { return JSON.parse(text); } catch { throw new Error(error); }
}

const sha = (data) => createHash('sha256').update(data).digest('hex');
const fileInfo = (data) => ({ bytes: data.length, sha256: sha(data) });
const mediaFile = (index) => 'media-' + String(index).padStart(8, '0');
const bucketPath = (ctx, bucket) => `/accounts/${ctx.acct}/r2/buckets/${bucket}/objects`;
const objectPath = (ctx, bucket, key) => `${bucketPath(ctx, bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;
const sameCounts = (a, b) => Object.keys(a).length === Object.keys(b).length
  && Object.entries(a).every(([name, rows]) => Object.hasOwn(b, name) && b[name] === rows);

function validKey(key) {
  return typeof key === 'string' && key.startsWith(PREFIX) && Buffer.byteLength(key) <= 1024
    && !/[\u0000-\u001f\u007f]/.test(key) && key.split('/').every((part) => part && part !== '.' && part !== '..');
}

function objectHeaders(metadata = {}) {
  const headers = new Headers();
  for (const [key, header] of Object.entries(mediaHeaders)) {
    const value = metadata[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !/^[\x20-\x7e]*$/.test(value)) throw new Error('Invalid media HTTP metadata.');
    headers.set(header, value);
  }
  if (metadata.contentEncoding) throw new Error('Media with an explicit Content-Encoding needs an S3 backup.');
  return headers;
}

async function readPrivate(path, limit) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > limit) throw new Error('Expected a private regular file within the size limit.');
    // A fixed-size read also bounds memory if a file grows between stat and read.
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('Backup input changed while it was read.');
    return data.subarray(0, offset);
  } finally { await fd.close(); }
}

async function responseBytes(response, max) {
  if (!response.ok || !response.body) throw new Error(`Data read failed (HTTP ${response.status}).`);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > max) throw new Error('Data exceeds the recovery size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function cfObject(ctx, method, path, { body, headers } = {}) {
  // The stock helper reads JSON. Object traffic can be binary and must not be
  // decoded or included in Cloudflare error messages.
  try { return await cfRetryFetch(CF_API + path, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(120_000),
    headers: { authorization: `Bearer ${ctx.token}`, ...headers },
  }, { fetchImpl: ctx.fetchImpl, log: () => {}, raw: method === 'GET' }); }
  catch { throw new Error(`R2 ${method} did not return a response.`); }
}

async function listObjects(ctx, bucket, prefix) {
  const base = bucketPath(ctx, bucket);
  const objects = new Map();
  const seen = new Set();
  let cursor = '';
  do {
    if (seen.has(cursor)) throw new Error('R2 repeated its inventory cursor.');
    seen.add(cursor);
    const query = new URLSearchParams({ prefix, per_page: '100' });
    if (cursor) query.set('cursor', cursor);
    const r = await cfFetch(ctx.token, 'GET', `${base}?${query}`, { fetchImpl: ctx.fetchImpl });
    if (!r.ok || r.json?.success !== true || !Array.isArray(r.result)) throw new Error(`R2 inventory failed (HTTP ${r.status}).`);
    for (const item of r.result) {
      if (typeof item?.key !== 'string' || !item.key.startsWith(prefix)
        || !Number.isSafeInteger(item.size) || item.size < 0 || typeof item.etag !== 'string' || !item.etag
        || objects.has(item.key)) throw new Error('Invalid or duplicate object in R2 inventory.');
      objects.set(item.key, item);
    }
    const info = r.json.result_info;
    cursor = info?.is_truncated === false ? '' : info?.cursor || '';
    if (info?.is_truncated && !cursor) throw new Error('R2 inventory was truncated without a cursor.');
  } while (cursor);
  return objects;
}

async function getObject(ctx, bucket, key, size, etag) {
  const r = await cfObject(ctx, 'GET', objectPath(ctx, bucket, key));
  const data = await responseBytes(r, size);
  if (data.length !== size || (etag && String(r.headers.get('etag')).replace(/^(?:W\/)?"|"$/g, '') !== etag)) {
    throw new Error('R2 object changed or the downloaded bytes did not match its inventory.');
  }
  return data;
}

async function putVerifiedObject(ctx, bucket, key, data, metadata) {
  const expected = sha(data);
  const headers = objectHeaders(metadata);
  if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
  const r = await cfObject(ctx, 'PUT', objectPath(ctx, bucket, key), { body: data, headers: Object.fromEntries(headers) });
  const answer = await r.json().catch(() => null);
  if (!r.ok || answer?.success !== true) throw new Error(`R2 upload failed (HTTP ${r.status}).`);
  if (sha(await getObject(ctx, bucket, key, data.length)) !== expected) throw new Error('R2 did not return the bytes just uploaded.');
}

async function siteRequest(site, path, token, io, body) {
  const method = body === undefined ? 'GET' : 'POST';
  try {
    return await (io.siteFetchImpl || globalThis.fetch)(site.origin + path, {
      method, body, redirect: 'manual', signal: AbortSignal.timeout(120_000),
      // #3807: the edge names its refusal only for accept: application/json.
      headers: { 'x-spike-token': token, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/x-ndjson' }) },
    });
  } catch { throw new Error(`Site ${method} ${path.split('?')[0]} did not answer.`); }
}

async function sqliteCounts(site, token, io) {
  const r = await siteRequest(site, '/_dbcounts', token, io);
  if (!r.ok) throw new Error(`Data read failed (HTTP ${r.status}).${await answerDetail(r, null, [token])}`);
  const raw = await responseBytes(r, MANIFEST_MAX);
  const data = parseJson(raw, 'Invalid SQLite row count response.');
  if (!countsAreValid(data.rows)) throw new Error('The site did not return valid SQLite row counts.');
  return data.rows;
}

function countsAreValid(data) {
  return data && typeof data === 'object' && !Array.isArray(data)
    && Object.values(data).every((v) => Number.isSafeInteger(v) && v >= 0);
}

// #4984: a site does not load the request-frame tables of an old dump, and a new dump has none. Both sides of each
// comparison leave them out.
function dataCounts(counts) {
  const data = Object.create(null);
  for (const [name, rows] of Object.entries(counts)) if (!isDumpSkipped(name)) data[name] = rows;
  return data;
}
const sameData = (a, b) => sameCounts(dataCounts(a), dataCounts(b));

// #5135: a backup made before the dump put UNIQUE indexes first has them after the rows, and a child row whose
// foreign key points at one is then refused. Move them in the restore copy only; the backup bytes stay.
function uniqueFirst(lines) {
  let firstRow = -1, lastTable = -1;
  const late = new Set();
  for (let i = 0; i < lines.length; i++) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { break; } // sqliteDump refuses the line
    if (entry?.end === true) break; // a record after the end record stays there, and is refused
    const sql = typeof entry?.sql === 'string' ? entry.sql : '';
    if (/^CREATE\s+TABLE\b/i.test(sql)) lastTable = i;
    else if (firstRow < 0 && /^INSERT\s+INTO\b/i.test(sql)) firstRow = i;
    else if (firstRow >= 0 && /^CREATE\s+UNIQUE\s+INDEX\b/i.test(sql)) late.add(i);
  }
  if (!late.size || lastTable < 0 || lastTable >= firstRow) return lines;
  return [...lines.slice(0, lastTable + 1), ...[...late].map((i) => lines[i]),
    ...lines.filter((_, i) => i > lastTable && !late.has(i))];
}

function sqliteDump(data) {
  // Keep original lines and parameters. Parsing them to count rows must not
  // round large values again or rebuild the runtime's blob representation.
  const sql = new TextDecoder('utf-8', { fatal: true }).decode(data);
  if (!sql.endsWith('\n')) throw new Error('SQLite backup did not end on a record boundary.');
  const lines = uniqueFirst(sql.trimEnd().split('\n'));
  let end;
  const counts = Object.create(null);
  // #5084: tables whose rows hold a whole number that JavaScript may have rounded, in a backup without the mark.
  const large = new Set();
  const parts = [];
  let part = [], size = 0, rows = 0;
  for (const line of lines) {
    const entry = parseJson(line, 'Invalid SQLite backup record.');
    const bytes = Buffer.byteLength(line) + 1;
    if (bytes > IMPORT_PART) throw new Error('A SQLite backup statement exceeds the restore part limit.');
    if (!entry || entry.error || end) throw new Error('SQLite backup contains an error or unexpected trailing records.');
    if (entry.end === true) end = entry;
    else {
      if (typeof entry.sql !== 'string') throw new Error('Invalid SQLite backup statement.');
      const table = /^CREATE TABLE (?:IF NOT EXISTS )?("(?:""|[^"])+"|`[^`]+`|\[[^\]]+\]|\w+)/i.exec(entry.sql)?.[1];
      const insert = /^INSERT INTO ("(?:""|[^"])+"|`[^`]+`|\w+) /i.exec(entry.sql)?.[1];
      if (table) {
        const name = /^"|`|\[/.test(table) ? table.slice(1, -1).replaceAll('""', '"') : table;
        if (name in counts) throw new Error('A SQLite backup contains a duplicate table.');
        counts[name] = 0;
      } else if (insert) {
        const name = /^"|`/.test(insert) ? insert.slice(1, -1).replaceAll('""', '"') : insert;
        if (!(name in counts) || !Array.isArray(entry.params)) throw new Error('A SQLite row names an unknown table.');
        counts[name]++;
        rows++;
        if (!isDumpSkipped(name) && entry.params.some((v) => Number.isInteger(v) && Math.abs(v) > Number.MAX_SAFE_INTEGER && Math.abs(v) < 1e21)) large.add(name);
      } else if (!/^CREATE (?:(?:UNIQUE )?INDEX|VIEW|TRIGGER)\b/i.test(entry.sql)) {
        throw new Error('A SQLite backup contains an unsupported statement.');
      }
    }
    if (part.length && size + bytes > IMPORT_PART) {
      parts.push(part.join('\n') + '\n');
      part = [];
      size = 0;
    }
    part.push(line);
    size += bytes;
  }
  if (!end || end.rows !== rows || !('wp_posts' in counts) || !('wp_options' in counts) || !('wp_users' in counts)) {
    throw new Error('SQLite backup is incomplete or lacks the standalone WordPress tables.');
  }
  // pagefeather#4869: a site counts its tables in the same copy. Counts that are there must be right.
  const sameCopy = Object.hasOwn(end, 'counts');
  if (sameCopy && !(countsAreValid(end.counts) && sameCounts(counts, end.counts))) throw new Error('SQLite export rows do not match the counts of the same copy. The export is short or damaged. Take the backup again. If it fails again, the site database needs a look before you rely on a backup of it.');
  parts.push(part.join('\n') + '\n');
  return { rounded: end.ints === 'exact' ? [] : [...large].sort(), parts, counts, sameCopy };
}

function checkFile(info, max) {
  return info && Number.isSafeInteger(info.bytes) && info.bytes >= 0
    && info.bytes <= max && typeof info.sha256 === 'string' && SHA256.test(info.sha256);
}

async function checkedFile(path, info, limit) {
  const data = await readPrivate(path, limit);
  if (data.length !== info.bytes || sha(data) !== info.sha256) throw new Error('Backup bytes did not match the manifest.');
  return data;
}

async function privateWrite(path, data) {
  await writeFile(path, data, { flag: 'wx', mode: 0o600 });
}

function backupReport(manifest) {
  return {
    accountId: manifest.site.accountId, name: manifest.site.name,
    database: manifest.database.kind, verifiedAt: manifest.verifiedAt,
    databaseBytes: manifest.database.bytes, objects: manifest.media.length,
    mediaBytes: manifest.media.reduce((sum, file) => sum + file.bytes, 0),
  };
}

export async function workerBackup(ctx, a, site, io, mysql) {
  const directory = resolve(a.backupOut);
  const token = a.tokenFile ? (await readPrivate(resolve(a.tokenFile), 1024)).toString('utf8').trim() : null;
  if (site.kind === 'wp' && !/^[\x21-\x7e]{16,256}$/.test(token || '')) throw new Error('SQLite backup requires the private site --token-file.');
  await mkdir(directory, { mode: 0o700 });
  try {
    const inventory = await listObjects(ctx, site.bucket, PREFIX);
    for (const r of inventory.values()) {
      if (!validKey(r.key) || r.size > MEDIA_MAX || r.ssec) throw new Error('A media object has an unsupported key, size or encryption setting.');
      objectHeaders(r.http_metadata);
    }
    const database = site.kind === 'wp'
      ? await backupSqlite(site, token, io)
      : await mysql.dump();
    const dataFile = join(directory, 'database');
    const { data, ...databaseInfo } = database;
    await privateWrite(dataFile, data);
    const db = { ...databaseInfo, kind: site.kind, ...fileInfo(data) };
    await checkedFile(dataFile, db, DB_MAX);
    const media = [];
    for (const obj of inventory.values()) {
      const bytes = await getObject(ctx, site.bucket, obj.key, obj.size, obj.etag);
      const path = join(directory, mediaFile(media.length));
      const entry = { key: obj.key, metadata: obj.http_metadata || {}, ...fileInfo(bytes) };
      await privateWrite(path, bytes);
      await checkedFile(path, entry, MEDIA_MAX);
      media.push(entry);
    }
    const after = await listObjects(ctx, site.bucket, PREFIX);
    if (after.size !== inventory.size || [...inventory].some(([key, before]) => after.get(key)?.etag !== before.etag)) {
      throw new Error('Media changed during backup. Pause all site writes and start a new backup.');
    }
    const manifest = {
      format: FORMAT, schema: 1, verifiedAt: new Date().toISOString(),
      site: { accountId: ctx.acct, name: a.name, origin: site.origin }, database: db, media,
    };
    const encoded = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    if (encoded.length > MANIFEST_MAX) throw new Error('The backup manifest exceeds the size limit.');
    const pending = join(directory, '.manifest.pending');
    const manifestInfo = fileInfo(encoded);
    await privateWrite(pending, encoded);
    await checkedFile(pending, manifestInfo, MANIFEST_MAX);
    await link(pending, join(directory, 'manifest.json'));
    await unlink(pending).catch(() => {});
    const manifestSha256 = manifestInfo.sha256;
    const report = { ...backupReport(manifest), manifestSha256 };
    const marker = `${MARKER_PREFIX}${site.name}-${manifest.verifiedAt.replace(/[^0-9]/g, '')}-${manifestSha256}.json`;
    try {
      await putVerifiedObject(ctx, site.bucket, marker, Buffer.from(JSON.stringify(report)), { contentType: 'application/json' });
    } catch {
      io.out(JSON.stringify({ ...report, directory, inspection: 'unrecorded' }, null, 2));
      throw new Error('The local backup is verified. Cloudflare could not store and verify its inspection record.');
    }
    io.out(JSON.stringify({ ...report, directory, inspection: 'recorded' }, null, 2));
    return 0;
  } catch (e) {
    if (e.message.startsWith('The local backup is verified.')) throw e;
    throw new Error(`Backup stopped before verification. The private directory has no completed manifest. ${e.message}`);
  }
}

async function backupSqlite(site, token, io) {
  const data = await responseBytes(await siteRequest(site, '/_dbexport?counts=1', token, io), DB_MAX);
  const { counts, sameCopy } = sqliteDump(data);
  // An older site sends no counts. The only check left is a later count, which a write in between also fails.
  if (!sameCopy && !sameData(counts, await sqliteCounts(site, token, io))) throw new Error('SQLite row counts changed during backup. A write on the site or a short export does this, and this site build cannot say which. Run pagefeather site update <name> for the site, then take the backup again. Or stop all visitor and cron writes and take it again.');
  return { data, counts };
}

export async function inspectWorkerBackup(ctx, site) {
  const prefix = MARKER_PREFIX + site.name + '-';
  const inventory = await listObjects(ctx, site.bucket, prefix);
  const keys = [...inventory.keys()].filter((key) =>
    /^[0-9]{17}-[0-9a-f]{64}\.json$/.test(key.slice(prefix.length))).sort();
  if (!keys.length) return { backup: { state: 'unrecorded' } };
  const key = keys.at(-1);
  const { size, etag } = inventory.get(key);
  if (size > 4096) throw new Error('The latest backup inspection record is too large.');
  const report = parseJson(await getObject(ctx, site.bucket, key, size, etag), 'Invalid backup inspection record.');
  if (report.accountId !== ctx.acct || report.name !== site.name || report.database !== site.kind
    || !checkFile({ bytes: report.databaseBytes, sha256: report.manifestSha256 }, DB_MAX)
    || !Number.isSafeInteger(report.objects) || report.objects < 0 || !Number.isSafeInteger(report.mediaBytes) || report.mediaBytes < 0
    || !key.endsWith(`-${report.manifestSha256}.json`) || !Number.isFinite(Date.parse(report.verifiedAt))) {
    throw new Error('The latest backup inspection record does not match this site.');
  }
  const { verifiedAt, database, databaseBytes, objects, mediaBytes, manifestSha256 } = report;
  return { backup: { state: 'verified', verifiedAt, database, databaseBytes, objects, mediaBytes, manifestSha256 } };
}

export async function withRestoreBackup(a, run) {
  const input = resolve(a.backupFrom);
  const directory = await mkdtemp(join(tmpdir(), 'pagefeather-worker-restore-'));
  try {
    let manifest;
    try { manifest = JSON.parse(await readPrivate(join(input, 'manifest.json'), MANIFEST_MAX)); }
    catch { throw new Error('Cannot read a private, complete backup manifest.'); }
    const db = manifest?.database;
    if (manifest?.format !== FORMAT || manifest.schema !== 1 || !['wp', 'a'].includes(db?.kind)
      || !checkFile(db, DB_MAX) || !countsAreValid(db.counts) || !Array.isArray(manifest.media)
      || !manifest.site || typeof manifest.site.origin !== 'string' || !Number.isFinite(Date.parse(manifest.verifiedAt))) {
      throw new Error('Incompatible or incomplete standalone backup manifest.');
    }
    const data = await checkedFile(join(input, 'database'), db, DB_MAX);
    let sqlite;
    if (db.kind === 'a' && !data.subarray(-256).toString('utf8').includes('-- Dump completed on ')) {
      throw new Error('The MySQL dump is incomplete.');
    }
    if (db.kind === 'wp') {
      sqlite = sqliteDump(data);
      if (!sameData(sqlite.counts, db.counts)) throw new Error('SQLite backup counts did not match the manifest.');
    }
    const keys = new Set();
    for (const [i, media] of manifest.media.entries()) {
      if (!checkFile(media, MEDIA_MAX) || !validKey(media.key) || keys.has(media.key)) throw new Error('Invalid or duplicate media in backup.');
      objectHeaders(media.metadata);
      keys.add(media.key);
      const name = mediaFile(i);
      await privateWrite(join(directory, name), await checkedFile(join(input, name), media, MEDIA_MAX));
    }
    return await run({ manifest, data, sqlite, directory });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function restoreWorkerData(ctx, backup, site, token, io, mysql) {
  const { manifest } = backup;
  if ((await listObjects(ctx, site.bucket, PREFIX)).size) throw new Error('The restore target already holds media.');
  if (site.kind === 'wp') {
    // Wait for the new Worker to be reachable without posting to an uncertain
    // route. Import writes are never retried on an ambiguous response. The edge
    // refusal is not ambiguous: the Worker did not get the request (#3807).
    // A read: it is asked again after any bad answer, for the same time limit as a refused write.
    const edge = edgeWait({ sleep: io.sleep, now: io.now });
    const first = await edge.repeat(async () => {
      try { return { rows: await sqliteCounts(site, token, io) }; } catch (error) { return { error }; }
    }, (answer) => answer.error);
    if (first.error) throw first.error;
    const initial = first.rows;
    // #3807: a visit before this check can make the engine's own tables. They are not data.
    if (!Object.keys(initial).every(isEngineTable)) throw new Error('The SQLite target database is not empty.');
    // The runtime's first non-append request checks emptiness atomically, by the same
    // rule. No restore sends replace=1. The runtime drops only the engine's own tables
    // (engine-tables.mjs), in the transaction of that part. A table, view or trigger of
    // any other name refuses the part: no row of such a table is dropped.
    let restored;
    for (const [i, part] of backup.sqlite.parts.entries()) {
      const { res, text } = await sendThroughEdge(() => siteRequest(site, i ? '/_dbimport?append=1' : '/_dbimport', token, io, part), edge);
      const body = text ?? await res.text().catch(() => '');
      let result = null;
      try { result = JSON.parse(body); } catch { /* not the answer of the runtime */ }
      if (!res.ok || result?.ok !== true) {
        throw new Error(`SQLite restore part ${i + 1} did not verify (HTTP ${res.status}).${await answerDetail(res, body, [token])} Inspect the fresh target before retrying.`);
      }
      restored = result.rows;
    }
    // #4984: the counts of the last part, read in its transaction. A later read would count what a visit wrote.
    if (!countsAreValid(restored) || !sameData(manifest.database.counts, restored)) throw new Error('Restored SQLite row counts do not match.');
  } else {
    await mysql.restore(backup.data, manifest.database);
  }
  for (const [i, media] of manifest.media.entries()) {
    const data = await checkedFile(join(backup.directory, mediaFile(i)), media, MEDIA_MAX);
    await putVerifiedObject(ctx, site.bucket, media.key, data, media.metadata);
  }
  return { database: manifest.database.kind, objects: manifest.media.length, sourceRetained: true };
}

export function resourceBindings(bindings) {
  return bindings.filter((b) => !['plain_text', 'json', 'secret_text', 'assets'].includes(b.type))
    .map((b) => JSON.stringify(Object.entries(b).sort(([a], [z]) => a.localeCompare(z)))).sort().join('\n');
}

export async function rollbackWorker(ctx, a, active, assertCurrent, readActive) {
  const base = `/accounts/${ctx.acct}/workers/scripts/${a.name}`;
  if (active.id !== a.version) {
    const candidate = await cfFetch(ctx.token, 'GET', `${base}/versions/${a.version}`, { fetchImpl: ctx.fetchImpl });
    if (!candidate.ok || !Array.isArray(candidate.result?.resources?.bindings)) throw new Error('Rollback could not read that version of this Worker.');
    if (resourceBindings(candidate.result.resources.bindings) !== resourceBindings(active.bindings)) {
      throw new Error('Rollback refused because the requested version changes resource bindings.');
    }
    await assertCurrent();
    const change = await cfFetch(ctx.token, 'POST', `${base}/deployments`, {
      fetchImpl: ctx.fetchImpl,
      body: { strategy: 'percentage', versions: [{ version_id: a.version, percentage: 100 }] },
    });
    if (!change.ok || change.json?.success !== true) throw new Error(`Cloudflare refused the deployment (HTTP ${change.status}).`);
  }
  if (!(await readActive())) throw new Error('The requested version is not yet confirmed active. Inspect deployments before retrying.');
  return { name: a.name, previousVersion: active.id, version: a.version, data: 'retained' };
}
