export const actions = Object.freeze({
  operationsRead: 'operations.read',
  siteRead: 'sites.read',
  preflight: 'sites.preflight',
  write: 'sites.write',
  restore: 'sites.restore',
  remove: 'sites.remove',
  deleteData: 'sites.delete_data',
  approve: 'operations.approve',
  packagesWrite: 'packages.write',
  testChange: 'packages.test_change',
});

// Work on a site's packages needs a current enrollment and policy. The test
// change has its own action, so a grant for it gives no other write.
export const packageActions = Object.freeze([actions.packagesWrite, actions.testChange]);

// The work that a second bearer token can approve. This is a list of what is
// allowed, so a new action stays refused until someone adds it here.
export const approvalActions = Object.freeze([actions.write, actions.restore, actions.remove, actions.deleteData]);

// The one request text of the test change. It has no effect on the site.
export const testChangeRequest = JSON.stringify({ command: 'test-change' });

// The transport validates the full request before submission. Map its command
// to authority here so approval cannot substitute a different action.
const commandActions = new Map([
  ['write', actions.write], ['restore', actions.restore],
  ['remove', actions.remove], ['delete_data', actions.deleteData],
]);
export function requiredAction(request) {
  try { return commandActions.get(JSON.parse(request)?.command) ?? null; }
  catch { return null; }
}
