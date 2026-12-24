// query(sql, parameters) returns rows. Use a parameterized driver for each backend.
// live is an optional fixed SQL condition that the token must also meet.
export function authStore(query, live = '') {
  return {
    // The site records of one tenant.
    async sites(tenant) {
      return (await query('SELECT id, state FROM sites WHERE tenant = ? ORDER BY id', [tenant]))
        .map(({ id, state }) => ({ id, state }));
    },
    async lookup(digest) {
      const rows = await query(
        'SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?' + live,
        [digest],
      );
      if (rows.length !== 1) return null;
      const token = rows[0];
      if (!['tenant', 'principal', 'expires_at', 'revoked_at'].every(key => Object.hasOwn(token, key))) {
        throw new Error('Invalid token row');
      }
      const grants = await query(
        'SELECT site, action FROM grants WHERE tenant = ? AND principal = ?',
        [token.tenant, token.principal],
      );
      return {
        tenant: token.tenant, principal: token.principal,
        expiresAt: token.expires_at, revokedAt: token.revoked_at, grants,
      };
    },
  };
}
