// Site command capabilities projected from the edge adapters. This module performs no provider work.
import { cloudflare, cloudflareWfp } from './cloudflare-edges.mjs';
import bunny from '../bunny/cli.mjs';
import azion from '../azion/cli.mjs';
import fastedge from '../fastedge/cli.mjs';
import wasmer from '../wasmer/cli.mjs';

const adapters = [cloudflare, cloudflareWfp, bunny, azion, fastedge, wasmer];
const byEdge = new Map(adapters.map(a => [a.edge, a]));
export const CAPABILITY_EDGES = Object.freeze([...byEdge.keys()]);
export const CAPABILITY_DBS = Object.freeze(['sqlite', 'mysql']);
export const CAPABILITY_VERBS = Object.freeze(['add', 'list', 'status', 'check', 'update', 'rollback', 'backup', 'restore', 'remove', 'jobs', 'hostname']);

// A supported decision describes the CLI path. Preview and research paths can run with their stated limits.
export function capabilityFor(edge, db, verb) {
  const result = (status, reason) => ({ edge, db, verb, status, reason });
  const adapter = byEdge.get(edge);
  if (!adapter) return result('no', 'Unknown edge.');
  if (!CAPABILITY_DBS.includes(db)) return result('no', 'Unknown database engine.');
  if (!CAPABILITY_VERBS.includes(verb)) return result('no', 'Unknown site command.');
  if (verb !== 'list' && (!adapter.db[db] || (db === 'sqlite' && adapter.db[db].create !== true))) {
    return result('no', db === 'sqlite' ? 'This edge requires MySQL.' : 'This edge does not support MySQL.');
  }
  if (verb === 'add' && adapter.siteAddDatabase?.[db]) return result('no', adapter.siteAddDatabase[db]);
  if (verb !== 'list' && !Object.hasOwn(adapter.siteVerbs ?? {}, verb)) {
    return result('no', edge === 'cloudflare' || edge === 'cloudflare-wfp'
      ? 'This edge does not support site ' + verb + '.'
      : 'This edge does not support site ' + verb + '.');
  }
  const refusal = adapter.siteDbRefusals?.[db]?.[verb];
  if (refusal) return result('no', refusal);
  const status = adapter.tier === 'stable' ? 'supported' : adapter.tier;
  return result(status, status === 'supported' ? '' : 'This edge is ' + status + '.');
}

export function capabilityRows() {
  return CAPABILITY_EDGES.flatMap(edge => CAPABILITY_DBS.flatMap(db =>
    CAPABILITY_VERBS.map(verb => capabilityFor(edge, db, verb))));
}

export function supportTable() {
  return ['| Edge | Database | Command | Status | Reason |', '| --- | --- | --- | --- | --- |',
    ...capabilityRows().map(({ edge, db, verb, status, reason }) =>
      `| ${edge} | ${db} | ${verb} | ${status} | ${reason || 'Available'} |`)].join('\n');
}

// The adapter parser and site usage checks must recognize the same flags.
export function siteOptionsFor(edge, verb) {
  const adapter = byEdge.get(edge);
  const name = edge === 'cloudflare-wfp' ? 'site' : siteVerbFor(edge, verb);
  return adapter?.verbs[name]?.options ?? {};
}

export function siteVerbFor(edge, verb) {
  return byEdge.get(edge)?.siteVerbs?.[verb];
}

// The shell names a provider for creation and accepts a reference for attachment.
export function databaseRouteFor(edge, db, mode, provider) {
  const adapter = byEdge.get(edge);
  const decision = capabilityFor(edge, db, 'add');
  if (decision.status === 'no') return { allowed: false, reason: decision.reason };
  const routes = adapter.db[db];
  const allowed = mode === 'create'
    ? (adapter.siteCreate ?? routes.create ?? []).includes?.(provider) === true
    : mode === 'attach' && Array.isArray(routes.attach) && routes.attach.length > 0;
  return { allowed, reason: allowed ? '' : 'This database route is unavailable on this edge.' };
}

export function databaseChoicesFor(edge) {
  const adapter = byEdge.get(edge);
  if (!adapter) return [];
  return CAPABILITY_DBS.filter(db => capabilityFor(edge, db, 'add').status !== 'no').map(db => ({
    db,
    attach: databaseRouteFor(edge, db, 'attach').allowed,
    create: db === 'mysql' ? [...(adapter.siteCreate ?? adapter.db[db].create ?? [])] : [],
  }));
}
