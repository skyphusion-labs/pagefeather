// Provisioning core, the site registry (#154). The registry IS the KV site map:
// each site is one entry, keyed by its hostname, whose value carries the
// dispatcher fields PLUS kind ('wp' | 'shop') and the per-site resources the
// provisioner created (buckets, the token id). Extending the existing
// wp-wfp-sites map is the light option from #154; a separate store is the
// alternative if the map grows noisy. All helpers are callable from the CLI or
// a provisioning Worker through the same ctx { acct, token, fetchImpl? }.
import { cfFetch, opError } from './cf.mjs';
import { writeKVMapEntry } from './ops.mjs';

// Record (or replace) a site. entry = { script, kind, outbound?, cpuMs?,
// subRequests?, resources?, build? }. Idempotent (PUT replaces).
export async function upsertSite(ctx, { kvId, hostname, entry }) {
  await writeKVMapEntry(ctx, { kvId, key: hostname, value: entry });
  return { hostname };
}

// Read one site's entry, or null when absent.
export async function readSite(ctx, { kvId, hostname }) {
  const r = await cfFetch(ctx.token, 'GET',
    `/accounts/${ctx.acct}/storage/kv/namespaces/${kvId}/values/${encodeURIComponent(hostname)}`,
    { fetchImpl: ctx.fetchImpl });
  if (r.status === 404) return null;
  if (!r.ok) throw opError('readSite', hostname, r);
  try { return JSON.parse(r.raw); } catch { return null; }
}

// List the hostnames in the map (optionally by prefix).
export async function listSites(ctx, { kvId, prefix } = {}) {
  const path = `/accounts/${ctx.acct}/storage/kv/namespaces/${kvId}/keys`;
  const query = new URLSearchParams();
  if (prefix) query.set('prefix', prefix);
  const names = [];
  const cursors = new Set();
  while (true) {
    const r = await cfFetch(ctx.token, 'GET', query.size ? `${path}?${query}` : path, { fetchImpl: ctx.fetchImpl });
    if (!r.ok || r.json?.success === false) throw opError('listSites', prefix || '*', r);
    if (!Array.isArray(r.result) || r.result.some((key) => typeof key?.name !== 'string')) {
      throw new Error('listSites: the KV API returned an invalid key list');
    }
    for (const { name } of r.result) names.push(name);
    const cursor = r.json?.result_info?.cursor;
    if (cursor == null || cursor === '') return names;
    if (typeof cursor !== 'string') throw new Error('listSites: the KV API returned an invalid cursor');
    if (cursors.has(cursor)) throw new Error('listSites: the KV API returned a repeated cursor');
    cursors.add(cursor);
    query.set('cursor', cursor);
  }
}

// Remove a site's entry (idempotent: a missing key is success).
export async function removeSite(ctx, { kvId, hostname }) {
  const r = await cfFetch(ctx.token, 'DELETE',
    `/accounts/${ctx.acct}/storage/kv/namespaces/${kvId}/values/${encodeURIComponent(hostname)}`,
    { fetchImpl: ctx.fetchImpl });
  if (!r.ok && r.status !== 404) throw opError('removeSite', hostname, r);
  return { hostname, removed: true };
}


// Merge fields into an existing site entry (read, merge, write). Used to fold a
// custom hostname into a site after provisioning: patch =
//   { domainOwner: 'agency' | 'customer',   // who holds the domain (anti-hostage)
//     customHostname: '<host>',
//     customHostnameId: '<ch id>',
//     customHostnameState: 'pending' | 'active' }
// A customer-owned (delegated) domain means we never touch their DNS and they
// can repoint away any time; an agency-owned (managed) domain is one we control.
export async function updateSite(ctx, { kvId, hostname, patch }) {
  // pagefeather#1782: never write an entry that could not be read. KV is eventually consistent, so a read made just
  // after a write can answer 404; merging into {} would replace the whole entry with the patch alone (no script, and
  // the site then answers 500 bad-entry). A partial entry is worse than a failed update: throw, the caller retries.
  const cur = await readSite(ctx, { kvId, hostname });
  if (!cur || typeof cur !== 'object') throw new Error(`updateSite: no readable entry for ${hostname}; nothing was written (the map may not have caught up yet, try again)`);
  const entry = { ...cur, ...patch };
  await writeKVMapEntry(ctx, { kvId, key: hostname, value: entry });
  return entry;
}
