// The end of the harmless test change (#3234). It has no executor: a confirmed
// test change does nothing, and the service only records that it is done.
import { actions } from './actions.mjs';
import { newClaimId } from './store.mjs';

// Call this after a passkey confirmed the operation. It ends only a running test
// change, so it is safe to call it again, and by any part of the service. It
// never throws. It resolves to one of:
//   { kind: 'completed' }    the test change is done, now or before
//   { kind: 'refused' }      it is not a confirmed test change; nothing changed
//   { kind: 'unavailable' }  the store did not answer. Call it again.
//   { kind: 'unknown' }      the reply of the store was lost. Call it again.
export async function completeTestChange(store, { tenant, site, operationId }) {
  try {
    const row = await store.operations.get(tenant, site, operationId);
    if (row?.required_action !== actions.testChange) return { kind: 'refused' };
    if (row.state === 'completed') return { kind: 'completed' };
    if (row.state !== 'running') return { kind: 'refused' };
    const { kind } = await store.operations.completeTest({ claimId: newClaimId(), tenant, site, operationId,
      runClaimId: row.run_claim });
    if (kind === 'won') return { kind: 'completed' };
    // Another call can have ended it, and a lost reply can hide a stored end.
    const now = await store.operations.get(tenant, site, operationId);
    return { kind: now.state === 'completed' ? 'completed' : kind };
  } catch { return { kind: 'unavailable' }; }
}
