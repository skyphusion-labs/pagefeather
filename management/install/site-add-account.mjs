// What one site add can have left in the Cloudflare account, and the removal of it (#4331).
// A read that failed is never read as "not there". Only a resource that holds the nonce or
// the tag of the add is deleted (SM-18), and each one is read back as gone (SM-20).
import { cfFetch } from '../../deploy/provision/cf.mjs';
import { deleteSiteResource } from '../../deploy/provision/ops.mjs';
import { ABSENT_GAP_MS, PROBE_PREFIX, READBACK_BOUND_MS, TAG, isEmptyReservation, listInventory, mediaBucketFor, ocKvTitleFor }
  from '../../deploy/provision/standalone.mjs';

export { ABSENT_GAP_MS };
export const attemptTag = nonce => 'pagefeather-add-' + nonce;
const NONCE = '[0-9a-f]{20}';
const POLL_MS = 2000;

async function get(ctx, path) {
  try { return await cfFetch(ctx.token, 'GET', path, { fetchImpl: ctx.fetchImpl }); }
  catch { return { status: 0, ok: false, result: null, json: null }; }
}

// pagefeather#4505: the lists can omit a Worker that is deployed, so the site name can be a live site. Its settings read
// says "empty" (a reserved name, the rule of the CLI), "absent" (no such name), "deployed", or nothing sure.
export async function settingsState(ctx, site) {
  const reply = await get(ctx, `/accounts/${ctx.acct}/workers/scripts/${site}/settings`);
  if (isEmptyReservation(reply)) return 'empty';
  if (reply.status === 404 && reply.json?.errors?.some(item => item.code === 10007)) return 'absent';
  return reply.status === 200 ? 'deployed' : 'unconfirmed';
}

// Every page of the bucket list, or null. R2 gives the list inside "buckets" and a cursor.
async function buckets(ctx, prefix) {
  const names = [], seen = new Set();
  let cursor = '';
  for (;;) {
    if (seen.has(cursor) || seen.size >= 1000) return null;
    seen.add(cursor);
    const query = new URLSearchParams({ name_contains: prefix, per_page: '1000' });
    if (cursor) query.set('cursor', cursor);
    const reply = await get(ctx, `/accounts/${ctx.acct}/r2/buckets?${query}`);
    const page = reply.ok ? reply.result?.buckets : null;
    if (!Array.isArray(page) || page.some(item => typeof item?.name !== 'string')) return null;
    names.push(...page.map(item => item.name));
    cursor = reply.json?.result_info?.cursor || '';
    if (!cursor) return names;
  }
}

const tagged = (tags, nonce) => Boolean(nonce) && Array.isArray(tags) && tags.includes(attemptTag(nonce));

// One reading of the account by exact name, by nonce grammar and by probe grammar.
// answered is false when one read did not answer. nonce is null when no record of the add
// holds one: then nothing is "ours", and each probe of the account is named.
export async function readAccount(ctx, site, nonce) {
  const found = [], problems = [];
  const account = `/accounts/${ctx.acct}`;
  const named = base => new RegExp(`^${base}(-${NONCE})?$`);
  const carries = (name, base) => Boolean(nonce) && name === `${base}-${nonce}`;

  const scripts = await listInventory(ctx, `${account}/workers/scripts`);
  if (!scripts) problems.push('the Worker list');
  const worker = scripts?.some(script => script?.id === site);
  if (worker) {
    const settings = await get(ctx, `${account}/workers/scripts/${site}/settings`);
    const tags = settings.ok && Array.isArray(settings.result?.tags) ? settings.result.tags : null;
    if (!tags) problems.push('the tags of the Worker');
    const attempts = (tags ?? []).filter(tag => new RegExp(`^${attemptTag(NONCE)}$`).test(tag)).length;
    found.push({ kind: 'worker', name: site, ours: tagged(tags, nonce), mark: Boolean(tags?.includes(TAG)), attempts });
  }
  for (const script of scripts ?? []) {
    const name = script?.id;
    if (typeof name !== 'string' || !new RegExp(`^${PROBE_PREFIX}${NONCE}$`).test(name)) continue;
    // With a nonce, another probe has neither the name nor the nonce of this add.
    if (nonce && name !== PROBE_PREFIX + nonce) continue;
    found.push({ kind: 'probe', name, ours: Boolean(nonce) });
  }

  const reservations = await listInventory(ctx, `${account}/workers/workers?per_page=100`);
  if (!reservations) problems.push('the Worker reservations');
  // A deployed Worker is in this list too. It is then named one time, above.
  for (const item of worker ? [] : reservations ?? []) {
    if (item?.name !== site) continue;
    found.push({ kind: 'reservation', name: site, id: item.id, ours: tagged(item.tags, nonce) && typeof item.id === 'string' });
  }

  const media = mediaBucketFor(site), title = ocKvTitleFor(site);
  const namespaces = await listInventory(ctx, `${account}/storage/kv/namespaces?per_page=100`);
  if (!namespaces) problems.push('the KV namespace list');
  for (const item of namespaces ?? []) {
    if (typeof item?.title !== 'string' || !named(title).test(item.title)) continue;
    found.push({ kind: 'kv', name: item.title, id: item.id, ours: carries(item.title, title) });
  }
  const names = await buckets(ctx, media);
  if (!names) problems.push('the R2 bucket list');
  for (const name of names ?? []) {
    if (named(media).test(name)) found.push({ kind: 'bucket', name, ours: carries(name, media) });
  }
  return { answered: problems.length === 0, problems, found };
}

// The order: the Worker first, so that nothing still binds the data when it goes.
const ORDER = ['worker', 'reservation', 'kv', 'bucket', 'probe'];

// Delete each resource of this add in one reading, then read until none of them is there.
// The reply of a delete is not the proof. Resolves to the resources that are still there,
// or null when the account did not answer in the time.
export async function removeOwn(ctx, site, nonce, reading, sleep) {
  const own = reading.found.filter(item => item.ours).sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  for (const item of own) {
    try { await deleteSiteResource(ctx, item); } catch { /* The read back decides. */ }
  }
  for (let waited = 0; ; waited += POLL_MS) {
    const now = await readAccount(ctx, site, nonce);
    const left = now.answered ? now.found.filter(item => item.ours) : null;
    if (left?.length === 0 || waited >= READBACK_BOUND_MS) return left;
    await sleep(POLL_MS);
  }
}
