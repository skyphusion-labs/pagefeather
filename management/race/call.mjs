// One store call by name. A client process and the test Worker share it, so
// each provider runs the same store code. This file uses no host API.
import { authorize } from '../authorize.mjs';
import { managementStore } from '../store.mjs';
import { WORK } from '../store-driver.mjs';

// The test Worker sets this header on each of its replies. So a client can tell
// a reply of the Worker from a reply of the network before it.
export const MARK = 'x-race-worker';

// The race lifts the limit on the work for these methods only.
export const LIFTED_FOR = Object.freeze(['operations.claim']);
const methods = ['operations.claim', 'challenges.confirm', 'tokens.revoke', 'grants.add', 'auth.check'];

// racy and noWriterRow select the controls below. The connection handles lose,
// which drops the reply of the write after the database stored it. The claim of
// an approval is not for the test change, so the store on Bunny Database refuses
// it. The race lifts that limit for this one method, to test the database. A
// host cannot.
export async function callStore(declared, { method, input, identity, racy = 0, noWriterRow = false }) {
  if (!methods.includes(method)) throw new Error('Unknown store method');
  let driver = LIFTED_FOR.includes(method) ? { ...declared, work: WORK.any } : declared;
  if (noWriterRow) driver = withoutWriterRow(driver);
  const store = racy ? racyStore(driver, identity, racy) : managementStore(driver, identity);
  if (method === 'auth.check') return authorize(store.auth, input.token, input.scope);
  const [group, name] = method.split('.');
  return store[group][name](input);
}

// The control of the move test: each write ignores the row of the current writer.
export const withoutWriterRow = driver => ({ ...driver, atomic: list => driver.atomic(list.map(({ sql, params }) =>
  ({ sql: sql.replace(/EXISTS \(SELECT 1 FROM writer_authority[^()]*phase = 'active'\)/g, '($& OR 1 = 1)'), params }))) });

// The control of the race: a store that is wrong on purpose. Its claim reads the authority
// with the full conditions, waits, and then writes without them. pause is the
// wait in milliseconds. The race test must report it red.
export function racyStore(driver, identity, pause) {
  const store = managementStore(driver, identity);
  return { ...store, operations: { ...store.operations, async claim(input) {
    let statements;
    const capture = { work: driver.work, read: s => driver.read(s), atomic: async list => { statements = list; return []; } };
    await managementStore(capture, identity).operations.claim(input);
    const [decide] = statements;
    // The same first statement, as a read: does the claim win at this moment?
    const { rows } = await driver.read({ sql: decide.sql.replace(/^INSERT INTO audit \([^)]*\)\s*/, ''), params: decide.params });
    if (!rows.length) return { kind: 'refused' };
    await new Promise(done => setTimeout(done, pause));
    await driver.atomic([
      { sql: `INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest)
        VALUES (?, ?, ?, 'operation.claim', ?, 'control', 1, 'control')`,
      params: [input.claimId, input.tenant, input.site, input.operationId] },
      { sql: "UPDATE operations SET state = 'running', run_claim = ? WHERE id = ?", params: [input.claimId, input.operationId] },
      { sql: 'UPDATE approvals SET consumed_at = 1, consumed_claim = ? WHERE id = ?', params: [input.claimId, input.approvalId] },
    ]);
    return { kind: 'won', claimId: input.claimId };
  } } };
}
