import { STATUS_COMMAND, commandService } from './commands.mjs';

// The status read of one service. It is a row of the command table (#3232), so it
// shares the process pool of the other commands of the same service instance.
// Authorization is performed by the HTTP handler before this function is called.
export { STATUS_EXECUTION_LIMIT, STATUS_TENANT_LIMIT } from './status-limit.mjs';

export const statusOf = commands => (tenant, id, { signal } = {}) =>
  commands.run(STATUS_COMMAND, tenant, { site: id }, { signal });

export async function siteStatusService(config) {
  return statusOf(await commandService(config));
}
