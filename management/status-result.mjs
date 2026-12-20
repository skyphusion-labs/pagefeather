export const outcomes = ['completed', 'failed', 'refused', 'partial'];
const errors = ['usage', 'refused', 'locked', 'unsupported', 'auth', 'provider', 'partial', 'failed'];

// Reconstruct the response even when the private adapter adds diagnostic fields.
export function projectStatus(result, site) {
  if (result?.kind !== 'status') {
    return { kind: ['busy', 'unknown', 'not_found'].includes(result?.kind) ? result.kind : 'unavailable' };
  }
  const cli = result.cli;
  if (result.siteId !== site || cli?.schema !== 1 || ![0, 1, 2, 3].includes(cli.code) ||
      cli.ok !== (cli.code === 0) || result.outcome !== outcomes[cli.code] ||
      (cli.command !== 'site status' && !(cli.command === null && cli.code === 2 && cli.error?.kind === 'refused')) ||
      (cli.ok ? cli.error !== null : !errors.includes(cli.error?.kind))) return { kind: 'unknown' };
  const view = { schema: 1, command: cli.command, code: cli.code, ok: cli.ok,
    error: cli.ok ? null : { kind: cli.error.kind } };
  if (['present', 'absent', 'unowned', 'unreadable'].includes(cli.state)) view.state = cli.state;
  return { kind: 'status', siteId: site, outcome: result.outcome, cli: view };
}
