// The run record and the rules for a resource that costs or can leak
// (TM-MS1221 addendum 1, A1 to A7). The record holds two secrets, the key of
// the test Worker and the token of the test database, so it has mode 600 and
// stays outside the repository.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PREFIX = 'ms1221-race-';
// The start of the database name of a live operator suite run.
export const SUITE_PREFIX = 'ms1223-';
// A provider can show a deleted resource for a short time.
export const PROOF_TRIES = 10;
export const PROOF_WAIT = 2000;
const repository = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));

export class Stop extends Error {}
// The run did not start, and nothing was created. This is no result of a test.
export class NotRun extends Stop {}

export function outside(path) {
  const full = join(realpathSync(dirname(resolve(path))), basename(path));
  const from = relative(repository, full);
  if (from !== '..' && !from.startsWith('..' + sep) && !isAbsolute(from)) throw new Stop('This file must be outside the repository');
  return full;
}

function flush(path, text) {
  const next = path + '.next';
  const file = openSync(next, 'w', 0o600);
  try { writeSync(file, text); fsyncSync(file); } finally { closeSync(file); }
  renameSync(next, path);
  const dir = openSync(dirname(path), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

export function newRecord(path, data) {
  path = outside(path);
  if (existsSync(path)) throw new Stop('The run record exists. Use down for that run, and a new file for a new run');
  return open(path, { version: 1, ...data, secrets: {} });
}
export const loadRecord = path => open(outside(path), JSON.parse(readFileSync(path, 'utf8')));

function open(path, data) {
  const record = { data, save() { flush(path, JSON.stringify(data, null, 2) + '\n'); } };
  record.save();
  return record;
}

// One planned resource: { type, name, state, id }. State: planned, sent,
// created, refused, unknown, deleting, deleted.
// send() resolves to { status, id }. status 0 means that no reply arrived.
export async function create(record, resource, send) {
  if (resource.state !== 'planned') throw new Stop('This resource was sent before. It is never sent again');
  resource.state = 'sent';
  record.save();
  const { status, id, ...more } = await send();
  if (status >= 200 && status < 300 && id) {
    Object.assign(resource, { state: 'created', id }, more);
    record.save();
    return;
  }
  // Only a refusal proves that the provider created nothing. 408 is a timeout.
  resource.state = status >= 400 && status < 500 && status !== 408 ? 'refused' : 'unknown';
  if (resource.state === 'unknown') resource.lost = true;
  record.save();
  throw new Stop(resource.state === 'refused' ? `The create of ${resource.name} was refused with status ${status}`
    : `The reply to the create of ${resource.name} was lost. It is a possible leftover, not confirmed`);
}

// provider: { read(resource) -> { status, owned }, remove(resource) -> status,
//   control() -> status of a call that needs the key, credential: a digest of the key }
export async function remove(record, resource, provider, wait = ms => new Promise(done => setTimeout(done, ms))) {
  const { type, name } = resource;
  const proof = resource.proof ??= {};
  const save = state => { resource.state = state; record.save(); return { type, name, state, proof }; };
  if (['planned', 'refused', 'deleted'].includes(resource.state)) return { type, name, state: resource.state, proof };
  // A lost create reply can leave a resource with no id. No command can find it.
  if (!resource.id) return save('unknown');
  const found = await provider.read(resource), seen = found.status === 200;
  if (seen) {
    if (!found.owned) { proof.owned = false; return save('created'); }
    proof.owned = true;
    proof.before = 200;
    resource.readWith = provider.credential;
    save('deleting');
    await provider.remove(resource);
  } else {
    // This process did not see the resource. An earlier 200 in the record counts
    // only for the same key, because another account gives 404 for each ID. And
    // the key must work now, before the read below.
    if (proof.before !== 200) { proof.before = found.status; return save(resource.state); }
    if (!provider.credential || resource.readWith !== provider.credential) return save(resource.state);
    proof.control = await provider.control();
    if (proof.control !== 200) return save(resource.state);
  }
  for (let i = 0; i < PROOF_TRIES; i++) {
    proof.after = (await provider.read(resource)).status;
    if (proof.after === 404) break;
    await wait(PROOF_WAIT);
  }
  proof.control = await provider.control();
  if (proof.after !== 404 || proof.control !== 200) return save('deleting');
  if (seen) resource.provenInOneProcess = true;
  // A lost create can still arrive after this delete. Only a person can close it (A5).
  return save(resource.lost ? 'unknown' : 'deleted');
}

// Delete all resources of the record, the newest first. Never uses a list to
// find work: a list result is only a hint, and only counts if it showed a known id (N29).
export async function teardown(record, provider, wait) {
  const { resources } = record.data;
  const listed = async () => {
    const lists = await provider.lists();
    return Object.fromEntries(resources.filter(r => r.id && !['planned', 'refused'].includes(r.state)).map(r => [r.name, lists[r.type] ? lists[r.type].includes(r.id) : null]));
  };
  const before = await listed();
  const result = [];
  for (const resource of [...resources].reverse()) {
    try { result.push(await remove(record, resource, provider, wait)); }
    catch { result.push({ type: resource.type, name: resource.name, state: resource.state, proof: resource.proof ?? {} }); }
  }
  const after = await listed();
  for (const row of result) {
    row.list = before[row.name] !== true ? 'unproven, not used'
      : after[row.name] === false ? 'proven, and it no longer shows the resource' : 'still shows the resource';
    if (row.list === 'still shows the resource' && row.state === 'deleted') row.state = 'deleting';
  }
  const witness = resources.some(r => !['planned', 'refused'].includes(r.state)) ? await provider.witness() : { confirmed: true, outcome: 'no secret was recorded' };
  record.data.witness = witness;
  record.save();
  const gone = result.every(r => ['planned', 'refused', 'deleted'].includes(r.state)) && witness.confirmed;
  const unknown = result.filter(r => r.state === 'unknown').map(r => r.name);
  return { result, witness, gone, unknown };
}
