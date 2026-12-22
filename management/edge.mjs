import { managementHandler } from './http.mjs';
import { limitStatus } from './status-limit.mjs';
import { actions } from './actions.mjs';
import { authorizeDigest } from './authorize.mjs';
import { projectStatus } from './status-result.mjs';

const pinned = revision => typeof revision === 'string' && /^[a-f0-9]{40}$/.test(revision);

export function edgeHandler({ auth, operations, executor, revision, writeStore, origin, ready } = {}) {
  const dispatch = pinned(revision) && typeof executor?.status === 'function'
    ? limitStatus(async (tenant, site, { signal, principal, digest }) => {
      const result = await executor.status({ tenant, site, principal, digest, command: 'site status', revision }, { signal });
      return projectStatus(result, site);
    }, { share: false }) : undefined;
  // Bound each wait independently. The shared slot stays occupied until the
  // executor acknowledges cancellation by settling the original dispatch.
  const siteStatus = dispatch && ((tenant, site, context) => dispatch(tenant, site, {
    ...context, signal: AbortSignal.any([context.signal, AbortSignal.timeout(12000)]),
  }));
  return managementHandler({ auth, operations, siteStatus, writeStore, origin, ready });
}

// Private capability, never an HTTP route. The host supplies its own trusted
// revision and the local pinned siteStatusService. Never forward caller inputs.
export function statusExecutor({ auth, revision, siteStatus }) {
  if (!pinned(revision) || typeof siteStatus !== 'function') throw new TypeError('Invalid status executor');
  const sharedStatus = limitStatus(siteStatus);
  return { async status(input, { signal } = {}) {
    const { tenant, site, principal, digest } = input;
    if (input.command !== 'site status' || input.revision !== revision ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
        Object.keys(input).some(key => !['tenant', 'site', 'principal', 'digest', 'command', 'revision'].includes(key)) ||
        typeof site !== 'string' || signal?.aborted) return { kind: 'unavailable' };
    const decision = await authorizeDigest(auth, digest, { tenant, site, action: actions.siteRead });
    if (!decision.allowed || decision.principal !== principal || signal?.aborted) return { kind: 'unavailable' };
    return sharedStatus(tenant, site, { signal });
  } };
}
