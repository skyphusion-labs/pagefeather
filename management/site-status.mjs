import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execute } from './execution.mjs';

// The only exposed command is explicitly classified here. Check the
// installed CLI's own grammar and edge definition before enabling it.
// One instance is shared by the service. Authorization is performed by the
// HTTP handler before this function is called.
export const STATUS_EXECUTION_LIMIT = 4;

export async function siteStatusService({ packageRoot, version, node, sites, environment = process.env }) {
  if (![packageRoot, node].every(path => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('Invalid CLI configuration');
  }
  const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  if (pkg.name !== 'pagefeather' || pkg.version !== version || pkg.bin?.pagefeather !== 'bin/pagefeather.mjs') {
    throw new Error('Unexpected CLI package');
  }
  const load = path => import(pathToFileURL(join(packageRoot, path)).href);
  const grammar = await load('deploy/provision/grammar.mjs');
  const { cloudflare } = await load('deploy/provision/cloudflare-edges.mjs');
  if (!grammar.SITE_VERBS?.includes('status') || !Array.isArray(grammar.WRITE_VERBS) ||
      grammar.WRITE_VERBS.includes('status') || !cloudflare.verbs.status) {
    throw new Error('CLI status metadata unavailable');
  }
  const targets = new Map();
  for (const site of sites) {
    if (![site.tenant, site.id, site.name].every(value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(value)) ||
        !isAbsolute(site.stateDir) || site.edge !== 'cloudflare' ||
        !/^[A-Z][A-Z0-9_]*$/.test(site.tokenEnv) || !/^[a-f0-9]{32}$/i.test(site.accountId)) {
      throw new Error('Invalid site configuration');
    }
    const key = JSON.stringify([site.tenant, site.id]);
    if (targets.has(key)) throw new Error('Duplicate site configuration');
    targets.set(key, { ...site });
  }
  const flights = new Map();
  return async (tenant, id, { signal } = {}) => {
    const key = JSON.stringify([tenant, id]);
    const site = targets.get(key);
    if (!site) return { kind: 'not_found' };
    const token = environment[site.tokenEnv];
    if (typeof token !== 'string' || !token) return { kind: 'unavailable' };
    if (signal?.aborted) return { kind: 'unknown' };
    let flight = flights.get(key);
    if (flight?.controller.signal.aborted) return { kind: 'busy' };
    if (!flight) {
      if (flights.size >= STATUS_EXECUTION_LIMIT) return { kind: 'busy' };
      const controller = new AbortController();
      // Install the flight before starting work, so concurrent callers join it.
      const promise = Promise.resolve().then(async () => {
        const env = { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: site.accountId };
        const execution = await execute({
          node, entry: join(packageRoot, 'bin/pagefeather.mjs'), cwd: packageRoot,
          args: ['site', 'status', site.name, '--edge', site.edge, '--state', site.stateDir, '--json'],
          env, allowedEnv: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
          timeout: 10000, maxBytes: 65536, signal: controller.signal,
        });
        if (execution.kind !== 'result') return { kind: 'unknown' };
        const cli = execution.result;
        if (cli.command !== 'site status' && !(cli.command === null && cli.code === 2)) return { kind: 'unknown' };
        if (cli.error && !['usage', 'refused', 'locked', 'unsupported', 'auth', 'provider', 'partial', 'failed'].includes(cli.error.kind)) {
          return { kind: 'unknown' };
        }
        const result = { schema: cli.schema, command: cli.command, code: cli.code, ok: cli.ok,
          error: cli.error ? { kind: cli.error.kind } : null };
        // CLI output can contain account details. Publish only the defined state.
        if (Array.isArray(cli.result?.output) && cli.result.output.length === 1) {
          try {
            const report = JSON.parse(cli.result.output[0]);
            if (['present', 'absent', 'unowned', 'unreadable'].includes(report.state)) result.state = report.state;
          } catch { /* no structured status report */ }
        }
        return { kind: 'status', siteId: id, outcome: ['completed', 'failed', 'refused', 'partial'][cli.code], cli: result };
      }).finally(() => flights.delete(key));
      flight = { controller, promise, callers: 0 };
      flights.set(key, flight);
    }
    flight.callers++;
    let onAbort;
    try {
      if (!signal) return await flight.promise;
      const aborted = new Promise(resolve => {
        onAbort = () => resolve({ kind: 'unknown' });
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      return await Promise.race([flight.promise, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      flight.callers--;
      if (flight.callers === 0 && signal?.aborted) flight.controller.abort();
    }
  };
}
