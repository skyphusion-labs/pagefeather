// "pagefeather manage passkey enable": turn on one passkey after a state move (N26). operator.mjs gives
// the store, the record and its own write, confirmed, refuse and out. There is no form that takes more
// than one passkey.
export async function enablePasskey({ store, record, options, actor, write, confirmed, refuse, out }) {
  const { tenant, site, credential, created } = options;
  const row = await store.passkeys.get(tenant, site, credential);
  if (!row) refuse('This site has no passkey with this id. Nothing changed.');
  if (row.enabled) refuse('This passkey is on. Nothing changed.');
  const time = new Date(row.created).toISOString();
  // The copy does not know what happened after its snapshot. So a person must
  // read the time first, and the command must get it back.
  if (created !== time) {
    out(`passkey ${credential}: ${row.principal}, off, created ${time}`);
    out('Ask this person if the passkey is theirs and still in use. The store does not know a revocation that is newer than the move.');
    refuse(`Nothing changed. To turn it on, run the command again with --created ${time}.`);
  }
  // The host name comes from the record of the install, never from an option.
  const { hostname: host } = new URL(record.origin);
  await write(claimId => store.passkeys.enable({ claimId, actor, tenant, site, credentialId: credential, host }),
    'An operator revoked this passkey, or it belongs to another host name. Its person must register a new one.');
  return confirmed(`passkey enabled: ${credential}`,
    async () => (await store.passkeys.get(tenant, site, credential))?.enabled === 1);
}
