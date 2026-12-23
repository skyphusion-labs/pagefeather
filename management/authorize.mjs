// Store adapters expose lookup(digest) and return the current principal and grants.
export async function authorize(store, token, scope, now) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return { allowed: false, kind: 'unauthenticated' };
  }
  try {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    return await authorizeDigest(store, digest, scope, now);
  } catch {
    return { allowed: false, kind: 'store_unavailable' };
  }
}

// The caller of a token in one tenant, with all its grants there. A route that needs no
// one grant uses this. Another tenant and an unknown tenant give the same kind.
export async function callerGrants(store, token, tenant, now) {
  let grants;
  const one = await authorize({ async lookup(digest) {
    const record = await store.lookup(digest);
    grants = record?.grants;
    // A grant of the tenant that no store holds, so that each valid token of it passes.
    return Array.isArray(grants) ? { ...record, grants: [...grants, { site: null, action: 'caller' }] } : record;
  } }, token, { tenant, site: null, action: 'caller' }, now);
  return one.allowed ? { ...one, grants } : one;
}

// Internal only. A digest is never a public authentication mechanism.
export async function authorizeDigest(store, digest, { tenant, site, action }, now) {
  let record;
  try {
    record = await store.lookup(digest);
  } catch {
    return { allowed: false, kind: 'store_unavailable' };
  }
  if (!record || record.revokedAt !== null ||
      !Number.isFinite(record.expiresAt) || record.expiresAt <= (now ?? Date.now())) {
    return { allowed: false, kind: 'unauthenticated' };
  }
  const nonempty = value => typeof value === 'string' && value.length > 0;
  if (!nonempty(record.tenant) || !nonempty(record.principal) ||
      !Array.isArray(record.grants) || record.grants.some(grant =>
        !grant || typeof grant !== 'object' || !nonempty(grant.action) ||
        !(grant.site === null || nonempty(grant.site)))) {
    return { allowed: false, kind: 'store_unavailable' };
  }
  if (!nonempty(tenant) || record.tenant !== tenant || !nonempty(action) ||
      !(site === null || nonempty(site)) || !record.grants.some(grant =>
        grant.action === action && grant.site === site)) {
    return { allowed: false, kind: 'forbidden' };
  }
  return { allowed: true, digest, principal: record.principal, tenant: record.tenant };
}
