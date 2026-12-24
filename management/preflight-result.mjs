// The public form of a site add preflight (#3232). The reply is made new from fixed
// words. No field, output line or error text of the CLI is copied into it.
const reports = new Map([['read-checks-passed', 0], ...['missing-credential', 'malformed-credential', 'account-mismatch',
  'account-unverified', 'read-checks-failed', 'authentication-rejected', 'permission-denied'].map(state => [state, 2])]);
const checkIds = new Map([['workers.dev subdomain', 'workers-subdomain']]);
const checkStates = new Set(['verified', 'unverified', 'authentication-rejected', 'permission-denied', 'not-found']);
// The two words of the preflight report that say that nothing was written.
const noWrite = new Set(['none', 'unverified']);

// All the words that a reply can hold. The OpenAPI schema is made from them.
export const PREFLIGHT_WORDS = Object.freeze({
  states: Object.freeze(['ready', ...[...reports.keys()].filter(state => state !== 'read-checks-passed'), 'unknown']),
  checkIds: Object.freeze([...checkIds.values()]),
  checkStates: Object.freeze([...checkStates]),
});

export const unknownPreflight = site => ({ site, state: 'unknown', checks: [] });

// `result` is a parsed CLI envelope. `site` is the name that the service sent.
export function projectPreflight(result, site) {
  const unknown = unknownPreflight(site);
  if (result?.command !== 'site add' || result.site !== site) return unknown;
  const report = result.result?.report;
  if (report?.scope !== 'worker' || report.operation !== 'add') return unknown;
  if (!reports.has(report.state) || result.code !== reports.get(report.state) || result.ok !== (result.code === 0)) return unknown;
  if (!noWrite.has(report.writes) || !Array.isArray(report.checks) || report.checks.length > checkIds.size) return unknown;
  const checks = [];
  for (const item of report.checks) {
    const id = checkIds.get(item?.check);
    if (!id || !checkStates.has(item.state) || checks.some(seen => seen.id === id)) return unknown;
    checks.push({ id, state: item.state });
  }
  if (report.state !== 'read-checks-passed') return { site, state: report.state, checks };
  return checks.length && checks.every(check => check.state === 'verified') ? { site, state: 'ready', checks } : unknown;
}
