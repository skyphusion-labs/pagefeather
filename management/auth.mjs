import { createHash, randomBytes } from 'node:crypto';

export function tokenDigest(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function issueToken() {
  const token = randomBytes(32).toString('base64url');
  return { token, digest: tokenDigest(token) };
}

// Store adapters expose lookup(digest) and return the current principal and grants.
export async function authorize(store, token, { tenant, site, action }, now = Date.now()) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return { allowed: false, kind: 'unauthenticated' };
  }
  let record;
  try {
    record = await store.lookup(tokenDigest(token));
  } catch {
    return { allowed: false, kind: 'store_unavailable' };
  }
  if (!record || record.revokedAt !== null ||
      !Number.isFinite(record.expiresAt) || record.expiresAt <= now) {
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
  return { allowed: true, principal: record.principal, tenant: record.tenant };
}
