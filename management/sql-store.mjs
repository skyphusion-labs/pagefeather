// query(sql, parameters) returns rows. Use a parameterized driver for each backend.
export function authStore(query) {
  return {
    async lookup(digest) {
      const rows = await query(
        'SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?',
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
