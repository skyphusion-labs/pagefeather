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
  siteAdd: 'sites.add',
  siteAddApprove: 'sites.add.approve',
});

// The site of a new add does not exist when a person gets the right to make it.
// So these two actions are given for a tenant only (site null), and no grant for
// a tenant gives any other action. The list is closed.
export const tenantActions = Object.freeze([actions.siteAdd, actions.siteAddApprove]);

// Each action that a grant for a tenant can give: a route of the tenant checks it on
// a grant with no site (TM-MS1223 P13 and P15).
export const tenantGrants = Object.freeze([actions.preflight, actions.siteRead, ...tenantActions]);

// Work on a site's packages needs a current enrollment and policy. The test
// change has its own action, so a grant for it gives no other write.
export const packageActions = Object.freeze([actions.packagesWrite, actions.testChange]);

// The work that a second bearer token can approve. This is a list of what is
// allowed, so a new action stays refused until someone adds it here.
export const approvalActions = Object.freeze([actions.write, actions.restore, actions.remove, actions.deleteData,
  actions.siteAdd]);

// The one request text of the test change. It has no effect on the site.
export const testChangeRequest = JSON.stringify({ command: 'test-change' });

// The one request text of a site add. The name is the site of the operation.
export const siteAddRequest = name => JSON.stringify({ command: 'site-add', name });

// The transport validates the full request before submission. Map its command
// to authority here so approval cannot substitute a different action.
const commandActions = new Map([
  ['write', actions.write], ['restore', actions.restore],
  ['remove', actions.remove], ['delete_data', actions.deleteData],
  ['site-add', actions.siteAdd],
]);
export function requiredAction(request) {
  try { return commandActions.get(JSON.parse(request)?.command) ?? null; }
  catch { return null; }
}

// Words that the store has and that nobody can get yet. The step that uses a word moves
// it to actions. A word is not in both.
export const reservedActions = Object.freeze(['sites.update', 'sites.rollback', 'sites.backup', 'sites.rotate_secrets',
  'sites.reset_password', 'sites.remove.approve', 'sites.delete_data.approve', 'sites.restore.approve']);
